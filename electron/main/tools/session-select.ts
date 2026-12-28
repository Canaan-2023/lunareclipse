/**
 * 会话选择工具（session_select）：AI 自己决定「当前承接的内部会话」。
 * 为什么存在（用户 2026-12-24 定稿）：取消每轮自动路由（routeSession/二次确认），
 * 系统改为维护一份 SQLite 索引库 index.db（当前会话全部内部会话的标题/文件名/摘要/位置），
 * 每轮注入上下文；AI 读索引 → 需要原话时读会话文件或 get → 用本工具 select 承接。
 * 系统只在「无承接指针」时新建空白会话兜底，不再替 AI 猜会话。
 * 逆生树（代际/时间线/新话题边、tree/merge/reparent）已停用：代码保留、动作返回停用错误，
 * 以便后续恢复；索引按平铺清单展示，选择依据回到「摘要 + 内容」。
 * 摘要契约：每条摘要是 AI 自维护的会话身份说明（9 段式压缩摘要由后台维护器写入）。
 */
import type { AnyTool, ToolResult, ToolContext, ToolParameter } from './base-tool'
import { collectCompressedParentIds } from '../services/session-placement'
import { writeSessionIndex, indexDbPath } from '../services/session-index'
import { createSessionCatalog } from '../services/session-catalog'
import type { InternalSessionStore } from '../services/internal-session-store'

/** get 默认返回最近多少条消息（够看清这条线在做什么，又不至于灌满上下文） */
const GET_DEFAULT_MESSAGES = 20
/** get 允许的最大条数（显式 limit 的上限） */
const GET_MAX_MESSAGES = 100
/** 调查分页默认从第一条开始；消息正文完整返回，不再按字符截断。 */
const GET_DEFAULT_OFFSET = 0
/** rename 标题长度上限（回翻索引的短标签；主题说明属于 summary） */
const RENAME_MAX_TITLE_CHARS = 40

export class SessionSelectTool implements AnyTool {
  name = 'session_select'
  description = `选择/新建/维护「当前承接的内部会话」，并调查当前账号所有 AI 的用户会话与内部会话。每轮只注入索引库（index.db）路径与当前承接；完整目录按需查。

内部会话 = AI 后台自维护的上下文池（每个覆盖一段主题/任务）。索引列出本会话全部内部会话的标题、文件名、摘要与文件位置——先读摘要判断该续哪条，需要原话时读对应文件或先 get，再用 select 承接；选择持久化，直到再次 select、create 或 release。系统不再自动路由；无承接指针时会自动新建一条空白会话承接。

动作：
- list：平铺列出全部内部会话（摘要 + 文件名 + 文件位置 + 状态），索引的即时镜像。
- get internalId（可选 ownerSessionId/aiId/kind/offset/limit）：分页读消息全文，只读，不改承接；跨 AI 只读。
- select internalId：把当前用户会话、当前 AI 的某条内部会话定为承接；旧树字段不再限制选择。
- create（可选 title、summary）：新建一条空白会话并设为当前承接（不从任何旧会话复制内容）。
- update-summary internalId summary：改写某条可写会话的摘要（AI 自己维护自己改）。
- rename internalId title：改某条可写会话的标题（≤40 字；主题说明属于摘要）。
- release：释放承接指针（下一轮优先回退到最近更新会话，仅空域新建）。
- tree / merge / reparent：逆生树机制已停用（保留代码，调用返回停用提示）。

选择依据：摘要与当前话题匹配 → select；摘要缺失/过时 → update-summary 补写再选；全新主题 → create；只是回看历史 → get 或按文件位置读，不要 select。
`
  parameters: ToolParameter[] = [
    { name: 'action', type: 'string', description: 'list / select / create / update-summary / rename / get / release（必填）；tree / merge / reparent 已停用', required: true },
    { name: 'internalId', type: 'string', description: '除 list / tree / release 外的动作必填：目标内部会话 id（merge 为目标会话，reparent 为被移动的会话）', required: false },
    { name: 'title', type: 'string', description: 'create 时可选：新会话标题（3-8 字概括主题）；rename 时必填：新标题（≤40 字）', required: false },
    { name: 'summary', type: 'string', description: 'create 时可选：新会话初始摘要（一句话说明新线干什么，选择时靠它识别）；update-summary 时必填：要写入的摘要文本', required: false },
    { name: 'parentId', type: 'string', description: '已停用（逆生树）：create 时忽略', required: false },
    { name: 'sourceId', type: 'string', description: '已停用（merge 动作已停用，忽略）', required: false },
    { name: 'newTopic', type: 'boolean', description: '已停用（逆生树）：create 时忽略', required: false },
    { name: 'limit', type: 'number', description: 'get 时可选：本页返回多少条消息（默认 20，上限 100；正文不截断）', required: false },
    { name: 'offset', type: 'number', description: 'get 时可选：从第几条消息开始（0 起，默认 0；用 nextOffset 续读）', required: false },
    { name: 'ownerSessionId', type: 'string', description: 'get 时可选：调查哪个用户会话；缺省为当前会话', required: false },
    { name: 'aiId', type: 'number', description: 'get/list 时可选：限定当前账号内某个 AI；跨 AI 只读', required: false },
    { name: 'kind', type: 'string', description: 'get/list 时可选：user（用户会话）或 internal（内部会话）', required: false }
  ]

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const store = ctx?.getInternalSessionStore?.() ?? null
    if (!store) {
      return { ok: false, error: '内部会话存储不可用（当前环境未注入 getInternalSessionStore）' }
    }
    const ownerSessionId = ctx?.sessionId
    if (!ownerSessionId) {
      return { ok: false, error: '无法确定用户会话（ctx.sessionId 为空，内部会话按用户会话归属）' }
    }

