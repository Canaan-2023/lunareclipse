/**
 * @category 工具
 * @summary 合并后的带 action 入口工具（workflow / mcp / backup / set_mode / computer / browser）
 *
 * 为什么存在：工具面按能力合并成单一入口带 action，AI 不必在十几个近义工具名里挑，
 * 同时按 action 区分读写/只读/计划模式放行（behaviorFor + shared/tools/action-classify），
 * 旧工具实现类保留给记忆工作流与历史兼容。
 * 不删理由：删掉合并入口会让 AI 退回旧的多工具平铺，且旧名→新 action 的权限映射与
 * 计划模式只读判定都挂在这里的 behaviorFor 上。
 */
import type { Tool, ToolParameter, ToolResult, ToolContext, ToolBehavior } from './base-tool'
import { actionBehavior } from '@shared/tools/action-classify'
import {
  WorkflowDefineTool,
  WorkflowRunTool,
  WorkflowStatusTool,
  WorkflowModifyTool,
  WorkflowSaveTool,
  WorkflowListTool,
  WorkflowEditTool,
  WorkflowIoTool
} from './workflow-define'
import { ListMcpResourcesTool, ReadMcpResourceTool } from './mcp-resources'
import { ListMcpPromptsTool, GetMcpPromptTool } from './mcp-prompts'
import { ListMcpServersTool } from './mcp-servers'
import { BackupFileTool, RestoreFileTool } from './backup-tools'
import { EnterPlanModeTool, ExitPlanModeTool } from './plan-mode'
import { EnterAcceptEditsModeTool, ExitAcceptEditsModeTool } from './accept-edits-mode'
import { EnterAutoPermissionModeTool, ExitAutoPermissionModeTool } from './auto-classifier'

type Handler = {
  execute(p: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> | ToolResult
}

/** 通用合并工具：按 action 路由到旧工具 execute，参数去掉 action（以及可选的路由别名） */
abstract class MergedActionTool implements Tool<Record<string, unknown>> {
  abstract name: string
  abstract description: string
  abstract parameters: ToolParameter[]
  behavior?: ToolBehavior

  behaviorFor = (params: Record<string, unknown>): ToolBehavior | undefined =>
    actionBehavior(this.name, params)

  protected abstract dispatch(action: string): Handler | null

  abstract validActions: string[]

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const action = typeof params.action === 'string' ? params.action : ''
    if (!action) {
      return {
        ok: false,
        error: `${this.name} 需要 action 参数（可选值：${this.validActions.join(' / ')}）`
      }
    }
    const handler = this.dispatch(action)
    if (!handler) {
      return {
        ok: false,
        error: `${this.name} 未知 action: ${action}（可选值：${this.validActions.join(' / ')}）`
      }
    }
    const sub: Record<string, unknown> = { ...params }
    delete sub.action
    return handler.execute(sub, ctx)
  }
}

// ===== set_mode =====
export class SetModeTool extends MergedActionTool {
  name = 'set_mode'
  description =
    '会话模式切换单一入口（action 选择动作）：' +
    'enter_plan 进入计划模式——复杂任务需先摸清现状/权衡多种方案再动手时用，进入后只允许只读工具，写文件/执行命令等会被拒绝；' +
    'exit_plan 退出计划模式——探索设计完成后把方案呈交用户批准（可带 plan 文本），用户批准后才退出并恢复全部能力，取消则保持只读；' +
    'enter_accept_edits 进入自动编辑模式——Edit/Write/NotebookEdit 逐次授权自动接受、不再打断用户，仍受 deny/治理 Hook 约束，删除/移动/命令执行不受影响；' +
    'exit_accept_edits 退出自动编辑模式——批量改完或误入模式时恢复逐次确认；' +
    'enter_auto_permission 进入自动权限模式——require-approval 工具由主模型逐次分类（allow 放行/deny 拒绝/review 才回人工），失败自动回退人工审批；' +
    'exit_auto_permission 退出自动权限模式——恢复每次调用都请求用户授权。'
  parameters = [
    { name: 'action', type: 'string' as const, description: 'enter_plan | exit_plan | enter_accept_edits | exit_accept_edits | enter_auto_permission | exit_auto_permission', required: true },
    { name: 'plan', type: 'string' as const, description: 'exit_plan 提交给用户批准的计划全文（可选；批准后回显供后续执行参考）', required: false }
  ]
  validActions = [
    'enter_plan',
    'exit_plan',
    'enter_accept_edits',
    'exit_accept_edits',
    'enter_auto_permission',
    'exit_auto_permission'
  ]
  behaviorFor = (): ToolBehavior => ({ readOnly: false, destructive: false, concurrencySafe: false })
  private tools = {
    enter_plan: new EnterPlanModeTool(),
    exit_plan: new ExitPlanModeTool(),
    enter_accept_edits: new EnterAcceptEditsModeTool(),
    exit_accept_edits: new ExitAcceptEditsModeTool(),
    enter_auto_permission: new EnterAutoPermissionModeTool(),
    exit_auto_permission: new ExitAutoPermissionModeTool()
  }
  protected dispatch(action: string) {
    return (this.tools as unknown as Record<string, Handler>)[action] ?? null
  }
}

