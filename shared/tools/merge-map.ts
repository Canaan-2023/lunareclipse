/**
 * @category 工具
 * @summary 工具合并映射：新合并工具 ↔ 旧工具名/action 的对照，以及「按旧工具名写的规则」怎么落到 action 上。
 *
 * 为什么单独成文件：目录、工具注册表、执行链权限覆盖、提示词扫描测试四处都要用同一张映射表，
 * 各写一份必然漂移（漏一个旧工具名就会让用户旧规则失效或提示词扫描误报）。
 * 不删理由：本文件是合并映射的唯一真源——启用开关、权限覆写、能力闸、守卫名单、hook matcher、
 * 子 agent 黑白名单、旧名调用解析全部从这里取对照；删掉或另抄一份都会让某一处规则静默失效。
 */

import { TOOL_MAP } from './catalog'

/** 新合并工具 → 旧工具 id 列表（用于旧权限规则迁移/旧开关聚合） */
export const MERGED_FROM: Record<string, readonly string[]> = {
  computer: [
    'mouse_move',
    'mouse_click',
    'mouse_double_click',
    'mouse_drag',
    'mouse_scroll',
    'key_press',
    'type_text',
    'screen_capture',
    'screen_info',
    'app_list',
    'app_focus'
  ],
  browser: [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_scroll',
    'browser_evaluate',
    'browser_status',
    'browser_takeover'
  ],
  workflow: [
    'workflow_define',
    'workflow_run',
    'workflow_status',
    'workflow_modify',
    'workflow_save',
    'workflow_list',
    'workflow_edit',
    'workflow_io'
  ],
  set_mode: [
    'enter_plan_mode',
    'exit_plan_mode',
    'enter_accept_edits_mode',
    'exit_accept_edits_mode',
    'enter_auto_permission_mode',
    'exit_auto_permission_mode'
  ],
  mcp: [
    'list_mcp_resources',
    'read_mcp_resource',
    'list_mcp_prompts',
    'get_mcp_prompt',
    'mcp_list_servers'
  ],
  backup: ['backup_file', 'restore_file'],
  self: ['kernel_inspect', 'module_inspect', 'hook_list', 'context_usage', 'config_patch', 'app_restart']
}

/** 新合并工具 → (action → 旧工具 id) 单值对照（旧 id 可直接由 `${newTool}_${action}` 推导的已显式列出） */
export const ACTION_TO_LEGACY: Record<string, Record<string, string>> = {
  computer: {
    screen_capture: 'screen_capture',
    screen_info: 'screen_info',
    mouse_move: 'mouse_move',
    mouse_click: 'mouse_click',
    mouse_double_click: 'mouse_double_click',
    mouse_drag: 'mouse_drag',
    mouse_scroll: 'mouse_scroll',
    key_press: 'key_press',
    type_text: 'type_text',
    app_list: 'app_list',
    app_focus: 'app_focus'
  },
  browser: {
    navigate: 'browser_navigate',
    snapshot: 'browser_snapshot',
    click: 'browser_click',
    type: 'browser_type',
    scroll: 'browser_scroll',
    evaluate: 'browser_evaluate',
    status: 'browser_status',
    takeover: 'browser_takeover'
  },
  workflow: {
    define: 'workflow_define',
    run: 'workflow_run',
    status: 'workflow_status',
    modify: 'workflow_modify',
    save: 'workflow_save',
    list: 'workflow_list',
    edit: 'workflow_edit',
    io: 'workflow_io'
  },
  set_mode: {
    enter_plan: 'enter_plan_mode',
    exit_plan: 'exit_plan_mode',
    enter_accept_edits: 'enter_accept_edits_mode',
    exit_accept_edits: 'exit_accept_edits_mode',
    enter_auto_permission: 'enter_auto_permission_mode',
    exit_auto_permission: 'exit_auto_permission_mode'
  },
  mcp: {
    list_resources: 'list_mcp_resources',
    read_resource: 'read_mcp_resource',
    list_prompts: 'list_mcp_prompts',
    get_prompt: 'get_mcp_prompt',
    list_servers: 'mcp_list_servers'
  },
  backup: {
    backup: 'backup_file',
    restore: 'restore_file'
  },
  self: {
    restart: 'app_restart',
    set: 'config_patch'
  }
}

