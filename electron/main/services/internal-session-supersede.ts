/**
 * 内部会话按 owner 的批量消息清理（从 internal-session-store.ts 拆出，控制文件 <800 行）。
 * - removeMessagesByOwner：按消息 id 从全部内部会话剔除（用户删除消息，任务 2 前既有）；
 * - supersedeFromOwner：编辑重发/重新生成时从最早命中位置截断并删除后代续档（任务 2）。
 */
import type { InternalSession } from '@shared/types'
import { writeSessionIndex } from './session-index'

export interface InternalSessionPruneStore {
  list: (ownerSessionId: string) => Array<{ id: string }>
  get: (ownerSessionId: string, internalId: string) => InternalSession | null
  update: (ownerSessionId: string, internalId: string, patch: { messages?: InternalSession['messages']; summary?: string }) => Promise<void>
  delete: (ownerSessionId: string, internalId: string) => Promise<void>
  getActive: (ownerSessionId: string) => string | null
  setActive: (ownerSessionId: string, internalId: string, source?: 'auto' | 'explicit') => boolean
}

/** 按消息 id 从某用户会话名下全部内部会话中剔除消息（用户撤回/删除消息时同步）。 */
export async function removeMessagesByOwnerInStore(
  store: InternalSessionPruneStore,
  ownerSessionId: string,
  messageIds: readonly string[]
): Promise<number> {
  if (messageIds.length === 0) return 0
  const idSet = new Set(messageIds)
  const summaries = store.list(ownerSessionId)
  let removed = 0
  for (const s of summaries) {
    const full = store.get(ownerSessionId, s.id)
    if (!full) continue
    const before = full.messages.length
    if (before === 0) continue
    const kept = full.messages.filter((m) => !idSet.has(m.id))
    if (kept.length === before) continue
    removed += before - kept.length
    await store.update(ownerSessionId, s.id, { messages: kept })
  }
  return removed
}

/**
 * 任务 6：REWIND 回退（AI 上下文层落点）——与 supersedeFromOwner 共用「沿 sourceId 链删后代 +
 * 指针指回目标档案」逻辑：
 * - 含目标消息的档案：截断到目标（含），清空会失真的 summary，但保留 inheritedSummary（继承历史不丢）；
 * - 目标档案的后代续档（刚换档产生的空续档等，摘要里含被删内容）整档删除，指针指回目标档案；
 * - 其他含被撤未来消息的档案：整档删除；
 * - 无关档案原样保留。
 */
export async function truncateAndRewindInStore(
  store: InternalSessionPruneStore,
  ownerSessionId: string,
  targetMessageId: string,
  futureMessageIds: readonly string[]
): Promise<{ truncated: number; deletedSessions: number }> {
  const futureSet = new Set(futureMessageIds)
  const summaries = store.list(ownerSessionId)
  const fulls = summaries
    .map((s) => store.get(ownerSessionId, s.id))
    .filter((s): s is InternalSession => !!s)
  let target: InternalSession | null = null
  let targetIdx = -1
  for (const f of fulls) {
    const idx = f.messages.findIndex((m) => m.id === targetMessageId)
    if (idx >= 0) {
      target = f
      targetIdx = idx
      break
    }
  }
  let truncated = 0
  let deletedSessions = 0
  const toDelete = new Set<string>()
  if (target) {
    const removed = target.messages.length - (targetIdx + 1)
    if (removed > 0) {
      // 保留 inheritedSummary（update 只动 messages/summary）；summary 描述被截断掉的历史 → 清空
      await store.update(ownerSessionId, target.id, {
        messages: target.messages.slice(0, targetIdx + 1),
        summary: ''
      })
      truncated += removed
    }
    let grew = true
    while (grew) {
      grew = false
      for (const f of fulls) {
        if (f.id === target.id || toDelete.has(f.id)) continue
        if (f.sourceId && (f.sourceId === target.id || toDelete.has(f.sourceId))) {
          toDelete.add(f.id)
          grew = true
        }
      }
    }
  }
  for (const f of fulls) {
    if (target && f.id === target.id) continue
    if (futureSet.size > 0 && f.messages.some((m) => futureSet.has(m.id))) {
      toDelete.add(f.id)
    }
  }
  for (const id of toDelete) {
    await store.delete(ownerSessionId, id)
    deletedSessions += 1
  }
  if (target && store.getActive(ownerSessionId) !== target.id) {
    store.setActive(ownerSessionId, target.id, 'auto')
  }
  return { truncated, deletedSessions }
}

/**
 * 任务 2：编辑重发 / 重新生成时同步内部会话。
 * 从最早命中 supersededIds 的档案开始：删掉该档案中最早命中位置到档末的全部消息（含附注），
 * 删除该档案之后派生出的全部续档（沿 sourceId 链），把承接指针指回被命中的那一档，刷新索引库。
 * 注意：被删 id 不进 rewindDeletedIds 黑名单（这一轮马上会用同一 id 写回新内容）。
 */
export async function supersedeFromOwnerInStore(
  store: InternalSessionPruneStore,
  ownerSessionId: string,
  supersededIds: readonly string[]
): Promise<{ hitSessionId: string | null; removedMessages: number; deletedSessions: number }> {
  const idSet = new Set(supersededIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  if (idSet.size === 0) return { hitSessionId: null, removedMessages: 0, deletedSessions: 0 }

  const summaries = store.list(ownerSessionId)
  const fulls = summaries
    .map((s) => store.get(ownerSessionId, s.id))
    .filter((s): s is InternalSession => !!s)
  const depthOf = (s: InternalSession): number => {
    let d = 0
    let cur = s
    const seen = new Set<string>()
    while (cur.sourceId && !seen.has(cur.id)) {
      seen.add(cur.id)
      const parent = fulls.find((f) => f.id === cur.sourceId)
      if (!parent) break
      d += 1
      cur = parent
    }
    return d
  }
  const hits = fulls
    .map((full) => ({ full, idx: full.messages.findIndex((m) => idSet.has(m.id)) }))
    .filter((h) => h.idx >= 0)
    .sort((a, b) => (depthOf(a.full) - depthOf(b.full)) || (a.full.createdAt - b.full.createdAt) || (a.idx - b.idx))
  if (hits.length === 0) return { hitSessionId: null, removedMessages: 0, deletedSessions: 0 }

  const target = hits[0].full
  const cutIdx = hits[0].idx
  const removedMessages = target.messages.length - cutIdx
  if (removedMessages > 0) {
    // summary 描述的是含被删内容的整档历史 → 一起清空，避免摘要把删掉的内容又带回来；
    // inheritedSummary（本档之前的历史）不受影响，保留。
    await store.update(ownerSessionId, target.id, {
      messages: target.messages.slice(0, cutIdx),
      summary: ''
    })
  }

  // 沿 sourceId 链找 target 的全部后续续档（后代），整档删除
  const descendantIds = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const f of fulls) {
      if (f.id === target.id || descendantIds.has(f.id)) continue
      if (f.sourceId && (f.sourceId === target.id || descendantIds.has(f.sourceId))) {
        descendantIds.add(f.id)
        grew = true
      }
    }
  }
  let deletedSessions = 0
  for (const id of descendantIds) {
    await store.delete(ownerSessionId, id)
    deletedSessions += 1
  }
  if (store.getActive(ownerSessionId) !== target.id) {
    store.setActive(ownerSessionId, target.id, 'auto')
  }
  writeSessionIndex(store as never, ownerSessionId)
  return { hitSessionId: target.id, removedMessages, deletedSessions }
}