/**
 * 内部会话读盘字段归一化 + inheritedSummary 旧数据回填（任务 4）。
 * 从 internal-session-store.ts 拆出，避免 800 行台账红线被突破。
 */
import type { InternalSession, InternalSessionPage } from '@shared/types'

/** 分页切片（从最新向更早翻页；offset=已从末尾向前加载条数，limit 1..200 默认 50）。 */
export function buildInternalSessionPage(
  s: InternalSession,
  opts: { offset?: number; limit?: number } = {}
): InternalSessionPage {
  const total = s.messages.length
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 50
  const limit = Math.min(Math.max(rawLimit, 1), 200)
  const rawOffset = typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? Math.floor(opts.offset) : 0
  const offset = Math.min(Math.max(rawOffset, 0), total)
  const end = Math.max(0, total - offset)
  const start = Math.max(0, end - limit)
  const messages = s.messages.slice(start, end)
  return {
    id: s.id,
    ownerSessionId: s.ownerSessionId,
    title: s.title,
    summary: s.summary,
    totalChars: s.totalChars,
    totalMessages: total,
    updatedAt: s.updatedAt,
    messages,
    nextOffset: offset + messages.length,
    hasMore: start > 0,
  }
}

/** 防御存量字段缺失/损坏（非数组消息、非字符串摘要等）：scanAndIndex 与 get 同口径。 */
export function normalizeInternalSessionFields(s: InternalSession): void {
  s.messages = Array.isArray(s.messages) ? s.messages.filter((m) => m && typeof m === 'object') : []
  s.cacheLocations = Array.isArray(s.cacheLocations) ? s.cacheLocations.filter((c) => typeof c === 'string') : []
  if (typeof s.summary !== 'string') s.summary = ''
  if (typeof s.title !== 'string') s.title = s.id
  if (typeof s.totalChars !== 'number' || !Number.isFinite(s.totalChars)) s.totalChars = 0
}

export interface InheritedSummaryBackfillArgs {
  session: InternalSession
  ownerSessionId: string
  absPath: string
  inFlight: Set<string>
  getSession: (ownerSessionId: string, internalId: string) => InternalSession | null
  writeSync: (path: string, data: string) => void
}

/**
 * 旧数据没有 inheritedSummary 时回填一次并落盘（幂等，不改 updatedAt）：
 * 有 sourceId 取父档 summary，否则取自身 summary。sourceId 成环/重复进入时只回退自身 summary。
 */
export function backfillInheritedSummary(args: InheritedSummaryBackfillArgs): void {
  const { session: s, ownerSessionId, absPath, inFlight, getSession, writeSync } = args
  const key = `${ownerSessionId}/${s.id}`
  if (inFlight.has(key)) {
    s.inheritedSummary = s.summary
    return
  }
  inFlight.add(key)
  try {
    if (s.sourceId) {
      const parent = getSession(ownerSessionId, s.sourceId)
      s.inheritedSummary = typeof parent?.summary === 'string' ? parent.summary : s.summary
    } else {
      s.inheritedSummary = s.summary
    }
    try {
      writeSync(absPath, JSON.stringify(s))
    } catch (err) {
      console.error(`Failed to persist inheritedSummary backfill for ${s.id}:`, err)
    }
  } finally {
    inFlight.delete(key)
  }
}