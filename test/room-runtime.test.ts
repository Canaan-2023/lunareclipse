/**
 * ROOM 规划解析 + 运行时（B8）回归测试。
 *
 * 为什么存在：「AI 文本 → 结构化动作」的转换是自主模式的**安全咽喉**——转错一个字段就可能
 * 执行不该执行的动作。工具白名单过滤是这条咽喉的闸门，必须有回归网。
 *
 * 覆盖：JSON 抽取（围栏块 / 裸对象 / 无）/ 解析（合法、白名单外丢弃、缺 tool 丢弃、actions 别名、
 * 无 JSON 报错）/ 召回块与提示词形状 / 运行时（注入 fake 依赖跑通一条链路）。
 */
import { describe, it, expect, vi } from 'vitest'
import { extractJsonObject, parsePlan } from '../electron/main/room/plan'
import {
  buildTreeIndexBlock,
  buildPlanPrompt,
  createRoomRuntime,
  type RoomRuntimeDeps,
  type RoomTimers
} from '../electron/main/room/runtime'

const TOOLS = ['read', 'write', 'glob']

/**
 * 这些用例都假设「自主模式已在某个会话里开启」：默认绑定承载会话（0.53.18）。
 * 未绑定时运行时不规划（见 room-tree-index.test.ts），故不能省。
 */
function makeRuntime(deps: RoomRuntimeDeps) {
  const rt = createRoomRuntime(deps)
  rt.setHostSession('chat-1')
  return rt
}

describe('extractJsonObject', () => {
  it('优先取围栏代码块', () => {
    const t = '前言\n```json\n{"decisions":[]}\n```\n后记'
    expect(JSON.parse(extractJsonObject(t)!)).toEqual({ decisions: [] })
  })

  it('无围栏时取第一个平衡的 {...}', () => {
    const t = '说明 {"note":"a","decisions":[{"tool":"read"}]} 结束'
    expect(JSON.parse(extractJsonObject(t)!)).toEqual({ note: 'a', decisions: [{ tool: 'read' }] })
  })

  it('无 JSON → null', () => {
    expect(extractJsonObject('没有计划')).toBeNull()
  })
})

describe('parsePlan：assignments / control 契约（ADR-47）', () => {
  it('合法 assignments → 结构化 target/title/instruction/timeoutMs，control 透传', () => {
    const r = parsePlan(
      '{"note":"查一下","assignments":[{"target":"s_1","title":"查资料","instruction":"查 a 并汇报","timeoutMs":120000}],"control":"continue"}',
      TOOLS
    )
    expect(r.parseError).toBeUndefined()
    expect(r.note).toBe('查一下')
    expect(r.control).toBe('continue')
    expect(r.assignments).toEqual([{ target: 's_1', title: '查资料', instruction: '查 a 并汇报', timeoutMs: 120000 }])
    expect(r.dropped).toEqual([])
  })

  it('control 缺省与非法值一律回落 wait（默认由系统挂起而非空转）', () => {
    expect(parsePlan('{"assignments":[{"target":"new","instruction":"做"}]}').control).toBe('wait')
    expect(parsePlan('{"control":"forever"}').control).toBe('wait')
    expect(parsePlan('{"control":"continue"}').control).toBe('continue')
  })

  it('target 缺省为 new；空 instruction 丢弃并说明原因', () => {
    const r = parsePlan('{"assignments":[{"instruction":"只给指令"},{"target":"new","instruction":"   "} ]}')
    expect(r.assignments).toHaveLength(1)
    expect(r.assignments[0].target).toBe('new')
    expect(r.dropped[0]).toContain('instruction')
  })

  it('旧契约 decisions / actions / landing 一律停用并写入 dropped，绝不执行', () => {
    const r = parsePlan('{"decisions":[{"tool":"read"}],"actions":[{"tool":"glob"}],"landing":{"action":"continue","internalId":"is_1"}}', TOOLS)
    expect(r.assignments).toEqual([])
    expect(r.dropped.some((d) => d.includes('decisions'))).toBe(true)
    expect(r.dropped.some((d) => d.includes('actions'))).toBe(true)
    expect(r.dropped.some((d) => d.includes('landing'))).toBe(true)
  })

  it('timeoutMs 小于 1000 或非数字时不带入（走执行管理器默认值）', () => {
    const r = parsePlan('{"assignments":[{"target":"new","instruction":"x","timeoutMs":50}]}')
    expect(r.assignments[0].timeoutMs).toBeUndefined()
  })

  it('无 JSON → parseError，assignments 空', () => {
    const r = parsePlan('我什么也不做', TOOLS)
    expect(r.parseError).toBeTruthy()
    expect(r.assignments).toHaveLength(0)
  })
})