// ===== workflow =====
export class WorkflowTool extends MergedActionTool {
  name = 'workflow'
  description =
    '工作流单一入口（action 选择动作）：define 定义/更新工作流模板 / run 启动实例（templateId 必填，input 运行输入，wait 是否等终态，默认 true）/ status 查询实例状态（instanceId）/ modify 修改运行中实例（operation=pause|resume|cancel|update_context，可带 contextPatch）/ save 保存模板 / list 查询模板（tag 按标签过滤）/ edit 增量编辑模板（operation 子操作如 add_node|update_node|add_edge|rename，payload 操作负载，templateId 必填）/ io 导出导入（operation=export|import，可带 templateId/json/newName）。'
  parameters = [
    { name: 'action', type: 'string' as const, description: 'define | run | status | modify | save | list | edit | io', required: true },
    { name: 'operation', type: 'string' as const, description: '子操作：modify=pause|resume|cancel|update_context；io=export|import；edit=add_node|update_node|add_edge|rename 等', required: false },
    { name: 'instanceId', type: 'string' as const, description: '工作流实例 ID（run 返回；status/modify 用）', required: false },
    { name: 'templateId', type: 'string' as const, description: '模板 ID（run/save/edit/io export 用）', required: false },
    { name: 'name', type: 'string' as const, description: '工作流名称', required: false },
    { name: 'description', type: 'string' as const, description: '工作流描述', required: false },
    { name: 'mode', type: 'string' as const, description: 'chatflow | workflow', required: false },
    { name: 'nodes', type: 'array' as const, description: '节点列表', required: false },
    { name: 'edges', type: 'array' as const, description: '连线列表', required: false },
    { name: 'tags', type: 'array' as const, description: '标签（可选）', required: false },
    { name: 'tag', type: 'string' as const, description: '按标签过滤（list 用）', required: false },
    { name: 'hooks', type: 'array' as const, description: 'HOOK 配置（可选）', required: false },
    { name: 'contextPatch', type: 'object' as const, description: 'context 补丁（modify operation=update_context）', required: false },
    { name: 'input', type: 'string' as const, description: '运行输入（run 用，写入 context.input）', required: false },
    { name: 'sessionId', type: 'string' as const, description: '会话 ID（run Chatflow 模式可选）', required: false },
    { name: 'wait', type: 'boolean' as const, description: 'run 是否等待实例跑到终态返回最终结果（默认 true；false 立即返回 instanceId）', required: false },
    { name: 'payload', type: 'object' as const, description: 'edit 操作负载（如 add_node 的节点定义）', required: false },
    { name: 'json', type: 'string' as const, description: '模板 JSON 字符串（io import 用）', required: false },
    { name: 'newName', type: 'string' as const, description: '导入后的新名称（io import 可选）', required: false },
    { name: 'patch', type: 'object' as const, description: '增量补丁（edit 用；payload 的别名）', required: false }
  ]
  validActions = ['define', 'run', 'status', 'modify', 'save', 'list', 'edit', 'io']
  private tools = {
    define: new WorkflowDefineTool(),
    run: new WorkflowRunTool(),
    status: new WorkflowStatusTool(),
    modify: new WorkflowModifyTool(),
    save: new WorkflowSaveTool(),
    list: new WorkflowListTool(),
    edit: new WorkflowEditTool(),
    io: new WorkflowIoTool()
  }
  protected dispatch(action: string) {
    return (this.tools as unknown as Record<string, Handler>)[action] ?? null
  }
  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const action = typeof params.action === 'string' ? params.action : ''
    const sub: Record<string, unknown> = { ...params }
    delete sub.action
    if (action === 'modify') {
      // workflow_modify 旧工具自身有 action 子操作（pause/resume/cancel/update_context），用外层 operation 传入
      if (typeof sub.operation === 'string') {
        sub.action = sub.operation
        delete sub.operation
      }
    } else if (action === 'io') {
      if (typeof sub.operation === 'string') {
        sub.action = sub.operation
        delete sub.operation
      } else if (typeof sub.ioAction === 'string') {
        sub.action = sub.ioAction
        delete sub.ioAction
      }
    } else if (action === 'edit') {
      // workflow_edit 旧工具自身有 action 子操作 + payload；外层 action=edit 用 operation 传子操作
      if (typeof sub.operation === 'string' && sub.operation.trim()) {
        sub.action = sub.operation
        delete sub.operation
      }
      if (sub.payload === undefined && sub.patch !== undefined) {
        sub.payload = sub.patch
      }
      delete sub.patch
    } else {
      delete sub.operation
    }
    const handler = this.dispatch(action)
    if (!handler) {
      return {
        ok: false,
        error: `${this.name} 未知 action: ${action}（可选值：${this.validActions.join(' / ')}）`
      }
    }
    return handler.execute(sub, ctx)
  }
}

