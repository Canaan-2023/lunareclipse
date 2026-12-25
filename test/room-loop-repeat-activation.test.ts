/**
 * 重复派活的跨激活上下文 + control=continue 自驱下的收束与宏任务不饥饿（ADR-47 修订）。
 */
import { describe, it, expect, vi } from 'vitest'
import { createAutonomousLoop } from '../electron/main/room/loop'

const SAME = { target: 'new', instruction: '读 a' }

describe('repeat 上下文跨激活保留（不是「每次醒来都重新开始」）', () => {
  it('第一次激活 park 后，第二次激活仍收到 repeat 事实；显式 repeat=continue 才再下发', async () => {
    const repeatSeen: Array<number | undefined> = []
    let calls = 0
    let dispatched = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async ({ repeat }) => {
        calls += 1
        repeatSeen.push(repeat?.count)
        if (calls === 1) return { assignments: [SAME], control: 'continue' as const } // 第 1 轮下发并继续
        if (calls === 2) return { assignments: [SAME], control: 'wait' as const } // 第 2 轮相同 → park(repeat)
        if (calls === 3) return { assignments: [SAME], repeat: 'continue' as const, control: 'continue' as const }
        return { assignments: [], control: 'wait' as const, note: '这一段做完了' }
      },
      dispatch: (specs) => {
        dispatched += specs.length
        return specs.map((s) => ({ ok: true, target: s.target }))
      },
      now: () => 0
    })

    loop.start()
    await vi.waitFor(() => expect(calls).toBe(2))
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toBe(2)
    expect(dispatched).toBe(1)
    expect(repeatSeen[1]).toBe(1)

    loop.start()
    await vi.waitFor(() => expect(calls).toBe(4))
    expect(repeatSeen[2]).toBe(2)
    expect(dispatched).toBe(2)
  })

  it('repeat=stop 不执行派活，并把上下文清零（下一次是新的开始）', async () => {
    const repeatSeen: Array<number | undefined> = []
    let calls = 0
    let dispatched = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async ({ repeat }) => {
        calls += 1
        repeatSeen.push(repeat?.count)
        if (calls === 3) return { assignments: [SAME], repeat: 'stop' as const }
        return { assignments: [SAME], control: 'continue' as const }
      },
      dispatch: (specs) => {
        dispatched += specs.length
        return specs.map((s) => ({ ok: true, target: s.target }))
      },
      now: () => 0
    })

    loop.start()
    await vi.waitFor(() => expect(calls).toBe(2))
    await new Promise((r) => setTimeout(r, 20))
    expect(dispatched).toBe(1)

    loop.start()
    await vi.waitFor(() => expect(calls).toBe(3))
    await new Promise((r) => setTimeout(r, 20))
    expect(dispatched).toBe(1)
    expect(repeatSeen[2]).toBe(2)

    loop.start()
    await vi.waitFor(() => expect(dispatched).toBe(2))
    await new Promise((r) => setTimeout(r, 20))
    expect(repeatSeen[3]).toBeUndefined()
    expect(repeatSeen[4]).toBe(1)
  })
})

describe('无轮数上限：驱动停得住、不饿死宏任务', () => {
  it('跑到第 50 轮由 stop() 收束：没有 12 轮上限，且 setTimeout 能正常执行', async () => {
    let calls = 0
    let dispatched = 0
    let macrotaskRan = false
    const disarm: { fn: (() => void) | null } = { fn: null }
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        calls += 1
        if (calls >= 50) disarm.fn?.()
        return { assignments: [{ target: 'new', instruction: `派活${calls}` }], control: 'continue' as const }
      },
      dispatch: (specs) => {
        dispatched += specs.length
        return specs.map((s) => ({ ok: true, target: s.target }))
      },
      now: () => 0
    })

    setTimeout(() => {
      macrotaskRan = true
    }, 0)
    disarm.fn = loop.start()

    await vi.waitFor(() => expect(macrotaskRan).toBe(true), { timeout: 5_000 })
    await new Promise((r) => setTimeout(r, 30))
    const settled = calls
    expect(settled).toBe(50)
    expect(dispatched).toBe(50)

    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toBe(settled)
  })

  it('重复派活未声明 repeat=continue：即使 control=continue 驱动也 park（无上限 ≠ 无限空转）', async () => {
    let calls = 0
    const loop = createAutonomousLoop({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        calls += 1
        return { assignments: [SAME], control: 'continue' as const }
      },
      dispatch: (specs) => specs.map((s) => ({ ok: true, target: s.target })),
      now: () => 0
    })
    loop.start()
    await vi.waitFor(() => expect(calls).toBe(2))
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toBe(2)
  })
})
