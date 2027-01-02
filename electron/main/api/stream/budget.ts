/**
 * @category 核心
 * @summary 上下文预算：注入用量估算帧 + 达阈值时向 AI 追加预算/用量提示
 *
 * 为什么独立成文件：预算提示是「AI 对上下文用量有感知」的唯一机制（平时不注入、只在用量达阈值
 * 时给信息性提醒），原先内联在 `stream-runner.ts` 的注入装配段。ADR-04 外移为纯装配步骤。
 *
 * 什么作用：`applyBudgetWarnings(deps)` 计算注入后总 token，写回估算容器、推一条 `token` 估算帧，
 * 并在用量达阈值时把提示消息追加进 `injectedMessages`（就地修改）。
 *
 * 不删理由：删掉即 AI 完全无用量感知（长任务不会提醒用户开新会话），且前端失去上下文占用指示。
 *
 * 阈值口径：预算只有一个数——config.contextBudgetTokens（用户设置多少就是多少）。
 * 预算 ≠ 任务——绝不因超预算而截断或拒绝（月蚀不设单次注入上限）。
 * 提示口径：内部会话开启时长度由自动换档接管，不注入提示；关闭时 80% 提醒一次。
 */
import { WebSocket } from 'ws'
import type { ChatMessage } from '@shared/types'
import { estimateMessagesTokens } from '@shared/utils/token-estimate'
import type { StreamSession } from '../stream-session'

// 上下文预算警告阈值：使用率达到该百分比才向 AI 注入警告消息（平时不注入，避免噪音）。
const BUDGET_WARN_PERCENT = 80

export interface BudgetDeps {
  ws: WebSocket
  messageId: string
  streamSession: StreamSession
  /** 注入后消息数组（达阈值时就地追加提示） */
  injectedMessages: ChatMessage[]
  /** 上下文预算（Token，config.contextBudgetTokens 的生效值） */
  budgetTokens: number
  /**
   * 内部会话是否开启。开启时长度由自动换档接管（满档新建档案承接，上下文不丢），
   * 此时注入「用量到顶、提醒开新会话」会和换档打架且马上失真，所以不注入提示，只发估算帧。
   */
  internalSessionEnabled: boolean
  lastInjectedEstimateRef: { current: number | null }
  droppedCount: number
}

export function applyBudgetWarnings(deps: BudgetDeps): void {
  const { ws, messageId, streamSession, injectedMessages, budgetTokens } = deps

  const totalTokens = estimateMessagesTokens(injectedMessages)
  deps.lastInjectedEstimateRef.current = totalTokens
  if (streamSession.isOpen(ws)) {
    streamSession.push(
      ws,
      JSON.stringify({
        type: 'token',
        messageId,
        tokens: totalTokens,
        budget: budgetTokens,
        dropped: deps.droppedCount
      })
    )
  }

  if (deps.internalSessionEnabled) return
  if (!(budgetTokens > 0)) return
  const remaining = Math.max(0, budgetTokens - totalTokens)
  const usagePercent = Math.round((totalTokens / budgetTokens) * 100)
  // 无自动换档时预算才是硬信号：只在达到 BUDGET_WARN_PERCENT 时给一次信息性提醒，
  // 平时不注入（避免噪音），AI 需要细节时用 self（action=status） 自查。
  if (usagePercent >= BUDGET_WARN_PERCENT) {
    injectedMessages.push({
      id: `budget_${Date.now()}`,
      role: 'system',
      content: `【上下文用量】已用 ${totalTokens}/${budgetTokens} tokens（${usagePercent}%），剩余 ${remaining}。可用于判断还能做多少事，明细可用 self（action=status） 自查。`,
      createdAt: Date.now()
    })
  }
}
