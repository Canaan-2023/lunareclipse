/**
 * 为什么存在：记忆精炼每次只取一批封口 RAW，进度（最后处理日期/序号）必须落盘，崩溃后才能续跑不重不漏。
 * 作用：解析进度文件、读取当日 RAW 记忆，产出下一批待精炼条目与更新后的进度。
 * 不删掉的理由：记忆工作流按批次消费 RAW，无进度落盘会重复提炼或遗漏；批量读取保证
 * 单次 LLM 调用处理完一批对话对，是 RAW→记忆 流转的节流器。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { renameFileWithRetry } from '../utils/atomic-write'
import { join, dirname } from 'path'
import type { DataPaths } from '../models/paths'
import { nowIso } from '../models/memory'
import { readRawOpenIndex } from './raw-memory-writer'

/** 扫描时因未封口跳过的（日期 + 序号）；随进度落盘，封口后优先补处理 */
export interface UnsealedRawRef {
  日期: string
  序号: number
}

/** 返回/落盘的下一批进度：游标 + 未封口清单 */
export interface RawNextProgress {
  最后处理日期: string
  最后处理序号: number
  未封口清单?: UnsealedRawRef[]
}

export interface MemoryWorkflowProgress extends RawNextProgress {
  更新时间: string
}

export interface RawMemoryEntry {
  /** raw_memory 文件绝对路径 */
  path: string
  /** 文件完整内容（JSON 字符串） */
  content: string
  /** 当日序号 */
  seq: number
  /** 日期 YYYY-MM-DD */
  date: string
}

export interface RawMemoryBatchResult {
  /** 本批次 raw_memory 条目（已按规则分批） */
  batch: RawMemoryEntry[]
  /** 本批次最后一条 raw_memory 的位置（记忆工作流完成后系统更新进度文档用） */
  nextProgress: RawNextProgress
}

export interface RawMemoryContent {
  时间戳?: string
  用户原话?: string
  AI回复?: string
  引用文件?: string[]
}

/**
 * 解析 raw_memory Markdown 文件内容为结构化字段（兼容单对话对格式）。

 * 格式（由 raw-memory-writer 生成）：
 * # RAW 记忆 #40

 * - 时间戳：2026-01-01T00:00:00.000Z

 * ## 用户

 * 用户原话（纯文本，保留换行）

 * ## AI

 * AI 回复（纯文本，保留换行）

 * ## 引用文件（可选）

 * - d:\...\a.ts

 * RAW 是"多对话对追加式"（一个文件含多段 用户/AI），
 * 本函数返回第一个对话对（兼容旧调用方）；新调用方用 parseRawMemoryEntries 取全部。
 */
export function parseRawMemoryContent(content: string): RawMemoryContent {
  const entries = parseRawMemoryEntries(content)
  return entries[0] ?? {}
}

/**
 * 解析 raw_memory Markdown 为对话对数组（多对话对格式）。
 * 按 `## 用户` 标题切分：每个对话对含 时间戳/用户原话/AI回复/引用文件。
 */
export function parseRawMemoryEntries(content: string): RawMemoryContent[] {
  const entries: RawMemoryContent[] = []
  // 按 ## 用户 标题切分对话对（含实名变体：## 用户（用户名，UID=1））
  const userRe = /^## 用户[^\n]*\n?/gm
  const matches: { index: number; length: number }[] = []
  let m: RegExpExecArray | null
  while ((m = userRe.exec(content)) !== null) {
    matches.push({ index: m.index, length: m[0].length })
  }
  if (matches.length === 0) return entries

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index
    const end = i + 1 < matches.length ? matches[i + 1].index : content.length
    const segment = content.slice(start, end)
    entries.push(parseSegment(segment))
  }
  return entries
}

