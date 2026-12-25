/**
 * @category 核心
 * @summary RunManager（ADR-50）：在 RuntimeStore 之上管理 Run 生命周期、取消控制器、用量与外部真源委托
 *
 * 为什么存在：统一的状态库只负责持久化事实；运行时还需要一个管理器把「创建 Run → 注册取消控制器 →
 * 状态迁移 → 结果回写 → 外部系统（如 ROOM ExecutionManager）取消路由」串成同一入口，保证：
 * 1. 先落 SQLite 终态/Outbox 再发内存通知（RuntimeStore 已保证）；
 * 2. 迟到结果不覆盖终态（终态幂等）；
 * 3. 投影自外部真源（`meta.externalTruth = true`）的 Run 取消时只调用外部真源的取消方法，不另写一套状态；
 * 4. 原生 Run 取消时同时 abort 控制器并原子落终态。
 * 不删理由：Task Center、HTTP/CLI 入口和引擎后台 Run 都通过它执行机械控制。
 */
import type { RunKind, RunRecord, RunStatus, RunUsageSummary } from '@shared/runtime/run'
import type { RuntimeStore } from './runtime-store'

export interface BeginRunInput {
  runId?: string
  taskId?: string
  sessionId: string
  parentRunId?: string
  kind: RunKind
  purpose?: string
  inputRef: string
  idempotencyKey: string
  modelProfile?: string
  externalSignal?: AbortSignal
  meta?: Record<string, unknown>
  /** 进入 running 状态需要消费者通知时指定（仅终态写 outbox） */
  consumers?: readonly string[]
}

export interface RunHandle {
  runId: string
  signal: AbortSignal
  /** 机械收尾：终态已存在时静默忽略（不抛错、不改终态）。 */
  complete(input: { status: 'succeeded' | 'failed' | 'cancelled'; endReason?: string; resultRef?: string; meta?: Record<string, unknown>; consumers?: readonly string[] }): boolean
  addUsage(usage: RunUsageSummary): void
}

interface ActiveEntry {
  controller: AbortController
  cleanupExternalSignal?: () => void
  consumers: readonly string[]
}

export class RunManager {
  private active = new Map<string, ActiveEntry>()
  private externalCancelHandlers: Array<(run: RunRecord, reason: string) => boolean> = []

  constructor(private readonly store: RuntimeStore) {}

  get runtimeStore(): RuntimeStore {
    return this.store
  }

  /** 注册外部真源取消器（例如 ROOM stopAssignment）。返回注销函数。 */
  registerExternalCanceller(fn: (run: RunRecord, reason: string) => boolean): () => void {
    this.externalCancelHandlers.push(fn)
    return () => {
      const i = this.externalCancelHandlers.indexOf(fn)
      if (i >= 0) this.externalCancelHandlers.splice(i, 1)
    }
  }

