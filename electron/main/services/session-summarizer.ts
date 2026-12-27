/**
 * 内部会话摘要单源（任务 4/5 起只在换档时生成）：
 * 换档时产出 dsh-claude-preset 的九段结构继承摘要——统一 Token 口径的长度上限
 * （min(有效上下文预算×30%, 8000 Token)）、按 Token 校验超长并优先压缩第 6 段（约束/禁令保留原话、
 * 较早消息合并，不切尾部）、JSON/XML 解析、analysis 剥离与九段完整性校验。
 * 失败返回 null（调用方重试一次，仍失败退回机械摘要）；单次调用带独立超时与 max_tokens，
 * finishReason === 'length' 视为失败（截断的摘要不能当正常继承摘要用）。
 */
import type { InternalMessage, InternalSession } from '@shared/types'
import {
  extractSummaryText,
  formatSessionTime,
  parseLooseJson,
  stripAnalysisBlocks
} from './session-utils'
import { isInjectedMessage } from '@shared/utils/message-source'
import { countTokens } from '@shared/utils/token-estimate'
import { COMPACTION_SUMMARY_SYSTEM_PROMPT } from '../prompts/compaction'

/** 摘要正文 Token 上限的硬顶（min(有效预算×30%, 8000)） */
export const SUMMARY_MAX_TOKENS_CAP = 8000
/** 摘要正文占有效上下文预算的比例 */
export const SUMMARY_BUDGET_RATIO = 0.3
/** 换档摘要单次调用超时（毫秒；任务 5 要求 ≥180 秒） */
export const SUMMARY_TIMEOUT_MS = 180000

/** 按有效 Token 预算推导摘要正文上限：min(预算×30%, 8000)，下限 128 防极端小预算出 0。 */
export function computeSummaryMaxTokens(effectiveContextBudgetTokens: number): number {
  const budget =
    Number.isFinite(effectiveContextBudgetTokens) && effectiveContextBudgetTokens > 0
      ? effectiveContextBudgetTokens
      : 256000
  return Math.max(128, Math.min(Math.floor(budget * SUMMARY_BUDGET_RATIO), SUMMARY_MAX_TOKENS_CAP))
}

/** 换档摘要 LLM 返回形态：content 可能为 null；finishReason === 'length' 表示输出被截断。 */
export interface SummaryChatResult {
  content: string | null
  finishReason?: string
}

/** 换档摘要/路由共用轻量 LLM 通道（带本次调用的 max_tokens/timeoutMs 覆盖）。 */
export type SummaryChat = (
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
  model?: string,
  opts?: { maxTokens?: number; timeoutMs?: number }
) => Promise<SummaryChatResult | string | null>

export interface InheritanceInput {
  internal: InternalSession
  /** 摘要输入用的消息（默认 internal.messages；调用方把上一档 coveredUpTo 之后的尾巴前置拼入） */
  sourceMessages?: InternalMessage[]
  /** summary 正文 Token 上限（缺省按默认 256000 预算推导 = 8000） */
  maxSummaryTokens?: number
  /** 单次调用超时毫秒（默认 180000） */
  timeoutMs?: number
  /** 单次调用 max_tokens（默认 maxSummaryTokens + 4096，给正文留足空间） */
  maxTokens?: number
  /** 原档绝对路径（供机械摘要兜底与提示词回翻定位） */
  archivePath?: string
  /** 撤回/删除后重算受影响摘要时置 true：不把旧继承摘要作为输入（避免把已删内容又带回来） */
  omitOldSummary?: boolean
}

export interface InheritancePlan {
  summary: string
  title?: string
  cacheLocations?: string[]
}

const SECTION_NAMES = [
  '用户的主要请求与意图',
  '关键技术概念',
  '文件与代码段',
  '错误与修复',
  '问题解决',
  '全部用户消息',
  '待办任务',
  '已完成工作',
  '续接上下文'
]

const CONSTRAINT_RE =
  /必须|禁止|严禁|不得|不要|不能|务必|一定要|不可|只能|不许|别忘|不要忘|never|must|do not|don't|forbid|prohibit|required/i

/**
 * 摘要超长兜底：优先压缩第 6 段（全部用户消息）——
 * 约束/禁令类条目保留原话，较早的普通消息合并成一行；第 7~9 段与尾部不切。
 * 若第 6 段已压无可压（或缺失），原样返回（宁可略超也不丢失尾部信息）。
 */
