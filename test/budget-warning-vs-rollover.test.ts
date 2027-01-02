/**
 * 预算提醒与自动换档不许互相打架。
 *
 * 为什么存在：内部会话开着时，会话长到一个预算上限会自动换档（新档案承接，上下文不丢）。
 * 此时再给 AI 追加「已用 X/Y，请提醒用户开新会话」这类提示，等于让人做一件系统马上会自动做的事，
 * 而且换档后这个数字立刻归零——提示既误导又多余。内部会话关掉时没有自动换档，提示才是唯一信号。
 * 作用：钉住 applyBudgetWarnings 的两条口径——开启时不注入提示（估算帧照发），关闭时 80% 才注入。
 */
import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { estimateMessagesTokens } from '@shared/utils/token-estimate'
import { applyBudgetWarnings } from '../electron/main/api/stream/budget'

const usage = (): ChatMessage[] => [{ id: 'u1', role: 'user', content: 'x'.repeat(4000), createdAt: 1 }]
const usageTokens = estimateMessagesTokens(usage())

function makeDeps(budgetTokens: number, internalSessionEnabled: boolean) {
  const pushed: string[] = []
  const streamSession = {
    isOpen: () => true,
    push: (_ws: unknown, payload: string) => pushed.push(payload)
  }
  const injectedMessages = usage()
  return {
    deps: {
      ws: {} as never,
      messageId: 'm1',
      streamSession: streamSession as never,
      injectedMessages,
      budgetTokens,
      lastInjectedEstimateRef: { current: null as number | null },
      droppedCount: 0,
      internalSessionEnabled
    },
    injectedMessages,
    pushed
  }
}

const percentOf = (budgetTokens: number): number => Math.round((usageTokens / budgetTokens) * 100)

describe('上下文预算提示', () => {
  it('内部会话开启（自动换档可用）→ 任何用量都不注入「开新会话」提示，但估算帧照发', () => {
    const { deps, injectedMessages, pushed } = makeDeps(Math.ceil(usageTokens / 0.95), true)
    applyBudgetWarnings(deps as never)
    expect(injectedMessages).toHaveLength(1)
    expect(injectedMessages[0].id).toBe('u1')
    expect(pushed).toHaveLength(1)
    expect(JSON.parse(pushed[0]).type).toBe('token')
  })

  it('内部会话关闭 → 到 80% 才注入提示，数字按 contextBudgetTokens 算', () => {
    const belowBudget = Math.ceil(usageTokens / 0.79)
    const below = makeDeps(belowBudget, false)
    applyBudgetWarnings(below.deps as never)
    expect(percentOf(belowBudget)).toBeLessThan(80)
    expect(below.injectedMessages).toHaveLength(1)

    const atBudget = Math.floor(usageTokens / 0.85)
    const at = makeDeps(atBudget, false)
    applyBudgetWarnings(at.deps as never)
    expect(at.injectedMessages).toHaveLength(2)
    const warn = at.injectedMessages[1]
    expect(warn.role).toBe('system')
    expect(warn.content).toContain(`/${atBudget}`)
    expect(warn.content).toContain(`${percentOf(atBudget)}%`)
    expect(warn.content).not.toContain('96000')
    // 有自动换档能用时不该叫用户去开新会话
    expect(warn.content).not.toContain('开新会话')
  })

  it('估算帧始终写回 lastInjectedEstimateRef（前端用量条依赖它）', () => {
    const { deps } = makeDeps(10000, true)
    applyBudgetWarnings(deps as never)
    expect(deps.lastInjectedEstimateRef.current).toBe(usageTokens)
  })
})
