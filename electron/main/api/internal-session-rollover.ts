/**
 * 内部会话换档/摘要重算控制器（任务 5/6 从 internal-session.ts 拆出，守住 800 行红线）。
 *
 * 职责：
 * - 后台单飞换档：正文 Token 超预算时启动；LLM 单独超时（≥180s）/max_tokens；失败重试一次后机械摘要兜底；
 *   续档记录 coveredUpTo；切档后调用 sealRawMemory 封口该会话的 RAW（任务 8 接口）。
 * - 上一档原文尾巴：续档上下文 = inheritedSummary + 父档 coveredUpTo 之后全部消息 + 之前最近约 3 轮
 *   （后者 ≤ 预算 20%；引用不复制，不计入换档触发；极端超总预算一半时由注入侧从最旧处裁剪并明说）。
 * - 任务 6：撤回/删除/回退前的队列落定与换档作废、受影响继承摘要的链式重算与兜底。
 */
import type { ChatMessage, InternalMessage, InternalSession } from '@shared/types'
import type { LLMClient } from './llm'
import type { InternalSessionStore } from '../services/internal-session-store'
import { writeSessionIndex } from '../services/session-index'
import { isInjectedMessage } from '@shared/utils/message-source'
import { countMessagesTokens } from '@shared/utils/token-estimate'
import {
  generateInheritanceSummary,
  buildMechanicalInheritanceSummary,
  computeSummaryMaxTokens,
  SUMMARY_TIMEOUT_MS,
  type InheritancePlan,
  type SummaryChat
} from '../services/session-summarizer'
import { collectSummaryChainEdges, runSummaryRegenChain } from '../services/session-summary-regen'

export interface RolloverControllerDeps {
  store: InternalSessionStore
  getSummaryLlmClient: () => LLMClient
  getContextBudgetTokens: () => number
  /** 立即派发并等待某用户会话名下维护队列落定（由 internal-session layer 提供） */
  flushPendingJobs: (sid: string) => Promise<void>
  /** 任务 5/8：切到续档后封口该会话的 RAW 文件 */
  sealRawMemory?: (sessionId: string) => void
}

export interface RolloverController {
  startRollover: (sid: string, parentId: string) => void
  waitForRollover: (sid: string) => Promise<void>
  cancelRollover: (sid: string) => void
  isRolloverInProgress: (sid: string) => boolean
  /** 任务 6：该档案是否正在重算受影响继承摘要（是则 buildSessionContext 用父档兜底） */
  getSummaryRegenFallback: (internal: InternalSession) => string | null
  /** 上一档原文尾巴（引用，不复制；续档上下文用） */
  collectParentTail: (internal: InternalSession, budget: number) => { header: string; messages: ChatMessage[] } | null
  handleRemoveInternalMessages: (sid: string, messageIds: string[]) => Promise<number>
  /** 编辑重发/重新生成：作废在飞换档 → 从最早命中处截断并删后代续档（不会写回被删内容） */
  handleSupersedeMessages: (sid: string, messageIds: string[]) => Promise<void>
  handleRewindInternalSession: (
    sid: string,
    targetMessageId: string,
    futureMessageIds: string[]
  ) => Promise<{ truncated: number; deletedSessions: number }>
}

