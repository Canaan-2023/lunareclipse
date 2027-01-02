/**
 * @category 测试
 * @summary 合并工具：按旧工具名写的规则必须按 action 继续生效，旧名调用仍能执行
 * 为什么存在：工具合并后一个名字带多个 action，所有「按工具名写的规则」（启用开关、权限覆写、
 * 能力闸 denyTools/denyCaps、守卫黑白名单、hook matcher、子 agent 黑白名单、工作流 toolId）
 * 都只认新名——用户过去关掉/禁用的某个旧动作会被整工具放行，模型按旧记忆写出的旧名直接报未注册。
 * 不删理由：这些规则是用户写下的授权边界，合并不能替用户放宽；任何一处漏映射都是越权。
 */
import { fileURLToPath } from 'url'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveGuardianPolicy } from '@shared/runtime/guardian'
import type { GuardianPolicyConfig } from '@shared/runtime/guardian'
import {
  mergedActionPolicyDeny,
  mergedCallRules,
  groupByMergedTarget,
  resolveLegacyToolCall
} from '@shared/tools/merge-map'
import { checkCapability } from '../electron/main/kernel/capability'
import { HookExecutor } from '../electron/main/hooks/hook-manager'
import type { ResolvedHook } from '../electron/main/hooks/types'
import { evaluateToolGateway } from '../electron/main/tools/tool-gateway'
import { createToolRegistry } from '../electron/main/tools/index'
import { executeTool } from '../electron/main/tools/execute-tool'
import { isPlanModeActive, resetPlanModeState } from '../electron/main/tools/plan-mode'
import { SubAgentManager } from '../electron/main/sub-agent'
import type { SubAgentExecuteFn } from '../electron/main/sub-agent'
import { getSubAgentToolScope, subAgentToolScopeDeny } from '../electron/main/sub-agent/tool-scope'
import { dispatchToolCalls } from '../electron/main/api/llm/tool-loop-dispatch'
import type { DistillBookkeeper } from '../electron/main/api/llm/tool-loop-distill'
import type { StreamCallbacks, ToolExecutor, WireMessage } from '../electron/main/api/llm-types'

const toolPolicy = (entries: Record<string, boolean>): Record<string, { enabled: boolean }> =>
  Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, { enabled: v }]))

afterEach(() => resetPlanModeState())

describe('映射表：一次调用要对照的名字与 action 级能力', () => {
  it('names = 新名 + 该 action 对应的旧工具 id；riskLevel 取旧工具里最高的', () => {
    expect(mergedCallRules('self', 'restart').names).toEqual(['self', 'app_restart'])
    expect(mergedCallRules('self', 'restart').riskLevel).toBe('high')
    expect(mergedCallRules('self', 'set').riskLevel).toBe('medium')
    expect(mergedCallRules('self', 'status').names).toEqual([
      'self',
      'kernel_inspect',
      'module_inspect',
      'hook_list',
      'context_usage'
    ])
    expect(mergedCallRules('backup', 'restore').names).toEqual(['backup', 'restore_file'])
    // 非合并工具 / 无 action：只有自己
    expect(mergedCallRules('Read', undefined).names).toEqual(['Read'])
    expect(mergedCallRules('self', '').names).toEqual(['self'])
  })

  it('browser takeover 保留旧 browser_takeover 的 browser:manager 能力标签；其他 action 不背这个标签', () => {
    expect(mergedCallRules('browser', 'takeover').caps).toEqual(['browser:manager'])
    expect(mergedCallRules('browser', 'snapshot').caps).toBeUndefined()
    expect(mergedCallRules('browser', 'navigate').caps).toBeUndefined()
    expect(mergedCallRules('computer', 'mouse_click').caps).toBeUndefined()
  })

  it('resolveLegacyToolCall：旧名 → 合并工具 + action；不是旧名返回 null', () => {
    expect(resolveLegacyToolCall('browser_navigate', { url: 'https://example.com' })).toEqual({
      name: 'browser',
      args: { url: 'https://example.com', action: 'navigate' }
    })
    expect(resolveLegacyToolCall('workflow_run', { templateId: 't' })).toEqual({
      name: 'workflow',
      args: { templateId: 't', action: 'run' }
    })
    // self.status 聚合的只读旧工具也能解析
    expect(resolveLegacyToolCall('hook_list', {})).toEqual({ name: 'self', args: { action: 'status' } })
    // 旧名权威：模型即便乱带 action 也按旧名对应的 action 执行
    expect(resolveLegacyToolCall('enter_plan_mode', { action: 'exit_plan' })).toEqual({
      name: 'set_mode',
      args: { action: 'enter_plan' }
    })
    expect(resolveLegacyToolCall('Read', { file_path: 'a' })).toBeNull()
    expect(resolveLegacyToolCall('browser', { action: 'click' })).toBeNull()
  })

  it('groupByMergedTarget：旧名归并到合并工具，并给出每个合并工具被点名的 action 与点它的旧名', () => {
    const g = groupByMergedTarget(['Read', 'browser_navigate', 'browser_click'])
    expect(g.names.has('Read')).toBe(true)
    expect(g.names.has('browser')).toBe(true)
    expect(g.actionsByTool.get('browser')).toEqual(
      new Map([
        ['navigate', 'browser_navigate'],
        ['click', 'browser_click']
      ])
    )
    expect(g.actionsByTool.has('Read')).toBe(false)
  })
})

