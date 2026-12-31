/**
 * @category 核心
 * @summary 服务装配层（F-7 拆分）：HTTP 端点 / 消息接入 / 配置热同步 / 端口监听

 * 为什么这个模块存在、不删的理由：
 * server.ts 原本把「WS 连接协议」与「HTTP 服务装配」混在同一函数体内（startApiServer 后半段），
 * 两件事生命周期不同、变更频率不同：协议层随 WS 消息演化，装配层随端点/订阅/端口策略演化。
 * 拆出后 startApiServer 只做编排（创建 app/server/依赖 → 装配 → 返回端口），
 * 装配段的增量端点、订阅项、端口回退策略的修改不再触碰协议层代码，回归面收窄。
 * 若删除本模块，等价于把这些职责并回 server.ts——startApiServer 将重新膨胀为超长函数，
 * 且挂载点/订阅/端口策略与连接协议重新耦合，违背本次拆分的分层目标。
 *
 * 本模块不 import server.ts（避免循环依赖）：所有跨模块共享状态通过
 * deps 注入（ref 容器）或 setter 回调回写（setMessagingService / setUnsubscribeConfig）。
 *
 * 未来功能增减规划（扩展边界）：
 * - 新增 HTTP 端点：在本模块 app.* 注册处追加即可，协议层无感知；
 * - 新增外部消息平台：扩展 MessagingService 接入（其路由已支持联系人固定/白名单/串行队列）；
 * - 端口策略调整（固定/动态/局域网绑定）：只改本模块尾部 listen 段；
 * - 配置热同步项：在 setUnsubscribeConfig 的订阅回调中追加 diff 分支。
 */
import net from 'net'
import type { Express, Router } from 'express'
import type { Server } from 'http'
import type { ConfigStore } from './config-store'
import type { SessionStore } from './session-store'
import type { LLMClient, ToolExecutor } from './llm'
import type { Context } from '../kernel/cordis-runtime'
import type { ToolContext } from '../tools/base-tool'
import type { ToolRegistry, ToolRegistryOptions } from '../tools'
import { SubAgentManager } from '../sub-agent'
import type { SubAgentExecuteFn } from '../sub-agent'
import type { StreamSession } from './stream-session'
import type { PluginLoader } from '../plugins'
import type { McpClientManager } from '../mcp/client-manager'
import type { AppConfig, LLMConfig } from '@shared/types'
import { MessagingService } from '../messaging'
import { toToolExecutor, clearToolDescCache } from './tool-bridge'
import { installToolSearchBridge } from '../tools/tool-search'
import { serviceRefs, getConversationTurnRunner } from './service-refs'

/** installServerAssembly 依赖注入接口（服务装配层与主服务共享的运行时句柄） */
export interface ServerAssemblyDeps {
  app: Express
  server: Server | null
  configStore: ConfigStore
  sessionStore: SessionStore
  streamSession: StreamSession
  llmClientRef: { current: LLMClient }
  makeLlmClient: (cfg: LLMConfig) => LLMClient
  makeToolRegistry: (c?: ToolContext, o?: ToolRegistryOptions) => ToolRegistry
  pluginLoader?: PluginLoader
  toolExecutorsRef: { current: ToolExecutor[] }
  buildSubAgentExecuteFn: (getLlmClient: () => LLMClient) => SubAgentExecuteFn<ToolExecutor>
  /** SubAgentManager 共享引用：配置热同步重建后，主服务 launchSubAgent 闭包须读到新实例 */
  subAgentManagerRef: { current: SubAgentManager<ToolExecutor> | null }
  mcpClientManager?: McpClientManager
  ctx?: Context
  serverCtx: ToolContext
  masterRouter?: Router
  preferredPort?: number
  /** 回写模块级 messagingService（IPC getMessagingService 读取同一实例） */
  setMessagingService: (m: MessagingService | null) => void
  /** 回写模块级 unsubscribeConfig（closeApiServer 时调用解绑订阅） */
  setUnsubscribeConfig: (fn: (() => void) | null) => void
}