export function createRolloverController(deps: RolloverControllerDeps): RolloverController {
  const { store, getSummaryLlmClient, getContextBudgetTokens, flushPendingJobs, sealRawMemory } = deps

  interface RolloverTask {
    parentId: string
    cancelled: boolean
    promise: Promise<void>
  }
  const rolloverTasks = new Map<string, RolloverTask>()
  // 档案写入串行化：换档收尾与截断/删除不许交错，否则「先删后写」会把删掉的内容写回来
  const sessionLocks = new Map<string, Promise<void>>()
  const withSessionLock = async <T>(sid: string, fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLocks.get(sid) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    sessionLocks.set(sid, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (sessionLocks.get(sid) === tail) sessionLocks.delete(sid)
    }
  }
  // 任务 6：受影响继承摘要重算状态——pending 集合用于 buildSessionContext 的兜底注入；
  // chains 用于把同一会话的重算串行化，并让换档摘要生成前先等重算完成（避免把脏摘要带进新档）。
  const summaryRegenPending = new Map<string, Set<string>>()
  const summaryRegenChains = new Map<string, Promise<void>>()

  const waitForSummaryRegen = async (sid: string): Promise<void> => {
    for (;;) {
      const task = summaryRegenChains.get(sid)
      if (!task) return
      try {
        await task
      } catch {
        // 重算失败已记录日志；等待结束后由调用方继续
      }
    }
  }

  const makeSummaryChat = (): SummaryChat => async (msgs, model, opts) => {
    const result = await getSummaryLlmClient().chatWithTools(msgs as never, [], model, {
      temperature: 0.2,
      ...(opts?.maxTokens ? { maxTokens: opts.maxTokens } : {}),
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {})
    })
    return { content: result.content, finishReason: result.finishReason }
  }

  // 换档摘要的原料：本档消息 + （若本档本身也是续档）上一档 coveredUpTo 之后未纳入继承摘要的原文
  const collectRolloverSourceMessages = (internal: InternalSession): InternalMessage[] => {
    if (!internal.sourceId) return internal.messages
    const prev = store.get(internal.ownerSessionId, internal.sourceId)
    if (!prev) return internal.messages
    let startIdx = prev.messages.length
    if (internal.coveredUpTo) {
      const idx = prev.messages.findIndex((m) => m.id === internal.coveredUpTo)
      if (idx >= 0) startIdx = idx + 1
    }
    const after = prev.messages
      .slice(startIdx)
      .filter((m) => !isInjectedMessage({ content: m.content }))
    const prefixed: InternalMessage[] = after.map((m) => ({
      ...m,
      id: `prev_${m.id}`,
      content: `【上一档 ${prev.id} 未纳入继承摘要的原文】${m.content}`
    }))
    return [...prefixed, ...internal.messages]
  }

  const collectParentTail = (
    internal: InternalSession,
    budget: number
  ): { header: string; messages: ChatMessage[] } | null => {
    if (!internal.sourceId) return null
    const parent = store.get(internal.ownerSessionId, internal.sourceId)
    if (!parent) return null
    const all = parent.messages
    let boundaryIdx = -1
    if (internal.coveredUpTo) {
      boundaryIdx = all.findIndex((m) => m.id === internal.coveredUpTo)
    }
    // 覆盖点消息已被撤回/删除（或旧续档没有 coveredUpTo）时无法定位边界：
    // 退化为「覆盖点之前最近约 3 轮」，不让父档尾巴整体消失。
    const afterRaw = boundaryIdx >= 0 ? all.slice(boundaryIdx + 1) : []
    const beforeRaw = boundaryIdx >= 0 ? all.slice(0, boundaryIdx + 1) : all
    const toChat = (m: InternalMessage): ChatMessage => ({
      id: `parent_tail_${m.id}`,
      role: m.role === 'note' ? 'system' : m.role,
      content: m.content,
      createdAt: m.createdAt
    })
    // 覆盖点之前最近约 3 轮（最多 6 条），且总量不超过预算 20%
    const recentCap = Math.max(1, Math.floor(budget * 0.2))
    const recent = beforeRaw
      .slice(-6)
      .filter((m) => !isInjectedMessage({ content: m.content }))
      .map(toChat)
    while (recent.length > 0 && countMessagesTokens(recent) > recentCap) recent.shift()
    const after = afterRaw
      .filter((m) => !isInjectedMessage({ content: m.content }))
      .map(toChat)
    const tail = [...recent, ...after]
    if (tail.length === 0) return null
    const parentPath = store.absFilePath(parent.ownerSessionId, parent.filePath)
    const header = `【上一档原文尾巴】上一档 id=${parent.id}（文件：${parentPath}）。以下为摘要覆盖点之后写入的全部消息 + 覆盖点之前最近约 3 轮原文（引用，不复制进本档；需要更早原文按文件路径回翻）。`
    return { header, messages: tail }
  }

  const waitForRollover = async (sid: string): Promise<void> => {
    const task = rolloverTasks.get(sid)
    if (!task) return
    try {
      await task.promise
    } catch {
      // 换档失败已在其内部记录日志，这里只等落定
    }
  }
  const cancelRollover = (sid: string): void => {
    const task = rolloverTasks.get(sid)
    if (!task) return
    task.cancelled = true
    // 立刻从单飞表移除：作废的换档不再阻塞后续操作（旧 promise 在下一个取消检查点自行静默退出；
    // 收尾写入在会话锁内且进锁后先看 cancelled，所以作废后它一个字都写不进档案，
    // 调用方不必等它跑完那段摘要 LLM）
    rolloverTasks.delete(sid)
  }
  const isRolloverInProgress = (sid: string): boolean => rolloverTasks.has(sid)

  const rolloverInternalSession = async (sid: string, parentId: string, task: RolloverTask): Promise<void> => {
    // 任务 6：若本会话有受影响的摘要正在重算，先等它完成，避免把含已撤回内容的旧摘要带进新档
    await waitForSummaryRegen(sid)
    const parent = store.get(sid, parentId)
    if (!parent || task.cancelled) return
    // 覆盖点：换档启动时父档最后一条消息；之后写入父档的消息成为续档的「原文尾巴」
    const coveredUpTo = parent.messages.length > 0 ? parent.messages[parent.messages.length - 1].id : undefined
    const sourceMessages = collectRolloverSourceMessages(parent)
    const archivePath = store.absFilePath(parent.ownerSessionId, parent.filePath)
    const maxSummaryTokens = computeSummaryMaxTokens(getContextBudgetTokens())
    // 换档摘要单独通道：独立超时（≥180s）与足够 max_tokens；finishReason=length 由 summarizer 判失败
    const summaryChat = makeSummaryChat()
    let plan: InheritancePlan | null = null
    // 失败重试一次；仍失败用机械摘要完成换档（不阻塞会话）
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (task.cancelled) return
      plan = await generateInheritanceSummary(
        summaryChat,
        {
          internal: parent,
          sourceMessages,
          maxSummaryTokens,
          timeoutMs: SUMMARY_TIMEOUT_MS,
          archivePath
        },
        undefined
      )
      if (plan) break
      console.warn(`[session] 换档摘要第 ${attempt}/2 次生成失败（session=${sid}, archive=${parent.id}）`)
    }
    if (task.cancelled) return
    if (!plan) {
      plan = buildMechanicalInheritanceSummary(parent, { sourceMessages, archivePath })
      console.warn(`[session] 换档摘要重试后仍失败，已用机械摘要完成换档（session=${sid}, archive=${parent.id}）`)
    }
    if (task.cancelled) return
    // 收尾写入整段拿到会话锁：与截断/删除串行，避免「刚删完又把这些内容写进摘要/新档」
    await withSessionLock(sid, async () => {
      if (task.cancelled) return
      const latestParent = store.get(sid, parentId)
      if (!latestParent) return
      // 原档 summary 更新为换档摘要（索引检索用）；原文完整保留
      await store.update(sid, parentId, { summary: plan!.summary })
      if (task.cancelled) return
      const continued = store.create(sid, {
        title: plan!.title ?? latestParent.title,
        sourceId: latestParent.id,
        summary: plan!.summary,
        // 任务 4：继承摘要建档固定（锚点只用它；summary 供索引检索，之后不再随每轮变）
        inheritedSummary: plan!.summary,
        coveredUpTo,
        cacheLocations: plan!.cacheLocations ?? latestParent.cacheLocations
      })
      // 续档立即成为后续消息的唯一承接；原档保留原文，只用 sourceId 追溯。
      store.setActive(sid, continued.id, 'auto')
      writeSessionIndex(store, sid)
    })
    // 任务 5/8：换档切到续档 → 封口该会话的 RAW 文件（下一轮写新文件）
    try {
      sealRawMemory?.(sid)
    } catch (err) {
      console.error('[session] RAW 封口失败（换档继续）:', err)
    }
  }

  const startRollover = (sid: string, parentId: string): void => {
    const task: RolloverTask = { parentId, cancelled: false, promise: Promise.resolve() }
    task.promise = rolloverInternalSession(sid, parentId, task)
      .catch((err) => console.error('[session] 内部会话换档失败:', err))
      .finally(() => {
        if (rolloverTasks.get(sid) === task) rolloverTasks.delete(sid)
      })
    rolloverTasks.set(sid, task)
  }

  const getSummaryRegenFallback = (internal: InternalSession): string | null => {
    if (!summaryRegenPending.get(internal.ownerSessionId)?.has(internal.id)) return null
    const parent = internal.sourceId ? store.get(internal.ownerSessionId, internal.sourceId) : null
    return parent
      ? `${parent.inheritedSummary ?? ''}\n（本档继承摘要正在重算：暂以父档继承摘要 + 下方父档原文尾巴代替）`.trim()
      : '（本档继承摘要正在重算；原文见会话档案）'
  }

  // 受影响档案的摘要重算（任务 6）：用 parent 当前原文重新生成九段摘要（重试一次，失败保留 pending 兜底）
  const summarizeParentForRegen = async (parent: InternalSession): Promise<InheritancePlan | null> => {
    const maxSummaryTokens = computeSummaryMaxTokens(getContextBudgetTokens())
    const sourceMessages = collectRolloverSourceMessages(parent)
    const archivePath = store.absFilePath(parent.ownerSessionId, parent.filePath)
    const chat = makeSummaryChat()
    for (let attempt = 1; attempt <= 2; attempt++) {
      const plan = await generateInheritanceSummary(
        chat,
        {
          internal: parent,
          sourceMessages,
          maxSummaryTokens,
          timeoutMs: SUMMARY_TIMEOUT_MS,
          archivePath,
          omitOldSummary: true
        },
        undefined
      )
      if (plan) return plan
      console.warn(
        `[session] 受影响摘要重算第 ${attempt}/2 次失败（session=${parent.ownerSessionId}, archive=${parent.id}）`
      )
    }
    return null
  }

  const startSummaryRegen = (sid: string, seedIds: string[]): void => {
    const edgesAtStart = collectSummaryChainEdges(store.list(sid), seedIds)
    if (edgesAtStart.length === 0) return
    let pending = summaryRegenPending.get(sid)
    if (!pending) {
      pending = new Set<string>()
      summaryRegenPending.set(sid, pending)
    }
    const pendingSet = pending
    for (const e of edgesAtStart) pendingSet.add(e.childId)
    const prev = summaryRegenChains.get(sid) ?? Promise.resolve()
    const task: Promise<void> = prev
      .then(async () => {
        const edges = collectSummaryChainEdges(store.list(sid), seedIds)
        for (const e of edges) pendingSet.add(e.childId)
        await runSummaryRegenChain(
          {
            store,
            summarize: summarizeParentForRegen,
            onChildDone: (childId, ok) => {
              if (ok) pendingSet.delete(childId)
            }
          },
          sid,
          edges
        )
        writeSessionIndex(store, sid)
      })
      .catch((err) => console.error('[session] 受影响继承摘要重算失败:', err))
      .finally(() => {
        if (summaryRegenChains.get(sid) === task) summaryRegenChains.delete(sid)
        if (summaryRegenPending.get(sid) === pendingSet && pendingSet.size === 0) {
          summaryRegenPending.delete(sid)
        }
      })
    summaryRegenChains.set(sid, task)
  }

  // 任务 6：撤回/删除入口——先落定维护队列，再作废进行中的换档，删原文，后台重算受影响摘要
  const stopRolloverForMutation = async (sid: string): Promise<void> => {
    cancelRollover(sid)
    await waitForRollover(sid)
  }

  // 编辑重发/重新生成：作废在飞换档 → 截断并删后代续档。
  // 为什么先 cancel 再截断：在飞换档抓的是删除前的原文，若让它继续收尾，会把含已删内容的继承摘要
  // 写进父档、再建续档抢走承接指针——用户看到的就是「删掉的内容又回来了」。
  const handleSupersedeMessages = async (sid: string, messageIds: string[]): Promise<void> => {
    const ids = messageIds.filter((m): m is string => typeof m === 'string' && m.length > 0)
    if (ids.length === 0) return
    cancelRollover(sid)
    await waitForSummaryRegen(sid)
    await withSessionLock(sid, async () => {
      await store.supersedeFromOwner(sid, ids)
    })
  }

  const handleRemoveInternalMessages = async (sid: string, messageIds: string[]): Promise<number> => {
    const ids = messageIds.filter((m): m is string => typeof m === 'string' && m.length > 0)
    if (ids.length === 0) return 0
    await flushPendingJobs(sid)
    await stopRolloverForMutation(sid)
    await waitForSummaryRegen(sid)
    const idSet = new Set(ids)
    const seedIds: string[] = []
    for (const sum of store.list(sid)) {
      const full = store.get(sid, sum.id)
      if (full?.messages.some((m) => idSet.has(m.id))) seedIds.push(sum.id)
    }
    const removed = await store.removeMessagesByOwner(sid, ids)
    // 被删内容若已写进后代续档摘要 → 后台沿续档链重算；完成前由 buildSessionContext 兜底
    if (removed > 0 && seedIds.length > 0) startSummaryRegen(sid, seedIds)
    writeSessionIndex(store, sid)
    return removed
  }

  const handleRewindInternalSession = async (
    sid: string,
    targetMessageId: string,
    futureMessageIds: string[]
  ): Promise<{ truncated: number; deletedSessions: number }> => {
    await flushPendingJobs(sid)
    await stopRolloverForMutation(sid)
    await waitForSummaryRegen(sid)
    const res = await store.truncateMessagesByOwner(sid, targetMessageId, futureMessageIds)
    const pending = summaryRegenPending.get(sid)
    if (pending) {
      const alive = new Set(store.list(sid).map((s) => s.id))
      for (const id of Array.from(pending)) if (!alive.has(id)) pending.delete(id)
      if (pending.size === 0) summaryRegenPending.delete(sid)
    }
    writeSessionIndex(store, sid)
    return res
  }

  return {
    startRollover,
    waitForRollover,
    cancelRollover,
    isRolloverInProgress,
    getSummaryRegenFallback,
    collectParentTail,
    handleRemoveInternalMessages,
    handleSupersedeMessages,
    handleRewindInternalSession
  }
}