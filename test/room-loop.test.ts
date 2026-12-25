/**
 * ROOM 自主循环 + 迁移（B6）回归测试。
 *
 * 为什么存在：分诊规则（「不能所有的都跑长线不看即时性」）与迁移白名单（越界即拒）都是
 * 静默坏掉的类型——跑偏了不会有任何报错，只会让自主模式行为不对。必须有回归网。
 *
 * 覆盖：分诊规则优先级 / 特征提取 / 循环链路（采集失败→idle、即时不召回、长线先召回、
 * 规划空→idle、有动作→逐条执行）/ 迁移门控（未授予、白名单内、越界、传输失败）。
 */
import { describe, it, expect, vi } from 'vitest'
import type { PolicyDecision, PolicyRequest, SecurityGrants } from '../shared/types/permission'
import { suggestMode, extractTriageFeatures, LONG_TERM_INPUT_CHARS } from '../electron/main/room/triage'
import { createAutonomousLoop } from '../electron/main/room/loop'
import { migrateTask, type MigrationPlan } from '../electron/main/room/migration'

const BASE = {
  inputChars: 10,
  longTermIntent: false,
  immediateIntent: false,
  recentLongTerm: false,
  hasOpenPlan: false
}

describe('分诊：即时/长线规则优先级', () => {
  it('默认即时', () => {
    expect(suggestMode(BASE).mode).toBe('immediate')
  })

  it('即时意图优先于长期意图（「不能所有的都跑长线不看即时性」）', () => {
    const r = suggestMode({ ...BASE, immediateIntent: true, longTermIntent: true })
    expect(r.mode).toBe('immediate')
    expect(r.reason).toContain('即时')
  })

  it('刚做过长线 → 本次即时（防连续长思考）', () => {
    expect(suggestMode({ ...BASE, recentLongTerm: true, longTermIntent: true }).mode).toBe('immediate')
  })

  it('长期意图 / 大体积 / 有未完成计划 → 长线', () => {
    expect(suggestMode({ ...BASE, longTermIntent: true }).mode).toBe('long-term')
    expect(suggestMode({ ...BASE, inputChars: LONG_TERM_INPUT_CHARS + 1 }).mode).toBe('long-term')
    expect(suggestMode({ ...BASE, hasOpenPlan: true }).mode).toBe('long-term')
  })

  it('extractTriageFeatures：词表命中与体积', () => {
    const f = extractTriageFeatures('帮我分析一下这个方案的长期影响')
    expect(f.longTermIntent).toBe(true)
    expect(f.inputChars).toBeGreaterThan(0)
    const g = extractTriageFeatures('现在的状态怎么样')
    expect(g.immediateIntent).toBe(true)
  })
})

describe('自主循环：链路与分诊联动（ADR-47 assignments/dispatch）', () => {
  function makeLoop(opts: { text?: string; planCount?: number } = {}) {
    const events: string[] = []
    const dispatched: Array<{ target: string; instruction: string }> = []
    let recallCalled = 0
    const loop = createAutonomousLoop({
      collect: async () => (opts.text === undefined ? { ok: false, error: '采集被拒' } : { ok: true, text: opts.text }),
      recall: async () => {
        recallCalled++
        return { text: '记忆召回内容' }
      },
      plan: async ({ mode, recalled }) => {
        events.push(`plan:${mode}:${recalled ? 'recalled' : 'norecall'}`)
        const n = opts.planCount ?? 0
        return n === 0
          ? { assignments: [], note: '无动作' }
          : {
              assignments: Array.from({ length: n }, (_, i) => ({ target: 'new', instruction: `任务${i}` })),
              control: 'wait' as const
            }
      },
      dispatch: (specs) => {
        for (const s of specs) dispatched.push({ target: s.target, instruction: s.instruction })
        return specs.map((s) => ({ ok: true, target: s.target, windowSessionId: `w_${s.instruction}` }))
      },
      onEvent: (ev) => events.push(ev.phase),
      now: () => 0
    })
    return { loop, events, dispatched, recallCalls: () => recallCalled }
  }

  it('采集失败 → idle，不进入规划', async () => {
    const h = makeLoop()
    const r = await h.loop.tick()
    expect(r.phase).toBe('idle')
    expect(r.acted).toBe(false)
    expect(h.events).not.toContain('plan')
  })

  it('用户消息与采集器并列：采集失败也能进入规划（文本含【用户刚说的话】）', async () => {
    let planned = ''
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: false, error: '采集被拒' }),
      consumeUserInput: () => '你能看到我吗？',
      hasPendingInput: () => false,
      plan: async ({ text }) => {
        planned = text
        return { assignments: [], note: '收到' }
      },
      now: () => 0
    })
    const r = await loop.tick()
    expect(planned).toContain('【用户刚说的话】')
    expect(planned).toContain('你能看到我吗？')
    expect(r.phase).toBe('idle')
  })

  it('待投递的执行事件即使采集为空也能进入规划（不被 no-input 吞掉）', async () => {
    let planned = ''
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: false, error: '无环境输入' }),
      hasPendingEvents: () => true,
      plan: async ({ text }) => {
        planned = text
        return { assignments: [], control: 'wait' }
      },
      now: () => 0
    })
    const r = await loop.tick()
    expect(planned).toBeTruthy()
    expect(r.idleReason).not.toBe('no-input')
  })

  it('即时模式 → 不召回记忆', async () => {
    const h = makeLoop({ text: '现在的状态怎么样', planCount: 1 })
    const r = await h.loop.tick()
    expect(r.mode).toBe('immediate')
    expect(h.recallCalls()).toBe(0)
    expect(h.events).toContain('plan:immediate:norecall')
  })

  it('长线模式 → 先召回记忆再规划', async () => {
    const h = makeLoop({ text: '帮我分析这个方案的长期影响', planCount: 1 })
    const r = await h.loop.tick()
    expect(r.mode).toBe('long-term')
    expect(h.recallCalls()).toBe(1)
    expect(h.events).toContain('recall')
    expect(h.events).toContain('plan:long-term:recalled')
  })

  it('规划无派活 → idle(no-action)', async () => {
    const h = makeLoop({ text: '现在的状态怎么样', planCount: 0 })
    const r = await h.loop.tick()
    expect(r.phase).toBe('idle')
    expect(r.acted).toBe(false)
    expect(r.idleReason).toBe('no-action')
  })

  it('有派活 → 下发给执行窗口并回传受理结果（control=wait 标记 waiting-execution）', async () => {
    const h = makeLoop({ text: '现在的状态怎么样', planCount: 3 })
    const r = await h.loop.tick()
    expect(r.phase).toBe('execute')
    expect(r.acted).toBe(true)
    expect(h.dispatched).toHaveLength(3)
    expect(r.executions).toHaveLength(3)
    expect(r.idleReason).toBe('waiting-execution')
    expect(r.control).toBe('wait')
  })

  it('连续长线后自动回落即时（recentLongTerm 生效）', async () => {
    const h = makeLoop({ text: '帮我分析这个方案的长期影响', planCount: 0 })
    const first = await h.loop.tick()
    expect(first.mode).toBe('long-term')
    const second = await h.loop.tick()
    expect(second.mode).toBe('immediate')
    expect(second.triageReason).toContain('刚做过长线')
  })
})

