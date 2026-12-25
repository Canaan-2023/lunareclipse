/**
 * @category 核心
 * @summary 内部会话层：摘要配置、档案上下文装配、索引库路径注入与两写摘要续档维护队列

 * 从 server.ts 拆出（纯搬移，不改行为；提供 createInternalSessionLayer(deps) 工厂注入依赖）。
 * 为什么存在：AI 后台自维护的会话池（v11 双层会话上下文层）承载「内部会话 → LLM 注入上下文」
 * 与「两写/摘要/续档延迟维护」两件事，跨主对话与自主循环会话消费。
 * 独立成文件：把读 monitor 配置、摘要预算推导、锚点/缓存索引装配、单飞+末次合并的维护队列
 * 收拢为单一 Layer，调用方只拿七个能力点（internalLlmChat / buildSessionContext /
 * getSessionSummaryCfg / enqueueInternalSessionJob / flushPendingInternalSessionJobs /
 * flushPendingInternalSessionJobsFor / resolveStreamSessionContext），
 * 不再与 server.ts 的主对话闭包互相纠缠。
 *
 * 超限处理语义（0.17 起，取代旧「原地压缩」）：
 * 会话 totalChars 超 summaryBudgetChars 时【不删消息、不覆盖旧摘要】——原会话完整冻结，
 * AI 再加工旧会话生成九段继承摘要，新建空白平铺档案承接；原档案只读保留。
 * 为什么这样设计：原地压缩会丢失原文，而原文是 AI 后续回翻的底稿；冻结+继承使历史
 * 可沿 parentId 链完整回溯，摘要只是索引而非替代品。
 * 原始数据始终保留：未来 AI 需要时可按继承链 parentId 回翻旧会话文件获取完整原始上下文。
 *
 * 未来功能增减规划（本模块扩展边界）：
 * - 新增内部会话维护维度（如按会话标记归档、过期清理）：在 runInternalSessionMaintenance
 * 批次尾部追加步骤即可，队列串行语义天然防竞态；
 * - 摘要格式/预算口径变更：getSessionSummaryCfg 与 buildSessionContext 同层内联，两处口径
 * 天然一致（K1：存储到预算就继承、注入到预算就截断）。
 */
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import type { ConfigStore } from './config-store'
import type { SessionStore } from './session-store'
import type { ToolContext } from '../tools/base-tool'
import { LLMClient } from './llm'
import type {
  ChatMessage,
  InternalMessage,
  SessionSummaryConfig
} from '@shared/types'
import type { SessionContext, InternalSession } from '@shared/types'
import type { LightChat } from '../services/session-utils'
import { InternalSessionStore, createAiScopedSessionRoots, DEFAULT_INTERNAL_SESSION_TITLE } from '../services/internal-session-store'
import { writeSessionIndex, indexDbPath } from '../services/session-index'
import { formatSessionTime } from '../services/session-utils'
import {
  generateSummaryUpdate,
  generateInheritanceSummary
} from '../services/session-summarizer'
// 内部会话配置单源（W1）：默认值统一从 monitor-config 取，不在本层二次书写。
import { DEFAULT_MONITOR_CONFIG, resolveMonitorConfigDir } from '../monitor/monitor-config'
import { resolveRawUnifiedBudgetChars, sessionBodyChars } from './server-utils'
import type { LLMConfig } from '@shared/types'

/** 内部会话层依赖注入接口（createInternalSessionLayer 工厂参数） */
export interface InternalSessionLayerDeps {
  configStore: ConfigStore
  sessionStore: SessionStore
  /** 外部共享的内部会话存储（startApiServer 可选传入；无则按 sessionStore 目录自建） */
  sharedInternalSessionStore: InternalSessionStore | undefined
  toolCtx: ToolContext
  makeLlmClient: (cfg: LLMConfig) => LLMClient
}

/** 单条延迟维护任务：一轮对话的 user/assistant 两写 + 工具摘要 */
export interface InternalSessionJob {
  userMsg?: ChatMessage
  aiMsg: ChatMessage
  toolSummaries: string[]
}