/** self.status 聚合的只读自省旧工具（不在 ACTION_TO_LEGACY 单值表里，单独列一份供两处共用） */
const SELF_STATUS_LEGACY: readonly string[] = ['kernel_inspect', 'module_inspect', 'hook_list', 'context_usage']

/** action 对应的旧工具 id 列表（self.status 聚合多个只读自省旧工具；其余为单值/空） */
export function legacyToolIdsForAction(newTool: string, action: unknown): string[] {
  const a = typeof action === 'string' ? action : ''
  if (newTool === 'self' && a === 'status') return [...SELF_STATUS_LEGACY]
  const one = ACTION_TO_LEGACY[newTool]?.[a]
  return one ? [one] : []
}

/** 旧工具 id → (新工具, action) 反查（用于 UI/提示词迁移、旧名调用解析） */
export function legacyToolTarget(oldToolId: string): { newTool: string; action: string } | null {
  for (const [newTool, map] of Object.entries(ACTION_TO_LEGACY)) {
    for (const [action, oldId] of Object.entries(map)) {
      if (oldId === oldToolId) return { newTool, action }
    }
  }
  if (SELF_STATUS_LEGACY.includes(oldToolId)) return { newTool: 'self', action: 'status' }
  return null
}

/**
 * 旧工具名调用 → 合并工具 + action（模型按旧提示词/旧记忆写出旧名时仍能执行，不再报「工具未注册」）。
 * 旧名权威：即便参数里带了别的 action，也按旧名对应的 action 执行。不是旧名返回 null。
 */
export function resolveLegacyToolCall(
  name: string,
  args: Record<string, unknown>
): { name: string; args: Record<string, unknown> } | null {
  const t = legacyToolTarget(name)
  if (!t) return null
  return { name: t.newTool, args: { ...args, action: t.action } }
}

/**
 * 把一组工具名按合并映射归并：names = 过滤用的工具名集合（原名 + 折算出的合并工具名）；
 * actionsByTool = 每个合并工具被点名的 action → 点它的旧工具 id
 */
export function groupByMergedTarget(toolNames: readonly string[]): {
  names: Set<string>
  actionsByTool: Map<string, Map<string, string>>
} {
  const names = new Set<string>()
  const actionsByTool = new Map<string, Map<string, string>>()
  for (const id of toolNames) {
    names.add(id)
    const t = legacyToolTarget(id)
    if (!t) continue
    names.add(t.newTool)
    const actions = actionsByTool.get(t.newTool) ?? new Map<string, string>()
    actions.set(t.action, id)
    actionsByTool.set(t.newTool, actions)
  }
  return { names, actionsByTool }
}

/** 合并工具某个 action 的旧能力标签/风险等级（旧工具原值；插件旧工具不在静态目录，故在此登记） */
export const ACTION_LEGACY_META: Record<
  string,
  Record<string, { caps?: readonly string[]; riskLevel?: 'low' | 'medium' | 'high' }>
> = {
  browser: {
    takeover: { caps: ['browser:manager'], riskLevel: 'medium' }
  }
}

const RISK_ORDER: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 }

export interface MergedCallRules {
  /** 对照「按工具名写的规则」（denyTools / hook matcher / 权限覆写）时要一并匹配的名字：[新名, ...旧 id] */
  names: string[]
  /** 本次 action 的能力标签（旧工具声明过才有值；undefined = 用合并工具自身 caps） */
  caps?: readonly string[]
  /** 本次 action 的风险等级（取旧工具里最高的；undefined = 用合并工具自身等级） */
  riskLevel?: 'low' | 'medium' | 'high'
}