    const action = typeof params.action === 'string' ? params.action : ''
    switch (action) {
      case 'list':
        return this.doList(store, ownerSessionId, ctx, params)
      case 'select': {
        const internalId = typeof params.internalId === 'string' ? params.internalId : ''
        if (!internalId) return { ok: false, error: 'select 需要 internalId' }
        return this.doSelect(store, ownerSessionId, internalId)
      }
      case 'create': {
        const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim() : undefined
        const parentId = typeof params.parentId === 'string' && params.parentId.trim() ? params.parentId.trim() : undefined
        const summary = typeof params.summary === 'string' && params.summary.trim() ? params.summary.trim() : undefined
        // newTopic=true：AI 判定话题新开（虚线，空白承接、不复制父内容）；缺省/false = 延续分叉（实线，原样继承）
        const newTopic = params.newTopic === true
        return this.doCreate(store, ownerSessionId, title, parentId, summary, newTopic)
      }
      case 'update-summary': {
        const internalId = typeof params.internalId === 'string' ? params.internalId : ''
        const summary = typeof params.summary === 'string' && params.summary.trim() ? params.summary.trim() : ''
        if (!internalId) return { ok: false, error: 'update-summary 需要 internalId' }
        if (!summary) return { ok: false, error: 'update-summary 需要 summary（要写入的摘要文本）' }
        return this.doUpdateSummary(store, ownerSessionId, internalId, summary)
      }
      case 'release':
        return this.doRelease(store, ownerSessionId)
      // 逆生树机制停用（用户 2026-12-24）：动作保留在文件中，但入口直接拒绝。
      case 'tree':
      case 'merge':
      case 'reparent':
        return { ok: false, error: '逆生树机制已停用：tree/merge/reparent 不再执行。请用 list/get/select/create/update-summary/rename/release；会话目录见索引库 index.db' }
      case 'get': {
        const internalId = typeof params.internalId === 'string' ? params.internalId : ''
        if (!internalId) return { ok: false, error: 'get 需要 internalId' }
        const limitRaw = typeof params.limit === 'number' ? params.limit : Number(params.limit)
        const offsetRaw = typeof params.offset === 'number' ? params.offset : Number(params.offset)
        const targetOwner = typeof params.ownerSessionId === 'string' && params.ownerSessionId.trim() ? params.ownerSessionId.trim() : ownerSessionId
        const aiIdRaw = typeof params.aiId === 'number' ? params.aiId : Number(params.aiId)
        const kind = params.kind === 'user' || params.kind === 'internal' ? params.kind : undefined
        return this.doGet(
          store,
          ownerSessionId,
          internalId,
          Number.isFinite(limitRaw) ? limitRaw : undefined,
          Number.isFinite(offsetRaw) ? offsetRaw : undefined,
          ctx,
          targetOwner,
          Number.isFinite(aiIdRaw) ? aiIdRaw : undefined,
          kind
        )
      }
      case 'rename': {
        const internalId = typeof params.internalId === 'string' ? params.internalId : ''
        const title = typeof params.title === 'string' ? params.title : ''
        if (!internalId) return { ok: false, error: 'rename 需要 internalId' }
        if (!title.trim()) return { ok: false, error: 'rename 需要 title（新标题）' }
        return this.doRename(store, ownerSessionId, internalId, title)
      }
      default:
        return { ok: false, error: `未知 action：${action}（应为 list/select/create/update-summary/rename/get/release）` }
    }
  }

  /** 会话清单（索引的即时镜像）：平铺全部内部会话，摘要 + 文件名 + 文件位置 + 状态。 */
  private doList(store: InternalSessionStore, ownerSessionId: string, ctx?: ToolContext, params: Record<string, unknown> = {}): ToolResult {
    const activeId = store.getActive(ownerSessionId)
    const catalog = ctx?.paths?.sessions ? createSessionCatalog(ctx.paths.sessions) : null
    const aiId = typeof params.aiId === 'number' && Number.isInteger(params.aiId) ? params.aiId : undefined
    const kind = params.kind === 'user' || params.kind === 'internal' ? params.kind : undefined
    const currentAiId = catalog?.currentAiId ?? 1
    const all = catalog
      ? catalog.list().filter((entry) => (aiId === undefined || entry.aiId === aiId) && (!kind || entry.kind === kind))
      : store.list(ownerSessionId).map((session) => ({
          key: `${currentAiId}:internal:${ownerSessionId}:${session.id}`,
          kind: 'internal' as const, id: session.id, sessionId: session.id, ownerSessionId,
          aiId: currentAiId, title: session.title, summary: session.summary,
          createdAt: session.createdAt, updatedAt: session.updatedAt, messageCount: session.messageCount,
          totalChars: session.totalChars, filePath: store.absFilePath(ownerSessionId, session.filePath),
          indexFile: indexDbPath(store, ownerSessionId)
        }))
    const indexFile = indexDbPath(store, ownerSessionId)
    if (all.length === 0) {
      return {
        ok: true,
        data: { activeInternalId: activeId, indexFile, accountRoot: catalog?.accountRoot.replace(/\\/g, '/'), sessions: [], hints: '该范围暂无会话；当前域为空时下轮才新建，也可用 create 明确建档' }
      }
    }
    const sessions = all.map((entry) => ({
      id: entry.id,
      title: entry.title,
      kind: entry.kind,
      aiId: entry.aiId,
      ownerSessionId: entry.ownerSessionId,
      fileName: entry.filePath.split('/').pop(),
      filePath: entry.filePath,
      indexFile: entry.indexFile,
      active: entry.kind === 'internal' && entry.ownerSessionId === ownerSessionId && entry.aiId === (currentAiId) && entry.id === activeId,
      selectable: entry.kind === 'internal' && entry.ownerSessionId === ownerSessionId && entry.aiId === (currentAiId),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      messageCount: entry.messageCount,
      totalChars: entry.totalChars,
      summary: entry.summary
    }))
    return {
      ok: true,
      data: {
        activeInternalId: activeId,
        indexFile,
        sessions,
        hints: '本清单覆盖当前账号所有 AI 的用户会话与内部会话。调查用 get 分页或按 filePath 读取，不改承接；只有 selectable=true 的当前域内部会话可 select，跨 AI 只读。索引库 index.db 按需查（session_query action=sql），不会每轮整份注入。'
      }
    }
  }

  private doSelect(store: InternalSessionStore, ownerSessionId: string, internalId: string): ToolResult {
    const summary = store.list(ownerSessionId).find((c) => c.id === internalId)
    if (!summary) {
      return { ok: false, error: `内部会话 ${internalId} 不存在（id 可能已过期，请先 list 获取最新清单）` }
    }
    // 旧 timeBranchId/parentId 仅是历史元数据，不再参与承接或只读判定。
    const ok = store.setActive(ownerSessionId, internalId)
    if (!ok) return { ok: false, error: `设置承接指针失败：会话 ${internalId} 加载校验未通过` }
    // 承接切换后立即刷新索引的「当前承接」标记
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'select',
        internalId,
        title: summary.title,
        // 回注该会话摘要：选定后下一轮上下文将注入该会话的摘要+近期消息，
        // 回执里先回显摘要，让 AI 确认自己选中的是这条线（而非凭 id 盲选）。
        summary: summary.summary || '（无摘要——可先用 update-summary 补写）',
        message: `已把会话 ${internalId}（${summary.title}）设为当前承接会话，下一轮起的对话将装入该会话摘要与近期消息并写入该会话`
      }
    }
  }

  private async doUpdateSummary(
    store: InternalSessionStore,
    ownerSessionId: string,
    internalId: string,
    summary: string
  ): Promise<ToolResult> {
    const all = store.list(ownerSessionId)
    const target = all.find((c) => c.id === internalId)
    if (!target) {
      return { ok: false, error: `内部会话 ${internalId} 不存在（id 可能已过期，请先 list 获取最新清单）` }
    }
    await store.update(ownerSessionId, internalId, { summary })
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'update-summary',
        internalId,
        title: target.title,
        summary,
        message: `已更新会话 ${internalId}（${target.title}）的完整摘要，索引库已同步刷新`
      }
    }
  }

  /**
   * 读取单条会话详情（AI 侧「回看这条线聊了什么」的正规入口）。
   * 为什么需要：此前只能 list（拿摘要与规模，看不到内容）或按路径 Read 会话 JSON
   * （要猜 `{root}/{owner}/ai/<id>.json` 的形态）。get 把两者合一，但**自带预算**——
   * 单条 1200 字、合计 6000 字，超出只报条数：详情是给判断用的，不该把整条会话灌进上下文
   * （与工具结果蒸馏、上下文预算同向）。
   */
  private doGet(
    store: InternalSessionStore,
    currentOwnerSessionId: string,
    internalId: string,
    limit?: number,
    offset?: number,
    ctx?: ToolContext,
    targetOwnerSessionId = currentOwnerSessionId,
    aiId?: number,
    kind?: 'user' | 'internal'
  ): ToolResult {
    const take = Math.min(Math.max(Math.trunc(limit ?? GET_DEFAULT_MESSAGES), 1), GET_MAX_MESSAGES)
    const from = Math.max(0, Math.trunc(offset ?? GET_DEFAULT_OFFSET))
    const catalog = ctx?.paths?.sessions ? createSessionCatalog(ctx.paths.sessions) : null
    if (catalog) {
      const matches = catalog.find({ id: internalId, ownerSessionId: targetOwnerSessionId, aiId, kind })
      if (matches.length === 0) return { ok: false, error: `会话 ${internalId} 不存在于当前账号的指定范围` }
      if (matches.length > 1) return { ok: false, error: `会话 ${internalId} 有多个跨 AI/类型结果，请补 aiId 或 kind 后重试` }
      const page = catalog.read(matches[0], from, take)
      if (!page) return { ok: false, error: `会话文件暂时不可读：${matches[0].filePath}` }
      const entry = page.entry
      return {
        ok: true,
        data: {
          action: 'get', internalId, kind: entry.kind, aiId: entry.aiId,
          ownerSessionId: entry.ownerSessionId, title: entry.title, summary: entry.summary,
          active: entry.kind === 'internal' && entry.ownerSessionId === currentOwnerSessionId && entry.aiId === catalog.currentAiId && store.getActive(currentOwnerSessionId) === internalId,
          filePath: entry.filePath, indexFile: entry.indexFile,
          createdAt: entry.createdAt, updatedAt: entry.updatedAt,
          messageCount: page.total, totalChars: entry.totalChars,
          offset: page.offset, limit: page.limit, nextOffset: page.nextOffset,
          returnedMessages: page.messages.length,
          omittedMessages: Math.max(page.total - page.offset - page.messages.length, 0),
          messages: page.messages,
          hints: '只读分页调查，消息正文不截断，也不改承接。nextOffset 非空时用它续读；跨 AI 会话不可 select。'
        }
      }
    }

    const session = store.get(currentOwnerSessionId, internalId)
    if (!session) return { ok: false, error: `内部会话 ${internalId} 不存在（id 可能已过期，请先 list 获取最新清单）` }
    const messages = session.messages.slice(from, from + take)
    const nextOffset = from + take < session.messages.length ? from + take : null
    return {
      ok: true,
      data: {
        action: 'get', internalId, kind: 'internal', ownerSessionId: currentOwnerSessionId,
        title: session.title, summary: session.summary,
        active: internalId === store.getActive(currentOwnerSessionId),
        filePath: store.absFilePath(currentOwnerSessionId, session.filePath),
        indexFile: indexDbPath(store, currentOwnerSessionId),
        createdAt: session.createdAt, updatedAt: session.updatedAt,
        messageCount: session.messages.length, totalChars: session.totalChars,
        cacheLocations: session.cacheLocations ?? [], offset: from, limit: take, nextOffset,
        returnedMessages: messages.length,
        omittedMessages: Math.max(session.messages.length - from - messages.length, 0),
        messages,
        hints: '只读分页调查，消息正文不截断，也不改承接。nextOffset 非空时用它续读。'
      }
    }
  }

  /**
   * 改标题。为什么与 update-summary 同口径（仅可写尾端）：冻结底稿的「自述」在继承时
   * 已作为契约写进后继会话，改了会让回翻时看到的名字与承接依据不一致；标题虽是标签，
   * 但同样是该会话的身份——冻结即整份冻结，避免出现「只读会话被改名」的半冻结状态。
   */
  private async doRename(
    store: InternalSessionStore,
    ownerSessionId: string,
    internalId: string,
    title: string
  ): Promise<ToolResult> {
    const all = store.list(ownerSessionId)
    const target = all.find((c) => c.id === internalId)
    if (!target) {
      return { ok: false, error: `内部会话 ${internalId} 不存在（id 可能已过期，请先 list 获取最新清单）` }
    }
    const clean = title.trim()
    if (clean.length > RENAME_MAX_TITLE_CHARS) {
      return {
        ok: false,
        error: `rename 的 title 过长（${clean.length} 字，上限 ${RENAME_MAX_TITLE_CHARS} 字）——标题是回翻索引的短标签，主题说明写进 summary`
      }
    }
    const previous = target.title
    await store.update(ownerSessionId, internalId, { title: clean })
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'rename',
        internalId,
        previousTitle: previous,
        title: clean,
        message: `会话 ${internalId} 的标题已由「${previous}」改为「${clean}」——摘要未变（承接仍按摘要识别）`
      }
    }
  }

  private async doCreate(
    store: InternalSessionStore,
    ownerSessionId: string,
    title?: string,
    _explicitParentId?: string,
    initialSummary?: string,
    _newTopic = false
  ): Promise<ToolResult> {
    // 逆生树停用：create 只建空白会话，parentId/newTopic 参数不再生效（不复制任何旧内容）。
    const internal = store.create(ownerSessionId, {
      title: title ?? '新内部会话',
      ...(initialSummary ? { summary: initialSummary } : {})
    })
    store.setActive(ownerSessionId, internal.id)
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'create',
        internalId: internal.id,
        title: internal.title,
        ...(internal.summary ? { summary: internal.summary } : {}),
        createdAt: internal.createdAt,
        updatedAt: internal.updatedAt,
        message: `已新建空白内部会话 ${internal.id}（${internal.title}）并设为当前承接会话${internal.summary ? `；摘要：「${internal.summary}」` : '（未写摘要，首轮对话后自动生成）'}`
      }
    }
  }

  /**
   * 逆生树图形渲染（停用兼容分支）。
   * @deprecated 逆生树已停用（2026-12-24），入口 case 直接返回停用错误。
   */
  private doTree(store: InternalSessionStore, ownerSessionId: string): ToolResult {
    const all = store.list(ownerSessionId)
    const activeId = store.getActive(ownerSessionId)
    if (all.length === 0) {
      return { ok: true, data: { action: 'tree', text: '（暂无内部会话）', sessionCount: 0, activeInternalId: activeId } }
    }
    type Node = (typeof all)[number]
    const ids = new Set(all.map((s) => s.id))
    const byParent = new Map<string, Node[]>()
    const forksBySource = new Map<string, Node[]>()
    const push = (m: Map<string, Node[]>, k: string, v: Node): void => {
      const arr = m.get(k)
      if (arr) arr.push(v)
      else m.set(k, [v])
    }
    for (const s of all) {
      if (s.parentId && ids.has(s.parentId)) push(byParent, s.parentId, s)
      if (s.isTimeFork && s.timeSourceId && ids.has(s.timeSourceId)) push(forksBySource, s.timeSourceId, s)
    }
    const byCreated = (a: Node, b: Node): number => a.createdAt - b.createdAt
    for (const arr of byParent.values()) arr.sort(byCreated)
    for (const arr of forksBySource.values()) arr.sort(byCreated)
    // 时间副本通常没有 parentId（复制自源会话而非继承），若不排除会被当成"无父根"，
    // 于是既以根渲染、又在源会话下以 └↳ 渲染一次（重复节点、树形失真）。
    const forkIds = new Set(all.filter((s) => s.isTimeFork && s.timeSourceId && ids.has(s.timeSourceId)).map((s) => s.id))
    const roots = all.filter((s) => (!s.parentId || !ids.has(s.parentId)) && !forkIds.has(s.id)).sort(byCreated)
    const compressed = collectCompressedParentIds(all)

    const flagsOf = (s: Node): string => {
      const f: string[] = []
      if (s.id === activeId) f.push('● 承接中')
      if (s.timeBranchId) f.push('🔒 只读(时间线已延续)')
      else if (compressed.has(s.id)) f.push('▣ 已压缩(有继承子)')
      else f.push('✎ 可写尾端')
      if (s.isTimeFork) f.push('⇢ 时间副本')
      if (s.isNewTopic) f.push('⋯ 新话题(虚线)')
      return f.join(' ')
    }
    const label = (s: Node): string =>
      `${s.id.slice(-8)}「${s.title}」gen${s.gen ?? 1} ${s.messageCount}条/${s.totalChars}字 ${flagsOf(s)}`

    const lines: string[] = []
    const MAX_DEPTH = 12
    const visited = new Set<string>()
    const walk = (node: Node, prefix: string, connector: string, depth: number): void => {
      if (visited.has(node.id)) return // 防御：异常数据（成环/双向引用）不重复渲染
      visited.add(node.id)
      lines.push(`${prefix}${connector}${label(node)}`)
      if (depth >= MAX_DEPTH) {
        lines.push(`${prefix}   …（超过 ${MAX_DEPTH} 层，更深的层级已省略）`)
        return
      }
      const children = byParent.get(node.id) ?? []
      const forks = forksBySource.get(node.id) ?? []
      const total = children.length + forks.length
      let i = 0
      const nextPrefix = `${prefix}${connector ? '   ' : ''}`
      for (const c of children) {
        i += 1
        walk(c, nextPrefix, i === total ? '└─ ' : '├─ ', depth + 1)
      }
      for (const f of forks) {
        i += 1
        walk(f, nextPrefix, i === total ? '└↳ ' : '├↳ ', depth + 1)
      }
    }
    for (const r of roots) walk(r, '', '', 0)

    const tails = all.filter((s) => !s.timeBranchId && !compressed.has(s.id))
    return {
      ok: true,
      data: {
        action: 'tree',
        text: lines.join('\n'),
        sessionCount: all.length,
        rootCount: roots.length,
        activeInternalId: activeId,
        writableTails: tails.map((s) => s.id),
        legend: '├─ 父子继承（实线/压缩上下文） ├↳ 时间副本（同话题时间线分叉） ● 承接中 🔒 时间线已延续只读 ▣ 已被继承（只读回翻） ✎ 可写尾端 ⋯ 新话题虚线（不复制父内容）'
      }
    }
  }

  /**
   * 合并两条线（非破坏）
   * @deprecated 逆生树已停用（2026-12-24），入口 case 直接返回停用错误；代码保留以便恢复。：把 source 的消息按时间顺序追加到目标末尾。
   * 为什么这样定义：合并的常见动因是「同一条线被错分成两条，想合回一处」；
   * 语义上只能复制文本，不能真的把两个文件并成一个（逆生树节点即文件，节点消失就无法回翻）。
   * 所以 merge = 复制内容 + 留来源标注，源会话保留；真要清掉源再用 session_delete。
   */
  private async doMerge(
    store: InternalSessionStore,
    ownerSessionId: string,
    targetId: string,
    sourceId: string
  ): Promise<ToolResult> {
    if (targetId === sourceId) return { ok: false, error: 'merge 的 internalId 与 sourceId 不能是同一会话' }
    const all = store.list(ownerSessionId)
    const target = all.find((s) => s.id === targetId)
    const source = all.find((s) => s.id === sourceId)
    if (!target) return { ok: false, error: `目标会话 ${targetId} 不存在（请先 tree/list 取最新清单）` }
    if (!source) return { ok: false, error: `源会话 ${sourceId} 不存在（请先 tree/list 取最新清单）` }

    const compressed = collectCompressedParentIds(all)
    if (target.timeBranchId || compressed.has(target.id)) {
      return {
        ok: false,
        error: `目标会话「${target.title}」不可写（${target.timeBranchId ? '时间线已延续，只读' : '已有继承子，已压缩只读'}）——合并目标必须是可写尾端`
      }
    }
    // 源是目标的祖辈时拒绝：把祖先内容复制进后代，等于在继承链里再叠一份同样的历史
    for (let cur = target.parentId, hop = 0; cur && hop < 64; hop += 1) {
      if (cur === sourceId) {
        return { ok: false, error: `源会话「${source.title}」是目标的祖先链节点，合并会把同一段历史复制两份；请改用 reparent 调整形状` }
      }
      cur = all.find((s) => s.id === cur)?.parentId
    }

    const src = store.get(ownerSessionId, sourceId)
    if (!src || src.messages.length === 0) {
      return { ok: false, error: `源会话「${source.title}」没有消息可合并（空会话无需 merge）` }
    }
    const stamp = Date.now()
    const note = {
      id: `m_${stamp}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'note' as const,
      content: `【并入】以下 ${src.messages.length} 条来自会话「${src.title}」（${src.id}），按时间顺序原样并入。`,
      createdAt: src.messages[0]?.createdAt ?? stamp
    }
    const copied = src.messages.map((m, i) => ({
      id: `m_${stamp}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      role: m.role,
      content: m.content,
      createdAt: m.createdAt
    }))
    await store.appendMessages(ownerSessionId, targetId, [note, ...copied])
    const after = store.list(ownerSessionId).find((s) => s.id === targetId)
    return {
      ok: true,
      data: {
        action: 'merge',
        targetId,
        sourceId,
        mergedMessages: copied.length,
        targetMessageCount: after?.messageCount ?? target.messageCount + copied.length + 1,
        message: `已把「${src.title}」的 ${copied.length} 条消息并入「${target.title}」（留了一条来源标注）。源会话保留未动——确认不再需要它，再用 session_delete 删除。`
      }
    }
  }

  /**
   * 改挂父（结构编辑）
   * @deprecated 逆生树已停用（2026-12-24），入口 case 直接返回停用错误；代码保留以便恢复。：把整棵子树挂到新父下，或摘出来当独立根。
   * 为什么单独成动作：逆生树形状就是压缩上下文的依据，错挂会让某条线的历史挂错地方；
   * 但改形状会连带改变 gen（代数）与"父是否已被继承"的判定，所以：跨代 gen 全量重算、
   * 拒绝环、拒绝把节点挂到子树内部、挂接时若新父正被承接则顺手释放（它已变成只读底稿）。
   */
  private async doReparent(
    store: InternalSessionStore,
    ownerSessionId: string,
    internalId: string,
    newParentId: string
  ): Promise<ToolResult> {
    const all = store.list(ownerSessionId)
    const node = all.find((s) => s.id === internalId)
    if (!node) return { ok: false, error: `会话 ${internalId} 不存在（请先 tree/list 取最新清单）` }

    const byId = new Map(all.map((s) => [s.id, s]))
    let newParent: (typeof all)[number] | undefined
    if (newParentId) {
      if (newParentId === internalId) return { ok: false, error: '不能把自己挂到自己下面' }
      newParent = byId.get(newParentId)
      if (!newParent) return { ok: false, error: `新父会话 ${newParentId} 不存在（请先 tree/list 取最新清单）` }
      // 环检测：新父若在本节点子树内，挂接后成环
      for (let cur: string | undefined = newParent.id, hop = 0; cur && hop < 64; hop += 1) {
        if (cur === internalId) {
          return { ok: false, error: `新父「${newParent.title}」在「${node.title}」的子树内，挂接会成环` }
        }
        cur = byId.get(cur)?.parentId
      }
      if (newParent.timeBranchId) {
        return { ok: false, error: `新父「${newParent.title}」时间线已延续（只读冻结），不能再挂继承子` }
      }
    }

    const childrenOf = (id: string): (typeof all)[number][] => all.filter((s) => s.parentId === id)
    // 子树 gen 重算：根 = 新父 gen+1（无新父则 1），后代逐层 +1
    const plan: Array<{ id: string; gen: number }> = []
    const baseGen = newParent ? (newParent.gen ?? 1) + 1 : 1
    const queue: Array<{ id: string; gen: number }> = [{ id: internalId, gen: baseGen }]
    for (let guard = 0; queue.length > 0 && guard < 512; guard += 1) {
      const cur = queue.shift()!
      plan.push(cur)
      for (const c of childrenOf(cur.id)) queue.push({ id: c.id, gen: cur.gen + 1 })
    }
    for (const step of plan) {
      const target = byId.get(step.id)
      // 根节点按新父重挂；后代只改 gen（parentId 不动，形状不变）
      if (step.id === internalId) await store.setLineage(ownerSessionId, step.id, newParent ? newParent.id : null, step.gen)
      else await store.setLineage(ownerSessionId, step.id, target?.parentId ?? null, step.gen)
    }

    // 挂接后新父多了原样继承子（除非本节点是新话题虚线）→ 新父变成已压缩只读
    const activeId = store.getActive(ownerSessionId)
    let releasedActive = false
    if (newParent && !node.isNewTopic && activeId === newParent.id) {
      store.clearActive(ownerSessionId)
      releasedActive = true
    }
    return {
      ok: true,
      data: {
        action: 'reparent',
        internalId,
        parentId: newParent ? newParent.id : null,
        gen: baseGen,
        movedNodes: plan.length,
        releasedActive,
        message: newParent
          ? `已把「${node.title}」（含 ${plan.length - 1} 个后代）改挂到「${newParent.title}」下，本节点 gen=${baseGen}，后代代数已重算（文件不进目录迁移，靠 id 索引定位，不影响读写）。新父因此多了一条${node.isNewTopic ? '虚线新话题' : '原样继承'}子，${node.isNewTopic ? '不受压缩影响' : '已转为只读回翻'}${releasedActive ? '；它原是当前承接会话，已自动释放承接指针' : ''}。`
          : `已把「${node.title}」（含 ${plan.length - 1} 个后代）摘成独立根，gen=${baseGen}，后代代数已重算。`
      }
    }
  }

  private doRelease(store: InternalSessionStore, ownerSessionId: string): ToolResult {
    const prev = store.getActive(ownerSessionId)
    store.clearActive(ownerSessionId)
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'release',
        releasedInternalId: prev,
        message: prev
          ? `已释放承接指针（原承接会话 ${prev}）；下一轮优先承接最近更新会话，需要指定会话时用 select`
          : '当前无承接指针，无需释放'
      }
    }
  }
}

/** 引用类型防未使用告警（类型仅用于文档） */
export type { InternalSessionStore }
