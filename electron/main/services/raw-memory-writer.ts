/**
 * 为什么存在：记忆输入层需把每次对话逐条归档为 RAW 记忆，供后续精炼工作流消费，且按日分文件方便封口。
 * 作用（任务 8）：RAW 按会话累计——每个会话一个在写文件，「哪个会话在写哪个文件」落盘到作用域
 * raw_memory/open.json（重启续写）；换档（seal）/ 跨日 / 超限时封口，下一次写开新文件。
 * 不删掉的理由：RAW 是矢志不删的原始对话证据层，日记线/NNG 线最终都要回溯到这里；
 * 追加式写入保证对话原文完整落地，无本文件则记忆系统失去输入源头。
 */

import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs'
import type { BaseDataPaths, DataPaths, MemoryScope } from '../models/paths'
import { resolveScopePaths } from '../models/paths'
import { nowIso } from '../models/memory'
import { sourceHeaderLine, type RawSourceKind } from './raw-source'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import { countTokens } from '@shared/utils/token-estimate'
import { renameFileWithRetry, atomicWriteFile } from '../utils/atomic-write'
// 来源推导随写入器一起再导出：`server.ts` 在体量棘轮台账内，复用既有 import 行即可（不新增 import 行）
export { sourceOfSession, nonUserSpeakerLabel, type RawSourceKind } from './raw-source'

interface RawMemoryCounter {
  当前日期: string  // YYYY-MM-DD
  当前序号: number  // 当日已分配的最大序号（下一条对话用 +1）
  更新时间: string  // ISO 8601
}

/** open.json 中单个会话的在写文件记录 */
export interface RawOpenFileRecord {
  路径: string
  /** YYYY-MM-DD（跨日即视为封口） */
  日期: string
}

/** 作用域 raw_memory/open.json 结构：会话 id → 当前在写文件 */
export interface RawOpenFileIndex {
  会话: Record<string, RawOpenFileRecord>
}

export const RAW_OPEN_FILE_NAME = 'open.json'

/**
 * RAW 默认预算（单位：Token，统一计数口径 countTokens）。
 * 与上下文/换档预算共用 config.contextBudgetTokens（默认 256000 Token），由运行时按生效值传入。
 */
export const RAW_TOKEN_BUDGET_DEFAULT = DEFAULT_CONTEXT_BUDGET_TOKENS

/** 有内部会话的会话 RAW 只做保险封口：共享 Token 预算 × 1.5 */
export const RAW_WITH_INTERNAL_BUDGET_RATIO = 1.5

/** 默认会话键（未传 sessionId 的旧调用方/测试） */
const DEFAULT_SESSION_KEY = '__default__'

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 读取作用域 open.json（缺失/损坏回退空表） */
export function readRawOpenIndex(paths: Pick<DataPaths, 'rawMemory'>): RawOpenFileIndex {
  const file = join(paths.rawMemory, RAW_OPEN_FILE_NAME)
  if (!existsSync(file)) return { 会话: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<RawOpenFileIndex>
    const sessions = parsed && typeof parsed.会话 === 'object' && parsed.会话 ? parsed.会话 : {}
    const out: Record<string, RawOpenFileRecord> = {}
    for (const [sid, rec] of Object.entries(sessions)) {
      if (rec && typeof rec.路径 === 'string' && typeof rec.日期 === 'string') {
        out[sid] = { 路径: rec.路径, 日期: rec.日期 }
      }
    }
    return { 会话: out }
  } catch {
    return { 会话: {} }
  }
}