describe('自主循环：重复派活与 control 自决', () => {
  function makeLoop(
    plan: (repeat?: { signature: string; count: number }) => {
      assignments: Array<{ target: string; instruction: string }>
      repeat?: 'continue' | 'stop'
      control?: 'wait' | 'continue'
    }
  ): { loop: ReturnType<typeof createAutonomousLoop>; dispatched: () => number } {
    let n = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async ({ repeat }) => plan(repeat),
      dispatch: (specs) => {
        n += specs.length
        return specs.map((s) => ({ ok: true, target: s.target }))
      },
      now: () => 0
    })
    return { loop, dispatched: () => n }
  }

  it('相同派活第二次没有 repeat=continue → 不重复下发，转入 idle(repeat)', async () => {
    const same = { target: 'new', instruction: '读 a' }
    const h = makeLoop(() => ({ assignments: [same] }))
    expect((await h.loop.tick()).phase).toBe('execute')
    const r = await h.loop.tick()
    expect(r.phase).toBe('idle')
    expect(r.idleReason).toBe('repeat')
    expect(h.dispatched()).toBe(1)
  })

  it('目标与指令相同即同一派活（不能靠换行首尾空白绕过）', async () => {
    const h = makeLoop(() => ({ assignments: [{ target: 'new', instruction: '读 a' }] }))
    expect((await h.loop.tick()).phase).toBe('execute')
    expect((await h.loop.tick()).idleReason).toBe('repeat')
    expect(h.dispatched()).toBe(1)
  })

  it('相同派活显式 repeat=continue + control=continue → 继续下发（次数由 AI 决定）', async () => {
    const same = { target: 'new', instruction: '读 a' }
    const h = makeLoop(() => ({ assignments: [same], repeat: 'continue', control: 'continue' }))
    for (let i = 0; i < 6; i += 1) expect((await h.loop.tick()).phase).toBe('execute')
    expect(h.dispatched()).toBe(6)
  })

  it('规划前收到事实：上一轮相同签名 + 连续次数', async () => {
    const same = { target: 'new', instruction: '读文件a' }
    const seen: Array<{ signature: string; count: number } | undefined> = []
    const h = makeLoop((repeat) => {
      seen.push(repeat)
      return { assignments: [same] }
    })
    await h.loop.tick()
    await h.loop.tick()
    expect(seen[0]).toBeUndefined()
    expect(seen[1]?.count).toBe(1)
    expect(seen[1]?.signature).toContain('读文件a')
  })

  it('指令变化就重新开始（不同指令是不同派活）', async () => {
    let i = 0
    const h = makeLoop(() => ({
      assignments: [{ target: 'new', instruction: `读第${(i += 1)}个文件` }]
    }))
    for (let k = 0; k < 6; k += 1) expect((await h.loop.tick()).phase).toBe('execute')
    expect(h.dispatched()).toBe(6)
  })

  it('中间出现无派活 → 重复上下文归零（下一次是新的开始）', async () => {
    let mode: 'same' | 'none' = 'same'
    const same = { target: 'new', instruction: '读 a' }
    const h = makeLoop(() => (mode === 'none' ? { assignments: [] } : { assignments: [same] }))
    await h.loop.tick()
    mode = 'none'
    expect((await h.loop.tick()).idleReason).toBe('no-action')
    mode = 'same'
    expect((await h.loop.tick()).phase).toBe('execute')
    expect(h.dispatched()).toBe(2)
  })

  it('AI 显式 repeat=stop → 不执行并收束', async () => {
    const h = makeLoop(() => ({
      assignments: [{ target: 'new', instruction: '读 a' }],
      repeat: 'stop'
    }))
    const r = await h.loop.tick()
    expect(r.phase).toBe('idle')
    expect(r.idleReason).toBe('no-action')
    expect(h.dispatched()).toBe(0)
  })

  it('派发全部被拒且 control=wait（默认）→ 驱动 park 不再续轮', async () => {
    let plans = 0
    let dispatched = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        plans += 1
        return { assignments: [{ target: 's_bad', instruction: `任务${plans}` }] }
      },
      dispatch: (specs) => {
        dispatched += specs.length
        return specs.map((s) => ({ ok: false, target: s.target, error: 'denied' }))
      },
      now: () => 0
    })
    const stop = loop.start()
    await vi.waitFor(() => expect(dispatched).toBeGreaterThanOrEqual(1))
    await new Promise((r) => setTimeout(r, 20))
    stop()
    expect(dispatched).toBe(1)
    expect(plans).toBe(1)
  })

  it('没有「单次激活最多几轮」：control=continue 就一直规划，AI 改选 wait 才停（无 12 轮上限）', async () => {
    let plans = 0
    let dispatched = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        plans += 1
        if (plans > 20) return { assignments: [], control: 'wait' as const, note: '这一段做完了' }
        return { assignments: [{ target: 'new', instruction: `派活${plans}` }], control: 'continue' as const }
      },
      dispatch: (specs) => {
        dispatched += specs.length
        return specs.map((s) => ({ ok: true, target: s.target }))
      },
      now: () => 0
    })
    loop.start()
    await new Promise((r) => setTimeout(r, 150))
    expect(plans).toBe(21)
    expect(dispatched).toBe(20)
    expect(dispatched).toBeGreaterThan(12)
  })
})