export function compressSectionSixForTokenLimit(summary: string, maxSummaryTokens: number): string {
  if (countTokens(summary) <= maxSummaryTokens) return summary
  const startMatch = /(?:^|\n)\s*6[.、]/.exec(summary)
  if (!startMatch) return summary
  const blockStart = startMatch.index + (startMatch[0].startsWith('\n') ? 1 : 0)
  const afterStart = summary.slice(blockStart)
  const nextMatch = /\n\s*7[.、]/.exec(afterStart)
  if (!nextMatch) return summary
  const blockEnd = blockStart + nextMatch.index
  const block = summary.slice(blockStart, blockEnd)

  const lines = block.split('\n')
  const heading = lines[0]
  const rawItems: string[] = []
  // 标题行冒号后的内容也算第一条消息
  const colonIdx = heading.search(/[：:]/)
  if (colonIdx >= 0) {
    const inline = heading.slice(colonIdx + 1).trim()
    if (inline && inline !== '无') rawItems.push(inline)
  }
  for (const line of lines.slice(1)) {
    const t = line.trim()
    if (!t) continue
    rawItems.push(t.replace(/^[-*•]\s*/, '').replace(/^\(\d+\)\s*/, ''))
  }
  if (rawItems.length === 0) return summary

  const constraints = rawItems.filter((item) => CONSTRAINT_RE.test(item))
  const others = rawItems.filter((item) => !CONSTRAINT_RE.test(item))
  const headingPrefix = colonIdx >= 0 ? heading.slice(0, colonIdx + 1) : `${heading}：`
  const mergeOthers = (perItemLimit: number): string[] => {
    if (others.length === 0) return []
    const kept = others.map((s) => {
      const squeezed = s.replace(/\s+/g, ' ').trim()
      return squeezed.length > perItemLimit ? `${squeezed.slice(0, perItemLimit)}…` : squeezed
    })
    return [`- （较早的 ${others.length} 条普通消息合并概括）${kept.join('；')}`]
  }

  let perItemLimit = 32
  let candidate = ''
  for (let attempt = 0; attempt < 6; attempt++) {
    const rebuilt = [headingPrefix, ...constraints.map((c) => `- ${c}`), ...mergeOthers(perItemLimit)].join('\n')
    candidate = summary.slice(0, blockStart) + rebuilt + summary.slice(blockEnd)
    if (countTokens(candidate) <= maxSummaryTokens) return candidate
    perItemLimit = Math.max(4, Math.floor(perItemLimit / 2))
  }
  return candidate
}

/** 只接受完整九段（缺段视为无效，避免模型退化成一句话）；超长按 Token 上限优先压第 6 段。 */
export function normalizeNineSectionSummary(value: string, maxSummaryTokens?: number): string | null {
  let text = stripAnalysisBlocks(value)
  if (/<summary\b[^>]*>/i.test(text)) text = extractSummaryText(text) ?? ''
  if (!text) return null
  const complete = SECTION_NAMES.every((name, index) => {
    const pattern = new RegExp(`(?:^|\\n)\\s*${index + 1}[.、]\\s*[^\\n]*${name}`)
    return pattern.test(text)
  })
  if (!complete) return null
  if (typeof maxSummaryTokens === 'number' && maxSummaryTokens > 0) {
    return compressSectionSixForTokenLimit(text, maxSummaryTokens)
  }
  return text
}

interface ParsedSummary {
  summary: string
  title?: string
  cacheLocations?: string[]
}

function parseSummaryOutput(raw: string, maxSummaryTokens?: number): ParsedSummary | null {
  const parsed = parseLooseJson<{
    summary?: unknown
    title?: unknown
    cacheLocations?: unknown
  }>(raw)
  if (!parsed) {
    if (!/<summary\b[^>]*>/i.test(raw)) return null
    const summary = normalizeNineSectionSummary(raw, maxSummaryTokens)
    return summary ? { summary } : null
  }
  if (typeof parsed.summary !== 'string') return null
  const summary = normalizeNineSectionSummary(parsed.summary, maxSummaryTokens)
  if (!summary) return null
  if (parsed.title !== undefined && typeof parsed.title !== 'string') return null
  if (parsed.cacheLocations !== undefined && !Array.isArray(parsed.cacheLocations)) return null
  const result: ParsedSummary = { summary }
  if (typeof parsed.title === 'string' && parsed.title.trim()) result.title = parsed.title.trim().slice(0, 30)
  if (Array.isArray(parsed.cacheLocations)) {
    const locations = parsed.cacheLocations.filter((c): c is string => typeof c === 'string' && c.length > 0)
    if (locations.length > 0) result.cacheLocations = locations
  }
  return result
}

/**
 * 换档继承摘要：读取原档案全部非注入消息（调用方可把上一档未入摘要的尾巴前置拼进 sourceMessages），
 * 产出九段摘要；不删改原消息。
 * 单次调用带独立超时与 max_tokens；finishReason === 'length'、异常、非法输出一律返回 null。
 */
