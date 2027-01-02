/**
 * @category 工具
 * @summary self 工具——月蚀的自我入口（status / set / restart）
 * - status：查看当前模式、模型、上下文用量、关着的工具及怎么打开、在跑的后台任务与子 agent、
 *   待触发 TIMER/cron、工作流/记忆工作流状态、自主模式状态（不弹授权，纯读取）；
 *   可选 view 深潜：modules / module（配 id）/ maintain（配 category）/ effective（配 key）/ kernel（配 kind）。
 * - set：改配置（即时生效）、切换模式（经执行链 set_mode）、开始/停止自主模式（经房间循环管理器）。
 * - restart：重启应用（走 requestAppRestart：绿通直接重启，否则用户确认）。
 *
 * 为什么合并：AI 想了解/调整自己时原本要分别找用量/自省/配置/模式切换/重启等一堆工具
 * （且部分默认被延迟披露藏起来），合并成 self 后一个入口带 action。
 * 不删理由：它是 AI 认识并调整自己的唯一入口；status 聚合的状态源（模式/工具面/定时器/后台任务/
 * 工作流/自主模式）没有任何别的工具提供。
 */
import type { Tool, ToolParameter, ToolResult, ToolContext, ToolBehavior } from './base-tool'
import { isPlanModeActive } from './plan-mode'
import { isAcceptEditsActive } from './accept-edits-mode'
import { isAutoPermissionActive } from './auto-classifier'
import { currentSessionId } from '../api/session-scope'
import { getFrontendTools, isToolEnabled } from '@shared/tools/registry'
import { actionBehavior } from '@shared/tools/action-classify'
// 注：ConfigPatchTool / AppRestartTool / SetModeTool 在方法内动态 import：
// 静态互相引用会与 tool-ctors → self 形成循环依赖（先 import self 时构造器表拿到 undefined）。
import { listRunningManagedRuns } from '../services/tool-run-registry'
import { getTeamContext } from '../services/team-manager'
import { buildKernelStatus } from '../kernel/introspection'
// 直接引 registry 而非 ../kernel barrel：kernel/index → feature-plugins → workflow/manager
// → build-engine-deps → tools/index → tool-ctors → self 会形成循环依赖（先加载 self 时构造器表拿到 undefined）
import { kernelRegistry } from '../kernel/registry'
import { MODULE_DEFS } from '../monitor/module-registry'
import type { HookEvent } from '@shared/types'

const HOOK_EVENTS: HookEvent[] = [
  'PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'PreLLMCall', 'Stop', 'SubagentStop', 'Notification'
]

/** 记忆工作流的内置模板 id 前缀（dispatcher / agent / review 三个模板，见 workflow/templates/memory-*.ts） */
const MEMORY_WORKFLOW_TEMPLATE_PREFIX = 'wf_default_memory_'

/** status 可选深潜视图（原 kernel_inspect / module_inspect 的 detail/effective/maintain 能力） */
const STATUS_VIEWS = ['modules', 'module', 'maintain', 'effective', 'kernel'] as const
type StatusView = (typeof STATUS_VIEWS)[number]