describe('parsePlan：直播回复 / 房间动作（闭集）', () => {
  const TOOLS = ['read']

  it('reply 去空白并截断；scene 合法时透传', () => {
    const r = parsePlan('{"reply":"  我在。 ","scene":{"zone":"plan","action":"observe"},"decisions":[]}', TOOLS)
    expect(r.reply).toBe('我在。')
    expect(r.scene).toEqual({ zone: 'plan', action: 'observe' })
  })

  it('未知 zone → scene 丢弃（不影响 decisions）；未知 action → 回落 walk', () => {
    expect(parsePlan('{"scene":{"zone":"moon"}}', TOOLS).scene).toBeUndefined()
    expect(parsePlan('{"scene":{"zone":"work","action":"fly"}}', TOOLS).scene).toEqual({ zone: 'work', action: 'walk' })
  })

  it('reply 不是字符串 → 不写；空 reply → 不写', () => {
    expect(parsePlan('{"reply":123}', TOOLS).reply).toBeUndefined()
    expect(parsePlan('{"reply":"   "}', TOOLS).reply).toBeUndefined()
  })
})

describe('平铺会话目录与规划提示词', () => {
  it('buildTreeIndexBlock：只渲染索引库路径和当前档案，不列其他摘要或树状态', () => {
    expect(buildTreeIndexBlock(null)).toBe('')
    const block = buildTreeIndexBlock({
      sessionId: 'chat-1', activeId: 'is_a', indexFile: '/chat-1/ai/index.db',
      sessions: [{ id: 'is_a', title: 'T1', updatedAt: 1 }, { id: 'is_b', title: 'T2', updatedAt: 2 }]
    })
    expect(block).toContain('【会话索引库】')
    expect(block).toContain('/chat-1/ai/index.db')
    expect(block).toContain('T1（is_a）')
    expect(block).not.toContain('T2')
    expect(block).not.toContain('逆生树')
  })

  it('空域也渲染索引库路径和自动建档说明', () => {
    const block = buildTreeIndexBlock({ sessionId: 'chat-1', activeId: null, indexFile: '/index.db', sessions: [] })
    expect(block).toContain('/index.db')
    expect(block).toContain('后续对话会自动建立第一份档案')
  })

  it('buildPlanPrompt：无目录时不注入路径；有目录时带索引库路径与 session_query 查询指引', () => {
    const p = buildPlanPrompt({ text: '环境正常', mode: 'immediate', allowedTools: ['read'] })
    expect(p).toContain('环境正常')
    expect(p).not.toContain('库文件：')
    const withIndex = buildPlanPrompt({
      text: 'x', mode: 'immediate', allowedTools: [],
      tree: { sessionId: 'chat-1', activeId: 'is_a', indexFile: '/index.db', sessions: [{ id: 'is_a', title: 'T', updatedAt: 1 }] }
    })
    expect(withIndex).toContain('【会话索引库】')
    expect(withIndex).toContain('/index.db')
    expect(withIndex).toContain('session_query')
    expect(withIndex).not.toContain('可写尾端分叉')
    expect(withIndex).toContain('已停用')
  })

  it('局部更新感知策略前注入当前策略', () => {
    const withPolicy = buildPlanPrompt({
      text: 'x', mode: 'immediate', allowedTools: [],
      sensorPolicy: { enabled: true, mute: ['cpu'], intervalMs: 60_000 }
    })
    expect(withPolicy).toContain('【当前感知策略】')
    expect(withPolicy).toContain('屏蔽 CPU')
    expect(withPolicy).toContain('"mute":["cpu"]')
  })

  it('buildPlanPrompt：前置规划指令段——self 模式（不传 preplanInstruction）逐字无该段；传入才出现', () => {
    // 缺省路径零变化（前置规划功能的硬红线：未启用时与引入前逐字一致）
    const self = buildPlanPrompt({ text: 'x', mode: 'immediate', allowedTools: [] })
    expect(self).not.toContain('【前置规划】')

    const withPreplan = buildPlanPrompt({
      text: 'x',
      mode: 'immediate',
      allowedTools: [],
      preplanInstruction: '先整理记忆区'
    })
    expect(withPreplan).toContain('【前置规划】')
    expect(withPreplan).toContain('先整理记忆区')
    // 边界语义：前置规划的方向是建议，最终判断权在主AI
    expect(withPreplan).toContain('建议，不是命令')
    // 护栏（0.54）：前置规划是内部参考，不得被当成对用户说的话（否则用户会以为「规划在回我」）
    expect(withPreplan).toContain('不要把它原样或换种说法当成 reply 交给用户')
  })

  it('buildPlanPrompt：轮次边界——系统注入的自主指令与用户输入有显式护栏（0.54）', () => {
    const p = buildPlanPrompt({ text: '【用户刚说的话】帮我看下环境', mode: 'immediate', allowedTools: [] })
    // 第一行必须声明「这是系统轮次指令，不是用户发言」，否则模型会把规划消息当成聊天
    expect(p).toContain('【轮次边界】')
    expect(p).toContain('不是用户或外部联系人发来的话')
    // 用户只可能出现在采集输入里这句话里；历史不算待回复内容
    expect(p).toContain('历史消息只是背景记录')
    // 防重复回应：同一句用户话只回一次
    expect(p).toContain('不要分别回应两次')
  })
})