export async function generateInheritanceSummary(
  chat: SummaryChat,
  input: InheritanceInput,
  model?: string
): Promise<InheritancePlan | null> {
  const { internal } = input
  const maxSummaryTokens = input.maxSummaryTokens ?? computeSummaryMaxTokens(256000)
  const maxTokens = input.maxTokens ?? Math.max(2048, maxSummaryTokens + 4096)
  const timeoutMs = input.timeoutMs ?? SUMMARY_TIMEOUT_MS
  const sourceMessages = (input.sourceMessages ?? internal.messages).filter(
    (m) => !isInjectedMessage({ content: m.content })
  )
  const messageList = sourceMessages
    .map((m, i) => {
      const head = `【id:${m.id}】【${i + 1}/${sourceMessages.length}】【${m.role}】${m.content}`
      return m.toolSummaries?.length ? `${head}\n【工具调用摘要】${m.toolSummaries.join(' | ')}` : head
    })
    .join('\n')
  const inherited = input.omitOldSummary ? '' : internal.inheritedSummary ?? internal.summary ?? ''
  const pathLine = input.archivePath ? `\n【原档路径】${input.archivePath}` : ''
  const userContent = `【会话创建时间】${formatSessionTime(internal.createdAt)}
【会话名】${internal.title || '（无）'}
【原档 id】${internal.id}${pathLine}
【旧摘要】${inherited.trim() || '（无）'}
【摘要长度要求】summary 正文按 Token 计不超过约 ${maxSummaryTokens} Token（保守估算：中文约 1 字≈1 Token，英文约 4 字符≈1 Token）。超长时优先压缩第 6 段：约束/禁令保留原话，较早的普通消息合并概括；必须完整保留 1~9 段（尤其 7~9 段），不要用截断尾部的方式凑长度。
【记忆缓存位置】${internal.cacheLocations?.length ? internal.cacheLocations.join('\n') : '（无）'}

【消息全文（阅读后提炼，不要原样抄写；工具调用以一句话摘要附在消息后，原文可能已被蒸馏或省略，被省略的内容不要臆测）】：
${messageList}

输出 JSON：`
  try {
    const raw = await chat(
      [
        { role: 'system', content: COMPACTION_SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: userContent }
      ],
      model,
      { maxTokens, timeoutMs }
    )
    if (typeof raw === 'string') {
      return parseSummaryOutput(raw, maxSummaryTokens)
    }
    if (!raw || typeof raw !== 'object') return null
    if (raw.finishReason === 'length') {
      console.warn('[session-summarizer] 换档摘要输出被长度截断（finishReason=length），按失败处理')
      return null
    }
    if (typeof raw.content !== 'string') return null
    return parseSummaryOutput(raw.content, maxSummaryTokens)
  } catch (err) {
    console.warn('[session-summarizer] 换档摘要生成失败:', err)
    return null
  }
}

/**
 * 机械摘要兜底（任务 5）：LLM 重试后仍失败的换档也要能完成，不阻塞会话。
 * 内容 = 各条用户消息的开头 + 原档路径；仍保持九段结构，方便后续换档继续合并摘要。
 */
export function buildMechanicalInheritanceSummary(
  internal: InternalSession,
  opts: { sourceMessages?: InternalMessage[]; archivePath?: string } = {}
): InheritancePlan {
  const source = (opts.sourceMessages ?? internal.messages).filter(
    (m) => !isInjectedMessage({ content: m.content })
  )
  const userMsgs = source.filter((m) => m.role === 'user')
  const heads = userMsgs
    .map((m) => m.content.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0)
    .map((s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s))
  const list = heads.length > 0 ? `\n${heads.map((h, i) => `- (${i + 1}) ${h}`).join('\n')}` : '无'
  const archivePath = opts.archivePath || internal.filePath
  const summary = [
    `1. 用户的主要请求与意图：${heads[0] ?? '（无）'}（换档摘要生成失败，以下为机械摘要；完整原文见原档）`,
    '2. 关键技术概念：无',
    `3. 文件与代码段：原档路径 ${archivePath}`,
    '4. 错误与修复：换档摘要 LLM 重试后仍失败，已按机械摘要完成换档',
    '5. 问题解决：无',
    `6. 全部用户消息：${list}`,
    '7. 待办任务：无（机械摘要未提炼，详见原档）',
    '8. 已完成工作：无（机械摘要未提炼，详见原档）',
    `9. 续接上下文：本档继承自原档 id=${internal.id}（${archivePath}）；需要细节时按路径回翻原文，并继续记录新的进展。`
  ].join('\n')
  return { summary }
}