export class SelfTool implements Tool<Record<string, unknown>> {
  name = 'self'
  description =
    '月蚀自我入口（action 选择）：' +
    'status 查看自己当前状态——模式（计划/自动编辑/自动权限）、模型、上下文用量、被关掉的工具及打开方式、在跑的后台任务与子 agent、待触发的 TIMER/cron 定时任务、工作流/记忆工作流状态、自主模式状态；可选 view 深潜：modules 全部模块 / module 单模块详情（配 id）/ maintain 维护指导（配 category）/ effective 生效配置（配 key）/ kernel 注册条目（配 kind）；' +
    'set 调整自己——config 局部覆盖配置并即时生效（patchName 可选；removePatch 删除覆盖；listPatches 查看覆盖）、autonomy=true/false 开始或停止自主模式、mode+modeAction 切换会话模式；' +
    'restart 重启应用（reason 写明原因；绿通开启直接重启，否则需用户确认）。'
  parameters: ToolParameter[] = [
    { name: 'action', type: 'string' as const, description: 'status | set | restart', required: true },
    { name: 'view', type: 'string' as const, description: `status 可选深潜：${STATUS_VIEWS.join(' / ')}；给了就只返回该视图`, required: false },
    { name: 'id', type: 'string' as const, description: 'status view=module 用：模块 id（如 tools / main / health-check）', required: false },
    { name: 'category', type: 'string' as const, description: 'status view=maintain 用：维护类别 module/plugin/skill/hook/config/health', required: false },
    { name: 'kind', type: 'string' as const, description: 'status view=kernel 用：注册类别 tool/hook/prompt/configPatch/command', required: false },
    { name: 'key', type: 'string' as const, description: 'status view=effective 用：配置项名过滤（如 frontendToolPolicy / contextWindow）', required: false },
    { name: 'config', type: 'object' as const, description: 'set 用：要修改的配置项（局部对象，只写要改的键，改完即时生效）', required: false },
    { name: 'patchName', type: 'string' as const, description: 'set 用：给这次配置修改起个名字（可选，默认按时间生成；后续可用这个名字撤销）', required: false },
    { name: 'removePatch', type: 'string' as const, description: 'set 用：按名字撤销之前的一次配置修改（恢复默认/核心值）', required: false },
    { name: 'listPatches', type: 'boolean' as const, description: 'set 用：列出当前生效的所有配置修改', required: false },
    { name: 'autonomy', type: 'boolean' as const, description: 'set 用：true 开启自主模式 / false 停止自主模式', required: false },
    { name: 'mode', type: 'string' as const, description: 'set 用：切换的模式 plan | accept_edits | auto_permission', required: false },
    { name: 'modeAction', type: 'string' as const, description: 'set 用：enter | exit（配合 mode）', required: false },
    { name: 'plan', type: 'string' as const, description: 'set 用：退出计划模式时提交的计划文本（可选）', required: false },
    { name: 'reason', type: 'string' as const, description: 'restart 用：重启原因', required: false }
  ]