describe('迁移：t1.migrate 门控（白名单越界即拒）', () => {
  const PLAN: MigrationPlan = { taskId: 't1', fromNode: 1, toNode: 2, payload: { step: 3 } }

  function makeDeps(grants: SecurityGrants, sendOk = true) {
    const calls: PolicyRequest[] = []
    const sent: MigrationPlan[] = []
    const evaluate = (req: PolicyRequest): PolicyDecision => {
      calls.push(req)
      const g = grants.grants['t1.migrate']
      const node = req.scope?.nodes?.[0]
      const inScope = g != null && node != null && (g.scope?.nodes ?? []).includes(node)
      return {
        allowed: inScope,
        tier: 'T1',
        code: inScope ? 'allowed' : g ? 't1_out_of_scope' : 't1_not_granted',
        reason: inScope ? 'ok' : g ? `越界：nodes 中的 ${String(node)} 不在授权范围内` : 't1.migrate 未授予',
        auditId: 'a'
      }
    }
    return {
      deps: { evaluate, send: async (p: MigrationPlan) => { sent.push(p); return { ok: sendOk, error: sendOk ? undefined : '网络失败' } } },
      calls,
      sent
    }
  }

  it('未授予 → 拒绝且不发送', async () => {
    const h = makeDeps({ grants: {} })
    const r = await migrateTask(PLAN, h.deps)
    expect(r.ok).toBe(false)
    expect(h.sent).toHaveLength(0)
  })

  it('白名单内 → 发送成功', async () => {
    const h = makeDeps({ grants: { 't1.migrate': { key: 't1.migrate', grantedAt: 1, scope: { nodes: ['2', '3'] } } } })
    const r = await migrateTask(PLAN, h.deps)
    expect(r.ok).toBe(true)
    expect(h.sent).toHaveLength(1)
  })

  it('越界（目标不在白名单）→ 拒绝且不发送', async () => {
    const h = makeDeps({ grants: { 't1.migrate': { key: 't1.migrate', grantedAt: 1, scope: { nodes: ['9'] } } } })
    const r = await migrateTask(PLAN, h.deps)
    expect(r.ok).toBe(false)
    expect(r.decision.code).toBe('t1_out_of_scope')
    expect(h.sent).toHaveLength(0)
  })

  it('传输失败 → 保留放行裁决 + 错误原因', async () => {
    const h = makeDeps({ grants: { 't1.migrate': { key: 't1.migrate', grantedAt: 1, scope: { nodes: ['2'] } } } }, false)
    const r = await migrateTask(PLAN, h.deps)
    expect(r.ok).toBe(false)
    expect(r.decision.allowed).toBe(true)
    expect(r.error).toContain('网络失败')
  })
})