/** 内部会话上下文解析请求（路由/装载入口），供 runStream 主回复轮与审查轮共用 */
export interface ResolveSessionContextParams {
  /** runStream opts（审查轮带 systemOverride 时走沿用分支，不路由不新建） */
  opts: { systemOverride?: string } | undefined
  sessionId: string | undefined
  messages: ChatMessage[]
  /** 该连接当前选中的内部会话（主回复轮路由后写入，审查轮沿用） */
  activeInternalContext: { sessionId: string; internalId: string } | null
}

/** 内部会话层对外能力点 */
export interface InternalSessionLayer {
  /** 内部会话轻量 LLM 通道（路由/摘要/压缩共用隔离实例，不与主对话抢占） */
  internalLlmChat: LightChat
  /** 内部会话 → 注入上下文（锚点 + 预算内保留消息 + 缓存索引） */
  buildSessionContext: (internal: InternalSession) => SessionContext
  getSessionSummaryCfg: () => SessionSummaryConfig
  /** 两写/摘要/压缩单飞队列入口（500ms 末次合并） */
  enqueueInternalSessionJob: (sid: string, internalId: string, job: InternalSessionJob) => void
  /**
   * 立即派发并等待全部维护批次落定（退出链调用）。
   * 为什么需要：500ms 合并窗口内的 job 会随进程退出而丢失（最多丢一轮的两写/摘要），
   * 退出前 flush 可把窗口内的待办立即执行并等其完成。
   */
  flushPendingInternalSessionJobs: () => Promise<void>
  /**
   * 立即派发并等待某用户会话名下全部待办维护批次落定（主回复轮路由前调用）。
   * 为什么需要：自动路由以候选摘要为主要依据；上一轮两写/摘要在 500ms 合并窗口 + 摘要 LLM
   * 未完成时，路由会看到旧摘要/旧消息数。只 flush 当前 owner 的槽位，不等待其他会话。
   */
  flushPendingInternalSessionJobsFor: (sid: string) => Promise<void>
  /**
   * 主回复轮文件式装载（当前指针/最近更新/空域新建）+ 审查轮沿用 → sessionContext 与 activeInternalContext。
   * 未启用或异常时返回 null（线性管线，不截断）。
   */
  resolveStreamSessionContext: (
    params: ResolveSessionContextParams
  ) => Promise<{
    sessionContext: SessionContext | null
    activeInternalContext: { sessionId: string; internalId: string } | null
  }>
}

/**
 * 创建内部会话层（startApiServer 装配时调用一次，deps 注入闭包依赖）。
 * 为什么是工厂：本层需要 configStore/sessionStore/toolCtx 与 makeLlmClient 的组合能力，
 * 且内部持有懒创建的 summaryLlmClient 隔离实例——工厂让依赖显式化、生命周期归调用方。
 */