/** 原子写入作用域 open.json */
export function writeRawOpenIndex(paths: Pick<DataPaths, 'rawMemory'>, index: RawOpenFileIndex): void {
  if (!existsSync(paths.rawMemory)) mkdirSync(paths.rawMemory, { recursive: true })
  const file = join(paths.rawMemory, RAW_OPEN_FILE_NAME)
  const tmp = join(paths.rawMemory, `.open.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, JSON.stringify(index, null, 2), 'utf-8')
  renameFileWithRetry(tmp, file)
}

/**
 * 原始对话写入 raw_memory（系统自动写入，AI 不参与）

 * 路径规则：{root}/memory/{uid}/{aiId}/raw_memory/YYYY/MM/DD/{序号}.md
 * 每个 AI × 用户 独立统计序号（计数器在各自作用域的 raw_memory/序号.json）

 * 格式（一个 RAW 含多个对话对，追加式）：
 * # RAW 记忆 #N

 * - 时间戳：xxx ← 每个对话对自己的时间戳

 * ## 用户（名字）
 * 用户原话

 * ## AI（名字）
 * AI 回复

 * ## 引用文件（可选）
 * - path

 * 追加逻辑：按会话从 open.json 找到当前在写文件；同一天且未超限 → 追加；
 * 跨日 / 超限 / 被 seal（换档） → 开新文件（消耗新序号）。
 */
export class RawMemoryWriter {
  /** 当前 Token 上限（构造传入或 setMaxTokens 热更新；默认 256000 Token） */
  private maxTokens: number

  /**
   * @param paths 全局路径集（resolveScopePaths 的基座）
   * @param getScope 每次 write 时解析当前作用域（用户登录态 + AI 编号动态取）
   * @param maxTokens Token 预算（可选，默认 256000）
   */
  constructor(
    private paths: BaseDataPaths,
    private getScope: () => MemoryScope | null,
    maxTokens?: number
  ) {
    this.maxTokens = maxTokens && maxTokens > 0 ? Math.floor(maxTokens) : RAW_TOKEN_BUDGET_DEFAULT
  }

  /** 热更新 Token 上限（config.json 的 contextBudgetTokens / 模型窗口变化时调用） */
  setMaxTokens(n: number): void {
    if (n > 0) this.maxTokens = Math.floor(n)
  }

  /**
   * 封口：移除某作用域下该会话的在写记录，该会话下一轮写新文件（换档时由内部会话层回调）。
   * @param scope 显式作用域；null 时用 getScope()
   * @param sessionId 会话 id
   */
  seal(scope: MemoryScope | null, sessionId: string): void {
    if (!sessionId) return
    const resolved = scope ?? this.getScope()
    if (!resolved) return
    try {
      const paths = resolveScopePaths(this.paths, resolved)
      const index = readRawOpenIndex(paths)
      if (!(sessionId in index.会话)) return
      delete index.会话[sessionId]
      writeRawOpenIndex(paths, index)
    } catch (err) {
      console.error('[raw-memory-writer] 封口失败:', err)
    }
  }

  /**
   * 写入一条对话对（追加到该会话当前 RAW，超限/跨日/已封口自动开新文件）
   * @param userMessage 用户原话
   * @param aiReply AI 回复
   * @param referencedFiles 引用文件路径数组（有就带，没有传空数组）
   * @param timestamp 对话时间（ISO 8601），用于决定归到哪一天
   * @param userLabel 用户实名（如 Player），有则写进 ## 用户 标题
   * @param aiLabel AI 实名（如 月蚀），有则写进 ## AI 标题
   * @param scopeOverride 显式作用域（如 {uid, aiId}；不传用构造 getScope）
   * @param opts 章节标签/标题/来源
   * @param sessionId 会话 id（任务 8：按会话各自累计一个在写文件；缺省共用默认键）
   * @param hasInternalSession 该会话是否有内部会话（有则 RAW 超限只做保险：预算 ×1.5）
   * @returns 写入的文件绝对路径
   */
  write(
    userMessage: string,
    aiReply: string,
    referencedFiles: string[],
    timestamp: string,
    userLabel?: string,
    aiLabel?: string,
    scopeOverride?: MemoryScope,
    opts?: { label?: string; heading?: string; source?: RawSourceKind },
    sessionId?: string,
    hasInternalSession?: boolean
  ): string {
    const scope = scopeOverride ?? this.getScope()
    if (!scope) {
      throw new Error('raw_memory 写入失败：无记忆作用域（未登录用户？），无法确定 memory/U{uid}/AI{aiId} 目标目录')
    }
    const paths = resolveScopePaths(this.paths, scope)

    const date = new Date(timestamp)
    if (isNaN(date.getTime())) {
      throw new Error(`时间戳格式无效：${timestamp}`)
    }

    const yyyy = String(date.getFullYear())
    const mm = String(date.getMonth() + 1).padStart(2, '0')
    const dd = String(date.getDate()).padStart(2, '0')
    const dayKey = `${yyyy}-${mm}-${dd}`

    // 组装本对话对段落（纯文本 Markdown，零 JSON 转义）
    const userHeading = userLabel ? `## 用户（${userLabel}）` : '## 用户'
    const aiHeading = aiLabel ? `## AI（${aiLabel}）` : '## AI'
    const entryLines: string[] = [
      '',
      `- 时间戳：${timestamp}`,
      ...(sourceHeaderLine(opts?.source) ? [sourceHeaderLine(opts?.source) as string] : []),
      '',
      userHeading,
      '',
      userMessage,
      '',
      aiHeading,
      '',
      aiReply
    ]
    if (referencedFiles.length > 0) {
      entryLines.push('', '## 引用文件', '')
      for (const f of referencedFiles) {
        entryLines.push(`- ${f}`)
      }
    }
    const entryText = entryLines.join('\n')
    const sessionKey = typeof sessionId === 'string' && sessionId.trim() ? sessionId : DEFAULT_SESSION_KEY

    // 确定追加目标：该会话在 open.json 里记录的在写文件（今日且未超限）→ 否则开新文件。
    // 章节 RAW（opts.label）：每章一个独立文件，不做追加合并（多章不挤进同一文件）。
    const target = opts?.label
      ? null
      : this.resolveTarget(dayKey, yyyy, mm, dd, countTokens(entryText), paths, sessionKey, !!hasInternalSession)
    if (!target) {
      // 开新文件（写作插件传 opts.label：`{序号}_{章节名}.md` 按章归档；普通对话对保持 `{序号}.md`）。
      const seq = this.allocateSeq(dayKey, paths)
      const dayDir = join(paths.rawMemory, yyyy, mm, dd)
      if (!existsSync(dayDir)) {
        mkdirSync(dayDir, { recursive: true })
      }
      const fileName = opts?.label ? `${seq}_${opts.label}.md` : `${seq}.md`
      const filePath = join(dayDir, fileName)
      const header = opts?.heading ?? `# RAW 记忆 #${seq}\n`
      atomicWriteFile(filePath, header + entryText, 'utf-8')
      // 章节 RAW 一份即封口，不登记在写；普通对话按会话登记 open.json
      if (!opts?.label) this.setOpenFile(paths, sessionKey, filePath, dayKey)
      return filePath
    }

    // 追加到现有 RAW
    appendFileSync(target, entryText, 'utf-8')
    return target
  }

  /** 文件 Token 数：读全文用统一计数口径 countTokens 计算。 */
  private tokenCount(filePath: string): number {
    return countTokens(readFileSync(filePath, 'utf-8'))
  }

  /** 登记/更新某会话当前在写文件（原子写 open.json） */
  private setOpenFile(paths: DataPaths, sessionKey: string, filePath: string, dayKey: string): void {
    try {
      const index = readRawOpenIndex(paths)
      index.会话[sessionKey] = { 路径: filePath, 日期: dayKey }
      writeRawOpenIndex(paths, index)
    } catch (err) {
      console.error('[raw-memory-writer] 写 open.json 失败（本次写入已完成）:', err)
    }
  }

  /** 从 open.json 移除某会话的在写记录（跨日/超限封口） */
  private clearOpenFile(paths: DataPaths, sessionKey: string): void {
    try {
      const index = readRawOpenIndex(paths)
      if (!(sessionKey in index.会话)) return
      delete index.会话[sessionKey]
      writeRawOpenIndex(paths, index)
    } catch (err) {
      console.error('[raw-memory-writer] 清理 open.json 失败:', err)
    }
  }

  /** 查找该会话的追加目标：open.json 中记的当日文件且「现有 Token + 新对话对 ≤ 阈值」。
   *  跨日 / 超限 / 文件已不存在 → 清掉记录并返回 null（开新文件）；不再按当日最大序号兜底。 */
  private resolveTarget(
    dayKey: string,
    yyyy: string,
    mm: string,
    dd: string,
    entryTokens: number,
    paths: DataPaths,
    sessionKey: string,
    hasInternalSession: boolean
  ): string | null {
    const index = readRawOpenIndex(paths)
    const rec = index.会话[sessionKey]
    if (!rec) return null
    if (rec.日期 !== dayKey) {
      this.clearOpenFile(paths, sessionKey)
      return null
    }
    if (!existsSync(rec.路径)) {
      this.clearOpenFile(paths, sessionKey)
      return null
    }
    const threshold = hasInternalSession
      ? Math.floor(this.maxTokens * RAW_WITH_INTERNAL_BUDGET_RATIO)
      : this.maxTokens
    try {
      if (this.tokenCount(rec.路径) + entryTokens <= threshold) {
        // 防御：路径必须仍在当日目录下（与日期记录一致）
        const dayDir = normalizePath(join(paths.rawMemory, yyyy, mm, dd))
        if (normalizePath(rec.路径).startsWith(dayDir + '/')) return rec.路径
      }
    } catch (err) {
      console.error(`[raw-memory-writer] 校验 open 文件失败（开新文件）: ${rec.路径}`, err)
    }
    this.clearOpenFile(paths, sessionKey)
    return null
  }

  /**
   * 分配当日序号（每日重置）
   * 读 raw_memory/序号.json，判断日期是否变化：
   * - 同一天：序号 +1
   * - 新一天：序号重置为 1
   */
  private allocateSeq(dayKey: string, paths: DataPaths): number {
    const counterPath = paths.rawMemoryCounter
    let counter: RawMemoryCounter

    if (existsSync(counterPath)) {
      try {
        counter = JSON.parse(readFileSync(counterPath, 'utf-8'))
      } catch {
        counter = { 当前日期: dayKey, 当前序号: 0, 更新时间: nowIso() }
      }
    } else {
      counter = { 当前日期: dayKey, 当前序号: 0, 更新时间: nowIso() }
    }

    const seq = counter.当前日期 === dayKey ? counter.当前序号 + 1 : 1
    const newCounter: RawMemoryCounter = {
      当前日期: dayKey,
      当前序号: seq,
      更新时间: nowIso()
    }

    const counterDir = paths.rawMemory
    if (!existsSync(counterDir)) {
      mkdirSync(counterDir, { recursive: true })
    }
    atomicWriteFile(counterPath, JSON.stringify(newCounter, null, 2), 'utf-8')

    return seq
  }
}