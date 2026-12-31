/**
 * ROOM 执行管理器（ADR-47 阶段 C）：规划 AI 派活 → 真实外部执行会话窗口。
 *
 * 硬保证：
 * - 窗口就是真实外部会话（`SessionStore.create(aiId)` + `rename('【执行】…')`），出现在会话列表、用户可直接查看；
 * - 归属隔离：只允许派给本规划者登记名下的窗口；拒绝派给 host 自身或不属于本房间的窗口；
 * - 每窗口串行（同一时刻同窗口只有一条 running/cancelling，后续 queued 排队），跨窗口按 `maxConcurrent` 并行；
 * - 不占用全局 `streamSession.enqueue`：规划 AI 的 `wait` 挂起与执行并行互不阻塞；
 * - 超时/手动停止/房间停止：先进入 `cancelling` 并发 AbortSignal，宽限期内未退出则如实落 `cleanupPending=true`；
 * - 终态幂等：终态不可再迁移，迟到 Promise 只清计时器，不改终态、不二次通知；
 * - 通知可靠：终态落盘即 `notification='pending'`，只有规划 LLM 成功返回且 JSON 解析成功后才 `markDelivered`。
 */
import { isTerminalStatus, ExecutionRegistryStore } from './execution-store'
import {
  DEFAULT_EXECUTION_MAX_CONCURRENT,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  EXECUTION_RESULT_PREVIEW_CHARS,
  type AssignmentEndReason,
  type AssignmentSpec,
  type AssignmentStatus,
  type ExecutionAssignment
} from '@shared/room/execution'
import type { ConversationTurnResult, ConversationTurnRunner } from '../api/conversation-turn'
import { onExternalSessionDeleted } from '../api/conversation-turn'
import type { SessionStore } from '../api/session-store'
import type { ExecutionWindowPromptInfo } from './plan-prompt'

export interface DispatchOutcome {
  ok: boolean
  target: string
  windowSessionId?: string
  assignmentId?: string
  error?: string
}

export interface ExecutionManagerDeps {
  store: ExecutionRegistryStore
  sessionStore: Pick<SessionStore, 'create' | 'rename' | 'get'>
  getRunner: () => ConversationTurnRunner | null
  /** 执行 AI 与规划 AI 同一个 aiId（窗口会话与注册表都归属它） */
  aiId: number
  /** 本规划者的固定身份键（用于把窗口归属到本房间；通常取 roomSessionId({uid, aiId})） */
  plannerSessionId: string
  /** 绑定承载会话的取值器（可选，用于防止把指令派回承载会话本身） */
  getHostSessionId?: () => string | null
  defaultTimeoutMs?: number
  maxConcurrent?: number
  /** 超时取消后的工具退出宽限期（毫秒），超时仍没收尾则置 cleanupPending=true */
  cancelGraceMs?: number
  onStateChanged?: () => void
  /** 终态落盘（pending 通知已生成）后回调：runtime 用来唤醒/记录事件 */
  onExecutionSettled?: (item: ExecutionAssignment) => void
  now?: () => number
}

interface ActiveEntry {
  ctrl: AbortController
  abortKind?: 'timeout' | 'user-stopped' | 'room-stopped' | 'session-deleted'
  settled: boolean
  timeoutTimer: ReturnType<typeof setTimeout>
  graceTimer?: ReturnType<typeof setTimeout>
}

export const DEFAULT_CANCEL_GRACE_MS = 5_000

export class ExecutionManager {
  private active = new Map<string, ActiveEntry>()
  private maxConcurrent: number
  private defaultTimeoutMs: number
  private cancelGraceMs: number
  private unsubscribeDelete: () => void

  constructor(private readonly deps: ExecutionManagerDeps) {
    this.maxConcurrent = Math.max(1, Math.floor(deps.maxConcurrent ?? DEFAULT_EXECUTION_MAX_CONCURRENT))
    this.defaultTimeoutMs = Math.max(1000, Math.floor(deps.defaultTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS))
    this.cancelGraceMs = Math.max(100, Math.floor(deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS))
    this.unsubscribeDelete = onExternalSessionDeleted((sid) => this.handleSessionDeleted(sid))
  }