describe('createRoomRuntime：用户消息 / 直播场景（第一类输入）', () => {

  it('stopped 不接收消息（尊重自主开关，渲染侧退回普通会话）', () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '未开启' }),
      plan: async () => '{}',
      allowedTools: () => [],
      now: () => 0
    })
    const r = rt.onUserMessage('你好')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('房间未开启')
  })

  it('采集失败也能收到用户消息；reply / scene 落状态并进事件流', async () => {
    const seen: string[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '采集器未开启' }),
      plan: async (prompt) => {
        seen.push(prompt)
        return '{"reply":"我在。","scene":{"zone":"plan","action":"observe"},"decisions":[]}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    expect(rt.onUserMessage('你能看到我吗？').ok).toBe(true)
    await vi.waitFor(() => expect(rt.getState().lastReply).toBe('我在。'))
    const st = rt.getState()
    expect(seen.some((t) => t.includes('【用户刚说的话】') && t.includes('你能看到我吗？'))).toBe(true)
    expect(st.scene).toEqual({ zone: 'plan', action: 'observe' })
    expect(st.lastReplyAt).not.toBeUndefined()
    expect(st.events.some((e) => e.detail?.includes('回复：我在。'))).toBe(true)
    rt.stop()
  })

  it('park 之后收到用户消息仍能重新激活（回归：stopFn 必须在 drive 退出时清掉）', async () => {
    let collectCalls = 0
    const rt = makeRuntime({
      collect: async () => {
        collectCalls += 1
        return { ok: false, error: '无输入' }
      },
      plan: async () => '{"reply":"来了","decisions":[]}',
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(collectCalls).toBeGreaterThanOrEqual(1))
    // 等 drive 把「无动作」的 tick 收尾并 park（onDriveEnd 清 stopFn）
    await new Promise((r) => setTimeout(r, 30))
    expect(rt.onUserMessage('在吗').ok).toBe(true)
    await vi.waitFor(() => expect(rt.getState().lastReply).toBe('来了'))
    rt.stop()
  })
})

describe('关停守卫：stop() 后仍在飞的 plan 不得继续落副作用（SRE P0）', () => {
  it('plan 返回时已 stopped → 不执行 decisions、不重新 arm 待机', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let planned = false
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        planned = true
        await gate
        return '{"decisions":[{"tool":"read","params":{}}],"standbyMs":60000}'
      },
      allowedTools: () => ['read'],
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(planned).toBe(true))
    rt.stop()
    release()
    await new Promise((r) => setTimeout(r, 30))
    expect(rt.getState().phase).toBe('stopped')
    expect(rt.getState().standbyUntil).toBeUndefined()
  })
})