  beginRun(input: BeginRunInput): RunHandle {
    const { run: created, created: isNew } = this.store.createRun({
      ...(input.runId ? { id: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      sessionId: input.sessionId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
      inputRef: input.inputRef,
      ...(input.modelProfile ? { modelProfile: input.modelProfile } : {})
    })
    const controller = new AbortController()
    const consumers = input.consumers ?? []
    // 若 runId 指定且已存在终态（例如调用方复用 id），尊重终态，不再启动新活动条目覆盖
    if (!isNew && created.status === 'queued') {
      // 幂等命中尚未运行的排队记录：继续推进到 running
      this.store.transitionRun(created.id, 'running')
    } else if (created.status === 'queued') {
      this.store.transitionRun(created.id, 'running')
    }

    let onExternalAbort: (() => void) | null = null
    if (input.externalSignal) {
      if (input.externalSignal.aborted) controller.abort()
      else {
        onExternalAbort = () => {
          void this.cancelRun(created.id, 'user-stopped')
        }
        input.externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const entry: ActiveEntry = {
      controller,
      consumers,
      cleanupExternalSignal: () => {
        if (onExternalAbort) input.externalSignal?.removeEventListener('abort', onExternalAbort)
      }
    }
    // 若 Run 已是终态（外部中途取消），清理 controller
    const cur = this.store.getRun(created.id)
    if (cur && (cur.status === 'succeeded' || cur.status === 'failed' || cur.status === 'cancelled')) {
      controller.abort()
      entry.cleanupExternalSignal?.()
      return this.makeHandle(created.id, controller.signal, consumers)
    }
    this.active.set(created.id, entry)
    if (input.meta) this.store.updateRunMeta(created.id, input.meta)
    return this.makeHandle(created.id, controller.signal, consumers)
  }

  private makeHandle(runId: string, signal: AbortSignal, defaultConsumers: readonly string[]): RunHandle {
    return {
      runId,
      signal,
      complete: (c) => {
        const cur = this.store.getRun(runId)
        if (!cur || cur.status === 'succeeded' || cur.status === 'failed' || cur.status === 'cancelled') {
          this.cleanupEntry(runId)
          return false
        }
        const res = this.store.transitionRun(
          runId,
          c.status,
          {
            ...(c.endReason ? { endReason: c.endReason } : {}),
            ...(c.resultRef ? { resultRef: c.resultRef } : {})
          },
          c.consumers ?? defaultConsumers
        )
        if (c.meta) this.store.updateRunMeta(runId, c.meta)
        this.cleanupEntry(runId)
        return res.changed
      },
      addUsage: (usage) => this.store.recordRunUsage(runId, usage)
    }
  }

  private cleanupEntry(runId: string): void {
    const entry = this.active.get(runId)
    if (!entry) return
    entry.cleanupExternalSignal?.()
    this.active.delete(runId)
  }

  /**
   * 取消一个 Run（机械停止）：
   * - 外部真源 Run：调用外部取消器（由外部把自身状态置取消并投影回来），不直接改投影状态造成双写冲突；
   * - 原生 Run：先 transition cancelling → abort 控制器并调外部清理钩子 → transition cancelled（同一事务写事件+outbox）。
   */
  cancelRun(runId: string, reason = 'user-stopped', opts: { consumers?: readonly string[] } = {}): { requested: boolean; run: RunRecord | null } {
    const cur = this.store.getRun(runId)
    if (!cur) return { requested: false, run: null }
    if (cur.status === 'succeeded' || cur.status === 'failed' || cur.status === 'cancelled') {
      return { requested: false, run: cur }
    }

    if (cur.meta?.externalTruth === true) {
      let ok = false
      for (const h of this.externalCancelHandlers) {
        try {
          if (h(cur, reason)) ok = true
        } catch (err) {
          console.error('[run-manager] 外部取消器异常:', (err as Error).message)
        }
      }
      // 若外部真源已处理，其台账迁移会经 shadow 投影；这里不强写状态
      return { requested: ok, run: this.store.getRun(runId) }
    }

    const entry = this.active.get(runId)
    if (cur.status === 'running') {
      this.store.transitionRun(runId, 'cancelling')
    }
    entry?.controller.abort()
    this.store.transitionRun(runId, 'cancelled', { endReason: reason }, opts.consumers ?? entry?.consumers ?? [])
    this.cleanupEntry(runId)
    return { requested: true, run: this.store.getRun(runId) }
  }

  /** 手动发起新 Run 前用调度器申请槽位（供 API/Task Center 批量提交限流）。 */
  async acquireSlot(resource: string, limit: number, signal?: AbortSignal): Promise<boolean> {
    return this.scheduler?.acquire(resource, limit, signal) ?? true
  }

  scheduler: import('./scheduler').RuntimeScheduler | null = null

  isTerminal(s: RunStatus): boolean {
    return s === 'succeeded' || s === 'failed' || s === 'cancelled'
  }

  activeRunIds(): string[] {
    return [...this.active.keys()]
  }
}
