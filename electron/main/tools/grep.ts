/**
 * 内容搜索工具：为什么存在——AI 需要不开文件就能按关键词/正则定位代码与文本，
 * 是"读文件"的高效前置，也是大规模检索的入口。
 * 作用：grep 工具在文件（可选 glob 过滤）中搜索并返回带行号/上下文的匹配片段，
 * 单文件 10MB、2000 文件上限防内存溢出。
 */
import { readFileSync, statSync } from 'fs'
import { resolve } from 'path'
import { globMatch } from './glob-walk'
import type { Tool, ToolResult, ToolContext } from './base-tool'
import { resolveToolPath } from './base-tool'

/** 单文件搜索大小上限（10MB），超过则跳过防止内存溢出 */
const MAX_FILE_BYTES = 10 * 1024 * 1024
/**
 * 扫描文件数硬上限（性能修复）：
 * Grep 是同步 readFileSync 逐文件扫，文件数过多会阻塞 Electron 主进程事件循环 → 窗口卡死。
 * 超过上限直接报错让 AI 缩小范围（globMatch 已跳过 node_modules 等巨型目录，此上限是双保险）。
 */
const MAX_SCAN_FILES = 2000
/** content 模式未指定 head_limit 时的默认条数（避免整屏刷爆上下文，同时不再硬报错） */
const DEFAULT_CONTENT_HEAD_LIMIT = 50
/** 零匹配诊断只探测前 N 个文件（防诊断本身烧性能） */
const DIAGNOSE_SAMPLE_FILES = 200

export interface GrepParams {
  pattern: string
  path?: string
  glob?: string
  output_mode?: 'content' | 'files_with_matches' | 'count'
  '-n'?: boolean
  '-i'?: boolean
  '-C'?: number
  '-A'?: number
  '-B'?: number
  multiline?: boolean
  head_limit?: number
}

export class GrepTool implements Tool<GrepParams> {
  name = 'Grep'
  description = '正则搜索文件内容（ripgrep 风格）。参数：pattern（必填，正则表达式）/ path（选填，搜索目录或文件，缺省=当前工作目录且结果带 notice）/ glob（选填，文件名过滤如 "*.ts"）/ output_mode（选填，content/files_with_matches/count，默认 files_with_matches）/ -n（显示行号）/ -i（忽略大小写）/ -C/-A/-B（上下文行数）/ multiline（多行模式）/ head_limit（限制条数；content 模式缺省自动 50）。未带 path/glob 不会报错，会限定到工作目录并提示；扫描文件上限 2000（超限自动截断并提示）。0 匹配时返回 hint（大小写/正则转义）。搜文件内容用本工具；按文件名找文件用 Glob。'
  parameters = [
    { name: 'pattern', type: 'string' as const, description: '正则表达式', required: true },
    { name: 'path', type: 'string' as const, description: '搜索目录或文件', required: false },
    { name: 'glob', type: 'string' as const, description: '文件名过滤，如 "*.ts"', required: false },
    { name: 'output_mode', type: 'string' as const, description: 'content/files_with_matches/count', required: false, default: 'files_with_matches' },
    { name: '-n', type: 'boolean' as const, description: '显示行号', required: false },
    { name: '-i', type: 'boolean' as const, description: '忽略大小写', required: false },
    { name: '-C', type: 'number' as const, description: '上下文行数', required: false },
    { name: '-A', type: 'number' as const, description: '后置行数', required: false },
    { name: '-B', type: 'number' as const, description: '前置行数', required: false },
    { name: 'multiline', type: 'boolean' as const, description: '多行模式', required: false },
    { name: 'head_limit', type: 'number' as const, description: '限制输出条数', required: false }
  ]

  // 行为声明：内容搜索纯读取无副作用
  behavior = {
    readOnly: true
  }