describe('createRoomRuntime：感知器（0.53.1 闭环）', () => {

  /** 手动定时器：能按 label 精确驱动感知器（`room-sensor`）/ 待机（`room-standby`） */
  function fakeTimers(): {
    timers: RoomTimers
    fire: (label?: string) => Promise<void>
    size: () => number
  } {
    const pending: Array<{ id: string; cb: () => void; label?: string }> = []
    let seq = 0
    return {
      timers: {
        setTimeout: (cb: () => void, _ms?: number, label?: string) => {
          const id = `t${++seq}`
          pending.push({ id, cb, ...(label ? { label } : {}) })
          return id
        },
        clearTimeout: (h: string) => {
          const i = pending.findIndex((p) => p.id === h)
          if (i >= 0) pending.splice(i, 1)
        }
      },
      fire: async (label?: string) => {
        const all = label ? pending.filter((p) => p.label === label) : [...pending]
        for (const p of all) {
          const i = pending.indexOf(p)
          if (i >= 0) pending.splice(i, 1)
          p.cb()
        }
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      },
      size: () => pending.length
    }
  }

  it('park 后感知器启动（state.sensing=true），变化只上报 collector（不自己激活）', async () => {
    const t = fakeTimers()
    let cpu = 10
    const wakes: string[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      timers: t.timers,
      sense: async () => ({ at: 0, cpuPct: cpu }),
      reportWake: (source, detail) => {
        wakes.push(`${source}:${detail ?? ''}`)
        return true
      },
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(rt.getState().sensing).toBe(true))
    expect(t.size()).toBe(1)

    await t.fire() // 基线 10
    cpu = 90
    await t.fire() // 10 → 90
    expect(wakes.some((w) => w.startsWith('collector:') && w.includes('CPU 10% → 90%'))).toBe(true)

    // 感知器只上报：相位仍是 idle（真正的激活由仲裁器 → rt.wake 完成）
    expect(rt.getState().phase).toBe('idle')
    rt.stop()
    expect(rt.getState().sensing).toBe(false)
    expect(t.size()).toBe(0)
  })

  it('待机仍感知（事件可提前唤醒）；停止才闭眼', async () => {
    const t = fakeTimers()
    let cpu = 10
    const wakes: string[] = []
    // 闭包里需要 runtime 自身（reportWake → wake）；用可变属性而不是 let 变量（lint prefer-const）
    const ref: { rt: ReturnType<typeof createRoomRuntime> | null } = { rt: null }
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      timers: t.timers,
      sense: async () => ({ at: 0, cpuPct: cpu }),
      reportWake: (source, detail) => {
        wakes.push(`${source}:${detail ?? ''}`)
        ref.rt?.wake(source, detail)
        return true
      },
      now: () => 0
    })
    ref.rt = rt
    rt.start()
    await vi.waitFor(() => expect(rt.getState().sensing).toBe(true))
    rt.standby(60_000)
    expect(rt.getState().phase).toBe('standby')
    // 待机 ≠ 闭眼：感知器仍在跑（+ 待机到期定时器），事件可以提前把 AI 叫醒
    expect(rt.getState().sensing).toBe(true)
    expect(t.size()).toBe(2)

    await t.fire('room-sensor') // 基线 10
    cpu = 90
    await t.fire('room-sensor') // 待机中感知到变化 → 唤醒并解除待机
    expect(wakes.some((w) => w.startsWith('collector:') && w.includes('CPU 10% → 90%'))).toBe(true)
    expect(rt.getState().phase).not.toBe('standby')
    expect(rt.getState().standbyUntil).toBeUndefined()

    rt.stop()
    expect(rt.getState().sensing).toBe(false)
    expect(t.size()).toBe(0)
  })

  it('control=continue 时无动作的一轮也立刻接下一轮（不排任何定时器），选 wait 即 park', async () => {
    let planned = 0
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        planned += 1
        return planned >= 3 ? '{"assignments":[],"standbyMs": 60000}' : '{"assignments":[],"control":"continue"}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(planned).toBe(3))
    await vi.waitFor(() => expect(rt.getState().phase).toBe('standby'))
    rt.stop()
  })

  it('采集缺席不中断循环：synthetic 输入照常进入规划，且不污染上一轮对比', async () => {
    const prompts: string[] = []
    let round = 0
    const rt = makeRuntime({
      collect: async () => {
        round += 1
        if (round === 2) return { ok: true, synthetic: true, text: '【本轮没有新的环境输入】' }
        return { ok: true, text: round === 1 ? 'CPU 42%' : 'CPU 51%' }
      },
      plan: async (p) => {
        prompts.push(p)
        return prompts.length >= 3 ? '{"assignments":[],"standbyMs": 60000}' : '{"assignments":[],"control":"continue"}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(prompts.length).toBe(3))
    expect(prompts[1]).toContain('【本轮没有新的环境输入】')
    expect(prompts[2]).toContain('上一轮你看到的：CPU 42%')
    rt.stop()
  })

  it('用户消息落回承载会话（0.54）：appendHostTurn 先收到 user，再入队', async () => {
    const turns: Array<{ role: string; content: string }> = []
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      appendHostTurn: (_sid, e) => turns.push({ role: e.role, content: e.content }),
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(rt.getState().phase).toBe('idle'))
    rt.onUserMessage('你好')
    expect(turns).toEqual([{ role: 'user', content: '你好' }])
    // 输出框可见（0.54.1）：用户输入也进事件环，直播输出带不再只剩 AI 的动静
    expect(rt.getState().events.some((e) => e.detail === '你：你好')).toBe(true)
    rt.stop()
  })

  it('AI 的 sensor 策略：写入状态、保存、并决定感知器是否启动', async () => {
    const t = fakeTimers()
    const seen: Array<readonly string[]> = []
    const saved: unknown[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () =>
        '{"decisions":[],"sensor":{"mute":["cpu"],"intervalMs":60000,"thresholds":{"cpuDeltaPct":45}}}',
      allowedTools: () => [],
      timers: t.timers,
      sense: async (_view, policy) => {
        seen.push(policy.mute)
        return { at: 0, cpuPct: 10 }
      },
      saveSensorPolicy: (p) => saved.push(p),
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(rt.getState().sensorPolicy?.mute).toEqual(['cpu']))
    expect(rt.getState().sensorPolicy?.intervalMs).toBe(60000)
    expect(rt.getState().sensorPolicy?.thresholds?.cpuDeltaPct).toBe(45)
    expect(saved).toHaveLength(1)
    // 策略 enabled 默认为 true → 驱动 park 后感知器启动；采样回调拿到的是 AI 的策略
    await vi.waitFor(() => expect(rt.getState().sensing).toBe(true))
    await t.fire('room-sensor')
    expect(seen[0]).toEqual(['cpu'])
    rt.stop()
  })

  it('AI 可以彻底关闭感知：sensing=false，不再排感知定时器', async () => {
    const t = fakeTimers()
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => '{"decisions":[],"sensor":{"enabled":false}}',
      allowedTools: () => [],
      timers: t.timers,
      sense: async () => ({ at: 0, cpuPct: 10 }),
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(rt.getState().phase).toBe('idle'))
    expect(rt.getState().sensorPolicy?.enabled).toBe(false)
    expect(rt.getState().sensing).toBe(false)
    expect(t.size()).toBe(0)
    rt.stop()
  })

  it('启动时恢复已保存的感知策略', async () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      loadSensorPolicy: () => ({ mute: ['lan'], thresholds: { freeMemDeltaGB: 4 } }),
      now: () => 0
    })
    expect(rt.getState().sensorPolicy?.mute).toEqual(['lan'])
    expect(rt.getState().sensorPolicy?.thresholds?.freeMemDeltaGB).toBe(4)
  })

  it('策略文件不存在（load 返回 undefined）→ 默认策略，且**不**误报「恢复失败」', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const rt = makeRuntime({
        collect: async () => ({ ok: false, error: '无输入' }),
        plan: async () => '{"decisions":[]}',
        allowedTools: () => [],
        loadSensorPolicy: () => undefined,
        now: () => 0
      })
      expect(rt.getState().sensorPolicy).toEqual({ enabled: true, mute: [] })
      expect(errSpy).not.toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('策略文件损坏（非对象）→ 记错误并回落默认策略', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const rt = makeRuntime({
        collect: async () => ({ ok: false, error: '无输入' }),
        plan: async () => '{"decisions":[]}',
        allowedTools: () => [],
        loadSensorPolicy: () => 'not-a-policy',
        now: () => 0
      })
      expect(rt.getState().sensorPolicy).toEqual({ enabled: true, mute: [] })
      expect(errSpy).toHaveBeenCalledWith('[room] 感知策略恢复失败:', expect.any(String))
    } finally {
      errSpy.mockRestore()
    }
  })

  it('用户侧回收：resetSensorPolicy 把 AI 的策略复位为默认并保存', async () => {
    const saved: unknown[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      loadSensorPolicy: () => ({ enabled: false, mute: ['cpu', 'memory'] }),
      saveSensorPolicy: (p) => saved.push(p),
      now: () => 0
    })
    expect(rt.getState().sensorPolicy?.enabled).toBe(false)
    const r = rt.resetSensorPolicy()
    expect(r.ok).toBe(true)
    expect(rt.getState().sensorPolicy).toEqual({ enabled: true, mute: [] })
    expect(saved).toHaveLength(1)
    expect(saved[0]).toEqual({ enabled: true, mute: [] })
  })

  it('wake(collector, detail) 记录 lastWake 并进事件流；stopped 时忽略', async () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '无输入' }),
      plan: async () => '{"decisions":[]}',
      allowedTools: () => [],
      now: () => 123
    })
    rt.wake('collector', '解锁屏幕') // stopped → 忽略
    expect(rt.getState().lastWake).toBeUndefined()

    rt.start()
    // start 会立即跑一轮（相位先 running）：等它 park 后再唤醒
    await vi.waitFor(() => expect(rt.getState().phase).toBe('idle'))
    rt.wake('collector', 'CPU 10% → 90%')
    const st = rt.getState()
    expect(st.lastWake).toEqual({ source: 'collector', detail: 'CPU 10% → 90%', at: 123 })
    expect(st.events.some((e) => e.detail?.includes('感知到变化') && e.detail.includes('CPU 10% → 90%'))).toBe(true)
    rt.stop()
  })

  it('running 期间到达的唤醒暂存，park 后补跑一轮（不丢事件）', async () => {
    let plans = 0
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        plans += 1
        return '{"decisions":[]}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    // 驱动此刻是 running：事件应被暂存，而不是丢弃
    rt.wake('collector', 'CPU 10% → 90%')
    await vi.waitFor(() => expect(rt.getState().events.some((e) => e.detail?.includes('补发唤醒'))).toBe(true))
    expect(plans).toBeGreaterThanOrEqual(2)
    rt.stop()
  })

  it('唤醒原因会进入下一轮提示词（AI 知道自己为什么醒）', async () => {
    const prompts: string[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async (prompt) => {
        prompts.push(prompt)
        return '{"decisions":[]}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    rt.start()
    await vi.waitFor(() => expect(rt.getState().phase).toBe('idle'))
    rt.wake('collector', 'CPU 10% → 90%')
    await vi.waitFor(() => expect(prompts.some((p) => p.includes('【唤醒原因】'))).toBe(true))
    expect(prompts.some((p) => p.includes('CPU 10% → 90%'))).toBe(true)
    rt.stop()
  })

  it('手动 tick 单飞：并发调用只跑一条链路（另一条返回 busy）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '有输入' }),
      plan: async () => {
        await gate
        return '{"decisions":[]}'
      },
      allowedTools: () => [],
      now: () => 0
    })
    const a = rt.tick()
    const b = await rt.tick()
    expect(b.idleReason).toBe('busy')
    release()
    await a
    rt.stop()
  })
})

