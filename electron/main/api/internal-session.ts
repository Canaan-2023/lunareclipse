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
 * 超限处理语义（0.17 起，取代旧「原地压缩」；0.56 任务 3/5 起预算单位为 Token）：
 * 当前档案的**实际注入总量**（固定部分：索引注入 + 锚点/继承摘要 + 父档尾巴 + 缓存索引，
 * 加本档正文，按 countMessageTokens 估算）超过生效上下文预算 contextBudgetTokens
 * （默认 256000 Token，用户设置多少就是多少，不按模型名推算窗口）时【不删消息、不覆盖旧摘要】
 * ——后台单飞生成九段继承摘要，新建续档档案承接
 * （携带 fixed inheritedSummary + coveredUpTo 标记的父档原文尾巴），原档案只读保留，
 * sourceId 指向被继承档案供检索/回翻。
 * 为什么这样设计：原地压缩会丢失原文，而原文是 AI 后续回翻的底稿；冻结+继承使历史
 * 可沿 sourceId 链完整回溯，摘要只是索引而非替代品。
 * 原始数据始终保留：未来 AI 需要时可按来源链回翻旧会话文件获取完整原始上下文。
 *
 * 未来功能增减规划（本模块扩展边界）：
 * - 新增内部会话维护维度（如按会话标记归档、过期清理）：在 runInternalSessionMaintenance
 * 批次尾部追加步骤即可，队列串行语义天然防竞态；
 * - 摘要格式/预算口径变更：getSessionSummaryCfg 与 buildSessionContext 同层内联，两处口径
 * 天然一致（K1：注入总量到预算就后台换档，正文不足 30% 不换；注入裁剪只在 1.5 倍预算时兜底）。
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
import { createRolloverController } from './internal-session-rollover'
import { userContentWithAttachments } from '../services/turn-notes'
// 内部会话配置单源（W1）：默认值统一从 monitor-config 取，不在本层二次书写。
import { DEFAULT_MONITOR_CONFIG, resolveMonitorConfigDir } from '../monitor/monitor-config'
import {
  resolveEffectiveContextBudget,
  resolveSessionInjectionBudget,
  ROLLOVER_MIN_BODY_RATIO,
  sessionBodyTokens,
  type EffectiveContextBudget
} from './server-utils'
import { countMessageTokens, countMessagesTokens } from '@shared/utils/token-estimate'
import type { LLMConfig } from '@shared/types'

/** 内部会话层依赖注入接口（createInternalSessionLayer 工厂参数） */
export interface InternalSessionLayerDeps {
  configStore: ConfigStore
  sessionStore: SessionStore
  /** 外部共享的内部会话存储（startApiServer 可选传入；无则按 sessionStore 目录自建） */
  sharedInternalSessionStore: InternalSessionStore | undefined
  toolCtx: ToolContext
  makeLlmClient: (cfg: LLMConfig) => LLMClient
  /** 任务 5/8：换档切到续档后封口该会话的 RAW 文件（由装配处注入 rawMemoryWriter.seal） */
  sealRawMemory?: (sessionId: string) => void
}

/** 单条延迟维护任务：一轮对话的 user/assistant 两写 + 工具摘要 */
export interface InternalSessionJob {
  userMsg?: ChatMessage
  aiMsg: ChatMessage
  toolSummaries: string[]
  /** 终态说明（用户停止/出错中断/被新消息取代等），作为 role:'note' 消息紧跟 assistant 写入 */
  note?: string
  /** 工具调用记录附注（任务 7）：写入 assistant 消息之后的 role:'note' 消息 */
  toolNote?: string
}

