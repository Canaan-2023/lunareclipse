/**
 * @category 核心
 * @summary 轮次终态落盘：用户停止 / 出错中断 / 被新消息取代时统一写内部会话与 RAW
 *
 * 为什么存在：WS 主链路的非正常结束有多个出口（error-dispatch 的 permanent-error、
 * user-abort、ws-closed-recovery、retry-exhausted-recovery，以及 ws-protocol 的两个
 * cancelPendingStreamRetry 位置）。此前这些出口要么两边都不写（停止/永久错误），要么只写 RAW
 * 不写内部会话（断线/重试耗尽）——用户“问了但被打断”的轮次在上下文层和记忆层彻底消失。
 * 本模块把「写什么、写成什么格式、写到哪里」收口为一个函数，各出口只负责判定 kind 并调用它。
 *
 * 规则（与 headless 通道口径对齐）：
 * - 内部会话：只在有正文时写入（不伪造空 assistant）；内容 = 本轮 user（激活轮用【系统自激活】占位）
 *   + 已产出正文（剥离思考块）+ 一条 role:'note' 的终态说明；只写当前活跃内部会话。
 * - RAW：始终走 writeRawMemoryForStream（带 isInterrupted / 人话 reason）；无正文时写占位。
 * - 自激活轮没有正文：两边都不写。
 * - 幂等：同一轮传入同一 guard，多出口重复调用只写一次。
 */
import type { ChatMessage } from '@shared/types'
import { splitTurnTail, stripThinkingLeak } from '@shared/utils/output-discipline'
import { isInjectedMessage } from '@shared/utils/message-source'
import type { InternalSessionJob } from '../internal-session'

export type TerminalTurnKind = 'user-stop' | 'error' | 'superseded'

/** 轮次被打断时用于落盘的快照（error-dispatch / ws-protocol 取消续接时复用） */
export interface TerminalTurnSnapshot {
  sessionId: string | undefined
  messageId: string
  activation: boolean
  messages: ChatMessage[]
  fullOutput: string
  activeInternalContext: { sessionId: string; internalId: string } | null
  /** 自激活内容（激活轮写内部会话占位时用；runStream 结束时会清空 ref，需提前快照） */
  activationContent?: string | null
}

export interface TerminalTurnDeps {
  enqueueInternalSessionJob?: (sid: string, internalId: string, job: InternalSessionJob) => void
  writeRawMemoryForStream: (
    isInterrupted: boolean,
    fullOutput: string,
    activation: boolean,
    messages: ChatMessage[],
    interruptReason?: string
  ) => void
}

/** 同一轮幂等标记：多个出口共用同一个对象时只落盘一次 */
export interface TerminalTurnGuard {
  persisted: boolean
}

export function terminalNoteFor(kind: TerminalTurnKind, reason?: string): string {
  if (kind === 'user-stop') return '【本轮被用户停止】'
  if (kind === 'superseded') return '【本轮被新消息取代（原话未完）】'
  const r = (reason ?? '').trim()
  return r ? `【本轮出错中断：${r}】` : '【本轮出错中断】'
}

export function terminalRawReason(kind: TerminalTurnKind, reason?: string): string {
  if (kind === 'user-stop') return '本轮被用户停止'
  if (kind === 'superseded') return '用户发送了新消息，上一轮回复被取代'
  const r = (reason ?? '').trim()
  return r || '模型/工具流出错'
}

export function persistTerminalTurn(
  snapshot: TerminalTurnSnapshot,
  kind: TerminalTurnKind,
  deps: TerminalTurnDeps,
  opts?: { reason?: string; guard?: TerminalTurnGuard }
): void {
  const guard = opts?.guard
  if (guard) {
    if (guard.persisted) return
    guard.persisted = true
  }
  const { messages, activation, sessionId, messageId } = snapshot
  const stripped = stripThinkingLeak(snapshot.fullOutput ?? '').text
  const hasBody = stripped.trim().length > 0
  const turnUser = splitTurnTail(messages).user

  // 自激活轮没有正文：两边都不写（激活只是心跳/恢复触发，不留空记录）
  if (activation && !hasBody) return
  // 既无真实用户消息也不是激活轮：无法归属，跳过（防御性）
  const attributable = activation || (turnUser && !isInjectedMessage(turnUser))
  if (!attributable) return

  const note = terminalNoteFor(kind, opts?.reason)
  const rawReason = terminalRawReason(kind, opts?.reason)

  // 1) RAW：无正文时按中断规则写占位，保住「用户给了什么指令 + 为什么没做完」
  try {
    const rawBody = hasBody ? (snapshot.fullOutput || '') : '（本轮未产出正文）'
    deps.writeRawMemoryForStream(true, rawBody, activation, messages, rawReason)
  } catch (err) {
    console.error('[terminal-turn] RAW 写入失败:', (err as Error).message)
  }

  // 2) 内部会话：只在有正文时写（不伪造空 assistant）；无正文只写 RAW
  if (!hasBody) return
  if (!sessionId || !snapshot.activeInternalContext || snapshot.activeInternalContext.sessionId !== sessionId) return
  if (!deps.enqueueInternalSessionJob) return

  let userMsg: ChatMessage | undefined
  if (activation) {
    userMsg = {
      id: `sys_act_2write_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: `【系统自激活】${snapshot.activationContent ?? '系统触发自动续接'}`,
      createdAt: Date.now()
    }
  } else if (turnUser && !isInjectedMessage(turnUser)) {
    userMsg = turnUser
  }
  const aiMsg: ChatMessage = {
    id: messageId,
    role: 'assistant',
    content: stripped,
    createdAt: Date.now()
  }
  try {
    deps.enqueueInternalSessionJob(sessionId, snapshot.activeInternalContext.internalId, {
      userMsg,
      aiMsg,
      toolSummaries: [],
      note
    })
  } catch (err) {
    console.error('[terminal-turn] 内部会话写入失败:', (err as Error).message)
  }
}