describe('createRoomRuntime：链路装配', () => {

  it('采集 → 规划 → 派活执行窗口 跑通，并暴露状态与 executions 视图', async () => {
    const dispatchedInstructions: string[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '现在的状态怎么样' }),
      plan: async () => '```json\n{"note":"看一眼","assignments":[{"target":"new","instruction":"读 x 文件"}]}\n```',
      dispatchAssignments: (specs) => {
        for (const s of specs) dispatchedInstructions.push(s.instruction)
        return specs.map((s) => ({ ok: true, target: s.target, windowSessionId: 's_exec_win1' }))
      },
      getExecutionSnapshot: () => ({
        windows: [{ sessionId: 's_exec_win1', title: '【执行】读x', hasQueued: false, running: true, updatedAt: 1 }],
        events: [],
        titles: new Map([['s_exec_win1', '【执行】读x']])
      }),
      allowedTools: () => [],
      now: () => 0
    })
    const r = await rt.tick()
    expect(r.phase).toBe('execute')
    expect(r.mode).toBe('immediate')
    expect(dispatchedInstructions).toEqual(['读 x 文件'])
    const st = rt.getState()
    expect(st.running).toBe(false)
    expect(st.lastPlan?.assignments).toHaveLength(1)
    expect(st.executions?.[0].sessionId).toBe('s_exec_win1')
    expect(st.events.length).toBeGreaterThan(0)
    expect(st.events.some((e) => e.detail?.includes('已派给执行窗口：s_exec_win1'))).toBe(true)
  })

  it('规划返回非法 JSON → 无动作、不崩', async () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '现在的状态' }),
      plan: async () => '我不会做',
      allowedTools: () => ['read'],
      now: () => 0
    })
    const r = await rt.tick()
    expect(r.acted).toBe(false)
    expect(rt.getState().lastPlan?.assignments).toHaveLength(0)
    // 契约破了但它确实说了话：原文当 reply 进输出流 / 字幕（0.54.2 用户反馈）
    expect(rt.getState().lastReply).toBe('我不会做')
    expect(rt.getState().events.some((e) => e.detail === '回复：我不会做')).toBe(true)
  })

  it('规划抛错 → 无动作、不崩', async () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '现在的状态' }),
      plan: async () => {
        throw new Error('LLM 未配置')
      },
      allowedTools: () => ['read'],
      now: () => 0
    })
    const r = await rt.tick()
    expect(r.acted).toBe(false)
  })

  it('采集失败 → idle', async () => {
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: '采集器未开启' }),
      plan: async () => '{}',
      allowedTools: () => [],
      now: () => 0
    })
    const r = await rt.tick()
    expect(r.phase).toBe('idle')
    expect(r.error).toContain('采集器未开启')
  })
})