// ===== mcp =====
export class McpTool extends MergedActionTool {
  name = 'mcp'
  // 5 个动作全为列举/读取；静态 behavior 供 ROOM 只读判定（behaviorFor 仍按 action 动态返回）
  behavior = { destructive: false, readOnly: true, concurrencySafe: true }
  description =
    'MCP 访问单一入口（action 选择动作）：list_resources 列出已连接服务器资源（可选 server）/ read_resource 读取资源（server+uri）/ list_prompts 列出 prompt 模板（可选 server）/ get_prompt 获取模板内容（server+name，arguments 键值对可选）/ list_servers 列出服务器连接状态。'
  parameters = [
    { name: 'action', type: 'string' as const, description: 'list_resources | read_resource | list_prompts | get_prompt | list_servers', required: true },
    { name: 'server', type: 'string' as const, description: 'MCP 服务器名', required: false },
    { name: 'uri', type: 'string' as const, description: '资源 URI（read_resource 用）', required: false },
    { name: 'name', type: 'string' as const, description: 'prompt 名称（get_prompt 用）', required: false },
    { name: 'arguments', type: 'object' as const, description: 'prompt 参数键值对（get_prompt 可选）', required: false }
  ]
  validActions = ['list_resources', 'read_resource', 'list_prompts', 'get_prompt', 'list_servers']
  private tools = {
    list_resources: new ListMcpResourcesTool(),
    read_resource: new ReadMcpResourceTool(),
    list_prompts: new ListMcpPromptsTool(),
    get_prompt: new GetMcpPromptTool(),
    list_servers: new ListMcpServersTool()
  }
  protected dispatch(action: string) {
    return (this.tools as unknown as Record<string, Handler>)[action] ?? null
  }
}

// ===== backup =====
export class BackupTool extends MergedActionTool {
  name = 'backup'
  description =
    '文件备份与复原单一入口（action 选择动作）：backup 手动备份文件或整个文件夹（path 必填，返回 backupId；用 run_command 改删文件前先备份）/ restore 按备份编号复原（backupId 必填；复原前会自动备份当前版本）。'
  parameters = [
    { name: 'action', type: 'string' as const, description: 'backup | restore', required: true },
    { name: 'path', type: 'string' as const, description: '要备份的文件或文件夹路径（action=backup）', required: false },
    { name: 'backupId', type: 'string' as const, description: '备份编号（action=restore）', required: false }
  ]
  validActions = ['backup', 'restore']
  private tools = {
    backup: new BackupFileTool(),
    restore: new RestoreFileTool()
  }
  protected dispatch(action: string) {
    return (this.tools as unknown as Record<string, Handler>)[action] ?? null
  }
}