/**
 * 一次合并工具调用的规则对照口径：合并后一个名字带多个 action，按旧工具名写的规则必须
 * 只落到对应 action 上——browser action=snapshot 不能因为 browser_takeover 需要 browser:manager 而被拦。
 */
export function mergedCallRules(toolName: string, action: unknown): MergedCallRules {
  const legacyIds = legacyToolIdsForAction(toolName, action)
  const a = typeof action === 'string' ? action : ''
  const extra = ACTION_LEGACY_META[toolName]?.[a]
  const caps = new Set<string>(extra?.caps ?? [])
  let risk: 'low' | 'medium' | 'high' | undefined = extra?.riskLevel
  for (const id of legacyIds) {
    const m = TOOL_MAP[id]
    if (!m) continue
    for (const c of m.caps ?? []) caps.add(c)
    if (m.riskLevel && (!risk || RISK_ORDER[m.riskLevel] > RISK_ORDER[risk])) risk = m.riskLevel
  }
  return {
    names: [toolName, ...legacyIds],
    ...(caps.size > 0 ? { caps: Array.from(caps) } : {}),
    ...(risk ? { riskLevel: risk } : {})
  }
}

/**
 * 启用开关按 action 生效：旧键显式关闭只拒对应 action。
 * - 新键显式配置优先（用户在新开关上表过态，旧键不再约束）；
 * - 聚合多个旧工具的 action（self status）：全部显式关闭才拒，单个旧工具关闭由工具内按段过滤；
 * - 非合并工具 / 无旧规则：返回 undefined，不介入。
 */
export function mergedActionPolicyDeny(
  toolName: string,
  action: unknown,
  policy?: Record<string, { enabled?: boolean }>
): string | undefined {
  if (!policy) return undefined
  if (typeof policy[toolName]?.enabled === 'boolean') return undefined
  const legacyIds = legacyToolIdsForAction(toolName, action)
  if (legacyIds.length === 0) return undefined
  const off = legacyIds.filter((id) => policy[id]?.enabled === false)
  if (off.length === 0 || off.length < legacyIds.length) return undefined
  const a = typeof action === 'string' ? action : ''
  return `${toolName} 的 ${a} 动作对应旧工具 ${off.join('、')} 已在工具开关里显式关闭`
}

/**
 * 旧权限规则映射：用户策略里按旧工具名写的开关，合并后继续认（不让用户重新授权一遍）。
 * 这是工具级的聚合（决定合并工具整体是否启用）；action 级的拒绝见 mergedActionPolicyDeny。
 * - 新键显式配置优先；
 * - 否则由 mergedFrom 旧键聚合：有任一显式开启 → 开启；全部显式关闭 → 关闭；
 *   有未配置旧键且其默认启用 → 开启（视为只关了部分旧动作，不应整体禁用新工具）。
 * 返回 undefined 表示无旧规则提示，按 defaultEnabled。
 */
export function resolveMergedToolPolicyEnabled(
  toolId: string,
  policy?: Record<string, { enabled?: boolean }>
): boolean | undefined {
  if (!policy) return undefined
  const own = policy[toolId]?.enabled
  if (typeof own === 'boolean') return own
  const olds = MERGED_FROM[toolId]
  if (!olds || olds.length === 0) return undefined
  const explicit = olds
    .map((id) => policy[id]?.enabled)
    .filter((v): v is boolean => typeof v === 'boolean')
  if (explicit.length === 0) return undefined
  if (explicit.some((v) => v === true)) return true
  // 全部已配置的旧规则都关：若还有未配置旧工具且其原本默认启用，仍保留启用（局部关闭不升级为整体禁用）
  const unconfiguredDefaultOn = olds.some(
    (id) => policy[id] === undefined && TOOL_MAP[id]?.defaultEnabled !== false
  )
  return unconfiguredDefaultOn
}
