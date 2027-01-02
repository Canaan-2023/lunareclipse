/**
 * 工具桥：按工具策略过滤启用项（内置 + MCP 动态工具，渐进式披露控制上下文），
 * 组装成送给 LLM 的工具描述，并转发 AI 发起的工具调用给统一工具执行器；
 * 隔离描述构建与调用转发，供对话各链路复用。
 */
import type { ToolExecutor } from './llm'
import type { AnyTool, ToolRegistry } from '../tools'
import { executeTool } from '../tools'
import type { FrontendToolPolicy, ToolCallSummary } from '@shared/types'
import type { McpClientManager } from '../mcp/client-manager'
import { adaptMcpToolMeta } from '../mcp/tool-adapter'
import {
  getFrontendTools,
  isToolEnabled,
  TOOL_MAP,
  type McpToolMeta,
  type ToolVisibleConfig
} from '@shared/tools/registry'
import { redactToolResult } from '../services/redact'

/**
 * MCP/插件工具超过该数量时不全量注入（省上下文），改为注入 tool_search 桥提示。
 * 渐进式披露阈值：内置工具保持全量注入（核心稳定），动态工具按需查找。
 */
const PROGRESSIVE_THRESHOLD = 8
/**
 * 前端卡片命令类摘要的终端输出预览上限（字符）。
 * 为什么保留截断：此值是 WS 消息与持久化的体积保护，只影响卡片展示，
 * 不截断给 LLM 的完整上下文（大结果由 execute-tool 按 resultLimitChars 落盘）。
 */
const SUMMARY_TERMINAL_MAX_CHARS = 4000
/** web_search 卡片预览的最大条数（前端展开查看，不截断完整结果） */
const SEARCH_RESULT_PREVIEW_MAX = 10

// 工具描述缓存：避免每条消息都重新构建（policy + MCP 工具集变化时才重建）
let toolDescCache: { policyHash: string; mcpToolsHash: string; desc: string } | null = null

export function clearToolDescCache(): void {
  toolDescCache = null
}

/**
 * 动态构建工具描述 system 消息（替代 frontend-ai.md 静态工具段）。
 * 按 frontendToolPolicy 过滤启用的工具，按分类组织描述。
 */
