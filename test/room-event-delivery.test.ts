/**
 * 规划提示词执行窗口/事件块与事件投递确认契约测试（ADR-47）：
 * - 窗口列表、终态事件（状态、原因、预览 ≤5000、截断标注、session_query 指引）如实注入；
 * - 只有规划 LLM 成功返回且 JSON 解析成功（无 parseError）才确认投递（markDelivered）；
 * - 规划忙时事件不打断在飞轮、不并发第二个 plan；park 时 onExecutionEvent 立即唤醒补跑；
 * - 用户停止 ROOM 触发 onRoomStopped 收尾回调。
 */
import { describe, it, expect, vi } from 'vitest'
import { buildPlanPrompt, buildExecutionEventsBlock, buildExecutionWindowsBlock } from '../electron/main/room/plan-prompt'
import { createRoomRuntime } from '../electron/main/room/runtime'
import type { ExecutionAssignment } from '../shared/room/execution'

function sampleEvent(patch: Partial<ExecutionAssignment> = {}): ExecutionAssignment {
  return {
    id: 'ra_1',
    windowSessionId: 's_exec_1',
    plannerSessionId: 'planner_1',
    aiId: 1,
    instruction: '去查一下资料',
    status: 'completed',
    timeoutMs: 600000,
    queuedAt: 1,
    startedAt: 2,
    endedAt: 3,
    endReason: 'completed',
    resultPreview: '查到了三点结论',
    resultChars: 7,
    resultTruncated: false,
    notification: 'pending',
    ...patch
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('执行事件提示词块', () => {
  it('窗口列表含 id/标题/运行与排队标记；事件含状态/结束原因/预览/session_query 指引', () => {
    const wBlock = buildExecutionWindowsBlock([
      { sessionId: 's_exec_1', title: '【执行】调研', hasQueued: true, running: true, lastInstruction: '查资料', lastStatus: 'running', updatedAt: 1 }
    ])
    expect(wBlock).toContain('s_exec_1')
    expect(wBlock).toContain('【执行】调研')
    expect(wBlock).toContain('有指令正在执行')
    expect(wBlock).toContain('有排队指令')

    const eBlock = buildExecutionEventsBlock(
      [sampleEvent({ cleanupPending: true })],
      new Map([['s_exec_1', '【执行】调研']])
    )
    expect(eBlock).toContain('ra_1')
    expect(eBlock).toContain('s_exec_1')
    expect(eBlock).toContain('【执行】调研')
    expect(eBlock).toContain('查到了三点结论')
    expect(eBlock).toContain('session_query')
    expect(eBlock).toContain('未响应取消')

    const truncated = buildExecutionEventsBlock([sampleEvent({ resultPreview: 'x'.repeat(5000), resultChars: 9000, resultTruncated: true })], new Map())
    expect(truncated).toContain('已截断')
    expect(truncated.length).toBeLessThan(5600)

    const prompt = buildPlanPrompt({
      text: '看看环境',
      mode: 'immediate',
      windows: [{ sessionId: 's_exec_1', title: '【执行】调研', hasQueued: false, running: false, updatedAt: 1 }],
      events: [sampleEvent()],
      windowTitles: new Map([['s_exec_1', '【执行】调研']])
    })
    expect(prompt).toContain('【执行窗口事件')
    expect(prompt).toContain('control')
  })
})

describe('规划侧事件投递确认与唤醒规则', () => {
  function makeRt(opts: {
    planImpl: (prompt: string) => Promise<string>
    snapshotEvents: ExecutionAssignment[]
    hasPending?: () => boolean
    markDelivered?: (ids: readonly string[]) => void
    onRoomStopped?: () => void
  }) {
    const rt = createRoomRuntime({
      collect: async () => ({ ok: true, text: '平台正常' }),
      allowedTools: () => [],
      plan: (p) => opts.planImpl(p),
      dispatchAssignments: (specs) => specs.map((s) => ({ ok: true, target: s.target, windowSessionId: 's_exec_1' })),
      getExecutionSnapshot: () => ({ windows: [], events: opts.snapshotEvents, titles: new Map([['s_exec_1', '【执行】调研']]) }),
      hasPendingExecutionEvents: opts.hasPending ?? (() => false),
      markExecutionEventsDelivered: opts.markDelivered,
      onRoomStopped: opts.onRoomStopped
    })
    rt.setHostSession('host_s')
    return rt
  }

  it('JSON 解析失败（parseError）→ 不确认投递，事件保持 pending 等待重投', async () => {
    const markDelivered = vi.fn()
    const rt = makeRt({
      planImpl: async () => '这不是 JSON 计划',
      snapshotEvents: [sampleEvent()],
      markDelivered
    })
    await rt.tick()
    expect(markDelivered).not.toHaveBeenCalled()
    rt.stop()
  })

  it('LLM 抛错 → 不确认投递且标记 llmFailed', async () => {
    const markDelivered = vi.fn()
    const rt = makeRt({
      planImpl: async () => {
        throw new Error('LLM 连接超时')
      },
      snapshotEvents: [sampleEvent()],
      markDelivered
    })
    await rt.tick()
    expect(markDelivered).not.toHaveBeenCalled()
    expect(rt.getState().lastTick?.llmFailed).toBe(true)
    rt.stop()
  })

  it('LLM 成功返回合法 JSON → 确认投递这批事件 id', async () => {
    const markDelivered = vi.fn()
    const rt = makeRt({
      planImpl: async () => '{"note":"收到结果","assignments":[],"control":"wait"}',
      snapshotEvents: [sampleEvent()],
      markDelivered
    })
    await rt.tick()
    expect(markDelivered).toHaveBeenCalledWith(['ra_1'])
    rt.stop()
  })

  it('park 状态下 onExecutionEvent 立即唤醒（不经 60s 去抖仲裁器）；运行中调用不并发第二个 plan', async () => {
    let calls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let pendingLeft = true
    const rt = createRoomRuntime({
      allowedTools: () => [],
      collect: async () => ({ ok: true, text: '环境' }),
      plan: async (p) => {
        calls += 1
        if (p.includes('ra_2') || calls >= 2) {
          // 第二轮流式模拟已被消费：清空 pending 条件
          pendingLeft = false
        }
        if (calls === 1) await firstGate
        return '{"note":"ok","assignments":[],"control":"wait"}'
      },
      getExecutionSnapshot: () => ({
        windows: [],
        events: pendingLeft ? [sampleEvent({ id: 'ra_2' })] : [],
        titles: new Map()
      }),
      hasPendingExecutionEvents: () => pendingLeft
    })
    rt.setHostSession('host_s')
    rt.start()
    await vi.waitFor(() => expect(calls).toBe(1))
    // 第一轮在飞时来事件：不应并发启动第二个 plan
    rt.onExecutionEvent?.('ra_2 完成')
    await sleep(30)
    expect(calls).toBe(1)
    releaseFirst()
    // 第一轮消费了 ra_2 并把 pendingLeft 置 false（模拟 markDelivered 生效）——若事件是在第一轮快照之后才到、
    // 这里 pendingLeft 仍为 true 时 onDriveEnd 也必须立刻补跑。下面用仍 pending 的场景验证补跑：
    await sleep(30)
    rt.stop()

    // 场景 B：事件在第一轮 markDelivered 之后才到（snapshot 为空但 hasPending 为 true 的窗口边界）
    let round2SawEvent = false
    let round1Done!: () => void
    const gate1 = new Promise<void>((r) => { round1Done = r })
    let r1Finished = false
    let storePending = false
    const rt2 = createRoomRuntime({
      allowedTools: () => [],
      collect: async () => ({ ok: true, text: '环境' }),
      plan: async (p) => {
        if (round2SawEvent === false && r1Finished && p.includes('ra_9')) round2SawEvent = true
        if (!r1Finished) await gate1
        return '{"note":"ok","assignments":[],"control":"wait"}'
      },
      getExecutionSnapshot: () => ({
        windows: [],
        events: storePending && r1Finished ? [sampleEvent({ id: 'ra_9' })] : [],
        titles: new Map()
      }),
      markExecutionEventsDelivered: () => {
        storePending = false
      },
      hasPendingExecutionEvents: () => storePending
    })
    rt2.setHostSession('host_s')
    rt2.start()
    await sleep(20)
    // 第一轮在飞期间外部事件到达：当前轮不打断，结束后补跑一轮看到事件
    storePending = true
    rt2.onExecutionEvent?.('ra_9 完成')
    r1Finished = true
    round1Done()
    await vi.waitFor(() => expect(round2SawEvent).toBe(true), { timeout: 2000 })
    rt2.stop()
  })

  it('用户停止 ROOM 触发 onRoomStopped（取消在跑执行任务）', async () => {
    const onRoomStopped = vi.fn()
    const rt = makeRt({
      planImpl: async () => '{"assignments":[],"control":"wait"}',
      snapshotEvents: [],
      onRoomStopped
    })
    rt.start()
    rt.stop()
    expect(onRoomStopped).toHaveBeenCalledTimes(1)
  })
})
