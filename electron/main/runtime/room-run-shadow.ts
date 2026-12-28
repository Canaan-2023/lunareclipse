/**
 * @category 核心
 * @summary ROOM assignment → RuntimeStore 投影双写（ADR-48 阶段 B0）
 *
 * 为什么存在：在真正切换业务状态机之前，先把已验证的 ExecutionRegistryStore 状态变化同步投影到
 * 统一 Run / Event / Outbox 库，用真实运行数据验证「重启续读、终态幂等、消费者确认」是否成立。
 * 本类只写派生投影，不改 ExecutionRegistryStore 的任何决定；原 JSON 仍是真相源。
 * 不删理由：B2 之前用它核对两套账本一致性；B2 切换真源后由统一的投影器替换。
 */
import type { AssignmentStatus, ExecutionAssignment } from '@shared/room/execution'
import type { RunStatus } from '@shared/runtime/run'
import { ExecutionRegistryStore, type ExecutionRegistryChange } from '../room/execution-store'
import { RuntimeStore } from './runtime-store'

export interface RuntimeShadowHealth {
  ok: boolean
  errorCount: number
  lastError?: string
  lastErrorAt?: number
  syncedCount: number
}

export function mapAssignmentRunStatus(s: AssignmentStatus): RunStatus {
  switch (s) {
    case 'queued':
      return 'queued'
    case 'running':
      return 'running'
    case 'cancelling':
      return 'cancelling'
    case 'completed':
      return 'succeeded'
    case 'failed':
    case 'timeout':
      return 'failed'
    case 'interrupted':
    case 'cancelled':
      return 'cancelled'
  }
}

export function plannerEventConsumer(plannerSessionId: string): string {
  return `planner:${plannerSessionId}`
}

export class RoomRunShadow {
  private unsubscribe: (() => void) | null = null
  private errorCount = 0
  private lastError: string | undefined
  private lastErrorAt: number | undefined
  private syncedCount = 0

  constructor(
    private readonly store: ExecutionRegistryStore,
    private readonly runtime: RuntimeStore
  ) {}

  /** 首次全量对齐（含启动崩溃恢复项）并订阅后续每次落盘变更。 */
  attach(): void {
    this.reconcileSnapshot()
    this.unsubscribe = this.store.addListener((c) => this.handleChange(c))
  }

  detach(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  health(): RuntimeShadowHealth {
    return {
      ok: this.errorCount === 0,
      errorCount: this.errorCount,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastErrorAt !== undefined ? { lastErrorAt: this.lastErrorAt } : {}),
      syncedCount: this.syncedCount
    }
  }

  private reportError(scope: string, err: unknown): void {
    this.errorCount += 1
    this.lastError = `${scope}: ${(err as Error)?.message ?? String(err)}`
    this.lastErrorAt = Date.now()
    console.error(`[runtime-shadow] 双写失败（主存储不受影响，已显式记录）— ${this.lastError}`)
  }

  private handleChange(change: ExecutionRegistryChange): void {
    try {
      if (change.kind === 'upserted') {
        for (const item of change.assignments) this.project(item)
      } else {
        // delivered 事件不携带 plannerSessionId：按这批 assignment 各自的 planner 精确确认
        for (const id of change.ids) {
          const item = this.store.get(id)
          if (!item) continue
          this.runtime.markOutboxDeliveredForRuns(plannerEventConsumer(item.plannerSessionId), [id])
        }
      }
      this.syncedCount += 1
    } catch (err) {
      this.reportError('change', err)
    }
  }

  private project(item: ExecutionAssignment): void {
    const taskId = `task_${item.plannerSessionId}`
    this.runtime.upsertTask({
      id: taskId,
      ownerSessionId: item.plannerSessionId,
      title: `ROOM 规划 · ${item.plannerSessionId}`,
      goalRef: `session:${item.plannerSessionId}`,
      status: item.status === 'queued' || item.status === 'running' || item.status === 'cancelling' ? 'active' : 'waiting',
      meta: { source: 'room', plannerSessionId: item.plannerSessionId }
    })
    this.runtime.syncProjectedRun({
      id: item.id,
      idempotencyKey: `assignment:${item.id}`,
      sessionId: item.windowSessionId,
      taskId,
      kind: 'executor',
      inputRef: `session:${item.windowSessionId}`,
      status: mapAssignmentRunStatus(item.status),
      ...(item.endReason ? { endReason: item.endReason } : {}),
      ...(item.assistantMessageIndex !== undefined
        ? { resultRef: `session:${item.windowSessionId}#assistant:${item.assistantMessageIndex}` }
        : {}),
      ...(item.cleanupPending ? { cleanupPending: true } : {}),
      createdAt: item.queuedAt,
      ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
      ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
      notificationConsumers: [plannerEventConsumer(item.plannerSessionId)],
      notificationDelivered: item.notification === 'delivered',
      eventTypePrefix: 'run',
      meta: {
        externalTruth: true,
        assignmentId: item.id,
        assignmentStatus: item.status,
        ...(item.resultPreview ? { resultPreview: item.resultPreview } : {}),
        ...(item.error ? { error: item.error } : {})
      }
    })
  }

  private reconcileSnapshot(): void {
    try {
      for (const item of this.store.listAll()) {
        try {
          this.project(item)
        } catch (err) {
          this.reportError(`snapshot:${item.id}`, err)
        }
      }
    } catch (err) {
      this.reportError('snapshot', err)
    }
  }
}