/**
 * 探测固定端口是否已被本机某个服务占用（listen 前先试连一次）。
 * 为什么不能只靠 listen 的 error 事件：Windows 允许在别的进程已绑 `0.0.0.0:端口` 时
 * 再绑 `127.0.0.1:端口`，listen 不报 EADDRINUSE（实测），回退分支永远不触发；而特定位绑定
 * 优先接收请求，本进程关闭后请求改由原进程应答——「端口被占用」被静默掩盖成「监听成功」。
 * 连接探测与平台绑定差异无关：端口空闲 → 被拒（error）；已有监听方 → connect 成功。
 * 只用于「是否该走动态端口」的判断，探测完立即断开，不产生额外常驻连接。
 */
function isPortInUse(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (port === 0) {
      resolve(false)
      return
    }
    const socket = net.connect({ port, host: host === '0.0.0.0' ? '127.0.0.1' : host })
    const settle = (inUse: boolean) => {
      socket.destroy()
      resolve(inUse)
    }
    socket.once('connect', () => settle(true))
    socket.once('error', () => settle(false))
    // 迟迟连不上也按「被占用」处理：宁可去动态端口，也不和状态不明的监听方抢同一端口
    socket.setTimeout(500, () => settle(true))
  })
}

/** 执行服务装配；返回实际监听端口（监听失败/未创建 server 时为 0） */
export async function installServerAssembly(deps: ServerAssemblyDeps): Promise<number> {
  const {
    app, server, configStore, sessionStore,
    streamSession, llmClientRef, makeLlmClient, makeToolRegistry,
    pluginLoader,
    toolExecutorsRef, buildSubAgentExecuteFn, subAgentManagerRef, mcpClientManager,
    ctx, serverCtx, masterRouter, preferredPort, setMessagingService, setUnsubscribeConfig
  } = deps

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' })
  })

  // 运行中流状态查询——前端重载/断线重连后拉取真实状态（不是磁盘旧快照）
  // 判断后端是否仍有流在跑、属于哪个会话哪条消息。前端据此终止残留流或确认无事。
  app.get('/api/streams/active', (_req, res) => {
    const streamSnap = streamSession.current()
    res.json(streamSnap ? { active: true, ...streamSnap } : { active: false })
  })

  // ===== 消息接入：外部消息平台（飞书等）→ 月蚀大脑 =====
  // 飞书长连接适配器 + 白名单 + 串行队列。
  // 对话入口复用现有链路：月蚀 = runHeadlessChat（完整工具循环，可指挥干活）。
  const ms = new MessagingService({
    configStore,
    sessionStore,
    // 外部 IM 轮次必须标为后台：否则会消费并可能把健康检查告警回给外部联系人。
    // 对话入口复用统一对话引擎（ADR-49，purpose='messaging'）。外部 IM 轮次标后台（上方 MessagingService 内处理）。
    onXiChat: async (text, sessionId) => {
      const runner = getConversationTurnRunner()
      if (!runner) throw new Error('对话引擎尚未就绪')
      const res = await runner({ text, sessionId, purpose: 'messaging', source: 'im' })
      if (res.status === 'failed' && !res.emptyOutput) throw new Error(res.error || '外部消息对话失败')
      return res.output
    },
    isLlmBusy: () => llmClientRef.current.isStreaming()
  })
  // 回写模块级引用：IPC getMessagingService 与 closeApiServer 生命周期共享同一实例。
  setMessagingService(ms)
  // 启动时按配置同步一次（enabled + 凭证齐全才启动长连接）
  ms.sync()
  // 配置变化热同步：设置页保存后立即生效（启停/换凭证/白名单/联系人映射都不用重启）。
  // 订阅解绑函数须与下方 unsubscribeConfig 一并纳入组合解绑，否则 closeApiServer 后
  // 配置变更仍会触发 ms.sync()，对已关闭的服务产生悬空调用（P6 订阅泄漏修复）。
  const unsubscribeMsSync = configStore.subscribe(() => ms?.sync())


  app.post('/api/llm/test', async (req, res) => {
    const config = req.body
    try {
      const testClient = makeLlmClient(config)
      if (!testClient.isReady()) {
        return res.status(400).json({ ok: false, error: 'API Key 未填写' })
      }
      res.json({ ok: true })
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message })
    }
  })

  // 订阅配置变更：
  // 1) LLM 配置变化 → 重建 LLMClient（避免 stream 跑在旧实例、abort 打到新实例失效）
  // 2) frontendToolPolicy 变化 → 重建 toolExecutorsRef.current（修复前端工具开关不生效的 Bug）
  // 之前只在 llm 变化时重建 LLMClient，工具开关变化被直接 return，导致用户切换
  // "直接注入所有工具"后仍只能调旧工具，需重启才生效。
  // 为何存局部再回写：订阅解绑函数须能让 closeApiServer（server.ts 模块级）在退出时调用；
  // 先赋给局部变量再经 setter 回写，避免跨模块共享闭包变量，语义与旧版模块级 assign 等价。
  // 重建前端工具执行器 + 子 agent 工具快照（配置策略变更 / 插件工具变化共用同一逻辑）。
  // 为什么抽函数：两处触发都要重建且内容必须一致——重复书写会漂移（历史上就漏传过 pluginTools）。
  const rebuildToolExecutors = (cfg: AppConfig): void => {
    const toolRegistry = makeToolRegistry(serverCtx, {
      toolsPolicy: cfg.frontendToolPolicy.tools,
      mcpClientManager,
      // 插件工具运行时动态加载，重建时必须重新取：否则新装插件的工具不注入
      pluginTools: pluginLoader?.getTools() ?? [],
      greenlightEnabled: cfg.permissionGreenlight === true,
      config: cfg
    })
    // 重建 registry 后必须重新注册 tool_search（否则执行器列表里悬空引用，AI 一调就 404），
    // 并清空工具描述缓存：imageGen/generation 等可见性变化（toolPolicyChanged 已含）须在下一次
    // 构建描述时按最新 cfg 生成，否则缓存命中旧描述、团队/生成类工具开关不生效。
    installToolSearchBridge(toolRegistry, mcpClientManager)
    clearToolDescCache()
    toolExecutorsRef.current = Array.from(toolRegistry.tools.values()).map((t) =>
      toToolExecutor(t, toolRegistry)
    )
    // 房间域的工具面真源必须跟着重建走：不更新这里，ROOM 会继续拿旧注册表，
    // 用户切换工具开关后房间侧「计划里可选 / 能执行」的工具与实际执行器集合漂移。
    serviceRefs.frontendToolRegistryRef = toolRegistry
    // 重建 SubAgentManager（更新工具快照；executeFn getter 仍读 let llmClientRef.current，LLM 变更时自动生效）
    subAgentManagerRef.current = ctx && ctx.featurePlugins.isEnabled('subagent')
      ? ctx.subagent.create(
          buildSubAgentExecuteFn(() => llmClientRef.current),
          toolExecutorsRef.current,
          serverCtx,
          { maxConcurrent: 'auto', maxSpawnDepth: 1 },
          (evt) => streamSession.forward(evt)
        )
      : new SubAgentManager<ToolExecutor>(
          buildSubAgentExecuteFn(() => llmClientRef.current),
          toolExecutorsRef.current,
          serverCtx,
          { maxConcurrent: 'auto', maxSpawnDepth: 1 }
        )
  }

  const unsubscribeConfig = configStore.subscribe((newConfig, oldConfig) => {
    const llmChanged = JSON.stringify(newConfig.llm) !== JSON.stringify(oldConfig.llm)
    const toolPolicyChanged =
      JSON.stringify(newConfig.frontendToolPolicy) !==
        JSON.stringify(oldConfig.frontendToolPolicy) ||
      // 绿通开关切换 → 系统调用工具启用集变化（run_command/app_restart 等），需要重建工具集
      oldConfig.permissionGreenlight !== newConfig.permissionGreenlight ||
      // 联网开关切换 → web_search 可见性变化（visible 条件），需要重建工具集
      oldConfig.webSearchEnabled !== newConfig.webSearchEnabled ||
      // AI 模式切换 → team_* 工具 visible 条件变化（aiMode==='task' 才可见）
      // 缺此项导致切到任务模式后执行器仍无团队工具，Lead 提示词在但工具调不动（用户反馈"不好用"第二根因）
      oldConfig.aiMode !== newConfig.aiMode ||
      // 生成模态开关切换 → image_gen/video_gen/audio_gen 可见性变化（visible 条件）
      JSON.stringify(oldConfig.imageGen) !== JSON.stringify(newConfig.imageGen) ||
      JSON.stringify(oldConfig.generation) !== JSON.stringify(newConfig.generation) ||
      // 命令安全规则层 / 工具级权限覆写变更 → 工具执行上下文需携带最新策略
      // （run_command 每次 execute 从 ctx.config.commandPolicy 解析规则，重建工具集后策略立即生效）
      JSON.stringify(newConfig.commandPolicy ?? {}) !== JSON.stringify(oldConfig.commandPolicy ?? {}) ||
      JSON.stringify(newConfig.toolPermissionOverrides ?? {}) !==
        JSON.stringify(oldConfig.toolPermissionOverrides ?? {})
    if (llmChanged) {
      llmClientRef.current = makeLlmClient(newConfig.llm)
      console.log('[server] LLMClient 已重建（LLM 配置变更）')
    }
    if (toolPolicyChanged) {
      rebuildToolExecutors(newConfig)
      console.log('[server] toolExecutorsRef.current 与 SubAgentManager 已重建（工具策略变更）')
    }
  })
  // 插件工具变化（install/启停/热重载/卸载）→ 重建工具集：使新装插件的工具立即注入前端会话，无需重启。
  // 此前只有配置变更触发重建，插件装好后工具永不注入（plugin_manage 文档称"热重载生效"，
  // 但前端工具执行器不重建即名不符实——本次修复该缺口；插件 reload 已有 500ms 防抖，重建不会风暴）。
  const unsubscribePlugins = pluginLoader
    ? pluginLoader.onChanged(() => {
        rebuildToolExecutors(configStore.getEffective())
        console.log('[server] toolExecutorsRef.current 与 SubAgentManager 已重建（插件工具变化）')
      })
    : null
  // 暴露给启动编排：MCP 连接在后台完成后再重建一次工具池，让 MCP 工具注入前端会话
  serviceRefs.rebuildFrontendToolsRef = () => {
    rebuildToolExecutors(configStore.getEffective())
    console.log('[server] toolExecutorsRef.current 与 SubAgentManager 已重建（MCP 工具变化）')
  }
  // 组合解绑：LLM/工具重建订阅 + 插件变化订阅 + 消息服务热同步订阅一起释放（closeApiServer 统一调用）。
  setUnsubscribeConfig(() => {
    unsubscribeConfig()
    unsubscribePlugins?.()
    unsubscribeMsSync()
  })

  const fixedPort = preferredPort ?? 62002
  const host = masterRouter ? '0.0.0.0' : '127.0.0.1'
  // 固定端口已被占用 → 直接改听动态端口。
  // 为什么不只等 listen 的 error：Windows 下别的进程绑 `0.0.0.0:62002` 时本进程仍能绑
  // `127.0.0.1:62002` 且不报错（见 isPortInUse 注释），只等 error 会让回退永不触发。
  const targetPort = (await isPortInUse(fixedPort, host)) ? 0 : fixedPort

  const port = await new Promise<number>((resolve) => {
    if (!server) {
      resolve(0)
      return
    }
    const srv = server // 局部引用：回调内 server 可能被 TS 视为 null（闭包可变），srv 不可变安全
    const onListen = () => {
      const addr = srv.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    }
    // 仍需保留 error 回退：探测与 listen 之间端口可能被别的进程抢走（Linux 下 bind 会直接报错）。
    // 不在此调用 srv.close()：监听失败的 server 并未进入 listening 态，close() 会再发一次
    // ERR_SERVER_NOT_RUNNING error 事件（当前 error 监听已被 once 消耗 → 变成未捕获异常击穿进程）。
    const onFixedPortError = () => {
      srv.removeListener('error', onFixedPortError)
      // 动态端口再失败（极端情况）也只收敛为 0（上层按"未监听"降级），不让 error 逃逸
      srv.once('error', () => resolve(0))
      srv.listen(0, host, onListen)
    }
    srv.once('error', onFixedPortError)
    // 主系统（master）须监听 0.0.0.0 供局域网内分系统接入；单机保持仅本机
    srv.listen(targetPort, host, onListen)
  })

  return port
}
