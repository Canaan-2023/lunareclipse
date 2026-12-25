/**
 * 内部会话摘要单源：常态增量与超限续档共用 dsh-claude-preset 的九段结构、
 * JSON/XML 解析、analysis 剥离与九段完整性校验。失败返回 null，调用方保留旧摘要。
 */
import type { InternalSession, SessionSummaryConfig } from '@shared/types'
import {
  extractSummaryText,
  formatSessionTime,
  parseLooseJson,
  stripAnalysisBlocks,
  type LightChat
} from './session-utils'
import { isInjectedMessage } from '@shared/utils/message-source'
import {
  COMPACTION_INCREMENTAL_SYSTEM_PROMPT,
  COMPACTION_SUMMARY_SYSTEM_PROMPT
} from '../prompts/compaction'

export interface SummaryUpdateInput {
  oldSummary: string
  userContent: string
  assistantContent: string
  toolSummaries: string[]
  createdAt: number
}

export interface InheritanceInput {
  internal: InternalSession
}

export interface InheritancePlan {
  summary: string
  title?: string
  cacheLocations?: string[]
}

export const SESSION_SUMMARY_MAX_CHARS = 20000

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

/** 只接受完整九段，避免模型退化成一句话后覆盖掉仍可用的旧摘要。 */
export function normalizeNineSectionSummary(value: string): string | null {
  let text = stripAnalysisBlocks(value)
  if (/<summary\b[^>]*>/i.test(text)) text = extractSummaryText(text) ?? ''
  if (!text) return null
  const complete = SECTION_NAMES.every((name, index) => {
    const pattern = new RegExp(`(?:^|\\n)\\s*${index + 1}[.、]\\s*[^\\n]*${name}`)
    return pattern.test(text)
  })
  return complete ? text.slice(0, SESSION_SUMMARY_MAX_CHARS) : null
}

interface ParsedSummary {
  summary: string
  title?: string
  cacheLocations?: string[]
}

function parseSummaryOutput(raw: string): ParsedSummary | null {
  const parsed = parseLooseJson<{
    summary?: unknown
    title?: unknown
    cacheLocations?: unknown
  }>(raw)
  if (!parsed) {
    if (!/<summary\b[^>]*>/i.test(raw)) return null
    const summary = normalizeNineSectionSummary(raw)
    return summary ? { summary } : null
  }
  if (typeof parsed.summary !== 'string') return null
  const summary = normalizeNineSectionSummary(parsed.summary)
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

/** 常态增量：旧九段摘要 + 本轮完整消息 → 新九段摘要。cfg 保留旧配置签名，不再截成短摘要。 */
export async function generateSummaryUpdate(
  chat: LightChat,
  input: SummaryUpdateInput,
  _cfg: SessionSummaryConfig,
  model?: string
): Promise<string | null> {
  const userContent = `【会话创建时间】${formatSessionTime(input.createdAt)}
【旧摘要】${input.oldSummary?.trim() || '（无）'}
【本轮用户输入】${input.userContent || ''}
${input.toolSummaries?.length ? `【本轮工具调用】${input.toolSummaries.join(' | ')}\n` : ''}【AI 主回复】${input.assistantContent || ''}

输出 JSON：`
  try {
    const raw = await chat([
      { role: 'system', content: COMPACTION_INCREMENTAL_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ], model)
    return parseSummaryOutput(raw)?.summary ?? null
  } catch {
    return null
  }
}

/** 超限续档：读取原会话全部非注入消息，产出新平铺续档的九段摘要；不删改原消息。 */
export async function generateInheritanceSummary(
  chat: LightChat,
  input: InheritanceInput,
  model?: string
): Promise<InheritancePlan | null> {
  const { internal } = input
  const sourceMessages = internal.messages.filter((m) => !isInjectedMessage({ content: m.content }))
  const messageList = sourceMessages
    .map((m, i) => {
      const head = `【id:${m.id}】【${i + 1}/${sourceMessages.length}】【${m.role}】${m.content}`
      return m.toolSummaries?.length ? `${head}\n【工具调用摘要】${m.toolSummaries.join(' | ')}` : head
    })
    .join('\n')
  const userContent = `【会话创建时间】${formatSessionTime(internal.createdAt)}
【会话名】${internal.title || '（无）'}
【旧摘要】${internal.summary || '（无）'}
【记忆缓存位置】${internal.cacheLocations?.length ? internal.cacheLocations.join('\n') : '（无）'}

【消息全文（阅读后提炼，不要原样抄写；工具调用以一句话摘要附在消息后，原文可能已被蒸馏或省略，被省略的内容不要臆测）】：
${messageList}

输出 JSON：`
  try {
    const raw = await chat([
      { role: 'system', content: COMPACTION_SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: userContent }
    ], model)
    return parseSummaryOutput(raw)
  } catch {
    return null
  }
}