/** 内部会话上下文解析请求（路由/装载入口），供 runStream 主回复轮与审查轮共用 */
export interface ResolveSessionContextParams {
  /** runStream opts（审查轮带 systemOverride 时走沿用分支，不路由不新建） */
  opts: { systemOverride?: string } | undefined
  sessionId: string | undefined
  messages: ChatMessage[]
  /** 该连接当前选中的内部会话（主回复轮路由后写入，审查轮沿用） */
  activeInternalContext: { sessionId: string; internalId: string } | null
  /** 任务 2：编辑重发/重新生成时被替换或截断的消息 id（从最早命中起删到档末并删后续续档） */
  supersededIds?: string[]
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
  /** 等待该会话进行中的后台换档落定（任务 5；任务 6 回退/删除前调用） */
  waitForRollover: (sid: string) => Promise<void>
  /** 作废该会话进行中的后台换档（LLM 返回后不再建续档/切指针；任务 6 用） */
  cancelRollover: (sid: string) => void
  /** 该会话是否有换档正在进行（任务 5 的 1.5 倍兜底裁剪 / 任务 6 用） */
  isRolloverInProgress: (sid: string) => boolean
  /**
   * 任务 6：撤回/删除消息的完整流程——等维护队列清空 → 作废进行中的换档 → 删除消息原文 →
   * 沿续档链后台重算受影响的继承摘要 → 刷新索引库。
   */
  handleRemoveInternalMessages: (sid: string, messageIds: string[]) => Promise<number>
  /**
   * 任务 6：REWIND 的完整流程——等维护队列 → 作废换档 → 截断/删后代续档/指针指回目标档案 →
   * 刷新索引库。
   */
  handleRewindInternalSession: (
    sid: string,
    targetMessageId: string,
    futureMessageIds: string[]
  ) => Promise<{ truncated: number; deletedSessions: number }>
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
  // 上下文/RAW 统一预算（Token）：配置 config.contextBudgetTokens（默认 256000），生效值即配置值。
  // 预算作用在**正文 Token 数**上（统一计数口径 countMessageTokens，不含摘要）：正文到上限 → 写摘要换档 →
  // 新档正文从 0 起算，摘要本身不挤占正文预算。
  const getContextBudget = (): EffectiveContextBudget => {
    let cfg: ReturnType<ConfigStore['get']> | undefined
    try {
      cfg = configStore.get()
    } catch {
      cfg = undefined
    }
    return resolveEffectiveContextBudget(cfg?.contextBudgetTokens)
  }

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
    return {
      enabled: typeof seg.enabled === 'boolean' ? seg.enabled : d.enabled,
      summaryMaxChars: intOr(seg.summaryMaxChars, d.summaryMaxChars, 1),
      contextBudgetTokens: getContextBudget().effective,
      userShardMaxBytes: intOr(seg.userShardMaxBytes, d.userShardMaxBytes, 1)
    }
  }

  // 内部会话 → 注入上下文：索引目录 + 锚点消息（id/title/createdAt/inheritedSummary + 裁剪边界）
  // + 上一档原文尾巴（续档才有） + 保留消息 + 缓存索引消息。
  // 任务 4：同一档连续多轮注入的所有内容必须逐字节稳定——锚点不含 updatedAt/条数/每轮变化的摘要；
  // 锚点只注入 inheritedSummary（建档时固定的继承摘要），summary 字段仅作索引检索/界面展示。
  // 注入总预算截断（K1）：正文、锚点/继承摘要、父档尾巴与缓存索引合计按 Token 计；
  // 超出阈值时优先裁更早正文（至少保留本档最后一条）。换档在飞时总预算可到 1.5 倍；
  // 极端长父档尾巴自身也会从最旧处裁剪并明说。
  const buildSessionContext = (internal: InternalSession): SessionContext => {
    const filePathAbs = internalSessionStore.absFilePath(internal.ownerSessionId, internal.filePath)
    const indexDb = indexDbPath(internalSessionStore, internal.ownerSessionId)
    const indexMessage: ChatMessage = {
      id: `internal_index_${internal.ownerSessionId}`,
      role: 'system',
      content: `【会话索引库】${indexDb}\n当前档案：${internal.id}（本轮对话自动写入此档案，无需选择或切换）\n库表：archives(id,title,file_path,abs_path,created_at,updated_at,message_count,total_chars,summary,source_id,is_active)；archives_fts 是 title/summary 全文表。\n查法：session_query action=sql 跑只读 SELECT（例 select id,title,total_chars from archives order by updated_at desc limit 20）；要原文按 abs_path 读文件或 action=get 分页读。`,
      // createdAt 用档案创建时间：同一档连续多轮注入逐字节稳定（不能用随每轮写入变化的 updatedAt）
      createdAt: internal.createdAt
    }
    const budgetInfo = getContextBudget()
    const budget = budgetInfo.effective
    // 裁剪阈值：注入总量超过预算 1.5 倍才裁头（正常情况换档在 1 倍预算时就接管了）
    const trimThreshold = resolveSessionInjectionBudget(budget)
    const toChat = (m: InternalMessage): ChatMessage => ({
      id: m.id,
      role: m.role === 'note' ? 'system' : m.role,
      content: m.content,
      createdAt: m.createdAt
    })

    // 极端长时间换档时，父档覆盖点之后仍可能持续写入大量新消息；若尾巴自身超过总预算一半，
    // 从最旧处裁掉并明说，避免「正文已达标、父档尾巴却把请求顶出窗口」。完整原文仍在父档。
    const parentTail = collectParentTail(internal, budget)
    let parentTailMessages: ChatMessage[] = parentTail
      ? [
          {
            id: `internal_parent_tail_header_${internal.id}`,
            role: 'system',
            content: parentTail.header,
            createdAt: internal.createdAt
          },
          ...parentTail.messages
        ]
      : []
    // 父档尾巴的独立上限：体积不超过预算一半（它只是补充原文，别把正文挤掉）
    const parentTailCap = Math.max(1, Math.floor(budget * 0.5))
    if (parentTail && countMessagesTokens(parentTailMessages) > parentTailCap) {
      const [header, ...candidates] = parentTailMessages
      const kept: ChatMessage[] = []
      let used = 0
      for (let i = candidates.length - 1; i >= 0; i--) {
        const tokens = countMessageTokens(candidates[i])
        if (kept.length > 0 && used + tokens > parentTailCap) break
        used += tokens
        kept.unshift(candidates[i])
      }
      const omitted = candidates.length - kept.length
      parentTailMessages = [
        {
          ...header,
          content: `${header.content}\n【尾巴裁剪】为守住本轮上下文窗口，另有 ${omitted} 条较早父档消息未注入；完整原文仍在上一档文件。`
        },
        ...kept
      ]
    }

    // 任务 4/6：锚点只注入建档时固定的 inheritedSummary；正在重算时用父档摘要兜底。
    let inheritedSummary = typeof internal.inheritedSummary === 'string' ? internal.inheritedSummary : ''
    const regenFallback = rolloverController.getSummaryRegenFallback(internal)
    if (regenFallback !== null) inheritedSummary = regenFallback
    const prevLine = internal.sourceId
      ? `\n【上一份档案】id=${internal.sourceId}（本档由它到上限写摘要换档而来；查更早原话按 source_id 在索引库顺链往回查）`
      : ''
    const buildAnchor = (boundaryLine: string): ChatMessage => ({
      id: `internal_anchor_${internal.id}`,
      role: 'system',
      content: `【内部会话】id=${internal.id}\n标题：${internal.title}\n创建于 ${formatSessionTime(internal.createdAt)}\n会话文件：${filePathAbs}${prevLine}\n【本档之前的历史摘要】${inheritedSummary || '（无）'}${boundaryLine}`,
      createdAt: internal.createdAt
    })
    const cacheIndexMessage: ChatMessage | null =
      internal.cacheLocations.length > 0
        ? {
            id: `cache_index_${internal.id}`,
            role: 'system',
            content: `【记忆缓存位置】AI 可直接读取以下记忆缓存文件（免重复检索）：\n${internal.cacheLocations
              .map((c) => `- ${c}`)
              .join('\n')}`,
            // 同档多轮前缀稳定：缓存索引消息也用档案创建时间
            createdAt: internal.createdAt
          }
        : null

    const allMessages = internal.messages.map(toChat)
    const fixedMessages = [
      indexMessage,
      buildAnchor(''),
      ...parentTailMessages,
      ...(cacheIndexMessage ? [cacheIndexMessage] : [])
    ]
    // 给可能出现的边界行预留少量 Token；最终还会用完整锚点重新计数并继续裁到阈值内。
    const bodyBudget = Math.max(1, trimThreshold - countMessagesTokens(fixedMessages) - 256)
    let start = allMessages.length
    let bodyTokens = 0
    for (let i = allMessages.length - 1; i >= 0; i--) {
      const tokens = countMessageTokens(allMessages[i])
      if (start < allMessages.length && bodyTokens + tokens > bodyBudget) break
      bodyTokens += tokens
      start = i
    }

    const assemble = (startIndex: number): ChatMessage[] => {
      const contextMsgs = allMessages.slice(startIndex)
      const omittedCount = startIndex
      const total = allMessages.length
      const boundaryLine = omittedCount > 0
        ? `\n【上下文边界】本轮原文只带最近 ${contextMsgs.length} 条（第 ${omittedCount + 1}~${total} 条）；更早 ${omittedCount} 条未进上下文，原文完整保存在上面的会话文件里（messages[0..${omittedCount - 1}]），需要具体原话/细节时按该文件 offset 读回或 session_query get 续读，不要凭印象复述。`
        : ''
      return [
        indexMessage,
        buildAnchor(boundaryLine),
        ...parentTailMessages,
        ...contextMsgs,
        ...(cacheIndexMessage ? [cacheIndexMessage] : [])
      ]
    }

    // 始终至少保留本档最后一条；除此之外按完整注入消息总数裁剪，不再只计算正文。
    while (start < allMessages.length - 1 && countMessagesTokens(assemble(start)) > trimThreshold) start++
    return { internal, anchorMessages: assemble(start) }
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

  // ===== 换档/摘要重算控制器（任务 5/6，独立模块 internal-session-rollover.ts）=====
  const rolloverController = createRolloverController({
    store: internalSessionStore,
    getSummaryLlmClient,
    getContextBudgetTokens: () => getSessionSummaryCfg().contextBudgetTokens,
    flushPendingJobs: flushPendingInternalSessionJobsFor,
    sealRawMemory: deps.sealRawMemory
  })
  const {
    startRollover,
    waitForRollover,
    cancelRollover,
    isRolloverInProgress,
    collectParentTail,
    handleRemoveInternalMessages,
    handleSupersedeMessages,
    handleRewindInternalSession
  } = rolloverController
  // 批次执行：追加两写消息；正文 Token 数超过换档预算就启动后台换档（只生成换档摘要，不再每轮生成摘要）。
  // 多轮合并窗口内合并后的批量一次 append；换档判定看本档正文（不含父档尾巴/继承摘要）。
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
          // 任务 7：带附件的用户消息入档追加「附件名 + 路径」，不存附件内容
          content: userContentWithAttachments(
            typeof j.userMsg.content === 'string' ? j.userMsg.content : '',
            j.userMsg.attachments
          ),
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
      // 工具调用记录附注（附在 assistant 之后、终态说明之前，保持时间顺序）
      if (j.toolNote) {
        internalMsgs.push({
          id: `note_tool_${j.aiMsg.id}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'note',
          content: j.toolNote,
          createdAt: j.aiMsg.createdAt
        })
      }
      // 终态说明（用户停止 / 出错中断 / 被新消息取代）：不伪造 assistant 正文，只写一条 note
      if (j.note) {
        internalMsgs.push({
          id: `note_terminal_${j.aiMsg.id}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'note',
          content: j.note,
          createdAt: j.aiMsg.createdAt
        })
      }
    }
    await internalSessionStore.appendMessages(sid, internalId, internalMsgs)

    // 任务 4/5：不再每轮生成增量摘要；换档按**实际注入总量**触发（固定部分 + 本档正文）——
    // 只看正文会让固定部分偏大的续档先撞注入裁剪线，开头每轮被裁掉、锚点随之变化、前缀缓存整段失效。
    // 另加正文下限：本档正文不到预算 30% 不换档，避免摘要偏大时连环换档（每档几乎立刻到顶）。
    // 单飞、不 await——flush 只等写档，下一轮不会被摘要 LLM 挂住；换档进行中新轮次照常写当前档案。
    const afterAppend = internalSessionStore.get(sid, internalId)
    if (!afterAppend) return
    const budgetNow = getSessionSummaryCfg().contextBudgetTokens
    if (isRolloverInProgress(sid)) return
    const bodyTokens = sessionBodyTokens(afterAppend.messages)
    if (bodyTokens < budgetNow * ROLLOVER_MIN_BODY_RATIO) return
    const injectedTokens = measureInjectedTokens(afterAppend)
    if (injectedTokens > budgetNow) startRollover(sid, internalId)
  }

  /**
   * 本轮注入总量（未裁剪口径）：固定部分（索引注入 + 锚点/继承摘要 + 父档尾巴 + 缓存索引）
   * 加本档全部正文。换档按这个数判定——只看正文会让固定部分偏大的续档先撞注入裁剪线。
   * 不用 buildSessionContext 的最终总量：那里已经按 1.5 倍预算裁过，裁完反而看不出来该换档。
   */
  const measureInjectedTokens = (internal: InternalSession): number => {
    const bodyIds = new Set(internal.messages.map((m) => m.id))
    let fixedTokens = 0
    for (const m of buildSessionContext(internal).anchorMessages) {
      if (!bodyIds.has(m.id)) fixedTokens += countMessagesTokens([m])
    }
    return fixedTokens + sessionBodyTokens(internal.messages)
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
          // 任务 2：编辑重发/重新生成 → 在装载上下文前同步清理内部会话
          // （必须等完上一轮维护再删，避免旧 job 把被替换的消息又写回来；在飞换档先作废再删）
          const superseded = (params.supersededIds ?? []).filter((id) => typeof id === 'string' && id.length > 0)
          if (superseded.length > 0) {
            await handleSupersedeMessages(sessionId, superseded)
          }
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
    resolveStreamSessionContext,
    waitForRollover,
    cancelRollover,
    isRolloverInProgress,
    handleRemoveInternalMessages,
    handleRewindInternalSession
  }
}