/** 解析单个对话对段落（含段首的 时间戳 元数据行） */
function parseSegment(segment: string): RawMemoryContent {
  const result: RawMemoryContent = {}
  // 段内找时间戳行（- 时间戳：xxx）
  const ts = segment.match(/- 时间戳：(.+)$/m)
  if (ts) result.时间戳 = ts[1].trim()

  const userText = sectionAfter('## 用户', segment, ['## AI', '## 引用文件'])
  if (userText) result.用户原话 = userText
  const aiReply = sectionAfter('## AI', segment, ['## 引用文件'])
  if (aiReply) result.AI回复 = aiReply

  // 引用文件：## 引用文件 之后的 - 列表行
  const filesIdx = segment.indexOf('## 引用文件')
  if (filesIdx >= 0) {
    const filesBody = segment.slice(filesIdx + '## 引用文件'.length)
    const files = filesBody
      .split('\n')
      .map((s) => s.replace(/^-\s*/, '').trim())
      .filter((s) => s.length > 0)
    if (files.length > 0) result.引用文件 = files
  }
  return result
}

/**
 * 提取指定标题后的正文，到任一停止标题（或段尾）截断。
 * 不用 lookahead 正则：分隔符不存在时（段尾）整体匹配会失败，
 * 手动截断逻辑对"无分隔符"天然兼容。
 */
function sectionAfter(heading: string, segment: string, stopHeadings: string[]): string {
  const headMatch = new RegExp(`^${heading}[^\n]*\n?`, 'm').exec(segment)
  if (!headMatch || headMatch.index === undefined) return ''
  let body = segment.slice(headMatch.index + headMatch[0].length)
  for (const stop of stopHeadings) {
    const stopMatch = new RegExp(`^${stop}`, 'm').exec(body)
    if (stopMatch && stopMatch.index !== undefined) {
      body = body.slice(0, stopMatch.index)
      break
    }
  }
  return body.replace(/^\s*\n/, '').replace(/\s+$/, '').trim()
}

// 兼容两种格式：纯序号（20.md）和 序号_关键词（20_记忆已整理_重点回顾.md）
const SEQ_REGEX = /^(\d+)(?:_[\u4e00-\u9fa5A-Za-z0-9_]+)?\.md$/

/**
 * 从记忆工作流进度开始扫描 raw_memory，连续取 batchSize 条成一批
 *
 * 不再按字符阈值分批——长对话本来就是完整语义单元，限制字符会让 AI 失去完整上下文。
 *
 * 跨天扫描：扫完一天的所有文件后，cursor 前进一天，直到今天
 * 没有更多 raw_memory → 返回空批次
 *
 * ⚠️ `batchSize` **必传**（曾默认 5）：v2 架构每批只消费 `batch[0]`，
 * 历史上一旦配置浅合并把 `batch_size` 变 `undefined`，本函数的默认值会让批次悄悄变成 5 条，
 * 而调度器只处理第 1 条——其余 4 条既没被处理、进度又已越过（`memory-workflow-scheduler.ts`
 * 的 `alignedProgress` 现已兜住该场景，但**默认值本身仍是陷阱**，故去掉）。
 */
