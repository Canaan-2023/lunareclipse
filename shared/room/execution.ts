/**
 * ROOM 执行窗口与指令（assignment）共享契约（ADR-47）。
 *
 * 用户定稿口径（2026-12-25）：
 * - 执行 AI 与规划 AI 同一个 aiId，在真实、可见的外部会话窗口里干活；
 * - 规划 AI 自己决定派活、等待还是继续规划，不再用 decisions 直接执行工具；
 * - 执行完成或意外停止后，系统把结果可靠通知规划 AI，规划 AI 可直接读取执行会话原文。
 */

export type AssignmentStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'interrupted'
  | 'cancelled'

export type AssignmentEndReason =
  | 'completed'
  | 'llm-error'
  | 'empty-output'
  | 'timeout'
  | 'user-stopped'
  | 'room-stopped'
  | 'session-deleted'
  | 'process-restarted'
  | 'foreground-preempted'
  | 'execution-error'

export interface ExecutionWindow {
  /** 直接等于真实外部 Session.id */
  sessionId: string
  plannerSessionId: string
  aiId: number
  createdAt: number
}

export interface ExecutionAssignment {
  id: string
  windowSessionId: string
  plannerSessionId: string
  aiId: number
  instruction: string
  status: AssignmentStatus
  timeoutMs: number
  queuedAt: number
  startedAt?: number
  endedAt?: number
  endReason?: AssignmentEndReason
  error?: string

  /** 对应外部会话消息区间，便于规划 AI 精确读回 */
  userMessageIndex?: number
  assistantMessageIndex?: number

  /** 只存预览；完整回复在执行会话里 */
  resultPreview?: string
  resultChars?: number
  resultTruncated?: boolean

  /** 超时取消后仍有未响应 AbortSignal 的工具在跑时如实为 true */
  cleanupPending?: boolean

  /** 终态通知：not-applicable = 非终态；pending = 待投递；delivered = 已随成功规划轮投递 */
  notification: 'not-applicable' | 'pending' | 'delivered'
  deliveredAt?: number
}

/** 规划 JSON 中的一条派活指令（parsePlan 解析结果） */
export interface AssignmentSpec {
  /** 'new' 或已登记的外部执行会话 id */
  target: string
  title?: string
  instruction: string
  timeoutMs?: number
}

export const ASSIGNMENT_STATUS_LABEL: Record<AssignmentStatus, string> = {
  queued: '排队中',
  running: '执行中',
  cancelling: '正在取消',
  completed: '已完成',
  failed: '失败',
  timeout: '超时',
  interrupted: '中断',
  cancelled: '已取消'
}

export const ASSIGNMENT_END_REASON_LABEL: Record<AssignmentEndReason, string> = {
  completed: '正常完成',
  'llm-error': '模型调用失败',
  'empty-output': '模型空回复',
  timeout: '超过单轮时限',
  'user-stopped': '用户手动停止',
  'room-stopped': '房间自主模式停止',
  'session-deleted': '执行会话被删除',
  'process-restarted': '进程重启导致未收尾',
  'foreground-preempted': '被前台主对话抢占',
  'execution-error': '执行链路异常'
}

export const DEFAULT_EXECUTION_TIMEOUT_MS = 600_000
export const DEFAULT_EXECUTION_MAX_CONCURRENT = 3
export const EXECUTION_RESULT_PREVIEW_CHARS = 5_000
