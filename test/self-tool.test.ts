/**
 * 一个「月蚀自己」的入口 self（status / set / restart）
 * - status：当前模式、模型、上下文用量、关着的工具及怎么打开、在跑的后台任务与子 agent、
 *   待触发的 TIMER/cron、工作流/记忆工作流状态、自主模式状态、内核/模块/hook 概览；
 * - set：改配置（覆盖层即时生效，复用通道）、切换模式、开始/停止自主模式；
 * - restart：委托 app_restart（绿通或用户确认）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { SelfTool } from '../electron/main/tools/self'
import type { ToolContext } from '../electron/main/tools/base-tool'
import { registerManagedRun } from '../electron/main/services/tool-run-registry'
import { isPlanModeActive, resetPlanModeState } from '../electron/main/tools/plan-mode'
import { TOOL_MAP } from '@shared/tools/registry'
import { getFrontendTools, isToolEnabled } from '@shared/tools/policies'
import { createToolRegistry } from '../electron/main/tools/index'

const temps: string[] = []
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
  resetPlanModeState()
})

function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), 'self-tool-'))
  temps.push(d)
  return d
}

function statusCtx(extra?: Partial<ToolContext>): ToolContext {
  const cfg = {
    llm: { provider: 'deepseek', model: 'deepseek-chat', visionEnabled: true },
    frontendToolPolicy: { tools: { run_command: { enabled: false } } },
    permissionGreenlight: true
  }
  return {
    sessionId: 'self-status-sess',
    getSessionAiId: () => 2,
    user: { UID: 1, 用户名: 'tester' },
    config: cfg,
    getContextUsage: () =>
      ({ usedTokens: 1200, budgetTokens: 10000, percent: 12, model: 'deepseek-chat' }) as never,
    getCronScheduler: () =>
      ({
        listJobs: () => [
          { id: 'job-1', schedule: 'every 1h', prompt: '复盘今日任务并整理记忆', enabled: true },
          { id: 'job-2', schedule: '30m', prompt: '检查后台任务', enabled: false }
        ]
      }) as never,
    getPendingTimers: () => [
      { id: 'timer_1', fireAt: 1700000000000, task: '提醒喝水' }
    ],
    listActiveSubAgents: () => [{ id: 'sa-1', status: 'running', missionId: 'm1' }],
    getWorkflowManager: () =>
      ({
        listActiveInstances: () => [
          {
            id: 'wf-1',
            templateId: 'wf_default_memory_dispatcher',
            templateName: '记忆流水线',
            status: 'running',
            currentNode: 'filter',
            startedAt: 100
          },
          {
            id: 'wf-2',
            templateId: 'other-flow',
            templateName: '其他',
            status: 'paused',
            currentNode: null,
            startedAt: 200
          }
        ]
      }) as never,
    getAutonomyStatus: () => ({
      available: true,
      aiId: 2,
      running: false,
      phase: 'standby',
      hostSessionId: null
    }),
    ...extra
  } as unknown as ToolContext
}

function setCtx(extra?: Partial<ToolContext>): {
  ctx: ToolContext
  writes: Array<Record<string, unknown>>
} {
  const root = tempRoot()
  const writes: Array<Record<string, unknown>> = []
  const cfg: Record<string, unknown> = {
    llm: { provider: 'deepseek', model: 'old-model' },
    frontendToolPolicy: { tools: {} }
  }
  const ctx = {
    sessionId: 'self-set-sess',
    paths: { root } as unknown as ToolContext['paths'],
    get config() {
      return cfg
    },
    notifyConfigEffectiveChange: (oldEffective: Record<string, unknown>) => {
      writes.push({ ...oldEffective })
      return true
    },
    ...extra
  } as unknown as ToolContext
  return { ctx, writes }
}

describe('self 合并入口与旧工具收起', () => {
  it('静态目录/前端工具表/主注册表都有 self，旧的 6 个自省与管理工具不再暴露', () => {
    expect(TOOL_MAP.self).toBeTruthy()
    expect(TOOL_MAP.self.mergedFrom).toEqual([
      'kernel_inspect',
      'module_inspect',
      'hook_list',
      'context_usage',
      'config_patch',
      'app_restart'
    ])
    for (const old of ['kernel_inspect', 'module_inspect', 'hook_list', 'context_usage', 'config_patch', 'app_restart']) {
      expect(TOOL_MAP[old].mergedInto, `${old} 应标记合并入 self`).toBe('self')
    }
    const frontendIds = getFrontendTools().map((t) => t.id)
    expect(frontendIds).toContain('self')
    for (const old of ['kernel_inspect', 'module_inspect', 'hook_list', 'context_usage', 'config_patch', 'app_restart']) {
      expect(frontendIds).not.toContain(old)
    }
    const reg = createToolRegistry({}, { toolsPolicy: {} })
    const names = Array.from(reg.tools.keys())
    expect(names).toContain('self')
    expect(names).not.toContain('config_patch')
    expect(names).not.toContain('app_restart')
    expect(names).not.toContain('kernel_inspect')

    const self = new SelfTool()
    expect(self.behaviorFor({ action: 'status' })?.readOnly).toBe(true)
    expect(self.behaviorFor({ action: 'set' })?.readOnly).toBe(false)
    expect(self.behaviorFor({ action: 'restart' })?.readOnly).toBe(false)
    // 旧权限规则聚合：六个旧工具全关 → self 关闭；只关 config_patch → self 仍启用
    expect(
      isToolEnabled('self', {
        kernel_inspect: { enabled: false },
        module_inspect: { enabled: false },
        hook_list: { enabled: false },
        context_usage: { enabled: false },
        config_patch: { enabled: false },
        app_restart: { enabled: false }
      })
    ).toBe(false)
    expect(isToolEnabled('self', { config_patch: { enabled: false } })).toBe(true)
  })
})

describe('self status：一眼看清自己当前状态', () => {
  it('返回模式、模型、上下文用量、关着的工具及打开方式、定时器、后台任务、子 agent、工作流与自主模式', async () => {
    let resolveTask: (v: string) => void = () => {}
    const taskPromise = new Promise<string>((r) => {
      resolveTask = r
    })
    const taskId = registerManagedRun(
      'run_command',
      { command: 'npm run build' },
      Date.now(),
      new AbortController(),
      taskPromise,
      'self-status-sess'
    )
    try {
      const res = await new SelfTool().execute({ action: 'status' }, statusCtx())
      expect(res.ok).toBe(true)
      const data = res.data as Record<string, unknown>
      expect((data.self as { aiId: number }).aiId).toBe(2)
      expect((data.self as { sessionId: string }).sessionId).toBe('self-status-sess')
      expect((data.model as { model: string }).model).toBe('deepseek-chat')
      expect((data.model as { provider: string }).provider).toBe('deepseek')
      expect((data.modes as { plan: boolean }).plan).toBe(false)
      expect((data.modes as { permissionGreenlight: boolean }).permissionGreenlight).toBe(true)
      expect(data.contextUsage).toMatchObject({ usedTokens: 1200, budgetTokens: 10000 })

      const disabled = data.disabledTools as Array<{ id: string; howToEnable: string }>
      expect(disabled.map((d) => d.id)).toContain('run_command')
      const runCmd = disabled.find((d) => d.id === 'run_command')!
      expect(runCmd.howToEnable).toContain('self action=set')
      expect(runCmd.howToEnable).toContain('frontendToolPolicy')
      expect(typeof data.enabledToolCount).toBe('number')
      expect(data.enabledToolCount as number).toBeGreaterThan(0)
      // self 自身未在关闭列表里（策略里没关它）
      expect(disabled.map((d) => d.id)).not.toContain('self')

      const timers = data.timers as Array<{ id: string; enabled: boolean; schedule: string }>
      expect(timers.map((t) => t.id)).toEqual(['job-1', 'job-2'])
      expect(timers[1].enabled).toBe(false)
      expect(timers[0].schedule).toBe('every 1h')

      // 待触发的 [TIMER] 倒计时（区别于 cron 定时任务）
      expect(data.pendingTimers).toEqual([
        { id: 'timer_1', fireAt: 1700000000000, task: '提醒喝水' }
      ])

      const bg = data.backgroundTasks as Array<{ taskId: string; toolName: string }>
      expect(bg.some((t) => t.taskId === taskId && t.toolName === 'run_command')).toBe(true)

      expect(data.subAgents).toEqual([
        { id: 'sa-1', status: 'running', missionId: 'm1', description: undefined, startedAt: undefined }
      ])

      const workflows = data.workflows as {
        active: Array<{ id: string }>
        memoryWorkflowActive: Array<{ id: string }>
      }
      expect(workflows.active.map((w) => w.id)).toEqual(['wf-1', 'wf-2'])
      expect(workflows.memoryWorkflowActive.map((w) => w.id)).toEqual(['wf-1'])

      expect(data.autonomy).toMatchObject({ available: true, running: false, phase: 'standby' })

      // 内核/模块/hook 概览（原 kernel_inspect/module_inspect/hook_list 的读取能力）
      expect(data.kernel).toBeTruthy()
      expect((data.modules as { total: number }).total).toBeGreaterThan(0)
      expect((data.hooks as { total: number; list: unknown[] }).total).toBeGreaterThanOrEqual(0)
    } finally {
      resolveTask('done')
      await Promise.resolve()
    }
  })

  it('status 反映计划模式已开启，并报告模型不支持看图', async () => {
    const ctx = statusCtx()
    // 通过 set_mode 的真实状态函数进入计划模式（与 set 测试同一会话 key）
    const { enterPlanMode } = await import('../electron/main/tools/plan-mode')
    enterPlanMode('self-status-sess')
    expect(isPlanModeActive('self-status-sess')).toBe(true)
    const custom = statusCtx({
      config: {
        llm: { provider: 'openai', model: 'text-only', visionEnabled: false },
        frontendToolPolicy: { tools: {} }
      } as never
    })
    // ctx 结构替换后 sessionId 仍需一致
    ;(custom as unknown as { sessionId: string }).sessionId = 'self-status-sess'
    const res = await new SelfTool().execute({ action: 'status' }, custom)
    expect(res.ok).toBe(true)
    const data = res.data as {
      modes: { plan: boolean }
      model: { visionEnabled: boolean }
      contextUsage: unknown
    }
    expect(data.modes.plan).toBe(true)
    expect(data.model.visionEnabled).toBe(false)
    expect(ctx).toBeTruthy()
  })

  it('不注入上下文也能返回可用状态（缺省值兜底，不抛错）', async () => {
    const res = await new SelfTool().execute({ action: 'status' }, undefined)
    expect(res.ok).toBe(true)
    const data = res.data as {
      timers: unknown[]
      pendingTimers: unknown[]
      backgroundTasks: unknown[]
      timersError?: string
    }
    expect(Array.isArray(data.timers)).toBe(true)
    expect(Array.isArray(data.pendingTimers)).toBe(true)
    expect(Array.isArray(data.backgroundTasks)).toBe(true)
  })
})

describe('self set：改配置即时生效 / 切换模式 / 启停自主模式', () => {
  it('config 写入覆盖层并触发即时生效通知；listPatches 列出、removePatch 删除恢复', async () => {
    const { ctx, writes } = setCtx()
    const tool = new SelfTool()
    const res = await tool.execute(
      {
        action: 'set',
        config: { llm: { provider: 'deepseek', model: 'new-model' } },
        patchName: '020-self-config'
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const cfgRes = (res.data as { config: { ok: boolean; data?: { filePath?: string; notified?: boolean } } }).config
    expect(cfgRes.ok).toBe(true)
    expect(cfgRes.data?.notified).toBe(true)
    expect(writes.length).toBeGreaterThanOrEqual(1)
    expect((writes[0].llm as { model?: string })?.model).toBe('old-model')
    if (cfgRes.data?.filePath) {
      expect(existsSync(cfgRes.data.filePath)).toBe(true)
      expect(readFileSync(cfgRes.data.filePath, 'utf-8')).toContain('new-model')
    }

    const list = await tool.execute({ action: 'set', listPatches: true }, ctx)
    expect(list.ok).toBe(true)
    const patches = (list.data as { patches: { ok: boolean; data?: { patchFiles?: unknown[] } } }).patches
    expect(patches.ok).toBe(true)
    const patchNames = (patches.data?.patchFiles ?? []).map((p) =>
      typeof p === 'string' ? p : typeof p === 'object' && p ? JSON.stringify(p) : String(p)
    )
    expect(patchNames.join(',')).toContain('020-self-config')

    const del = await tool.execute({ action: 'set', removePatch: '020-self-config' }, ctx)
    expect(del.ok).toBe(true)
    const removed = (del.data as { removed: { ok: boolean; data?: { notified?: boolean } } }).removed
    expect(removed.ok).toBe(true)
    expect(removed.data?.notified).toBe(true)
    expect(writes.length).toBeGreaterThanOrEqual(2)
  })

  it('autonomy=true/false 调注入的自主模式开关并回显运行状态', async () => {
    const calls: boolean[] = []
    const { ctx } = setCtx({
      setAutonomyMode: async (enabled: boolean) => {
        calls.push(enabled)
        return {
          ok: true,
          running: enabled,
          phase: enabled ? 'running' : 'stopped',
          note: enabled ? 'started' : 'stopped'
        }
      }
    })
    const tool = new SelfTool()
    const on = await tool.execute({ action: 'set', autonomy: true }, ctx)
    expect(on.ok).toBe(true)
    expect((on.data as { autonomy: { ok: boolean; running: boolean } }).autonomy).toMatchObject({
      ok: true,
      running: true
    })
    const off = await tool.execute({ action: 'set', autonomy: false }, ctx)
    expect(off.ok).toBe(true)
    expect((off.data as { autonomy: { running: boolean } }).autonomy.running).toBe(false)
    expect(calls).toEqual([true, false])
  })

  it('未注入自主模式控制时给出明确错误（不静默成功）', async () => {
    const { ctx } = setCtx()
    const res = await new SelfTool().execute({ action: 'set', autonomy: true }, ctx)
    expect(res.ok).toBe(false)
    expect(JSON.stringify(res.data)).toContain('未注入自主模式控制')
  })

  it('mode+modeAction 切换会话模式（进入计划模式真实生效）', async () => {
    const { ctx } = setCtx()
    const res = await new SelfTool().execute(
      { action: 'set', mode: 'plan', modeAction: 'enter' },
      ctx
    )
    expect(res.ok).toBe(true)
    expect(isPlanModeActive('self-set-sess')).toBe(true)
    const bad = await new SelfTool().execute(
      { action: 'set', mode: 'nope', modeAction: 'enter' },
      ctx
    )
    expect(bad.ok).toBe(false)
  })

  it('没有任何 set 操作时返回明确错误', async () => {
    const { ctx } = setCtx()
    const res = await new SelfTool().execute({ action: 'set' }, ctx)
    expect(res.ok).toBe(false)
    expect(res.error ?? '').toContain('self set')
  })
})

describe('self restart', () => {
  it('委托 requestAppRestart（带 reason）', async () => {
    const reasons: string[] = []
    const { ctx } = setCtx({
      requestAppRestart: async (reason: string) => {
        reasons.push(reason)
        return { ok: true, data: { requested: true } }
      }
    })
    const res = await new SelfTool().execute({ action: 'restart', reason: '重载配置' }, ctx)
    expect(res.ok).toBe(true)
    expect(reasons).toEqual(['重载配置'])
  })

  it('团队成员（Team）不可用 self restart（保持原 app_restart 排除边界）', async () => {
    const { runWithTeamContext } = await import('../electron/main/services/team-manager')
    const reasons: string[] = []
    const { ctx } = setCtx({
      requestAppRestart: async (reason: string) => {
        reasons.push(reason)
        return { ok: true, data: { requested: true } }
      }
    })
    const res = await runWithTeamContext({ teamId: 'team-1', memberId: 'm1' }, () =>
      new SelfTool().execute({ action: 'restart', reason: '团队重启' }, ctx)
    )
    expect(res.ok).toBe(false)
    expect(res.error ?? '').toContain('团队成员不允许重启应用')
    expect(reasons).toEqual([])
  })

  it('未知 action 返回错误并列可选值', async () => {
    const res = await new SelfTool().execute({ action: 'bogus' }, undefined)
    expect(res.ok).toBe(false)
    expect(res.error ?? '').toContain('status/set/restart')
  })
})

describe('self：模式切换走执行链 / 团队拦自主 / status 深潜 / 记忆工作流真状态', () => {
  it('set mode 经 executeSubTool(set_mode) 走同一条执行链——策略/能力闸对 self set 同样生效', async () => {
    const calls: Array<[string, Record<string, unknown>]> = []
    const { ctx } = setCtx({
      executeSubTool: async (name: string, params: Record<string, unknown>) => {
        calls.push([name, params])
        return { ok: false, error: '被能力策略拒绝: set_mode' }
      }
    })
    const res = await new SelfTool().execute({ action: 'set', mode: 'plan', modeAction: 'enter' }, ctx)
    expect(calls).toEqual([['set_mode', { action: 'enter_plan' }]])
    expect(res.ok).toBe(false)
    expect((res.data as { mode: { ok: boolean } }).mode.ok).toBe(false)
    expect(isPlanModeActive('self-set-sess')).toBe(false)
  })

  it('退出计划模式时把 plan 文本一并交给执行链', async () => {
    const calls: Array<[string, Record<string, unknown>]> = []
    const { ctx } = setCtx({
      executeSubTool: async (name: string, params: Record<string, unknown>) => {
        calls.push([name, params])
        return { ok: true }
      }
    })
    await new SelfTool().execute({ action: 'set', mode: 'plan', modeAction: 'exit', plan: '方案全文' }, ctx)
    expect(calls).toEqual([['set_mode', { action: 'exit_plan', plan: '方案全文' }]])
  })

  it('团队成员不允许开启或停止自主模式（与 restart 同一边界）', async () => {
    const { runWithTeamContext } = await import('../electron/main/services/team-manager')
    const calls: boolean[] = []
    const { ctx } = setCtx({
      setAutonomyMode: async (enabled: boolean) => {
        calls.push(enabled)
        return { ok: true, running: enabled }
      }
    })
    const res = await runWithTeamContext({ teamId: 'team-1', memberId: 'm1' }, () =>
      new SelfTool().execute({ action: 'set', autonomy: true }, ctx)
    )
    expect(res.ok).toBe(false)
    expect(calls).toEqual([])
    expect(JSON.stringify(res.data)).toContain('团队成员')
  })

  it('status view=module / maintain / effective / kernel 深潜（原 module_inspect / kernel_inspect 的 detail/effective 能力）', async () => {
    const tool = new SelfTool()
    const { ctx } = setCtx()
    const mod = await tool.execute({ action: 'status', view: 'module', id: 'tools' }, ctx)
    expect(mod.ok).toBe(true)
    const modData = mod.data as { id: string; keyFiles: string[]; maintenanceGuide: string }
    expect(modData.id).toBe('tools')
    expect(Array.isArray(modData.keyFiles)).toBe(true)
    expect(typeof modData.maintenanceGuide).toBe('string')
    const bad = await tool.execute({ action: 'status', view: 'module', id: 'nope' }, ctx)
    expect(bad.ok).toBe(false)
    expect(bad.error ?? '').toContain('未知模块')

    const maintain = await tool.execute({ action: 'status', view: 'maintain', category: 'plugin' }, ctx)
    expect(maintain.ok).toBe(true)
    expect((maintain.data as { category: string; guide: string }).category).toBe('plugin')
    const badCat = await tool.execute({ action: 'status', view: 'maintain', category: 'nope' }, ctx)
    expect(badCat.ok).toBe(false)

    const eff = await tool.execute({ action: 'status', view: 'effective', key: 'frontendToolPolicy' }, ctx)
    expect(eff.ok).toBe(true)
    expect(JSON.stringify(eff.data)).toContain('frontendToolPolicy')

    const kernel = await tool.execute({ action: 'status', view: 'kernel', kind: 'tool' }, ctx)
    expect(kernel.ok).toBe(true)
    expect((kernel.data as { tools: unknown }).tools).toBeTruthy()

    const unknown = await tool.execute({ action: 'status', view: 'nope' }, ctx)
    expect(unknown.ok).toBe(false)
    expect(unknown.error ?? '').toContain('view')
  })

  it('记忆工作流状态：按真实模板 id 判定 + 读调度器开关，不再用 templateId 含 mem 的猜测', async () => {
    const ctx = statusCtx({
      getWorkflowManager: () =>
        ({
          listActiveInstances: () => [
            { id: 'w1', templateId: 'wf_default_memory_agent', templateName: '记忆', status: 'running', currentNode: 'agent', startedAt: 1 },
            { id: 'w2', templateId: 'remember-stuff', templateName: 'Memories', status: 'running', currentNode: null, startedAt: 2 }
          ]
        }) as never,
      getMemoryWorkflowStatus: () => ({ enabled: true, running: true })
    } as Partial<ToolContext>)
    const res = await new SelfTool().execute({ action: 'status' }, ctx)
    const wf = (res.data as { workflows: unknown }).workflows as {
      active: Array<{ id: string }>
      memoryWorkflowActive: Array<{ id: string }>
      memoryWorkflow: unknown
    }
    expect(wf.active.map((w) => w.id)).toEqual(['w1', 'w2'])
    expect(wf.memoryWorkflowActive.map((w) => w.id)).toEqual(['w1'])
    expect(wf.memoryWorkflow).toEqual({ enabled: true, running: true })
  })

  it('后台任务只列本会话仍在跑的，且不带 AbortController 等不可序列化字段', async () => {
    let resolveA: (v: string) => void = () => {}
    let resolveB: (v: string) => void = () => {}
    const a = registerManagedRun('run_command', { command: 'a' }, Date.now(), new AbortController(), new Promise<string>((r) => { resolveA = r }), 'self-status-sess')
    const b = registerManagedRun('run_command', { command: 'b' }, Date.now(), new AbortController(), new Promise<string>((r) => { resolveB = r }), 'other-sess')
    try {
      const res = await new SelfTool().execute({ action: 'status' }, statusCtx())
      const bg = (res.data as { backgroundTasks: Array<Record<string, unknown>> }).backgroundTasks
      expect(bg.map((t) => t.taskId)).toEqual([a])
      expect(bg[0]).toMatchObject({ taskId: a, toolName: 'run_command' })
      expect(Object.keys(bg[0])).not.toContain('controller')
      expect(b).toBeTruthy()
    } finally {
      resolveA('done')
      resolveB('done')
      await Promise.resolve()
    }
  })
})