  behavior: ToolBehavior = { destructive: false, readOnly: false, concurrencySafe: false }
  behaviorFor = (params: Record<string, unknown>): ToolBehavior | undefined => {
    const action = typeof params.action === 'string' ? params.action : 'status'
    if (action === 'status' || action === '') {
      return { readOnly: true, destructive: false, concurrencySafe: true }
    }
    return actionBehavior('self', { ...params, action })
  }

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const action = typeof params.action === 'string' ? params.action : 'status'
    if (action === 'status') return this.executeStatus(params, ctx)
    if (action === 'set') return this.executeSet(params, ctx)
    if (action === 'restart') return this.executeRestart(params, ctx)
    return { ok: false, error: `self 未知 action: ${action}（支持 status/set/restart）` }
  }

  /**
   * status 的深潜视图：委托原 kernel_inspect / module_inspect 的实现（仍在仓内、只是不再单独注册）。
   * 返回 null 表示没给 view（走概览）或视图出错（已返回错误结果）。
   */
  private async executeStatusView(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult | null> {
    const raw = params.view
    if (raw === undefined || raw === null || raw === '') return null
    const view = String(raw).trim() as StatusView
    if (!STATUS_VIEWS.includes(view)) {
      return { ok: false, error: `self status 未知 view: ${String(raw)}（可选：${STATUS_VIEWS.join(' / ')}）` }
    }
    try {
      if (view === 'effective' || view === 'kernel') {
        const { KernelInspectTool } = await import('./kernel-introspect')
        return await new KernelInspectTool().execute(
          view === 'effective' ? { action: 'effective', key: params.key } : { action: 'detail', kind: params.kind },
          ctx
        )
      }
      const { ModuleInspectTool } = await import('./module-inspect')
      return await new ModuleInspectTool().execute(
        view === 'modules'
          ? { action: 'overview' }
          : view === 'module'
            ? { action: 'detail', id: params.id }
            : { action: 'maintain', category: params.category },
        ctx
      )
    } catch (err) {
      return { ok: false, error: `self status view=${view} 失败: ${(err as Error).message}` }
    }
  }

  private async executeStatus(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const viewResult = await this.executeStatusView(params, ctx)
    if (viewResult) return viewResult
    try {
      const sessionKey = currentSessionId() ?? ctx?.sessionId ?? ctx?.taskId ?? 'global'
      const rawConfig = (ctx?.config ?? {}) as Record<string, unknown>
      const llm = (rawConfig.llm ?? {}) as Record<string, unknown>
      const toolPolicy =
        ((rawConfig.frontendToolPolicy as Record<string, unknown> | undefined)?.tools as
          | Record<string, { enabled: boolean }>
          | undefined) ?? {}
      const disabledTools = getFrontendTools()
        .filter((m) => !isToolEnabled(m.id, toolPolicy))
        .map((m) => ({
          id: m.id,
          name: m.name,
          riskLevel: m.riskLevel,
          howToEnable: `self action=set config:{"frontendToolPolicy":{"tools":{"${m.id}":{"enabled":true}}}}`
        }))

      // TIMER/cron：待触发的定时任务（到点唤醒 AI）
      let timers: Array<Record<string, unknown>> = []
      let timersError: string | undefined
      try {
        const scheduler = ctx?.getCronScheduler?.()
        if (scheduler) {
          timers = (scheduler.listJobs() ?? []).map((j) => ({
            id: j.id,
            schedule: j.schedule,
            enabled: j.enabled !== false,
            ...(j.lastRunAt ? { lastRunAt: j.lastRunAt } : {}),
            promptPreview:
              typeof j.prompt === 'string' && j.prompt.length > 120
                ? `${j.prompt.slice(0, 120)}…`
                : j.prompt
          })) as Array<Record<string, unknown>>
        } else {
          timersError = '定时任务调度器未初始化'
        }
      } catch (err) {
        timersError = (err as Error).message
      }

      // 待触发的 [TIMER] 倒计时（ActivationManager；区别于 cron 定时任务）
      let pendingTimers: Array<{ id: string; fireAt: number; task: string }> = []
      try {
        pendingTimers = (ctx?.getPendingTimers?.() ?? []).map((t) => ({
          id: t.id,
          fireAt: t.fireAt,
          task: t.task
        }))
      } catch {
        /* 注入缺失不阻断状态查看 */
      }

      // 在跑的后台工具任务（tool_watch / tool_stop 管理的托管运行）：只列本会话仍在跑的，
      // 字段收紧到 AI 需要的（不带 AbortController 等不可序列化对象）
      let backgroundTasks: Array<Record<string, unknown>> = []
      try {
        backgroundTasks = listRunningManagedRuns(sessionKey).map((r) => ({
          taskId: r.taskId,
          toolName: r.toolName,
          args: r.args,
          startedAt: r.startedAt,
          runningMs: Date.now() - r.startedAt
        }))
      } catch {
        /* 非主进程环境无托管表 */
      }

      // 子 agent（异步委托）
      let subAgents: Array<Record<string, unknown>> = []
      try {
        subAgents = (ctx?.listActiveSubAgents?.() ?? []) as Array<Record<string, unknown>>
      } catch {
        /* 注入缺失不阻断状态查看 */
      }

      // 工作流 / 记忆工作流状态
      let workflowActive: Array<Record<string, unknown>> = []
      try {
        const wf = ctx?.getWorkflowManager?.()
        workflowActive = (wf?.listActiveInstances() ?? []).map((inst) => ({
          id: inst.id,
          templateId: inst.templateId,
          templateName: inst.templateName,
          status: inst.status,
          currentNode: inst.currentNode,
          startedAt: inst.startedAt
        })) as Array<Record<string, unknown>>
      } catch {
        /* 未装配工作流管理器 */
      }

      // 内核/模块/hook 概览（原 kernel_inspect / module_inspect / hook_list 读取能力并入 status）
      let kernelOverview: Record<string, unknown> | null = null
      try {
        const snap = buildKernelStatus()
        kernelOverview = { counts: snap.counts, bySource: snap.bySource }
      } catch {
        /* 非内核环境 */
      }
      let moduleOverview: Record<string, unknown> | null = null
      try {
        const snapshot =
          ctx?.getModuleRegistry?.()?.getSnapshot() ??
          MODULE_DEFS.map((m) => ({ ...m, ok: null, error: '', updatedAt: null }))
        const compact = snapshot.map((m) => ({
          id: m.id,
          name: m.name,
          category: m.category,
          ok: (m as { ok?: boolean | null }).ok ?? null,
          error: ((m as { error?: string }).error || undefined) as string | undefined
        }))
        const failing = compact.filter((m) => m.ok === false)
        moduleOverview = {
          total: compact.length,
          failing: failing.length,
          failingIds: failing.map((m) => m.id),
          modules: compact
        }
      } catch {
        /* 非主进程环境 */
      }
      const hooks: Array<Record<string, unknown>> = []
      try {
        const hm = ctx?.hookManager
        for (const event of HOOK_EVENTS) {
          for (const h of hm?.listByEvent(event) ?? []) {
            hooks.push({ event, matcher: h.matcher ?? '.*', type: h.handler.type, source: 'config' })
          }
          const kernelHooks = kernelRegistry
            .getHandles('hook')
            .filter((hh) => (hh.value as { event: string }).event === event)
          for (const hh of kernelHooks) {
            const v = hh.value as { matcher?: string }
            hooks.push({
              event,
              matcher: v.matcher ?? '.*',
              type: 'function',
              source: hh.source.kind === 'plugin' ? `plugin:${hh.source.pluginName}` : 'kernel'
            })
          }
        }
      } catch {
        /* 注入缺失 */
      }

      const autonomy = ctx?.getAutonomyStatus?.() ?? null
      const contextUsage = ctx?.getContextUsage?.() ?? null
      // 记忆工作流：在跑实例按内置模板 id 前缀判定（不是按名字猜）；
      // 调度器开关/运行态读监控 Supervisor（宿主未注入时为 null，不编造）
      const memoryWorkflowActive = workflowActive.filter((w) =>
        String(w.templateId ?? '').startsWith(MEMORY_WORKFLOW_TEMPLATE_PREFIX)
      )
      let memoryWorkflow: { enabled: boolean; running: boolean } | null = null
      try {
        memoryWorkflow = ctx?.getMemoryWorkflowStatus?.() ?? null
      } catch {
        /* 注入缺失不阻断状态查看 */
      }

      return {
        ok: true,
        data: {
          self: {
            aiId: ctx?.getSessionAiId?.(ctx?.sessionId ?? undefined) ?? null,
            userId: ctx?.user?.UID ?? null,
            userName: ctx?.user?.用户名 ?? null,
            sessionId: currentSessionId() ?? ctx?.sessionId ?? null
          },
          model: {
            provider: llm.provider ?? null,
            model: llm.model ?? contextUsage?.model ?? null,
            visionEnabled: llm.visionEnabled !== false
          },
          modes: {
            plan: isPlanModeActive(sessionKey),
            acceptEdits: isAcceptEditsActive(sessionKey),
            autoPermission: isAutoPermissionActive(sessionKey),
            permissionGreenlight: rawConfig.permissionGreenlight === true
          },
          contextUsage,
          disabledTools,
          enabledToolCount: getFrontendTools().length - disabledTools.length,
          timers,
          ...(timersError ? { timersError } : {}),
          pendingTimers,
          backgroundTasks,
          subAgents,
          workflows: { active: workflowActive, memoryWorkflowActive, memoryWorkflow },
          kernel: kernelOverview,
          modules: moduleOverview,
          hooks: { total: hooks.length, list: hooks },
          autonomy,
          howTo: {
            enableTool: 'self action=set config:{"frontendToolPolicy":{"tools":{"<工具id>":{"enabled":true}}}}',
            setConfig: 'self action=set config:{...局部配置}（改完即时生效）',
            removeConfigPatch: 'self action=set removePatch:"<覆盖名>"',
            moduleDetail: 'self action=status view=module id:"<模块id>"（功能/关键文件/状态 + 维护规则）',
            maintenanceGuide: 'self action=status view=maintain category:"module|plugin|skill|hook|config|health"',
            effectiveConfig: 'self action=status view=effective key:"<配置项>"（当前实际生效值）',
            kernelDetail: 'self action=status view=kernel kind:"tool|hook|prompt|configPatch|command"',
            restart: 'self action=restart reason:"原因"'
          }
        }
      }
    } catch (err) {
      return { ok: false, error: `self status 失败: ${(err as Error).message}` }
    }
  }

  private async executeSet(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const results: Record<string, unknown> = {}
    let didSomething = false
    const { ConfigPatchTool } = await import('./config-patch')
    const configPatch = new ConfigPatchTool()

    if (params.listPatches === true) {
      didSomething = true
      results.patches = await configPatch.execute({ action: 'list' }, ctx)
    }
    if (typeof params.removePatch === 'string' && params.removePatch.trim()) {
      didSomething = true
      results.removed = await configPatch.execute(
        { action: 'delete', name: params.removePatch.trim() },
        ctx
      )
    }
    if (params.config && typeof params.config === 'object' && !Array.isArray(params.config)) {
      didSomething = true
      const name =
        typeof params.patchName === 'string' && params.patchName.trim()
          ? params.patchName.trim()
          : `self-${Date.now()}`
      results.config = await configPatch.execute(
        { action: 'write', name, patch: params.config },
        ctx
      )
    }
    if (typeof params.autonomy === 'boolean') {
      didSomething = true
      // 安全边界：团队成员不允许自行启停自主模式（与 restart 同一边界；成员只对 Lead 负责）
      if (getTeamContext()) {
        results.autonomy = { ok: false, error: '团队成员不允许开启或停止自主模式（self set autonomy 仅主对话/Lead 可用）' }
      } else if (!ctx?.setAutonomyMode) {
        results.autonomy = { ok: false, error: '当前环境未注入自主模式控制（仅主对话可用）' }
      } else {
        try {
          results.autonomy = await ctx.setAutonomyMode(params.autonomy)
        } catch (err) {
          results.autonomy = { ok: false, error: (err as Error).message }
        }
      }
    }
    if (typeof params.mode === 'string' && params.mode.trim()) {
      didSomething = true
      const modeAction = typeof params.modeAction === 'string' ? params.modeAction.trim() : 'enter'
      const mode = params.mode.trim()
      const actionMap: Record<string, string> = {
        'enter:plan': 'enter_plan',
        'exit:plan': 'exit_plan',
        'enter:accept_edits': 'enter_accept_edits',
        'exit:accept_edits': 'exit_accept_edits',
        'enter:auto_permission': 'enter_auto_permission',
        'exit:auto_permission': 'exit_auto_permission'
      }
      const mergedAction = actionMap[`${modeAction}:${mode}`]
      if (!mergedAction) {
        results.mode = {
          ok: false,
          error: `未知 mode/modeAction: ${modeAction}/${mode}（支持 plan/accept_edits/auto_permission 与 enter/exit）`
        }
      } else {
        const modeParams: Record<string, unknown> = {
          action: mergedAction,
          ...(typeof params.plan === 'string' ? { plan: params.plan } : {})
        }
        // 经执行链走 set_mode（能力闸 / 工具开关 / 守卫 / hook 对 self set 同样生效），
        // 不直接 new SetModeTool().execute 绕过闸门；没有执行链通道（测试/其他宿主）才直接执行
        if (ctx?.executeSubTool) {
          results.mode = await ctx.executeSubTool('set_mode', modeParams)
        } else {
          const { SetModeTool } = await import('./merged-tools')
          results.mode = await new SetModeTool().execute(modeParams, ctx)
        }
      }
    }

    if (!didSomething) {
      return {
        ok: false,
        error:
          'self set 需要指定操作：config（局部覆盖）/ removePatch / listPatches / autonomy（true/false）/ mode+modeAction'
      }
    }
    const anyFailed = Object.values(results).some(
      (r) => r && typeof r === 'object' && (r as { ok?: boolean }).ok === false
    )
    return anyFailed
      ? { ok: false, error: '部分自我设置失败（详见 data）', data: results }
      : { ok: true, data: results }
  }

  private async executeRestart(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    // 安全边界：团队成员（Team）不允许自我重启（原 team-tools 排除 app_restart；合并后在此拦 self restart）
    if (getTeamContext()) {
      return {
        ok: false,
        error: '团队成员不允许重启应用（self restart 仅主对话/Lead 可用）'
      }
    }
    const reason =
      typeof params.reason === 'string' && params.reason.trim()
        ? params.reason.trim()
        : 'AI 通过 self 请求重启应用'
    const { AppRestartTool } = await import('./app-restart')
    return new AppRestartTool().execute({ reason }, ctx)
  }
}