  execute(params: GrepParams, ctx?: ToolContext): Promise<ToolResult> {
    // 范围纪律（2026-12-18 改口径：提示而不拦）：
    // 1) 未带 path/glob 时不再 ok:false——自动把范围限定到工程根（ctx.cwd/工作目录）并在结果里
    //    留 notice。为什么改：原「必须带 path 或 glob」是硬报错，AI 一次没带就整轮失败，
    //    用户明确要求把这种框架侧限制拿掉（要的是提示，不是拒绝）。
    // 2) content 模式未带 head_limit → 自动取默认上限并在 notice 里说明。
    const notices: string[] = []
    if (!params.path && !params.glob) {
      notices.push('未指定 path/glob，已限定到当前工作目录')
    }
    let headLimit = params.head_limit
    if (params.output_mode === 'content' && !headLimit) {
      headLimit = DEFAULT_CONTENT_HEAD_LIMIT
      notices.push(`content 模式未带 head_limit，已默认截断到 ${DEFAULT_CONTENT_HEAD_LIMIT} 条`)
    }

    const base = params.path
      ? resolveToolPath(params.path, ctx)
      : resolveToolPath('.', ctx)

    try {
      const flags = params['-i'] ? 'gi' : 'g'
      const regex = params.multiline
        ? new RegExp(params.pattern, `${flags}s`)
        : new RegExp(params.pattern, flags)

      let files = collectFiles(base, params.glob)
      // 扫描文件数上限：超限不再报错，截断到上限并在 notice 里说明（保护主进程不卡死）
      if (files.length > MAX_SCAN_FILES) {
        notices.push(`匹配文件数 ${files.length} 超过单次上限 ${MAX_SCAN_FILES}，已只扫前 ${MAX_SCAN_FILES} 个——结果可能不全，建议用 path/glob 缩小范围`)
        files = files.slice(0, MAX_SCAN_FILES)
      }
      const mode = params.output_mode ?? 'files_with_matches'
      const results: Array<Record<string, unknown>> = []
      const counts: Array<{ file: string; count: number }> = []
      const matchedFiles: string[] = []

      for (const file of files) {
        let content: string
        try {
          // 跳过超大文件（>10MB），防止内存溢出
          const stat = statSync(file)
          if (stat.size > MAX_FILE_BYTES) continue
          content = readFileSync(file, 'utf-8')
        } catch { continue }
        const lines = content.split('\n')
        const fileMatches: Array<{ line: number; text: string; ctx: string[] }> = []

        // content 模式已收集满上限 → 停止扫描后续文件（防白烧 CPU/IO）
        if (mode === 'content' && headLimit && results.length >= headLimit) break

        for (let i = 0; i < lines.length; i++) {
          regex.lastIndex = 0
          if (regex.test(lines[i])) {
            fileMatches.push({
              line: i + 1,
              text: lines[i],
              ctx: extractContext(lines, i, params)
            })
          }
        }

        if (fileMatches.length === 0) continue
        matchedFiles.push(file)

        if (mode === 'count') {
          counts.push({ file, count: fileMatches.length })
        } else if (mode === 'content') {
          // 提前截断：headLimit 限定的是总匹配条数——达到上限后停止收集
          const remaining = headLimit ? headLimit - results.length : Infinity
          if (remaining <= 0) break
          for (const m of fileMatches) {
            if (results.length >= (headLimit ?? Infinity)) break
            results.push({
              file,
              line: params['-n'] ? m.line : undefined,
              text: m.text,
              context: params['-C'] || params['-A'] || params['-B'] ? m.ctx : undefined
            })
          }
        }
      }

      let data: unknown
      if (mode === 'count') {
        data = { base, pattern: params.pattern, counts }
      } else if (mode === 'content') {
        let r = results
        if (headLimit) r = r.slice(0, headLimit)
        data = { base, pattern: params.pattern, count: r.length, matches: r }
      } else {
        let f = matchedFiles
        if (headLimit) f = f.slice(0, headLimit)
        data = { base, pattern: params.pattern, count: f.length, files: f }
      }
      // 自动兜底说明（未带范围/未带上限/超扫描上限）：告知 AI 本次被自动收窄，不是静默改变语义
      if (notices.length > 0) {
        ;(data as Record<string, unknown>).notice = notices
      }

      // 零匹配诊断：0 结果时给 AI 可操作的提示，避免干瞪眼
      const matchCount = mode === 'count' ? counts.length : mode === 'content' ? results.length : matchedFiles.length
      if (matchCount === 0) {
        const hint = diagnoseZeroMatch(params.pattern, files)
        if (hint) {
          ;(data as Record<string, unknown>).hint = hint
        }
      }

      return Promise.resolve({ ok: true, data })
    } catch (err) {
      return Promise.resolve({ ok: false, error: (err as Error).message })
    }
  }
}

function collectFiles(base: string, globPattern?: string): string[] {
  let isDir = false
  try { isDir = statSync(base).isDirectory() } catch { return [] }

  if (!isDir) {
    return [base]
  }

  const fullGlob = globPattern
    ? resolve(base, '**', globPattern).replace(/\\/g, '/')
    : resolve(base, '**', '*').replace(/\\/g, '/')
  return globMatch(fullGlob).filter(f => {
    try { return !statSync(f).isDirectory() } catch { return false }
  })
}

function extractContext(lines: string[], idx: number, params: GrepParams): string[] {
  const before = params['-B'] ?? (params['-C'] ? params['-C'] : 0)
  const after = params['-A'] ?? (params['-C'] ? params['-C'] : 0)
  const start = Math.max(0, idx - before)
  const end = Math.min(lines.length, idx + after + 1)
  return lines.slice(start, end)
}

/**
 * 零匹配诊断：
 * 0 匹配时探测常见原因，给 AI 可操作的提示：
 * 1. 大小写不匹配（case-insensitive 探测有命中）
 * 2. 正则元字符需要转义（固定字符串探测有命中）
 * 只跑 2 次轻量探测（最多扫前 200 个文件各 1 遍），有命中才返回提示。
 */
function diagnoseZeroMatch(pattern: string, files: string[]): string | null {
  if (files.length === 0) return null
  // 只探测前 DIAGNOSE_SAMPLE_FILES 个文件（防诊断本身烧性能）
  const sample = files.slice(0, DIAGNOSE_SAMPLE_FILES)

  // 1) 大小写探测：原模式 + i 标志
  try {
    const ciRegex = new RegExp(pattern, 'gi')
    for (const file of sample) {
      try {
        const stat = statSync(file)
        if (stat.size > MAX_FILE_BYTES) continue
        const content = readFileSync(file, 'utf-8')
        ciRegex.lastIndex = 0
        if (ciRegex.test(content)) {
          return '0 匹配——但忽略大小写后能找到，可能是大小写不匹配。检查 pattern 的大小写，或加 -i 参数。'
        }
      } catch { continue }
    }
  } catch {
    // 正则不合法，跳过大小写探测
  }

  // 2) 正则元字符探测：模式含元字符时，试固定字符串匹配
  if (/[.*+?^${}()|[\]\\]/.test(pattern)) {
    try {
      const fixedRegex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
      for (const file of sample) {
        try {
          const stat = statSync(file)
          if (stat.size > MAX_FILE_BYTES) continue
          const content = readFileSync(file, 'utf-8')
          fixedRegex.lastIndex = 0
          if (fixedRegex.test(content)) {
            return '0 匹配——但作为固定字符串能找到，pattern 里的正则元字符可能干扰了匹配。若想搜字面量，请转义元字符（如 . 写成 \\.）。'
          }
        } catch { continue }
      }
    } catch { /* 忽略 */ }
  }

  return null
}