/**
 * 状态推送（取代渲染端 3s 轮询）的回归网。
 * 为什么测：推送是渲染端**唯一**的状态来源——少推一次，界面就停在旧状态（且不会报错，只是静默陈旧）。
 * 另锁「单一构造点」：推送载荷必须与 `getState()` 同形，否则推送与 IPC 读取会各拼一份而漂移。
 */
describe('createRoomRuntime：状态推送（取代渲染端轮询）', () => {

  it('每轮 tick 与启停都会推送；收尾推送的是 tick 之后的完整状态', async () => {
    const phases: string[] = []
    const rt = makeRuntime({
      collect: async () => ({ ok: true, text: '现在的状态' }),
      plan: async () => '```json\n{"note":"看一眼","decisions":[{"tool":"read"}]}\n```',
      allowedTools: () => ['read'],
      now: () => 0,
      onStateChange: (s) => phases.push(s.phase)
    })
    await rt.tick()
    expect(phases.length).toBeGreaterThan(0)
    expect(rt.getState().events.length).toBeGreaterThan(0)

    rt.stop()
    expect(phases.at(-1)).toBe('stopped')
  })

  it('推送载荷与 getState() 同形（单一构造点，不两处各拼一份）', () => {
    let pushed: unknown
    const rt = makeRuntime({
      collect: async () => ({ ok: false, error: 'x' }),
      plan: async () => '{}',
      allowedTools: () => [],
      now: () => 0,
      onStateChange: (s) => {
        pushed = s
      }
    })
    rt.stop()
    expect(pushed).toEqual(rt.getState())
  })

  it('推送钩子抛错不打崩循环（但必须留痕，不静默）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const rt = makeRuntime({
        collect: async () => ({ ok: true, text: '现在的状态' }),
        plan: async () => '{}',
        allowedTools: () => [],
        now: () => 0,
        onStateChange: () => {
          throw new Error('推送目标已销毁')
        }
      })
      await expect(rt.tick()).resolves.toBeDefined()
      expect(errSpy).toHaveBeenCalled()
    } finally {
      errSpy.mockRestore()
    }
  })
})