  dispose(): void {
    this.unsubscribeDelete()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /** 同步派发：只负责建窗口、校验、入队并触发调度，绝不 await 执行完成（避免规划 AI 被卡住）。 */
  dispatch(specs: readonly AssignmentSpec[]): DispatchOutcome[] {
    const results: DispatchOutcome[] = []
    const hostSid = this.deps.getHostSessionId?.() ?? null
    for (const spec of specs) {
      const instruction = (spec.instruction ?? '').trim()
      if (!instruction) {
        results.push({ ok: false, target: spec.target, error: 'instruction 为空' })
        continue
      }
      let windowSessionId: string
      if (spec.target === 'new') {
        const titleSuffix = (spec.title?.trim() || instruction.replace(/\s+/g, ' ')).slice(0, 28)
        const s = this.deps.sessionStore.create(this.deps.aiId)
        this.deps.sessionStore.rename(s.id, `【执行】${titleSuffix}`)
        this.deps.store.registerWindow({
          sessionId: s.id,
          plannerSessionId: this.deps.plannerSessionId,
          aiId: this.deps.aiId,
          createdAt: this.now()
        })
        windowSessionId = s.id
      } else {
        const w = this.deps.store.getWindow(spec.target)
        if (!w || w.plannerSessionId !== this.deps.plannerSessionId) {
          results.push({ ok: false, target: spec.target, error: '目标执行窗口不存在或不属于当前规划会话' })
          continue
        }
        if (hostSid && spec.target === hostSid) {
          results.push({ ok: false, target: spec.target, error: '不能把任务派给承载会话自身' })
          continue
        }
        if (!this.deps.sessionStore.get(w.sessionId)) {
          this.deps.store.removeWindow(w.sessionId)
          results.push({ ok: false, target: spec.target, error: '目标执行会话已被删除' })
          continue
        }
        windowSessionId = w.sessionId
      }
      const timeoutMs =
        typeof spec.timeoutMs === 'number' && Number.isFinite(spec.timeoutMs) && spec.timeoutMs >= 1000
          ? Math.floor(spec.timeoutMs)
          : this.defaultTimeoutMs
      const a = this.deps.store.enqueue({
        windowSessionId,
        plannerSessionId: this.deps.plannerSessionId,
        aiId: this.deps.aiId,
        instruction,
        timeoutMs
      })
      results.push({ ok: true, target: spec.target, windowSessionId, assignmentId: a.id })
    }
    this.pump()
    this.notifyState()
    return results
  }

  /** 无定时器轮询的调度泵：只在新入队、终态、取消时调用。 */
  pump(): void {
    // 清理已被用户删除的窗口上的排队项
    for (const w of this.deps.store.listWindows()) {
      if (!this.deps.sessionStore.get(w.sessionId)) {
        for (const a of this.deps.store.listActive().filter((x) => x.windowSessionId === w.sessionId)) {
          if (a.status === 'queued') {
            this.deps.store.transition(a.id, 'cancelled', {
              endReason: 'session-deleted',
              error: '执行会话已被删除'
            })
          }
        }
        this.deps.store.removeWindow(w.sessionId)
      }
    }

    let runningCount = this.deps.store
      .listActive()
      .filter((a) => a.status === 'running' || a.status === 'cancelling').length

    const windows = this.deps.store.listWindows()
    for (const w of windows) {
      if (runningCount >= this.maxConcurrent) break
      const busyOnWindow = this.deps.store
        .listActive(w.plannerSessionId)
        .some((a) => a.windowSessionId === w.sessionId && (a.status === 'running' || a.status === 'cancelling'))
      if (busyOnWindow) continue
      const next = this.deps.store.nextQueued(w.sessionId)
      if (!next) continue
      this.start(next)
      runningCount += 1
    }
  }

  private start(item: ExecutionAssignment): void {
    if (!this.deps.store.transition(item.id, 'running', { startedAt: this.now() })) return
    const ctrl = new AbortController()
    const timeoutTimer = setTimeout(() => this.requestCancel(item.id, 'timeout'), item.timeoutMs)
    ;(timeoutTimer as { unref?: () => void }).unref?.()
    const entry: ActiveEntry = { ctrl, settled: false, timeoutTimer }
    this.active.set(item.id, entry)
    this.notifyState()

    const runner = this.deps.getRunner()
    const runPromise = (async (): Promise<ConversationTurnResult> => {
      if (!runner) throw new Error('完整对话链路未就绪（conversationTurnRunner 为空）')
      return runner({
        text: item.instruction,
        sessionId: item.windowSessionId,
        aiId: item.aiId,
        signal: ctrl.signal,
        persistUserImmediately: true,
        // 护栏来源：这是本机规划 AI 派给执行窗口的任务，不是本机用户本人的发言
        source: 'planner'
      })
    })()

    void runPromise.then(
      (res) => this.finish(item.id, { res }),
      (err) => this.finish(item.id, { error: err instanceof Error ? err : new Error(String(err)) })
    )
  }

  private requestCancel(itemId: string, kind: ActiveEntry['abortKind'] & string): void {
    const cur = this.deps.store.get(itemId)
    if (!cur || isTerminalStatus(cur.status)) return

    if (cur.status === 'queued') {
      const reason: AssignmentEndReason =
        kind === 'room-stopped'
          ? 'room-stopped'
          : kind === 'session-deleted'
            ? 'session-deleted'
            : kind === 'timeout'
              ? 'timeout'
              : 'user-stopped'
      const status: AssignmentStatus = kind === 'timeout' ? 'timeout' : kind === 'user-stopped' ? 'cancelled' : 'cancelled'
      this.deps.store.transition(itemId, status, { endReason: reason, error: this.endReasonMessage(reason) })
      this.pump()
      this.notifyState()
      return
    }
    const entry = this.active.get(itemId)
    if (!entry || entry.settled) return
    if (cur.status === 'running') {
      this.deps.store.transition(itemId, 'cancelling')
    }
    if (!entry.abortKind || entry.abortKind !== 'room-stopped') {
      entry.abortKind = kind
    }
    if (!entry.ctrl.signal.aborted) entry.ctrl.abort()
    if (!entry.graceTimer) {
      entry.graceTimer = setTimeout(() => {
        // 宽限期后 runner 仍未返回：先如实收尾为终态并标 cleanupPending，迟到结果只忽略不再改状态
        this.finish(itemId, { cleanupOnly: true })
      }, this.cancelGraceMs)
      ;(entry.graceTimer as { unref?: () => void }).unref?.()
    }
    this.notifyState()
  }

  private endReasonMessage(reason: AssignmentEndReason): string {
    switch (reason) {
      case 'room-stopped':
        return '房间自主模式已停止，该指令被取消'
      case 'session-deleted':
        return '执行会话已被删除'
      case 'timeout':
        return '超过单轮执行时限'
      default:
        return '用户手动停止'
    }
  }

  private finish(
    itemId: string,
    outcome: { res?: ConversationTurnResult; error?: Error; cleanupOnly?: boolean }
  ): void {
    const entry = this.active.get(itemId)
    if (entry) {
      if (entry.settled) {
        console.info(`[room-execution] 忽略迟到执行结果 ${itemId}`)
        return
      }
      entry.settled = true
      clearTimeout(entry.timeoutTimer)
      if (entry.graceTimer) clearTimeout(entry.graceTimer)
      this.active.delete(itemId)
    }

    const cur = this.deps.store.get(itemId)
    if (!cur || isTerminalStatus(cur.status)) {
      this.pump()
      return
    }

    const kind = entry?.abortKind
    const res = outcome.res
    const cleanupPending = outcome.cleanupOnly === true

    let status: AssignmentStatus = 'failed'
    let endReason: AssignmentEndReason = 'execution-error'
    let error: string | undefined

    if (cleanupPending || kind === 'timeout') {
      status = 'timeout'
      endReason = 'timeout'
      error = cleanupPending ? '超过执行时限且取消宽限期内未退出，已标记 cleanupPending' : res?.error ?? '超过单轮执行时限'
    } else if (kind === 'room-stopped') {
      status = 'cancelled'
      endReason = 'room-stopped'
      error = this.endReasonMessage('room-stopped')
    } else if (kind === 'session-deleted') {
      status = 'cancelled'
      endReason = 'session-deleted'
      error = this.endReasonMessage('session-deleted')
    } else if (kind === 'user-stopped' || (res && res.aborted)) {
      status = 'interrupted'
      endReason = 'user-stopped'
      error = res?.error || this.endReasonMessage('user-stopped')
    } else if (outcome.error) {
      status = 'failed'
      endReason = 'execution-error'
      error = outcome.error.message
    } else if (res && res.status === 'completed') {
      status = 'completed'
      endReason = 'completed'
    } else if (res?.emptyOutput) {
      status = 'failed'
      endReason = 'empty-output'
      error = res.error || '模型返回空回复'
    } else {
      status = 'failed'
      endReason = res?.error?.startsWith('上下文组装失败') ? 'execution-error' : 'llm-error'
      error = res?.error ?? '执行链路异常'
    }

    const body = res?.output ?? ''
    const preview = body.slice(0, EXECUTION_RESULT_PREVIEW_CHARS)
    this.deps.store.transition(itemId, status, {
      endReason,
      ...(error !== undefined ? { error } : {}),
      ...(preview ? { resultPreview: preview } : {}),
      resultChars: body.length,
      resultTruncated: body.length > EXECUTION_RESULT_PREVIEW_CHARS,
      ...(res?.userMessageIndex !== undefined ? { userMessageIndex: res.userMessageIndex } : {}),
      ...(res?.assistantMessageIndex !== undefined ? { assistantMessageIndex: res.assistantMessageIndex } : {}),
      ...(cleanupPending ? { cleanupPending: true } : {})
    })

    const finalItem = this.deps.store.get(itemId)
    if (finalItem) {
      try {
        this.deps.onExecutionSettled?.(finalItem)
      } catch (err) {
        console.error('[room-execution] 终态通知回调失败:', (err as Error).message)
      }
    }
    this.pump()
    this.notifyState()
  }

  /** 停止单条执行指令（供 Task Center 按 runId 精确取消，不波及同窗口其他排队任务）。 */
  stopAssignment(assignmentId: string, reason: ActiveEntry['abortKind'] & string = 'user-stopped'): boolean {
    const a = this.deps.store.get(assignmentId)
    if (!a || (a.status !== 'queued' && a.status !== 'running' && a.status !== 'cancelling')) return false
    this.requestCancel(assignmentId, reason)
    return true
  }

  /** 用户停止执行窗口（手动）：进入取消流程。 */
  stopWindow(windowSessionId: string): void {
    for (const a of this.deps.store.listActive()) {
      if (a.windowSessionId === windowSessionId) this.requestCancel(a.id, 'user-stopped')
    }
  }

  private handleSessionDeleted(sessionId: string): void {
    const w = this.deps.store.getWindow(sessionId)
    if (!w) return
    for (const a of this.deps.store.listActive()) {
      if (a.windowSessionId === sessionId) this.requestCancel(a.id, 'session-deleted')
    }
    // 不立刻 removeWindow：pending 通知里还带着标题/指针，等规划消费后自然成为历史
  }

  /** 用户停止 ROOM：取消本规划者全部 queued/running/cancelling 任务（原因 room-stopped，重启后补投）。 */
  stopPlanner(plannerSessionId = this.deps.plannerSessionId): void {
    for (const a of this.deps.store.listActive(plannerSessionId)) {
      this.requestCancel(a.id, 'room-stopped')
    }
  }

  hasPendingEvents(plannerSessionId = this.deps.plannerSessionId): boolean {
    return this.deps.store.pendingNotifications(plannerSessionId).length > 0
  }

  pendingEvents(plannerSessionId = this.deps.plannerSessionId): ExecutionAssignment[] {
    return this.deps.store.pendingNotifications(plannerSessionId)
  }

  markDelivered(ids: readonly string[]): void {
    this.deps.store.markDelivered(ids)
  }

  windowTitles(plannerSessionId = this.deps.plannerSessionId): Map<string, string> {
    const map = new Map<string, string>()
    for (const w of this.deps.store.listWindows(plannerSessionId)) {
      map.set(w.sessionId, this.deps.sessionStore.get(w.sessionId)?.title ?? '（会话已删除）')
    }
    return map
  }

  listWindowsView(plannerSessionId = this.deps.plannerSessionId): ExecutionWindowPromptInfo[] {
    return this.deps.store.listWindows(plannerSessionId).map((w) => {
      const s = this.deps.sessionStore.get(w.sessionId)
      const active = this.deps.store.listActive(plannerSessionId).filter((a) => a.windowSessionId === w.sessionId)
      const last = this.deps.store.listRecent({ windowSessionId: w.sessionId, limit: 1 })[0]
      const lastTs = last ? (last.endedAt ?? last.startedAt ?? last.queuedAt) : w.createdAt
      return {
        sessionId: w.sessionId,
        title: s?.title ?? '（会话已删除）',
        hasQueued: active.some((a) => a.status === 'queued'),
        running: active.some((a) => a.status === 'running' || a.status === 'cancelling'),
        ...(last ? { lastInstruction: last.instruction, lastStatus: last.status } : {}),
        updatedAt: Math.max(lastTs, s?.updatedAt ?? w.createdAt)
      }
    })
  }

  private notifyState(): void {
    try {
      this.deps.onStateChanged?.()
    } catch {
      /* 推送失败不影响执行收尾 */
    }
  }
}
