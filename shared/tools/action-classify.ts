/**
 * @category 工具
 * @summary 按工具 + action 判定读/写/幂等/计划模式放行（合并工具后不能再只看工具名）
 *
 * 为什么存在：合并入口（computer/browser/workflow/backup/set_mode/mcp/self）同一个工具名下
 * 既有只读动作也有写动作，必须按 action 区分；并行冲突、无进展幂等检测、计划模式只读闸、
 * behaviorFor 都消费这一份分类。
 *
 * 不删理由：删掉后所有合并工具会退回「整工具只读或整工具写」的粗判定——计划模式会误拦
 * browser snapshot / computer screen_capture 等只读动作，并行调度与幂等护栏也会把只读当写。
 */

/** 固定只读工具名（非合并工具） */
export const READ_ONLY_TOOL_NAMES = new Set([
  'Read',
  'read_md',
  'Grep',
  'Glob',
  'LS',
  'nng_graph',
  'cache_graph',
  'memory',
  'web_search',
  'session_search'
])

/** 固定写工具名（非合并工具） */
export const WRITE_TOOL_NAMES = new Set([
  'Write',
  'Edit',
  'MoveFile',
  'DeleteFile',
  'CopyFile',
  'Mkdir'
])

/** 幂等（结果可复算）工具名 */
export const IDEMPOTENT_TOOL_NAMES = new Set([
  'Read',
  'read_md',
  'Grep',
  'Glob',
  'LS',
  'nng_graph',
  'cache_graph',
  'memory',
  'web_search',
  'session_search'
])

function actionOf(args?: Record<string, unknown>): string {
  const a = args?.action
  return typeof a === 'string' ? a : ''
}

/** 工具调用是否只读（不含任何写/改状态动作） */
export function isReadOnlyCall(name: string, args?: Record<string, unknown>): boolean {
  if (READ_ONLY_TOOL_NAMES.has(name)) return true
  const a = actionOf(args)
  switch (name) {
    case 'computer':
      return a === 'screen_capture' || a === 'screen_info' || a === 'app_list'
    case 'browser':
      return a === 'snapshot' || a === 'status'
    case 'mcp':
      return true // 5 个 action 全为列举/读取
    case 'workflow':
      return a === 'status' || a === 'list'
    case 'backup':
      return false // backup 写备份区、restore 改文件（都不算只读）
    case 'set_mode':
      return false // 改会话模式状态（但计划模式需放行，见 isModeToolCall）
    case 'self':
      return a === 'status' || a === ''
    default:
      return false
  }
}

/** 工具调用是否写（改文件/系统/会话配置等） */
export function isWriteCall(name: string, args?: Record<string, unknown>): boolean {
  if (WRITE_TOOLS_HAS(name)) return true
  const a = actionOf(args)
  switch (name) {
    case 'computer':
      return !(a === 'screen_capture' || a === 'screen_info' || a === 'app_list')
    case 'browser':
      return !(a === 'snapshot' || a === 'status')
    case 'workflow':
      return a === 'define' || a === 'run' || a === 'modify' || a === 'save' || a === 'io' || a === 'edit'
    case 'backup':
      return a === 'restore'
    case 'self':
      return a === 'set' || a === 'restart'
    case 'mcp':
    case 'set_mode':
      return false
    default:
      return false
  }
}

function WRITE_TOOLS_HAS(name: string): boolean {
  return WRITE_TOOL_NAMES.has(name)
}

/** 幂等调用（统一结果 hash 无进展检测用） */
export function isIdempotentCall(name: string, args?: Record<string, unknown>): boolean {
  if (IDEMPOTENT_TOOL_NAMES.has(name)) return true
  const a = actionOf(args)
  if (name === 'mcp') return true
  if (name === 'workflow') return a === 'status' || a === 'list'
  if (name === 'self') return a === 'status' || a === ''
  if (name === 'computer') return a === 'screen_info' || a === 'app_list'
  if (name === 'browser') return a === 'snapshot' || a === 'status'
  return false
}

/** 是否会话模式切换类调用（计划模式下必须放行，否则 AI 进/出计划模式被自己挡住） */
export function isModeToolCall(name: string, args?: Record<string, unknown>): boolean {
  if (!['set_mode', 'enter_plan_mode', 'exit_plan_mode'].includes(name)) return false
  if (name !== 'set_mode') return true
  const a = actionOf(args)
  return (
    a === 'enter_plan' ||
    a === 'exit_plan' ||
    a === 'enter_accept_edits' ||
    a === 'exit_accept_edits' ||
    a === 'enter_auto_permission' ||
    a === 'exit_auto_permission'
  )
}

/** 执行器 behaviorFor 的便捷封装（合并工具按 action 返回读写/并发安全声明） */
export function actionBehavior(
  name: string,
  args: Record<string, unknown>
): { readOnly: boolean; destructive: boolean; concurrencySafe: boolean } {
  const readOnly = isReadOnlyCall(name, args)
  const action = actionOf(args)
  return {
    readOnly,
    destructive:
      isWriteCall(name, args) &&
      (name === 'DeleteFile' ||
        name === 'restore_file' ||
        (name === 'backup' && action === 'restore')),
    concurrencySafe: readOnly
  }
}