describe('启用开关：旧键显式关闭只拒对应 action', () => {
  it('mergedActionPolicyDeny 的口径', () => {
    expect(mergedActionPolicyDeny('set_mode', 'enter_plan', toolPolicy({ enter_plan_mode: false }))).toContain('enter_plan_mode')
    expect(mergedActionPolicyDeny('set_mode', 'exit_plan', toolPolicy({ enter_plan_mode: false }))).toBeUndefined()
    // 新键显式配置优先（用户在新开关上表态后旧键不再约束）
    expect(mergedActionPolicyDeny('set_mode', 'enter_plan', toolPolicy({ enter_plan_mode: false, set_mode: true }))).toBeUndefined()
    // 聚合多个旧工具的 action：全部显式关闭才拒
    expect(mergedActionPolicyDeny('self', 'status', toolPolicy({ hook_list: false }))).toBeUndefined()
    expect(
      mergedActionPolicyDeny('self', 'status', toolPolicy({ kernel_inspect: false, module_inspect: false, hook_list: false, context_usage: false }))
    ).toBeTruthy()
    // 非合并工具 / 无策略：不介入
    expect(mergedActionPolicyDeny('Read', '', toolPolicy({ Read: false }))).toBeUndefined()
    expect(mergedActionPolicyDeny('set_mode', 'enter_plan', undefined)).toBeUndefined()
  })

  it('executeTool：旧配置关掉 enter_plan_mode 后，set_mode action=enter_plan 被拒、其余 action 不受影响', async () => {
    const tools = toolPolicy({ enter_plan_mode: false })
    const reg = createToolRegistry(
      { sessionId: 'legacy-policy', config: { frontendToolPolicy: { tools } } },
      { toolsPolicy: tools }
    )
    expect(reg.tools.has('set_mode')).toBe(true)
    const denied = await executeTool(reg, 'set_mode', { action: 'enter_plan' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('enter_plan_mode')
    expect(isPlanModeActive('legacy-policy')).toBe(false)

    // 对照：同一注册表里没被旧规则点名的 action 照常执行
    const ok = await executeTool(reg, 'set_mode', { action: 'enter_accept_edits' })
    expect(ok.ok).toBe(true)
  })

  it('按注册表构造时的开关判定：记忆工作流自己的开关表不被前端配置里的旧键顶替', async () => {
    const reg = createToolRegistry(
      { sessionId: 'legacy-policy-reg', config: { frontendToolPolicy: { tools: toolPolicy({ enter_plan_mode: false }) } } },
      { toolsPolicy: toolPolicy({ set_mode: true }) }
    )
    const r = await executeTool(reg, 'set_mode', { action: 'enter_plan' })
    expect(r.ok).toBe(true)
  })
})

describe('权限覆写 / 能力闸：旧名规则按 action 生效，多处规则取最严', () => {
  it('toolPermissionOverrides：新键 default 顶不掉旧键对 app_restart 的 deny', async () => {
    const reg = createToolRegistry({
      sessionId: 'legacy-override',
      config: { toolPermissionOverrides: { self: 'default', app_restart: 'deny' } }
    })
    const r = await executeTool(reg, 'self', { action: 'restart', reason: 'test' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('权限策略拒绝')
  })

  it('toolPermissionOverrides：只拒被点名的 action', async () => {
    const reg = createToolRegistry({
      sessionId: 'legacy-override-2',
      config: { toolPermissionOverrides: { enter_plan_mode: 'deny' } }
    })
    const denied = await executeTool(reg, 'set_mode', { action: 'enter_plan' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('权限策略拒绝')
    const other = await executeTool(reg, 'set_mode', { action: 'enter_accept_edits' })
    expect(other.ok).toBe(true)
  })

  it('capabilityPolicy.denyTools 写旧名 → 合并工具的对应 action 被能力闸拒绝', async () => {
    const reg = createToolRegistry({
      sessionId: 'legacy-cap',
      config: { capabilityPolicy: { enabled: true, denyTools: ['enter_plan_mode'] } }
    })
    const denied = await executeTool(reg, 'set_mode', { action: 'enter_plan' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('能力策略')
    const other = await executeTool(reg, 'set_mode', { action: 'exit_plan' })
    expect(other.error ?? '').not.toContain('能力策略')
  })

  it('checkCapability：denyCaps 拦 browser takeover（browser:manager），不殃及 snapshot', () => {
    const cfg = { capabilityPolicy: { enabled: true, denyCaps: ['browser:manager'] } }
    const takeover = mergedCallRules('browser', 'takeover')
    const snap = mergedCallRules('browser', 'snapshot')
    const d = checkCapability(
      'browser',
      { caps: takeover.caps ?? [], riskLevel: 'medium' },
      cfg,
      undefined,
      { names: takeover.names }
    )
    expect(d.allowed).toBe(false)
    expect(d.reason).toContain('browser:manager')
    const s = checkCapability(
      'browser',
      { caps: snap.caps ?? [], riskLevel: 'low' },
      cfg,
      undefined,
      { names: snap.names }
    )
    expect(s.allowed).toBe(true)
    // denyTools 写旧名 browser_takeover 同样只拦 takeover
    const byName = checkCapability(
      'browser',
      { caps: [], riskLevel: 'medium' },
      { capabilityPolicy: { enabled: true, denyTools: ['browser_takeover'] } },
      undefined,
      { names: takeover.names }
    )
    expect(byName.allowed).toBe(false)
  })
})

describe('守卫 ToolGateway：denyTools / requireApprovalTools 认旧名', () => {
  const mkSnap = (cfg: GuardianPolicyConfig) => ({
    id: 's',
    mode: 'guardian' as const,
    effectiveMode: 'guardian' as const,
    capturedAt: 1,
    source: 'default-kind' as const,
    config: resolveGuardianPolicy(cfg)
  })

  it('denyTools 写旧名：对应 action 被拒，其他 action 放行', () => {
    const snap = mkSnap({ mode: 'guardian', denyTools: ['enter_plan_mode'] })
    const denied = evaluateToolGateway({
      toolName: 'set_mode',
      params: { action: 'enter_plan' },
      behaviorReadOnly: false,
      snapshot: snap,
      aliases: ['enter_plan_mode']
    })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('guardian-tool-denied')
    const pass = evaluateToolGateway({
      toolName: 'set_mode',
      params: { action: 'exit_plan' },
      behaviorReadOnly: false,
      snapshot: snap,
      aliases: ['exit_plan_mode']
    })
    expect(pass.allowed).toBe(true)
  })

  it('requireApprovalTools 写旧名：对应 action 需审批；deny 优先于 autoApprove', () => {
    const approval = evaluateToolGateway({
      toolName: 'set_mode',
      params: { action: 'enter_plan' },
      behaviorReadOnly: false,
      snapshot: mkSnap({ mode: 'guardian', requireApprovalTools: ['enter_plan_mode'] }),
      aliases: ['enter_plan_mode']
    })
    expect(approval.allowed).toBe(false)
    expect(approval.code).toBe('guardian-tool-approval-required')
    const autoOk = evaluateToolGateway({
      toolName: 'set_mode',
      params: { action: 'enter_plan' },
      behaviorReadOnly: false,
      snapshot: mkSnap({ mode: 'guardian', requireApprovalTools: ['enter_plan_mode'], autoApproveTools: ['set_mode'] }),
      aliases: ['enter_plan_mode']
    })
    expect(autoOk.allowed).toBe(true)
    const denyWins = evaluateToolGateway({
      toolName: 'set_mode',
      params: { action: 'enter_plan' },
      behaviorReadOnly: false,
      snapshot: mkSnap({ mode: 'guardian', denyTools: ['enter_plan_mode'], autoApproveTools: ['set_mode'] }),
      aliases: ['enter_plan_mode']
    })
    expect(denyWins.allowed).toBe(false)
  })
})

describe('Hook matcher：写旧名的 matcher 对合并工具的对应 action 触发', () => {
  const jsHook = (code: string, matcher?: string): ResolvedHook => ({
    event: 'PreToolUse',
    handler: { type: 'javascript', handler: code, timeout: 5000 },
    matcher,
    scope: 'global',
    sourceFile: '<unit-test>'
  })

  it('toolAliases 命中旧名 matcher；没有别名时不误触发', async () => {
    const exec = new HookExecutor()
    const base = {
      event: 'PreToolUse' as const,
      toolName: 'set_mode',
      toolParams: { action: 'enter_plan' },
      cwd: fileURLToPath(new URL('..', import.meta.url))
    }
    const hit = await exec.run(
      [jsHook('return { action: "block", message: "legacy matcher" }', 'enter_plan_mode')],
      'PreToolUse',
      { ...base, toolAliases: ['enter_plan_mode'] }
    )
    expect(hit.action).toBe('block')
    const miss = await exec.run(
      [jsHook('return { action: "block", message: "legacy matcher" }', 'enter_plan_mode')],
      'PreToolUse',
      base
    )
    expect(miss.action).toBe('continue')
    // 新名 matcher 照常
    const byNew = await exec.run(
      [jsHook('return { action: "block" }', 'set_mode')],
      'PreToolUse',
      { ...base, toolAliases: ['enter_plan_mode'] }
    )
    expect(byNew.action).toBe('block')
  })
})

describe('子 agent 黑白名单：旧名落到 action 级', () => {
  interface TestTool {
    name: string
    execute: () => Promise<string>
  }
  const tools: TestTool[] = [
    { name: 'browser', execute: async () => 'ok' },
    { name: 'self', execute: async () => 'ok' },
    { name: 'Read', execute: async () => 'ok' }
  ]

  async function launch(opts: { allowedTools?: string[]; disallowedTools?: string[] }): Promise<string[] | undefined> {
    let names: string[] | undefined
    const execFn: SubAgentExecuteFn<TestTool> = async (_messages, subTools) => {
      names = subTools.map((t) => t.name)
      return 'done'
    }
    const manager = new SubAgentManager<TestTool>(execFn, tools, {}, { maxConcurrent: 2, maxSpawnDepth: 1 })
    await manager.launchOne({ systemPrompt: 'p', userMessage: 'u', ...opts })
    return names
  }

  it('allowedTools 只写旧名 browser_navigate：拿到 browser，但只允许 navigate 动作', async () => {
    const names = await launch({ allowedTools: ['browser_navigate', 'Read'] })
    expect(names).toEqual(['browser', 'Read'])
  })

  it('作用域内：白名单外的 action 被拒；黑名单旧名只拒对应动作', async () => {
    const seen: Array<{ allowed: string | undefined; denied: string | undefined; other: string | undefined }> = []
    const execFn: SubAgentExecuteFn<TestTool> = async () => {
      const scope = getSubAgentToolScope()
      seen.push({
        allowed: subAgentToolScopeDeny(scope, 'browser', 'click'),
        denied: subAgentToolScopeDeny(scope, 'self', 'restart'),
        other: subAgentToolScopeDeny(scope, 'self', 'status')
      })
      return 'done'
    }
    const manager = new SubAgentManager<TestTool>(execFn, tools, {}, { maxConcurrent: 1, maxSpawnDepth: 1 })
    await manager.launchOne({
      systemPrompt: 'p',
      userMessage: 'u',
      allowedTools: ['browser_navigate', 'Read'],
      disallowedTools: ['app_restart']
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].allowed).toContain('browser')
    expect(seen[0].denied).toContain('app_restart')
    expect(seen[0].other).toBeUndefined()
  })

  it('黑名单写合并工具新名仍是整工具移除；写旧名不移除整个合并工具', async () => {
    const names = await launch({ disallowedTools: ['app_restart', 'Read'] })
    expect(names).toEqual(['browser', 'self'])
    const whole = await launch({ disallowedTools: ['self'] })
    expect(whole).toEqual(['browser', 'Read'])
  })
})

describe('旧名运行时解析：模型写出旧工具名时照常执行', () => {
  it('executeTool 直接收到旧名 → 路由到合并工具 + action', async () => {
    const reg = createToolRegistry({ sessionId: 'legacy-shim' }, {})
    expect(reg.tools.has('enter_plan_mode')).toBe(false)
    const r = await executeTool(reg, 'enter_plan_mode', {})
    expect(r.ok).toBe(true)
    expect(isPlanModeActive('legacy-shim')).toBe(true)
  })

  it('派发阶段：旧名调用解析为合并工具，参数带上 action；会话历史仍保留模型实际写出的名字', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const executors: ToolExecutor[] = [
      {
        name: 'set_mode',
        description: '',
        parameters: {},
        execute: async (args) => {
          calls.push({ name: 'set_mode', args })
          return JSON.stringify({ ok: true })
        }
      }
    ]
    const conversation: WireMessage[] = []
    const callbacks: StreamCallbacks = { onToken: () => {}, onDone: () => {}, onError: () => {} }
    const bookkeeper: DistillBookkeeper = { entries: [], record: () => {}, flush: async () => {} }
    const map = new Map([[0, { id: 'c1', name: 'enter_plan_mode', args: '{}' }]])
    const res = await dispatchToolCalls(map, '', '', {
      conversation,
      tools: executors,
      callbacks,
      ctrl: new AbortController(),
      bookkeeper,
      isDeepSeekProvider: false
    })
    expect(calls).toEqual([{ name: 'set_mode', args: { action: 'enter_plan' } }])
    expect(JSON.parse(res.execResults[0].result).ok).toBe(true)
    const assistant = conversation[0] as { tool_calls: Array<{ function: { name: string } }> }
    expect(assistant.tool_calls[0].function.name).toBe('enter_plan_mode')
  })

  it('只注册了旧工具的调用方：executeTool 不折算成不存在的合并工具，直接执行旧工具', async () => {
    let received: Record<string, unknown> | null = null
    const reg = {
      tools: new Map([
        [
          'restore_file',
          {
            name: 'restore_file',
            execute: async (args: Record<string, unknown>) => {
              received = args
              return { ok: true }
            }
          }
        ]
      ]),
      ctx: { sessionId: 'legacy-only', config: {} },
      queriedTools: new Set<string>()
    } as never
    const r = await executeTool(reg, 'restore_file', { backupId: 'bk_1' })
    expect(r.ok).toBe(true)
    expect(received).toEqual({ backupId: 'bk_1' })
  })

  it('只注册了旧 executor 的调用方：派发阶段仍执行旧 executor，不报合并工具未注册', async () => {
    const calls: Array<Record<string, unknown>> = []
    const executors: ToolExecutor[] = [
      {
        name: 'screen_capture',
        description: '',
        parameters: {},
        execute: async (args) => {
          calls.push(args)
          return JSON.stringify({ ok: true })
        }
      }
    ]
    const conversation: WireMessage[] = []
    const callbacks: StreamCallbacks = { onToken: () => {}, onDone: () => {}, onError: () => {} }
    const bookkeeper: DistillBookkeeper = { entries: [], record: () => {}, flush: async () => {} }
    const map = new Map([[0, { id: 'c_old', name: 'screen_capture', args: '{}' }]])
    const res = await dispatchToolCalls(map, '', '', {
      conversation,
      tools: executors,
      callbacks,
      ctrl: new AbortController(),
      bookkeeper,
      isDeepSeekProvider: false
    })
    expect(calls).toEqual([{}])
    expect(JSON.parse(res.execResults[0].result).ok).toBe(true)
  })
})
