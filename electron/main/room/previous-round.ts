/**
 * @category ROOM
 * @summary 上一轮摘要：把「上次看到什么 / 说了什么 / 派了什么活 / 为什么停」压成规划提示词的 `previous` 段
 */
import type { LoopTickResult, PlanDecision } from './loop'

export interface PreviousRoundInfo {
  note?: string
  reply?: string
  executions?: string[]
  collect?: string
  idleReason?: string
}

export function buildPreviousRoundInfo(input: {
  lastTick: LoopTickResult | undefined
  lastPlan: PlanDecision | undefined
  lastReply: string | undefined
  prevCollect: { text: string; at: number } | undefined
}): PreviousRoundInfo | undefined {
  const { lastTick, lastPlan, lastReply, prevCollect } = input
  if (!lastTick) return undefined
  const executions = lastTick.executions.map((e) => {
    const label = e.windowSessionId ?? e.target
    return e.ok
      ? `派往 ${label} 已受理`
      : `派往 ${label} 未受理：${(e.error ?? '未知原因').slice(0, 120)}`
  })
  return {
    ...(lastPlan?.note ? { note: lastPlan.note } : {}),
    ...(lastReply ? { reply: lastReply } : {}),
    ...(executions.length > 0 ? { executions } : {}),
    ...(prevCollect?.text ? { collect: prevCollect.text } : {}),
    ...(lastTick.idleReason ? { idleReason: lastTick.idleReason } : {})
  }
}
