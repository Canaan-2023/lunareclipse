/**
 * @category 测试
 * @summary self 的自主模式启停必须经 RoomLoopSupervisor（引用计数 + 停由主进程唯一 owner 管）
 * 为什么存在：server-ctx 直接拿房间运行时 start()/stop() 会绕过 supervisor 的引用计数——self 开的循环
 * 不在 held 表里，界面侧 acquire/release/stopAi 与 self 的认知互相矛盾，「无残留定时器」门禁也失去唯一 owner。
 * 不删理由：守的是自主循环生命周期的单一 owner（P0-3），删掉即幽灵循环回归。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { RoomRuntime } from '../electron/main/room/runtime'
import { setRoomRuntime, stopAllRoomRuntimes } from '../electron/main/room/runtime'
import {
  createRoomLoopSupervisor,
  setRoomLoopSupervisor
} from '../electron/main/room/loop-supervisor'
import { createServerCtx } from '../electron/main/api/server-ctx'
import { serviceRefs } from '../electron/main/api/service-refs'
import type { ToolContext } from '../electron/main/tools/base-tool'

const UID = 7

function makeRuntime(): RoomRuntime & {
  startCalls: number
  stopCalls: number
  host: string | null
} {
  const rt = {
    startCalls: 0,
    stopCalls: 0,
    host: null as string | null,
    start: () => {
      rt.startCalls += 1
    },
    stop: () => {
      rt.stopCalls += 1
    },
    isRunning: () => rt.startCalls > rt.stopCalls,
    standby: () => undefined,
    resetSensorPolicy: () => ({ ok: true }),
    wake: () => undefined,
    setHostSession: (s: string | null) => {
      rt.host = s
    },
    onUserMessage: () => ({ ok: true }),
    tick: async () => ({ phase: 'idle' as const, acted: false, executions: [] }),
    getState: () => ({
      running: rt.startCalls > rt.stopCalls,
      phase: rt.startCalls > rt.stopCalls ? ('idle' as const) : ('stopped' as const),
      ...(rt.host ? { hostSessionId: rt.host } : {}),
      events: [],
      avatarRev: 0
    })
  }
  return rt
}

/** 只给 createServerCtx 构造时真正会用到的依赖；paths getter 不触发（不读 ctx.paths） */
function makeServerCtx(): ToolContext {
  const cfg = { llm: { provider: 'custom', model: 'm' }, frontendToolPolicy: { tools: {} } }
  return createServerCtx({
    toolCtx: {},
    configStore: {
      getEffective: () => cfg,
      get: () => cfg,
      save: () => {},
      notifyEffectiveChange: () => true
    } as never,
    sessionStore: { get: () => null } as never,
    userStore: { getCurrentUser: () => ({ UID }) } as never,
    dataPaths: {} as never,
    resolveSessionAiId: () => 1,
    subAgentApproval: {} as never,
    toolExecutorsRef: { current: [] },
    subAgentManagerRef: { current: null },
    skillLoader: {} as never,
    hookManager: { isLoaded: () => false } as never,
    getCronScheduler: () => null,
    toolPaths: null,
    lastInjectedEstimateRef: { current: null },
    getBudgetTokens: () => 1000
  })
}

afterEach(() => {
  setRoomLoopSupervisor(null)
  serviceRefs.roomLoopRef = null
  stopAllRoomRuntimes()
})

describe('server-ctx：self 自主模式经 RoomLoopSupervisor', () => {
  it('autonomy=true → acquire（绑定当前会话为承载会话）并计入引用；status 读到同一份运行态', async () => {
    const rt = makeRuntime()
    setRoomRuntime({ uid: UID, aiId: 1 }, rt)
    const sup = createRoomLoopSupervisor({ ensureRuntime: () => rt, getCurrentUid: () => UID })
    setRoomLoopSupervisor(sup)
    // bootstrap/room-runtime 装配时会登记 provider（api/ 不直连房间域）
    serviceRefs.roomLoopRef = () => sup
    const ctx = makeServerCtx()
    ctx.sessionId = 'host-sess'

    const on = (await ctx.setAutonomyMode!(true)) as Record<string, unknown>
    expect(on.ok).toBe(true)
    expect(rt.startCalls).toBe(1)
    expect(rt.host).toBe('host-sess')
    expect(sup.refCount(1)).toBe(1)

    const st = ctx.getAutonomyStatus!()
    expect(st).toMatchObject({ available: true, running: true, refCount: 1, phase: 'idle', hostSessionId: 'host-sess' })
  })

  it('autonomy=false → stopAi：连同其他持有者一起停，引用清零', async () => {
    const rt = makeRuntime()
    setRoomRuntime({ uid: UID, aiId: 1 }, rt)
    const sup = createRoomLoopSupervisor({ ensureRuntime: () => rt, getCurrentUid: () => UID })
    setRoomLoopSupervisor(sup)
    serviceRefs.roomLoopRef = () => sup
    const ctx = makeServerCtx()
    // 界面侧先持有一份
    sup.acquire(1)
    expect(sup.refCount(1)).toBe(1)

    const off = (await ctx.setAutonomyMode!(false)) as Record<string, unknown>
    expect(off.ok).toBe(true)
    expect(rt.stopCalls).toBe(1)
    expect(sup.refCount(1)).toBe(0)
    expect(ctx.getAutonomyStatus!()).toMatchObject({ running: false, phase: 'stopped' })
  })

  it('supervisor 未装配：启停都给出明确错误，状态标记不可用（不静默成功）', async () => {
    const ctx = makeServerCtx()
    const off = (await ctx.setAutonomyMode!(true)) as Record<string, unknown>
    expect(off.ok).toBe(false)
    expect(String(off.error)).toContain('未装配')
    expect(ctx.getAutonomyStatus!()).toMatchObject({ available: false })
  })
})