function buildToolDescription(
  policy: FrontendToolPolicy,
  mcpClientManager: McpClientManager | undefined,
  cfg: ToolVisibleConfig
): string {
  // 计算缓存键：policy 序列化 + MCP 工具 ID 列表 + 可见性相关配置字段
  // （webSearchEnabled 控制 web_search 可见性；aiMode 控制任务模式 team_* 工具可见性；
  // imageGen/generation 控制生成类工具可见性——缺任一字段都会在配置变化后命中旧描述）
  const policyHash =
    JSON.stringify(policy) +
    `|web=${cfg.webSearchEnabled ?? true}|mode=${cfg.aiMode ?? 'coding'}|img=${cfg.imageGen?.enabled === true}|gen=${cfg.generation?.video?.enabled === true || cfg.generation?.audio?.enabled === true}`
  const mcpToolsList = mcpClientManager?.getAllTools() ?? []
  const mcpToolsHash = mcpToolsList
    .map((t) => `${t.serverName}/${t.tool.name}`)
    .sort()
    .join(',')
  if (
    toolDescCache &&
    toolDescCache.policyHash === policyHash &&
    toolDescCache.mcpToolsHash === mcpToolsHash
  ) {
    return toolDescCache.desc
  }

  // 内置工具（按 policy 过滤 + visible 条件过滤；机制工具与延迟工具不列出）
  const builtinTools = getFrontendTools().filter((t) => {
    if (t.isMechanism) return false
    if (t.deferred) return false // 延迟披露：低频特化工具不进清单，用 tool_search 发现
    if (!isToolEnabled(t.id, policy.tools)) return false
    // visible 条件：配置不允许时（如关闭联网）不列出，避免 AI 看到但调用必失败
    return !t.visible || t.visible(cfg)
  })
  // 延迟披露的启用内置工具（供下方说明段列出：AI 知道它们存在、可用 tool_search 取说明）
  const deferredBuiltinTools = getFrontendTools().filter((t) => {
    if (!t.deferred) return false
    if (!isToolEnabled(t.id, policy.tools)) return false
    return !t.visible || t.visible(cfg)
  })

  // MCP 工具（动态发现的 MCP server 工具）
  let mcpTools: McpToolMeta[] = []
  if (mcpClientManager) {
    mcpTools = mcpToolsList
      .map(({ serverName, tool }) => adaptMcpToolMeta(serverName, tool))
      .filter((meta) => isToolEnabled(meta.id, policy.tools))
  }

  // 渐进式披露：MCP/插件工具较多（>PROGRESSIVE_THRESHOLD）时不全量注入（省上下文），
  // 改为注入 tool_search 桥提示；AI 需要动态工具时用 tool_search 查找激活。内置工具保持全量注入（核心稳定）。
  const progressiveDynamic = mcpTools.length > PROGRESSIVE_THRESHOLD

  const enabledTools = [...builtinTools, ...(progressiveDynamic ? [] : mcpTools)]

  let desc: string
  if (enabledTools.length === 0) {
    desc = '## 可用工具\n\n当前无可用工具。'
  } else {
    const sections: string[] = ['## 可用工具']

    // 调用机制说明（直接注入：所有启用工具的 schema 已直接注入，AI 直接调用）
    sections.push(
      '### 调用机制',
      '所有启用工具的 schema 已直接注入，你可以直接调用。'
    )

    // 工具 schema 已通过 llm.ts 的 tools 参数注入（function calling），此处不重复列清单
    // 只保留「场景速查」这类 schema 无法表达的映射引导。
    // 场景速查
    sections.push(
      '### 场景速查',
      '| 场景 | 该调什么 |',
      '|------|---------|',
      '| 读/写/改文件 | Read / Write / Edit |',
      '| 找文件 | Glob / LS |',
      '| 搜文件内容 | Grep |',
      '| 联网查实时信息 | web_search |',
      '| 浏览/操作网页 | browser（action=navigate 打开 → action=snapshot 看页面结构 → action=click/type/scroll 操作） |',
      '| 用真实浏览器（带登录态） | browser（action=takeover 接管系统默认浏览器后操作） |',
      '| 操控本机桌面（截屏/鼠标/键盘/窗口） | computer（action=screen_capture/mouse_click/type_text 等；点击类动作可带 screenshot=true） |',
      '| 在文件工坊中运行代码 | code_run action=run（language 填执行器 ID，code 填代码） |',
      '| 查看可用执行器 | code_run action=list_executors |',
      '| 添加新语言环境 | code_run action=upsert_executor（需 executor 参数） |',
      '| 读文件内容 | Read（文本/代码文件返回带行号内容；图片/二进制返回提示） |',
      '| 执行系统命令 | run_command（只读/白名单命令直接执行；写操作、灰名单或高危命令需用户确认；黑名单命中直接拒绝） |',
      '| 长命令超时（外墙 30s） | 自动转后台继续跑（未中断）；tool_watch 传 taskId 设定检查时间取结果，到期未完成继续 watch 或 tool_stop 主动停止 |',
      '| 复杂任务拆步骤 | TodoWrite |',
      '| 派发独立子任务 | Agent |',
      '| 加载领域 SOP / 操作流程 | use_skill |',
      '| 管理技能（创建/更新/删除） | skill_manage |',
      '| 更新自我认知 / 更新用户偏好 / 改名字 | update_abyss_md / update_user_preference / update_ai_name |',
      '| 按姓名查账号 UID / 按 UID 查用户资料 | search_users / get_user_profile |',
      '| 查看自身状态/模式/上下文用量/开关工具/内核模块概览 | self（action=status） |',
      '| 改配置（即时生效）/切换模式/启停自主模式 | self（action=set） |',
      '| 查记忆系统 | nng_graph |',
      '| 回溯历史对话/经验 | read_md / nng_graph（记忆库）/ session_search（历史会话原文） |',
      '| 编排/运行/复用工作流 | workflow（action=define/run/status/modify/save/list/edit/io） |',
      '| 备份/复原文件 | backup（action=backup/restore） |',
      '',
      '判断原则：当你发现自己不知道答案、需要外部信息、或用户明确要求操作时，就该调工具。'
    )

    // 渐进式披露：MCP/插件工具多时提示用 tool_search 查找（不全量注入省上下文）
    if (progressiveDynamic) {
      sections.push(
        '### 动态工具（渐进披露）',
        `当前有 ${mcpTools.length} 个 MCP/插件工具未列在工具清单中（上下文优化）。需要用到外部/动态工具时，先调 \`tool_search\` 按关键词查找可用工具并获取其 schema（如 "tool_search: 搜索关键词"），找到后直接调用。`,
        `可用动态工具（共 ${mcpTools.length} 个）：${mcpTools.map((t) => `\`${t.id}\``).join(', ')}`
      )
    }

    // 延迟披露：内置 deferred 工具不进工具清单（低频/特化，省上下文），但可用 tool_search 发现
    if (deferredBuiltinTools.length > 0) {
      sections.push(
        '### 延迟披露工具',
        `以下内置特化工具未列在工具清单中（上下文优化），需要时调 \`tool_search\` 按关键词搜索（如 "tool_search: notebook"）取得其 schema 后直接调用：${deferredBuiltinTools.map((t) => `\`${t.id}\``).join(', ')}`
      )
    }

    desc = sections.join('\n\n')
  }

  toolDescCache = { policyHash, mcpToolsHash, desc }
  return desc
}

/**
 * 从工具执行结果（JSON 字符串）提取摘要，供前端卡片第二/三层显示。
 * resultStr 是 ToolResult 的 JSON 字符串（toToolExecutor.execute 内 JSON.stringify(result)）。
 * 按工具类型提取 primary/secondary/addedLines/removedLines/terminalOutput/exitCode。
 */
function buildToolSummary(toolName: string, resultStr: string): ToolCallSummary {
  const fallback: ToolCallSummary = { primary: toolName }
  let parsed: { ok?: boolean; data?: Record<string, unknown>; error?: string }
  try {
    parsed = JSON.parse(resultStr)
  } catch {
    return fallback
  }
  const data = (parsed.data ?? {}) as Record<string, unknown>
  // ok 默认 true（工具返回 ok:true）；工具抛异常时 result 为 { error } 无 ok 字段，视为失败
  const ok = parsed.ok !== false && !(!parsed.ok && parsed.error)

  // 文件类：path + 行 diff
  if (typeof data.path === 'string') {
    const summary: ToolCallSummary = { primary: data.path }
    if (typeof data.addedLines === 'number' || typeof data.removedLines === 'number') {
      summary.addedLines = typeof data.addedLines === 'number' ? data.addedLines : 0
      summary.removedLines = typeof data.removedLines === 'number' ? data.removedLines : 0
    }
    if (typeof data.replacements === 'number') {
      summary.secondary = `${data.replacements} 处替换`
    } else if (typeof data.lines === 'number') {
      summary.secondary = `${data.lines} 行`
    } else if (typeof data.bytes === 'number') {
      summary.secondary = `${data.bytes} 字节`
    }
    if (!ok && parsed.error) summary.secondary = parsed.error
    return summary
  }

  // 命令类：command + exitCode + terminalOutput
  if (typeof data.command === 'string' || toolName === 'run_command' || toolName === 'code_run') {
    const summary: ToolCallSummary = {
      primary: typeof data.command === 'string' ? data.command : toolName
    }
    if (typeof data.exitCode === 'number') {
      summary.exitCode = data.exitCode
      summary.secondary = `退出码 ${data.exitCode}`
    }
    const stdout = typeof data.stdout === 'string' ? data.stdout : ''
    const stderr = typeof data.stderr === 'string' ? data.stderr : ''
    const output = typeof data.output === 'string' ? data.output : ''
    const terminal = stdout || stderr || output
    if (terminal) {
      // 截断保存，避免超大输出撑爆 WS 消息和持久化文件（仅卡片预览上限；完整上下文由 execute-tool 按 resultLimitChars 落盘）
      summary.terminalOutput =
        terminal.length > SUMMARY_TERMINAL_MAX_CHARS
          ? terminal.slice(0, SUMMARY_TERMINAL_MAX_CHARS) + '\n... (已截断)'
          : terminal
    }
    if (!ok && parsed.error) summary.secondary = parsed.error
    return summary
  }

  // 浏览器类：url + title
  if (typeof data.url === 'string') {
    const summary: ToolCallSummary = { primary: data.url }
    if (typeof data.title === 'string') summary.secondary = data.title
    return summary
  }

  // 列表类：files/matches/entries 数量
  if (Array.isArray(data.files)) {
    return { primary: `${data.files.length} 个文件` }
  }
  if (Array.isArray(data.matches)) {
    return { primary: `${data.matches.length} 处匹配` }
  }
  if (Array.isArray(data.entries)) {
    return { primary: `${data.entries.length} 项` }
  }
  // web_search 特化：results 是搜索结果数组，映射到 searchResults 供 UI 展开查看
  if (Array.isArray(data.results) && toolName === 'web_search') {
    const results = data.results as Array<Record<string, unknown>>
    const searchResults = results.slice(0, SEARCH_RESULT_PREVIEW_MAX).map((r) => ({
      title: typeof r.title === 'string' ? r.title : undefined,
      url: typeof r.url === 'string' ? r.url : undefined,
      snippet: typeof r.snippet === 'string' ? r.snippet : undefined,
      source: typeof r.source === 'string' ? r.source : undefined
    }))
    const summary: ToolCallSummary = {
      primary: typeof data.query === 'string' ? data.query : `${results.length} 条结果`,
      secondary: `${results.length} 条结果`
    }
    if (searchResults.length > 0) summary.searchResults = searchResults
    if (!ok && parsed.error) summary.secondary = parsed.error
    return summary
  }
  if (Array.isArray(data.results)) {
    return { primary: `${data.results.length} 条结果` }
  }
  if (Array.isArray(data.todos)) {
    return { primary: '任务清单已更新', secondary: `${data.todos.length} 项` }
  }

  // 兜底
  if (!ok && parsed.error) {
    return { primary: toolName, secondary: parsed.error }
  }
  return fallback
}

/**
 * 从工具执行结果提取前台卡片摘要（供组件层调用）。
 * 与 buildToolSummary 同源语义，补充软超时托管状态显示：
 * managed=true 表示工具转后台继续运行，卡片展示"后台运行中 + taskId"，
 * 让用户对"没被打断、还在跑"有直觉可感知的反馈（而不是看到超时报错）。
 */
function buildToolCallSummary(toolName: string, resultStr: string): ToolCallSummary {
  const base = buildToolSummary(toolName, resultStr)
  try {
    const parsed = JSON.parse(resultStr) as { managed?: boolean; taskId?: string; tool?: string }
    if (parsed.managed && typeof parsed.taskId === 'string') {
      return {
        primary: `${parsed.tool ?? toolName} 转后台运行中`,
        secondary: `taskId: ${parsed.taskId}（未中断，可用 tool_watch 查询进度、tool_stop 停止）`
      }
    }
  } catch {
    /* 非 JSON 结果不处理托管态 */
  }
  return base
}

// 把内部 AnyTool 转成 LLMClient 期望的 ToolExecutor
// 行动层：execute 走 executeTool 统一入口，触发 PreToolUse/PostToolUse Hook
// 与记忆工作流走同一执行路径，保证 Hook 机制对前端 AI 同样生效
function toToolExecutor(tool: AnyTool, registry: ToolRegistry): ToolExecutor {
  return {
    name: tool.name,
    description: tool.description,
    // AnyTool.parameters 是数组，转成 JSON schema object
    parameters: toolParametersToJsonSchema(tool.parameters),
    // 目录标记 deferred 的内置工具默认不进请求工具表（tool_search 命中后下一轮解锁）
    ...(TOOL_MAP[tool.name]?.deferred ? { deferred: true } : {}),
    execute: async (args) => {
      const result = await executeTool(registry, tool.name, args)
      // 敏感信息脱敏：工具结果进 LLM 上下文前扫密钥形态，防止密钥泄漏给模型/落盘
      return JSON.stringify(redactToolResult(result))
    }
  }
}

function toolParametersToJsonSchema(
  params: Array<{ name: string; type: string; description: string; required?: boolean; items?: { type: string } }>
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const p of params) {
    const prop: Record<string, unknown> = {
      type: p.type,
      description: p.description
    }
    // type='array' 且声明了 items 时输出元素类型（如 RAW来源=string[]）；无 items 保持旧行为
    if (p.type === 'array' && p.items) prop.items = p.items
    properties[p.name] = prop
    if (p.required) required.push(p.name)
  }
  return {
    type: 'object',
    properties,
    required: required.length > 0 ? required : undefined
  }
}

export {
  buildToolDescription,
  buildToolSummary,
  buildToolCallSummary,
  toToolExecutor,
  toolParametersToJsonSchema
}