export function getNextRawMemoryBatch(paths: DataPaths, batchSize: number): RawMemoryBatchResult {
  const progress = readRawMemoryProgress(paths.rawMemoryProgress)
  const rawMemoryRoot = paths.rawMemory
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const todayKey = formatDayKey(today)
  // 未封口 = 记在 open.json 且日期是今天（路径集合；其他日期的 open 记录视为跨日已封口）
  const openPaths = readTodayOpenPaths(rawMemoryRoot, todayKey)

  const batch: RawMemoryEntry[] = []
  const processedKeys = new Set<string>()
  const skippedList: UnsealedRawRef[] = []
  const listKeySet = new Set<string>()
  const addSkipped = (date: string, seq: number): void => {
    const key = `${date}#${seq}`
    if (listKeySet.has(key)) return
    listKeySet.add(key)
    skippedList.push({ 日期: date, 序号: seq })
  }
  const isUnsealed = (entry: RawMemoryEntry): boolean =>
    entry.date === todayKey && openPaths.has(normalizePath(entry.path))

  let cursorDate = progress.最后处理日期
  let cursorSeq = progress.最后处理序号

  // 1) 先处理未封口清单里已封口的（处理清单不回退游标）
  for (const ref of progress.未封口清单 ?? []) {
    if (batch.length >= batchSize) {
      addSkipped(ref.日期, ref.序号)
      continue
    }
    const entry = findRawMemoryEntry(rawMemoryRoot, ref.日期, ref.序号)
    if (!entry) continue // 文件已不存在（被移走/改名）：从清单剔除
    if (isUnsealed(entry)) {
      addSkipped(ref.日期, ref.序号)
      continue
    }
    const key = `${entry.date}#${entry.seq}`
    if (processedKeys.has(key)) continue
    processedKeys.add(key)
    batch.push(entry)
  }

  // 2) 再从游标往后扫；遇到今日未封口文件跳过并记入清单
  if (batch.length < batchSize) {
    let startDate: Date | null = null
    let startSeq = 1
    if (progress.最后处理日期 && progress.最后处理序号 > 0) {
      startDate = parseDayKey(progress.最后处理日期)
      startSeq = progress.最后处理序号 + 1
    } else {
      startDate = findEarliestRawMemoryDate(rawMemoryRoot)
      startSeq = 1
    }
    if (startDate) {
      const startDayKey = formatDayKey(startDate)
      const cursor = new Date(startDate.getTime())
      let finished = false
      while (cursor <= today && !finished) {
        const dateKey = formatDayKey(cursor)
        const entries = listRawMemoryFiles(rawMemoryRoot, cursor).sort((a, b) => a.seq - b.seq)
        for (const entry of entries) {
          if (dateKey === startDayKey && entry.seq < startSeq) continue
          const key = `${entry.date}#${entry.seq}`
          if (processedKeys.has(key)) continue
          if (isUnsealed(entry)) {
            addSkipped(entry.date, entry.seq)
            continue
          }
          processedKeys.add(key)
          batch.push(entry)
          cursorDate = entry.date
          cursorSeq = entry.seq
          if (batch.length >= batchSize) {
            finished = true
            break
          }
        }
        if (!finished) cursor.setDate(cursor.getDate() + 1)
      }
    }
  }

  skippedList.sort((a, b) => (a.日期 === b.日期 ? a.序号 - b.序号 : a.日期 < b.日期 ? -1 : 1))

  if (batch.length === 0) {
    return {
      batch: [],
      nextProgress: {
        最后处理日期: progress.最后处理日期,
        最后处理序号: progress.最后处理序号,
        ...(skippedList.length > 0 ? { 未封口清单: skippedList } : {})
      }
    }
  }

  return {
    batch,
    nextProgress: {
      最后处理日期: cursorDate,
      最后处理序号: cursorSeq,
      ...(skippedList.length > 0 ? { 未封口清单: skippedList } : {})
    }
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 读 open.json：返回今天仍处于未封口状态的绝对路径集合 */
function readTodayOpenPaths(rawMemoryRoot: string, todayKey: string): Set<string> {
  const out = new Set<string>()
  try {
    const index = readRawOpenIndex({ rawMemory: rawMemoryRoot })
    for (const rec of Object.values(index.会话)) {
      if (rec.日期 === todayKey && rec.路径) out.add(normalizePath(rec.路径))
    }
  } catch {
    // open.json 不可读按无在写文件处理
  }
  return out
}

/** 按（日期, 序号）定位单个 RAW 文件（兼容带关键词文件名）；不存在返回 null */
function findRawMemoryEntry(rawMemoryRoot: string, dateKey: string, seq: number): RawMemoryEntry | null {
  if (!dateKey || !Number.isFinite(seq) || seq <= 0) return null
  try {
    const date = parseDayKey(dateKey)
    const entry = listRawMemoryFiles(rawMemoryRoot, date).find((e) => e.seq === seq)
    return entry ?? null
  } catch {
    return null
  }
}

/**
 * 记忆工作流处理完一个批次后更新进度文档（含未封口清单）
 */
export function updateRawMemoryProgress(
  paths: DataPaths,
  progress: RawNextProgress
): void {
  const list = Array.isArray(progress.未封口清单) ? progress.未封口清单 : []
  const record: MemoryWorkflowProgress = {
    最后处理日期: progress.最后处理日期,
    最后处理序号: progress.最后处理序号,
    ...(list.length > 0 ? { 未封口清单: list } : {}),
    更新时间: nowIso()
  }
  const dir = dirname(paths.rawMemoryProgress)
  mkdirSync(dir, { recursive: true }) // 防骨架缺失时进度文件写入 ENOENT（正常由骨架预建，此处幂等兜底）
  const tmp = join(dir, `.progress.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8')
  renameFileWithRetry(tmp, paths.rawMemoryProgress)
}

function readRawMemoryProgress(path: string): MemoryWorkflowProgress {
  if (!existsSync(path)) {
    return { 最后处理日期: '', 最后处理序号: 0, 未封口清单: [], 更新时间: '' }
  }
  try {
    const raw = readFileSync(path, 'utf-8')
    const obj = JSON.parse(raw) as Partial<MemoryWorkflowProgress>
    const list = Array.isArray(obj.未封口清单)
      ? obj.未封口清单
          .filter(
            (x): x is UnsealedRawRef =>
              !!x &&
              typeof (x as UnsealedRawRef).日期 === 'string' &&
              typeof (x as UnsealedRawRef).序号 === 'number' &&
              (x as UnsealedRawRef).序号 > 0
          )
          .map((x) => ({ 日期: x.日期, 序号: x.序号 }))
      : []
    return {
      最后处理日期: obj.最后处理日期 ?? '',
      最后处理序号: obj.最后处理序号 ?? 0,
      未封口清单: list,
      更新时间: obj.更新时间 ?? ''
    }
  } catch {
    return { 最后处理日期: '', 最后处理序号: 0, 未封口清单: [], 更新时间: '' }
  }
}
function parseDayKey(dayKey: string): Date {
  const [y, m, d] = dayKey.split('-').map((s) => parseInt(s, 10))
  return new Date(y, m - 1, d)
}

function formatDayKey(date: Date): string {
  const yyyy = String(date.getFullYear())
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function listRawMemoryFiles(rawMemoryRoot: string, date: Date): RawMemoryEntry[] {
  const yyyy = String(date.getFullYear())
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const dayDir = join(rawMemoryRoot, yyyy, mm, dd).replace(/\\/g, '/')
  if (!existsSync(dayDir)) {
    return []
  }

  const names = readdirSync(dayDir)

  const dateKey = `${yyyy}-${mm}-${dd}`
  const result: RawMemoryEntry[] = []
  for (const name of names) {
    const match = name.match(SEQ_REGEX)
    if (!match) continue
    const seq = parseInt(match[1], 10)
    if (Number.isNaN(seq)) continue
    const filePath = join(dayDir, name).replace(/\\/g, '/')
    const content = readFileSync(filePath, 'utf-8')
    result.push({
      path: filePath,
      content,
      seq,
      date: dateKey
    })
  }
  return result
}

/**
 * 找最早的 raw_memory 日期（首次运行时使用）
 */
function findEarliestRawMemoryDate(rawMemoryRoot: string): Date | null {
  if (!existsSync(rawMemoryRoot)) return null
  const years = readdirSync(rawMemoryRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
    .map((e) => e.name)
    .sort()
  for (const year of years) {
    const yearDir = join(rawMemoryRoot, year).replace(/\\/g, '/')
    const months = readdirSync(yearDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
    for (const month of months) {
      const monthDir = join(yearDir, month).replace(/\\/g, '/')
      const days = readdirSync(monthDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
        .map((e) => e.name)
        .sort()
      if (days.length > 0) {
        const day = days[0]
        const date = new Date(parseInt(year, 10), parseInt(month, 10) - 1, parseInt(day, 10))
        if (!Number.isNaN(date.getTime())) {
          return date
        }
      }
    }
  }
  return null
}
