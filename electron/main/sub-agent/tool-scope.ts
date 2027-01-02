/**
 * @category 子代理
 * @summary 子 agent 的合并工具 action 级黑白名单（AsyncLocalStorage 作用域）
 *
 * 为什么存在：子 agent 的 allowedTools/disallowedTools 是按工具名过滤的，而合并工具一个名字带多个 action——
 * 「只允许 browser_navigate」「团队成员禁止 app_restart」这类按旧名写的规则必须落到 action 级，
 * 否则要么整个合并工具被过滤掉（误伤），要么整个合并工具放行（越权）。
 * 作用：launchOne 把黑白名单里的旧名折算成「合并工具 → 允许/禁止的 action」放进作用域，
 * 执行链 executeTool 统一读取本作用域做裁决。
 * 不删理由：子 agent 工具面（sub-agent/manager）与执行链（tools/execute-tool）是两个模块，
 * 作用域是两者之间唯一的传递通道；删掉后黑名单旧名形同虚设。
 */
import { AsyncLocalStorage } from 'async_hooks'

export interface SubAgentToolScope {
  /** 合并工具 → 允许的 action → 点它的旧工具 id（白名单只点了部分旧名时才有；缺省 = 该工具不限制 action） */
  allowedActions?: Map<string, Map<string, string>>
  /** 合并工具 → 禁止的 action → 点它的旧工具 id（黑名单里的旧名） */
  deniedActions?: Map<string, Map<string, string>>
}

const storage = new AsyncLocalStorage<SubAgentToolScope>()

/** 在给定作用域内执行 fn（子 agent 的整条 async 调用链都能读到） */
export function runWithSubAgentToolScope<T>(scope: SubAgentToolScope, fn: () => T): T {
  return storage.run(scope, fn)
}

/** 当前 async 上下文里的子 agent 工具作用域；不在子 agent 内为 undefined */
export function getSubAgentToolScope(): SubAgentToolScope | undefined {
  return storage.getStore()
}

function describeActions(actions: Map<string, string>): string {
  return Array.from(actions, ([action, legacy]) => `${action}（${legacy}）`).join(' / ')
}

/** 本次调用是否被子 agent 的 action 级规则拦下：返回拒绝说明，放行返回 undefined */
export function subAgentToolScopeDeny(
  scope: SubAgentToolScope | undefined,
  name: string,
  action: unknown
): string | undefined {
  if (!scope) return undefined
  const a = typeof action === 'string' ? action : ''
  const denied = scope.deniedActions?.get(name)
  if (denied?.has(a)) {
    return `子 agent 的工具黑名单禁止 ${name} 的 ${a} 动作（黑名单里写的是旧工具名 ${denied.get(a)}）`
  }
  const allowed = scope.allowedActions?.get(name)
  if (allowed && !allowed.has(a)) {
    return `子 agent 的工具白名单只允许 ${name} 的 ${describeActions(allowed)} 动作`
  }
  return undefined
}