export function createInternalSessionLayer(deps: InternalSessionLayerDeps): InternalSessionLayer {
  const { configStore, sessionStore, sharedInternalSessionStore, toolCtx, makeLlmClient } = deps

  // 内部会话存储（v11 双层会话上下文层）：
  // AI 后台自维护的会话池：sessions/U{uid}/AI{aiId}/{ownerSessionId}/ai/{internalId}.json，
  // 按 owner 会话所属 AI 分目录（ADR-25 L5），跟随用户切换（getDir 由 sessionStore 提供）。
  // 无共享实例时（CLI / 独立启动）自行构造同一套 AI 作用域解析器，口径与组合根一致。
  const internalRoots = createAiScopedSessionRoots(sessionStore)
  const internalSessionStore =
    sharedInternalSessionStore ?? new InternalSessionStore(internalRoots.getRoot, internalRoots.getLegacyRoot)

  // 内部会话摘要/路由专用 LLMClient——与主对话隔离，防并发抢占。
  // 懒创建：首次调用时才构造，配置变化后下次重建。
  let summaryLlmClient: LLMClient | null = null
  const getSummaryLlmClient = (): LLMClient => {
    if (!summaryLlmClient || !summaryLlmClient.isReady()) {
      summaryLlmClient = makeLlmClient(configStore.get().llm)
    }
    return summaryLlmClient
  }

  // monitor 配置读取（.memory_workflow/config.json；与 sys-state 注入同源。
  // 旧 .dmn_monitor 目录已由 resolveMonitorConfigDir 一次性迁移，此处与 supervisor 同源解析，
  // 避免迁移失败时 supervisor 用旧目录、本处回退默认值的配置漂移）
  // 每轮读取（小文件，µs 级），保证用户改开关立即生效
  const readMonitorCfg = (): Record<string, unknown> | null => {
    try {
      const monitorConfigDir = toolCtx?.paths ? resolveMonitorConfigDir(toolCtx.paths.root) : null
      if (monitorConfigDir && existsSync(join(monitorConfigDir, 'config.json'))) {
        return JSON.parse(readFileSync(join(monitorConfigDir, 'config.json'), 'utf-8'))
      }
    } catch {
      // 配置读取失败走默认值
    }
    return null
  }

  // 内部会话摘要配置：monitor 文件 sessionSummary 段优先，未配置用单源默认值。
  // 单源（W1）：默认值统一来自 monitor-config 的 DEFAULT_MONITOR_CONFIG.sessionSummary，
  // 不再在本层维护第二份字面量（原 LOCAL_SESSION_SUMMARY_DEFAULT 与 monitor 双源，
  // 改默认值需同步两处，易漏——评审 W1 确认收敛）。
// summaryBudgetChars 生效值 = config.rawMaxChars（与 RAW 记忆分卷同一上限，用户自定义，改后即时生效）。
  // 旧「模型窗口 ×1/4（保底 30000）」自动推导已停用（用户 2026-12-25：上下文大小按照 RAW 统一）。
  // 预算作用在**正文字符数**上（不含摘要）：正文到上限 → 写九段摘要换会话 → 新档正文从 0 起算，
  // 摘要本身不再挤占正文预算。字段名保留 summaryBudgetChars 仅为兼容内部结构，值来源已单源到 rawMaxChars。
  const getSessionSummaryCfg = (): SessionSummaryConfig => {
    const raw = readMonitorCfg()
    const rawSeg = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).sessionSummary : undefined
    const seg = rawSeg && typeof rawSeg === 'object' ? (rawSeg as Record<string, unknown>) : {}
    const d = DEFAULT_MONITOR_CONFIG.sessionSummary
    // 边界防御：配置来自磁盘 JSON/UI 输入，逐字段校验类型与范围；非法值回落单源默认，
    // 避免 NaN/负数/字符串把路由候选切空或预览窗口失效。
    const intOr = (v: unknown, fallback: number, min = 0): number => {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
      return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback
    }
    let rawMax: unknown
    try {
      rawMax = configStore.get().rawMaxChars
    } catch {
      rawMax = undefined
    }
    return {
      enabled: typeof seg.enabled === 'boolean' ? seg.enabled : d.enabled,
      summaryMaxChars: intOr(seg.summaryMaxChars, d.summaryMaxChars, 1),
      summaryBudgetChars: resolveRawUnifiedBudgetChars(rawMax),
      userShardMaxBytes: intOr(seg.userShardMaxBytes, d.userShardMaxBytes, 1)
    }
  }

  // 内部会话 → 注入上下文：锚点消息（id/title/createdAt/updatedAt/summary + 保留消息）
  // + 缓存索引消息（由 cacheLocations 渲染；无缓存时省略）。
  // 缓存索引并入 anchorMessages 尾部（作为该内部会话自身历史的一部分），不单独成注入段——
  // 各内部会话的缓存随各自历史会话注入、互不混用。
  // 注意：不复用 buildCacheIndexMessage（那是旧块树 CacheLocation 签名），这里渲染字符串数组。
  // 注入预算截断（K1）：messages 从最新往回累计，超过 summaryBudgetChars 预算即丢弃更早的
  // （至少保留最后一条，保证本轮可用）；锚点与缓存索引始终保留。与存储侧超限继承同预算同语义：
  // 存储到预算就触发继承、注入到预算就截断，两层口径一致，避免全量注入撑爆上下文。
  const buildSessionContext = (internal: InternalSession): SessionContext => {
    // 锚点只保留档案标识、摘要与原文回翻路径；代际/时间线等旧树元数据不注入。
    // 会话文件绝对路径：AI 需要原话/早期细节时，用 read_md/Read 按此路径回翻原始会话文件
    //（本文件为 JSON 会话全文，含 messages；锚点只注入了摘要与预算内最近消息）。
    const filePathAbs = internalSessionStore.absFilePath(internal.ownerSessionId, internal.filePath)
    // 每轮只给目录位置与当前档案；完整 INDEX（含其他会话九段摘要）按需读取。
    // 语义（用户 2026-12-25）：会话是文件，不是可切换的「承接」——AI 无需选择会话，
    // 历史就像查普通文件一样按绝对路径读。
    // 每轮只给「索引库位置 + 当前档案」；库里有什么、怎么查，按需自己查（对话不整份注入）。
    // 语义（用户 2026-12-25）：会话是库里的记录 + 磁盘上的原文件，AI 不选会话，
    // 只需要知道「要什么信息」，用只读 SQL / list / get 自己去取。
    const indexDb = indexDbPath(internalSessionStore, internal.ownerSessionId)
    const indexMessage: ChatMessage = {
      id: `internal_index_${internal.ownerSessionId}`,
      role: 'system',
      content: `【会话索引库】${indexDb}\n当前档案：${internal.id}（本轮对话自动写入此档案，无需选择或切换）\n库表：archives(id,title,file_path,abs_path,created_at,updated_at,message_count,total_chars,summary,source_id,is_active)；archives_fts 是 title/summary 全文表。\n查法：session_query action=sql 跑只读 SELECT（例 select id,title,total_chars from archives order by updated_at desc limit 20）；要原文按 abs_path 读文件或 action=get 分页读。`,
      createdAt: internal.updatedAt
    }
    const budget = getSessionSummaryCfg().summaryBudgetChars
    const contextMsgs: ChatMessage[] = []
    // 从最新往回遍历，累计字符；budget 用尽即停（保留最近段）+ 至少保最后一条
    let usedChars = 0
    /** 因预算被挡在上下文外的更早消息条数（= 压缩边界，必须告知 AI，不静默丢） */
    let omittedCount = 0
    for (let i = internal.messages.length - 1; i >= 0; i--) {
      const m = internal.messages[i]
      const msgLen = (m.content ?? '').length
      if (contextMsgs.length > 0 && usedChars + msgLen > budget) {
        omittedCount = i + 1
        break
      }
      usedChars += msgLen
      contextMsgs.unshift({
        id: m.id,
        role: m.role === 'note' ? 'system' : m.role,
        content: m.content,
        createdAt: m.createdAt
      })
    }
    // 压缩边界必须说出来：摘要承重（覆盖更早历史），原文完整留在会话文件里，
    // AI 知道自己「记得的是摘要 + 最近 N 条」、从哪能读回，才谈得上自己决定要不要回溯。
    // 这里只做机械的预算裁剪（不判断话题、不替 AI 取舍内容），信息不丢、位置可查。
    const total = internal.messages.length
    const boundaryLine =
      omittedCount > 0
        ? `【上下文边界】本轮原文只带最近 ${contextMsgs.length} 条（第 ${omittedCount}~${total} 条）；更早 ${omittedCount} 条未进上下文，但原文完整保存在上面的会话文件里（messages[0..${omittedCount - 1}]），摘要已覆盖它们。需要具体原话/细节时按该文件 offset 读回或 session_query get 续读，不要凭印象复述。`
        : `【上下文边界】全部 ${total} 条历史原文都在本轮上下文内（尚未触发压缩）。`
    // 换档链：本档由上一份到上限「写摘要换会话」而来时，给出上一份 id——AI 顺 source_id
    // 在索引库里能一路回溯到最早那份原文，摘要只是入口，原文永远在。
    const prevLine = internal.sourceId
      ? `\n【上一份档案】id=${internal.sourceId}（本档由它到上限写摘要换档而来；查更早原话按 source_id 在索引库顺链往回查）`
      : ''
    const anchor: ChatMessage = {
      id: `internal_anchor_${internal.id}`,
      role: 'system',
      content: `【内部会话】id=${internal.id}\n标题：${internal.title}\n创建于 ${formatSessionTime(internal.createdAt)}，更新于 ${formatSessionTime(internal.updatedAt)}\n会话文件：${filePathAbs}${prevLine}\n【会话摘要｜已覆盖此前全部历史】${internal.summary || '（无摘要）'}\n${boundaryLine}`,
      createdAt: internal.createdAt
    }
    const cacheIndexMessage: ChatMessage | null =
      internal.cacheLocations.length > 0
        ? {
            id: `cache_index_${internal.id}`,
            role: 'system',
            content: `【记忆缓存位置】AI 可直接读取以下记忆缓存文件（免重复检索）：\n${internal.cacheLocations
              .map((c) => `- ${c}`)
              .join('\n')}`,
            createdAt: internal.updatedAt
          }
        : null
    return {
      internal,
      // 顺序：索引（全局目录）→ 锚点（当前档案摘要 + 压缩边界）→ 预算内最近消息 → 缓存索引。
      // 索引放在最前，先给「档案在哪、怎么查」，再给当前档案的摘要与原文。
      anchorMessages: [indexMessage, anchor, ...contextMsgs, ...(cacheIndexMessage ? [cacheIndexMessage] : [])]
    }
  }

  // 内部会话轻量 LLM 通道（路由/摘要/压缩共用 summaryLlmClient 隔离实例，不与主对话抢占）
  const internalLlmChat: LightChat = async (msgs, model) => {
    const result = await getSummaryLlmClient().chatWithTools(
      msgs,
      [],
      model,
      { temperature: 0.2 }
    )
    return result.content ?? ''
  }

  // ===== 内部会话延迟维护队列（K3 修复：单飞 + 末次合并）=====
  // 为什么存在：内部会话两写/摘要/压缩走延迟任务（不阻塞回复流），但原实现每个
  // done 回合独立 setTimeout —— 快速连发的多轮会各起一个任务并发执行，append 与
  // 摘要/压缩互相覆盖（两个任务同时读到旧状态再先后写回，后者覆盖前者的 patch）。
  // 本队列保证：同一内部会话的维护任务单飞串行（每轮一个 job，链式续跑），
  // 且 500ms 内连发的新回合合并进当前待办（多轮 jobs 合并一次摘要）。
  // 必要性：K3 摘要竞态已确认为 High 级缺陷；串行化是竞态的机制层修复，不依赖 LLM 时序。
  interface InternalSessionJobSlot {
    /** 归属会话（flush 与派发需要，原实现闭包内捕获 sid/internalId 无法在 flush 时还原） */
    sid: string
    internalId: string
    timer: ReturnType<typeof setTimeout> | null
    chain: Promise<void>
    jobs: InternalSessionJob[]
  }
  const internalSessionJobQueue = new Map<string, InternalSessionJobSlot>()

  // 派发一个 slot 的待办批次：清计时器 → 取出当前全部 job → 顺延到该 key 的串行链尾执行。
  // 抽成独立函数，供「500ms 到期」与「退出前 flush」两条路径共用（避免两处实现漂移）。
  const dispatchSlot = (slot: InternalSessionJobSlot): void => {
    if (slot.timer) {
      clearTimeout(slot.timer)
      slot.timer = null
    }
    const batches = slot.jobs.splice(0)
    if (batches.length === 0) return
    slot.chain = slot.chain
      .then(() => runInternalSessionMaintenance(slot.sid, slot.internalId, batches))
      .catch((err) => console.error('[session] 内部会话两写/摘要维护失败:', err))
  }

  // 入队 + 500ms 末次合并：新到达的 job 先并入同 key 待办，重置计时器；
  // 计时到点后把当前所有 job 作为一个批次，顺延到该 key 的串行链尾执行。
  const enqueueInternalSessionJob = (sid: string, internalId: string, job: InternalSessionJob): void => {
    const key = `${sid}/${internalId}`
    let slot = internalSessionJobQueue.get(key)
    if (!slot) {
      slot = { sid, internalId, timer: null, chain: Promise.resolve(), jobs: [] }
      internalSessionJobQueue.set(key, slot)
    }
    const current = slot
    current.jobs.push(job)
    if (current.timer) clearTimeout(current.timer)
    current.timer = setTimeout(() => dispatchSlot(current), 500)
  }

  /**
   * 立即派发并等待全部维护批次落定（退出链在 closeApiServer 之前调用）。
   * 为什么需要：500ms 合并窗口内的 job 会随进程退出而消失——最多丢一轮的两写/摘要
   * （会话消息本身已由 sessionStore.flush 落盘，此处补的是摘要/继承推算）。
   */
  const flushPendingInternalSessionJobs = async (): Promise<void> => {
    const slots = Array.from(internalSessionJobQueue.values())
    for (const slot of slots) {
      dispatchSlot(slot)
    }
    await Promise.all(slots.map((s) => s.chain))
  }

  // 按用户会话定向 flush（主回复轮路由前）：只派发并等待当前 owner 的槽位，
  // 保证本轮路由看到的候选摘要/消息数/继承关系是最新的，又不被其他会话的摘要 LLM 阻塞。
  const flushPendingInternalSessionJobsFor = async (sid: string): Promise<void> => {
    const slots = Array.from(internalSessionJobQueue.values()).filter((s) => s.sid === sid)
    for (const slot of slots) {
      dispatchSlot(slot)
    }
    await Promise.all(slots.map((s) => s.chain))
  }

  // 批次执行：一整个批次（含合并的多轮 jobs）只跑一次 append + 一次摘要 + 一次压缩。
  // 多轮合并语义：摘要输入把多轮的内容拼到同一轮输入里，一次 LLM 调用覆盖全部新内容
  // （避免每轮一次摘要的重复调用费用，且旧摘要只被读过一次，杜绝读到过期中间态）。
  const runInternalSessionMaintenance = async (
    sid: string,
    internalId: string,
    jobs: InternalSessionJob[]
  ): Promise<void> => {
    // 合并批次内所有 jobs 的两写消息（user + assistant 交替push，保自然顺序）
    const internalMsgs: InternalMessage[] = []
    for (const j of jobs) {
      if (j.userMsg) {
        internalMsgs.push({
          id: j.userMsg.id,
          role: 'user',
          content: typeof j.userMsg.content === 'string' ? j.userMsg.content : '',
          createdAt: j.userMsg.createdAt
        })
      }
      internalMsgs.push({
        id: j.aiMsg.id,
        role: 'assistant',
        content: typeof j.aiMsg.content === 'string' ? j.aiMsg.content : '',
        createdAt: j.aiMsg.createdAt,
        ...(j.toolSummaries.length > 0 ? { toolSummaries: j.toolSummaries } : {})
      })
    }
    await internalSessionStore.appendMessages(sid, internalId, internalMsgs)

    // 2) 常态摘要更新（失败 = 该次未执行，旧摘要保持）
    // 批次合并：多轮 user/assistant 内容拼接成一次摘要输入，工具摘要展平
    const afterAppend = internalSessionStore.get(sid, internalId)
    if (!afterAppend) return
    const mergedUser = jobs
      .map((j) => (typeof j.userMsg?.content === 'string' ? j.userMsg!.content : ''))
      .join('\n')
    const mergedAssistant = jobs.map((j) => j.aiMsg.content).join('\n')
    const mergedTools = jobs.flatMap((j) => j.toolSummaries)
    const newSummary = await generateSummaryUpdate(
      internalLlmChat,
      {
        oldSummary: afterAppend.summary,
        userContent: mergedUser,
        assistantContent: mergedAssistant,
        toolSummaries: mergedTools,
        createdAt: afterAppend.createdAt
      },
      getSessionSummaryCfg()
    )
    if (newSummary !== null) {
      await internalSessionStore.update(sid, internalId, { summary: newSummary })
      // 摘要变了 → 索引里的选择依据变了，立即刷新（失败不影响主流程）
      writeSessionIndex(internalSessionStore, sid)
    }

    // 3) 到上限写摘要换会话（用户 2026-12-25：上下文大小按 RAW 统一，会话到了就自动写摘要换会话）。
    // 判定口径 = 正文（messages）字符数 > rawMaxChars 生效值，不含 summary——摘要本来就是
    // 拿来接替正文的位置，不该反过来挤占正文预算造成「一建新档就又超限」的死循环。
    // 原档完全不动（原文完整保留在 JSON 与 RAW 里），生成九段继承摘要 → 新建空白档案（摘要写入锚点）
    // → setActive 切到新档 → 刷新索引库（source_id 指向旧档，AI 顺链可查回任意一份原文）。
    const afterSummary = internalSessionStore.get(sid, internalId)
    const budgetNow = getSessionSummaryCfg().summaryBudgetChars
    if (
      afterSummary &&
      sessionBodyChars(afterSummary.messages) > budgetNow
    ) {
      const plan = await generateInheritanceSummary(internalLlmChat, { internal: afterSummary })
      if (plan) {
        // 子会话继承链：parentId = 父会话 id，gen = 父 gen+1（根=1）；
        // cacheLocations 沿用父会话（记忆缓存位置对子会话依然有效）。
        // parentId/gen 只作为「压缩谱系」数据保留（用于识别已压缩只读），不再作为
        // 逆生树选择/摆放依据；索引里按平铺清单展示。
        const continued = internalSessionStore.create(sid, {
          title: plan.title ?? afterSummary.title,
          sourceId: afterSummary.id,
          summary: plan.summary,
          cacheLocations: plan.cacheLocations ?? afterSummary.cacheLocations
        })
        // 续档立即成为后续消息的唯一承接；原档保留原文，只用 sourceId 追溯。
        internalSessionStore.setActive(sid, continued.id, 'auto')
        writeSessionIndex(internalSessionStore, sid)
      }
    }
  }

  // 主回复轮：路由决定承接方式——continue → 装载路由选中的内部会话；create → 新建承接会话
  // （缺省/false 从可写尾端原样继承父内容，newTopic=true 才空白新建）→ sessionContext 锚点注入。
  // 审查轮（systemOverride）：沿用主回复轮路由选中的内部会话上下文。
  // 任何未启用/路由失败 → sessionContext=null → 线性管线（不截断）。
  const resolveStreamSessionContext = async (
    params: ResolveSessionContextParams
  ): Promise<{
    sessionContext: SessionContext | null
    activeInternalContext: { sessionId: string; internalId: string } | null
  }> => {
    const { opts, sessionId } = params
    let active = params.activeInternalContext
    let sessionContext: SessionContext | null = null
    const sumCfg = getSessionSummaryCfg()
    if (sumCfg.enabled && sessionId) {
      try {
        if (opts?.systemOverride) {
          // 审查轮：不改动档案指针，沿用上一轮已装载的内部会话上下文
          const act = active
          if (act && act.sessionId === sessionId) {
            const internal = internalSessionStore.get(sessionId, act.internalId)
            if (internal) sessionContext = buildSessionContext(internal)
          }
        } else {
          // 装载前先落定上一轮的内部会话维护（两写/摘要/续档）：避免读盘拿到旧摘要与未续档档案。
          await flushPendingInternalSessionJobsFor(sessionId)
          // ===== 新会话机制（用户 2026-12-24 定稿，2026-12-25 修订为文件语义）=====
          // 档案文件 + 系统自动写入，取消「选择承接」：每轮注入索引库 index.db 路径与当前档案 id，
          // 历史像普通文件一样按路径读取（session_query 只是只读分页查询）。
          // 系统只负责维护文件：优先沿用当前指针，无指针接续最近更新档案，空域才新建，
          // 超出预算由维护队列续档（新的空白平铺文件承接，原档案只读保留）。
          let internal: InternalSession | null = null
          const selectedId = internalSessionStore.getActive(sessionId)
          if (selectedId) {
            internal = internalSessionStore.get(sessionId, selectedId)
            if (!internal) internalSessionStore.clearActive(sessionId)
          }
          if (!internal) {
            // 新消息默认写最后的承接：无有效指针时回退最近更新会话；只有空域才建档。
            // 旧 parentId/gen/timeBranchId 不再参与选择、只读或路径判断。
            const existing = internalSessionStore.list(sessionId)
            if (existing.length > 0) {
              const latestUpdated = existing.reduce((latest, item) => item.updatedAt > latest.updatedAt ? item : latest)
              internal = internalSessionStore.get(sessionId, latestUpdated.id)
            } else {
              internal = internalSessionStore.create(sessionId, { title: DEFAULT_INTERNAL_SESSION_TITLE })
            }
            if (internal) internalSessionStore.setActive(sessionId, internal.id, 'auto')
          }
          if (!internal) throw new Error('当前承接会话不可读')
          writeSessionIndex(internalSessionStore, sessionId)
          sessionContext = buildSessionContext(internal)
          active = { sessionId, internalId: internal.id }
          return { sessionContext, activeInternalContext: active }
        }
      } catch (err) {
        console.error('[session] 内部会话上下文装载失败，回退线性管线:', err)
        active = null
      }
    }
    return { sessionContext, activeInternalContext: active }
  }

  return {
    internalLlmChat,
    buildSessionContext,
    getSessionSummaryCfg,
    enqueueInternalSessionJob,
    flushPendingInternalSessionJobs,
    flushPendingInternalSessionJobsFor,
    resolveStreamSessionContext
  }
}
