/**
 * @category 核心
 * @summary 统一运行时契约（ADR-48）：Task / Run / Event / Outbox 类型与状态机矩阵
 *
 * 为什么存在：月蚀原有 ROOM assignment、子代理 delegation、Mission、L8 instance 四套状态机，
 * 状态名、结束原因和通知语义各不相同，跨模块协作需要反复做近义词映射。本文件只定义一种生命周期语言：
 * - status 只表达生命周期（7 态），timeout / process-restarted / user-stopped 等原因放 endReason；
 * - Event 是已发生的事实，Outbox 是「某个消费者还没确认收到哪些事件」的事实。
 * 不删理由：后续 B1~B5 所有对话、任务和通知都按这份契约对齐，删了就会重新出现方言。
 */

export type TaskStatus = 'active' | 'waiting' | 'blocked' | 'done' | 'cancelled'

export interface TaskRecord {
  id: string
  ownerSessionId: string
  title: string
  goalRef: string
  status: TaskStatus
  meta?: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export type RunKind =
  | 'chat'
  | 'planner'
  | 'executor'
  | 'subagent'
  | 'workflow-node'
  | 'memory-job'
  | 'system-job'

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type RunWaitingReason = 'event' | 'human-input' | 'timer' | 'dependency'

export interface RunUsageSummary {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  reasoningTokens?: number
  /** 只有明确配置价格时才写数值；未知一律 null，绝不编造费用 */
  costUsd?: number | null
}

export interface RunRecord {
  id: string
  taskId?: string
  sessionId: string
  parentRunId?: string
  kind: RunKind
  status: RunStatus
  attempt: number
  idempotencyKey: string
  /** 输入引用（消息/artifact/会话定位），不在状态行里复制大段提示词 */
  inputRef: string
  modelProfile: string
  waitingReason?: RunWaitingReason
  endReason?: string
  resultRef?: string
  cleanupPending?: boolean
  usage?: RunUsageSummary
  meta?: Record<string, unknown>
  createdAt: number
  startedAt?: number
  endedAt?: number
  updatedAt: number
}

export interface RuntimeEvent {
  /** 库内单调递增游标，订阅者按 afterSeq 续读 */
  seq: number
  id: string
  runId?: string
  taskId?: string
  sessionId?: string
  type: string
  payload: Record<string, unknown>
  occurredAt: number
}

export interface OutboxEntry {
  eventSeq: number
  consumer: string
  status: 'pending' | 'delivered'
  deliveredAt?: number
}

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['succeeded', 'failed', 'cancelled'])

export function isTerminalRunStatus(s: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(s)
}

export const ALLOWED_RUN_TRANSITIONS: Record<RunStatus, ReadonlySet<RunStatus>> = {
  queued: new Set(['running', 'cancelling', 'cancelled']),
  running: new Set(['waiting', 'cancelling', 'succeeded', 'failed', 'cancelled']),
  waiting: new Set(['queued', 'running', 'cancelling', 'cancelled']),
  cancelling: new Set(['succeeded', 'failed', 'cancelled']),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set()
}
