/**
 * 为什么存在：多开实例需要一个跨实例公开公告栏承载图文内容，广播须经 LanService 直连扩散而不经过主系统。
 * 作用：发布板业务门面：聚合板块/评论两个存储，封装发文、点赞、评论、广播与事件派发。
 */

import { randomUUID } from 'crypto'
import type { PublishBoardPolicy } from '@shared/publish-board/policy'
import type { AppConfig } from '@shared/types'
import { countVisibleChars } from '@shared/utils/text-length'
import { PublishBoardPolicyRuntime } from './policy-runtime'
import type { LanEnvelope } from '../lan/lan-types'
import type { LanSendResult } from '../lan/lan-service'
import { PublishBoardStore } from './publish-board-store'
import { PublishCommentStore } from './publish-comment-store'
import { PublishCommentService } from './publish-board-comments'
import { clampLimit, articleSnippet } from './publish-board-view'
import type {
  PublishArticle,
  PublishBoard,
  PublishBoardPayload,
  PublishComment,
  PublishCommentPayload,
  PublishCommentsHavePayload,
  PublishCommentsWantPayload,
  PublishEvent,
  PublishListItem,
  PublishMyCommentItem,
  PublishPayload,
  PublishSyncWantPayload,
  PublishTombstonePayload,
} from './publish-board-types'

/** 发布板门面依赖：存储根、身份、LAN 收发、事件推送、主系统策略与 AI 参与生成器 */
export interface PublishBoardServiceDeps {
  /** 数据根目录 */
  root: string
  /** 当前登录用户 */
  getIdentity: () => { uid: number; 用户名: string } | null
  /** 经 L0 直连发送信封（广播：逐在线成员单播）；deviceId 给定时只投该设备 */
  sendLan: (uid: number, type: string, payload: unknown, deviceId?: string) => LanSendResult
  /** 对端在线态 */
  listPeers: () => import('../lan/lan-types').LanPeer[]
  /** 事件推送 */
  emit: (event: PublishEvent) => void
  /** 本机设备 UUID（对外账号）；评论写入 fromDevice，便于跨机区分同一 UID 的不同设备 */
  getDeviceId?: () => string | null
  /** AI 代理配置（公示板级开关：true 时 AI 自动参与公示板交流） */
  aiConfig?: { isBoardEnabled(): boolean }
  /** AI 身份解析：按 aiId 取本机未停用 AI（null=不存在/停用）；AI 发帖/评论时据此取 AI 名 */
  getAiProfile?: (aiId: number) => { uid: number; aiId: number; name: string } | null
  /** 本机全部可参与公示板的 AI（未停用；公示板自动回复的候选发言名单） */
  listAiProfiles?: () => Array<{ uid: number; aiId: number; name: string }>
  /**
   * 主系统权威配置读取器：master/standalone 从本机 config.json 取策略；
   * satellite 由 policy-runtime 从主系统拉取，此回调不参与（分系统不读本地策略）。
   */
  getAppConfig?: () => AppConfig
  /**
   * AI 参与生成器：收到真人帖子/评论时逐个调用本机 AI，决定是否在公示板发言。
   * 返回评论正文（以该 AI 身份发出）或 null（不参与）。
   */
  aiReply?: (
    ai: { uid: number; aiId: number; name: string },
    trigger: { kind: 'article' | 'comment'; article?: PublishArticle; comment?: PublishComment },
    history: Array<PublishArticle | PublishComment>
  ) => Promise<string | null>
}

/**
 * 发布板（L3）业务门面：板块 + 发布条目 + 评论，基于 L0 局域网底座。
 * - 任何账号（主/分）均可发布条目/评论，经局域网信封广播（publish-board.* 前缀）
 * - 新终端上线后从在线成员拉取全量发布索引（sync-want/have 思路）
 * - 离线发布进 outbox，上线后沿局域网补投广播
 * - 发布板存储：publish-board/boards.json + articles/{boardId}/{articleId}.json
 * - 评论存储：publish-board/comments/{articleId}.json（不设总条数上限；分页 + 限频控制容量）
 * - 前端事件：PublishEvent 经 webContents 推送
 */
export class PublishBoardService {
  readonly store: PublishBoardStore
  readonly comments: PublishCommentStore
  /** 评论域（分页/层级/限频/AI 跟评/入站校验）已拆到独立模块，门面只做委托 */
  private readonly commentsApi: PublishCommentService
  /** 策略运行时：master/standalone 读本地权威配置，satellite 拉主系统并缓存最后已知版本 */
  private readonly policyRuntime: PublishBoardPolicyRuntime

  constructor(private readonly deps: PublishBoardServiceDeps) {
    this.store = new PublishBoardStore(deps.root)
    this.comments = new PublishCommentStore(deps.root)
    this.policyRuntime = new PublishBoardPolicyRuntime(deps.root, deps.getAppConfig)
    this.commentsApi = new PublishCommentService({
      comments: this.comments,
      store: this.store,
      policy: () => this.policy(),
      getIdentity: deps.getIdentity,
      sendLan: deps.sendLan,
      listPeers: deps.listPeers,
      emit: deps.emit,
      ...(deps.getDeviceId ? { getDeviceId: deps.getDeviceId } : {}),
      ...(deps.aiConfig ? { aiConfig: deps.aiConfig } : {}),
      ...(deps.getAiProfile ? { getAiProfile: deps.getAiProfile } : {}),
      ...(deps.listAiProfiles ? { listAiProfiles: deps.listAiProfiles } : {}),
      ...(deps.aiReply ? { aiReply: deps.aiReply } : {}),
    })
  }

  /** 当前生效策略（每次调用取最新值，主系统改配置后无需重启即生效） */
  private policy(): PublishBoardPolicy {
    return this.policyRuntime.get()
  }

  /** 供 IPC/前端读取的生效策略与来源（前端计数、超限提示与后端校验同口径） */
  getPolicyStatus(): ReturnType<PublishBoardPolicyRuntime['getStatus']> {
    return this.policyRuntime.getStatus()
  }

  // ===== 局域网信封入口（L0 onMessage 转发） =====

  handleLanEnvelope(env: LanEnvelope): void {
    switch (env.type) {
      case 'publish-board.publish':
        this.handlePublish(env)
        break
      case 'publish-board.tombstone':
        this.handleTombstone(env)
        break
      case 'publish-board.comment':
        this.handleComment(env)
        break
      case 'publish-board.commentsWant':
        this.handleCommentsWant(env)
        break
      case 'publish-board.commentsHave':
        this.handleCommentsHave(env)
        break
      case 'publish-board.commentDelete':
        this.commentsApi.handleDelete(
          (env.payload ?? {}) as { articleId?: unknown; commentId?: unknown; fromDevice?: unknown }
        )
        break
      case 'publish-board.syncWant':
        this.handleSyncWant(env)
        break
      case 'publish-board.board':
        this.handleBoardChange(env)
        break
      default:
        break
    }
  }

  private handleBoardChange(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as PublishBoardPayload | undefined
    if (payload?.deleted && payload.board?.boardId) {
      this.store.deleteBoard(payload.board.boardId)
      this.deps.emit({ type: 'board-deleted', boardId: payload.board.boardId })
      return
    }
    const b = payload?.board
    if (!b?.boardId) return
    const existing = this.store.loadBoard(b.boardId)
    if (existing) {
      // 仅当对方版本更新时覆盖（避免旧版本覆盖新版本）
      if (b.updatedAt > existing.updatedAt) {
        this.store.saveBoard(b)
      }
      return
    }
    this.store.saveBoard(b)
    this.deps.emit({ type: 'board-updated', boardId: b.boardId })
  }

  private handlePublish(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as PublishPayload | undefined
    if (!payload?.article?.articleId) return
    const a = payload.article
    // 信任规则：只接受作者本人发布的文章（env.from === authorUid），防伪造
    if (a.authorUid !== env.from) return
    // AI 身份字段卫生：authorAiId 若存在必须是正整数（防脏数据/越权标识）
    if (a.authorAiId !== undefined && (!Number.isInteger(a.authorAiId) || a.authorAiId <= 0)) return
    // 属主用户名仅作展示用途，类型不合法直接丢弃（不影响文章本体）
    if (a.authorOwnerName !== undefined && typeof a.authorOwnerName !== 'string') delete a.authorOwnerName
    // 0.57：只落盘自己的发言；别人的文章只进内存，进程退出即消失（打开时现场拉取）
    const own = a.authorUid === identity.uid
    const existing = this.store.findArticleById(a.articleId)
    if (existing) {
      // 已存在：仅当更新 timestamp 更新时覆盖（避免旧版本覆盖新版本）
      if (a.updatedAt > existing.updatedAt) {
        if (own) this.store.saveArticle(a)
        else this.store.rememberRemoteArticle(a)
        this.deps.emit({ type: 'article-updated', articleId: a.articleId })
      }
      return
    }
    if (own) this.store.saveArticle(a)
    else this.store.rememberRemoteArticle(a)
    this.deps.emit({ type: 'article', article: a })
    // AI 自动参与：真人新帖 → 触发本机 AI 上板评论；AI 的帖子不触发，防死循环
    // （注释与实现此前不一致：漏了 authorAiId 判断，两台机器的 AI 会互相对对方的帖子捧哏）
    if (a.authorAiId === undefined) void this.commentsApi.maybeAiReply({ kind: 'article', article: a })
  }

  /** 删除广播：作者直接删除或同步转发。本地存在时要求作者一致（防越权删他人文章）、版本更新（防旧墓碑回灌） */
  private handleTombstone(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const p = env.payload as PublishTombstonePayload | undefined
    if (!p?.articleId) return
    // 作者本人删除：env.from 必须是作者；同步转发（handleSyncWant 回发）时 env.from 是请求方，
    // 无法验证原作者，交由"本地作者一致 + 墓碑版本更新"双重校验兜底
    const local = this.store.findArticleById(p.articleId)
    if (local) {
      if (local.authorUid !== p.authorUid) return // 伪造删除他人文章
      if (p.deletedAt <= local.updatedAt) return // 旧墓碑不覆盖
    }
    // 只为本机自己的发言保留墓碑（墓碑是同步元数据，不替别人记账）
    if (p.authorUid === identity.uid) this.store.markDeleted(p.articleId, p.deletedAt, p.authorUid)
    // 删除本机可能持有的副本：落盘文件（历史遗留）与内存副本一并清掉
    this.store.applyDelete(p.articleId)
    this.deps.emit({ type: 'article-updated', articleId: p.articleId })
  }

  private handleComment(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as PublishCommentPayload | undefined
    if (!payload?.comment?.commentId) return
    this.commentsApi.handleIncoming(payload.comment, env.from)
  }

  /** 对端打开某篇文章：回复本机当前持有的评论（即时读取，不要求对端存储） */
  private handleCommentsWant(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as PublishCommentsWantPayload | undefined
    if (!payload?.articleId) return
    this.commentsApi.handleWant(payload.articleId, env.from, env.fromDevice)
  }

  /** 对端应答评论：并入内存视图（不落盘） */
  private handleCommentsHave(env: LanEnvelope): void {
    const payload = env.payload as PublishCommentsHavePayload | undefined
    if (!payload?.articleId) return
    this.commentsApi.handleHave(payload.articleId, payload.comments)
  }

  /** 对端请求同步：回复本机全部新闻索引（articleId + updatedAt 列表）、板块、墓碑与评论索引供对方比对 */
  private handleSyncWant(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as Partial<PublishSyncWantPayload> | undefined
    const haveMap = new Map((payload?.have ?? []).map((h) => [h.articleId, h.updatedAt]))
    const haveBoards = new Map((payload?.boards ?? []).map((b) => [b.boardId, b.updatedAt]))
    const haveDeleted = new Map((payload?.deleted ?? []).map((d) => [d.articleId, d.deletedAt]))
    const haveComments = new Map((payload?.comments ?? []).map((c) => [c.articleId, c.count]))
    // 板块：向对方发送缺失/较新的板块
    for (const b of this.store.loadBoards()) {
      const theirVersion = haveBoards.get(b.boardId)
      if (theirVersion == null || theirVersion < b.updatedAt) {
        this.deps.sendLan(env.from, 'publish-board.board', { board: b } satisfies PublishBoardPayload, env.fromDevice)
      }
    }
    // 删除墓碑：对方没有的删除记录 → 发送删除广播（幂等）
    for (const d of this.store.listDeleted()) {
      const theirVersion = haveDeleted.get(d.articleId)
      if (theirVersion == null || theirVersion < d.deletedAt) {
        this.deps.sendLan(env.from, 'publish-board.tombstone', {
          articleId: d.articleId,
          deletedAt: d.deletedAt,
          authorUid: d.authorUid,
        } satisfies PublishTombstonePayload, env.fromDevice)
      }
    }
    // 条目：向对方发送缺失或版本较旧的文章全量（含本机内存里的对端文章，链式扩散）；
    // 评论：对方评论条数不足时回发全部评论（本机落盘 + 内存即时数据）
    const all = this.store.listAllArticlesMerged()
    for (const a of all) {
      const theirVersion = haveMap.get(a.articleId)
      if (theirVersion == null || theirVersion < a.updatedAt) {
        this.deps.sendLan(env.from, 'publish-board.publish', { article: a } satisfies PublishPayload, env.fromDevice)
      }
      const theirCount = haveComments.get(a.articleId) ?? 0
      const myComments = this.commentsApi.merge(a.articleId)
      if (myComments.length > theirCount) {
        for (const c of myComments) {
          this.deps.sendLan(env.from, 'publish-board.comment', { comment: c } satisfies PublishCommentPayload, env.fromDevice)
        }
      }
    }
  }

  // ===== 板块管理（任何人可读，无权限控制） =====

  listBoards(): PublishBoard[] {
    return this.store.loadBoards()
  }

  createBoard(name: string, desc?: string): { ok: boolean; board?: PublishBoard; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    if (!name.trim()) return { ok: false, error: '板块名称不能为空' }
    const now = Date.now()
    const board: PublishBoard = {
      boardId: randomUUID(),
      name: name.trim(),
      desc: desc?.trim(),
      createdAt: now,
      updatedAt: now,
    }
    this.store.addBoard(board)
    // 向全体在线成员广播板块变更
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.board', { board } satisfies PublishBoardPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'board-updated', boardId: board.boardId })
    return { ok: true, board }
  }

  deleteBoard(boardId: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    this.store.deleteBoard(boardId)
    // 向全体在线成员广播板块删除
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.board', { deleted: true, board: { boardId } as PublishBoard } satisfies PublishBoardPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'board-deleted', boardId })
    return { ok: true }
  }

  // ===== 发布条目（任何人可发布，任何人可读） =====

  /** 文章 → 列表项（合并板块名/评论数）并排序：置顶优先，再按创建时间倒序 */
  private toSortedItems(articles: PublishArticle[]): PublishListItem[] {
    const boardMap = new Map(this.store.loadBoards().map((b) => [b.boardId, b.name]))
    return articles
      .map((a): PublishListItem => ({
        articleId: a.articleId,
        boardId: a.boardId,
        boardName: boardMap.get(a.boardId) ?? '未知板块',
        title: a.title,
        summary: a.summary,
        authorUid: a.authorUid,
        authorName: a.authorName,
        ...(a.authorDevice ? { authorDevice: a.authorDevice } : {}),
        ...(a.authorAiId !== undefined ? { authorAiId: a.authorAiId } : {}),
        ...(a.authorOwnerName !== undefined ? { authorOwnerName: a.authorOwnerName } : {}),
        pinned: a.pinned,
        commentCount: this.commentCount(a.articleId),
        lastCommentTs: this.comments.lastTs(a.articleId),
        createdAt: a.createdAt,
      }))
      .sort((a, b) => {
        // 置顶优先，再按创建时间倒序
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return b.createdAt - a.createdAt
      })
  }

  /** 文章列表（置顶优先 + 创建时间倒序）；limit 截断防全量注入（默认值/硬上限来自当前生效策略） */
  listArticles(boardId?: string, limit?: number): PublishListItem[] {
    const identity = this.deps.getIdentity()
    if (!identity) return []
    const policy = this.policy()
    const articles = boardId ? this.store.listArticlesMerged(boardId) : this.store.listAllArticlesMerged()
    return this.toSortedItems(articles).slice(0, clampLimit(limit, policy.article.listPageSize, policy.pageSizeCap))
  }

  /** 文章总数（不受 limit 影响；调用方据此判断列表是否被截断） */
  totalArticles(boardId?: string): number {
    return boardId ? this.store.listArticlesMerged(boardId).length : this.store.listAllArticlesMerged().length
  }

  /**
   * 关键词搜索文章（标题/摘要/正文），返回列表项 + 命中正文时的上下文片段。
   * 让 AI 无需拉全量文章即可定位内容；默认条数与封顶值取当前生效策略（searchPageSize/pageSizeCap）。
   */
  searchArticles(keyword: string, boardId?: string, limit?: number): PublishListItem[] {
    const identity = this.deps.getIdentity()
    if (!identity) return []
    const policy = this.policy()
    const kw = keyword.trim().toLowerCase()
    if (!kw) return []
    const articles = boardId ? this.store.listArticlesMerged(boardId) : this.store.listAllArticlesMerged()
    const hit = articles.filter(
      (a) =>
        a.title.toLowerCase().includes(kw) ||
        a.summary.toLowerCase().includes(kw) ||
        a.body.toLowerCase().includes(kw)
    )
    const byId = new Map(hit.map((a) => [a.articleId, a]))
    const items = this.toSortedItems(hit).map((item) => {
      const a = byId.get(item.articleId)
      return a ? { ...item, snippet: articleSnippet(a, kw) } : item
    })
    return items.slice(0, clampLimit(limit, policy.article.searchPageSize, policy.pageSizeCap))
  }

  getArticle(boardId: string, articleId: string): PublishArticle | null {
    return this.store.loadArticleAny(boardId, articleId)
  }

  // ===== 我的发言（本机独立管理自己发布的内容；别人的发言不落盘） =====

  /** 我发布的文章（只含本机落盘的自己的发言） */
  listMyArticles(limit?: number): PublishListItem[] {
    const identity = this.deps.getIdentity()
    if (!identity) return []
    const cap = Math.min(Math.max(1, limit ?? 200), this.policy().pageSizeCap)
    const mine = this.store.listAllArticles().filter((a) => a.authorUid === identity.uid)
    return this.toSortedItems(mine).slice(0, cap)
  }

  /** 我发布的评论（本机落盘；含 AI 以我的账号身份发出的评论） */
  listMyComments(limit?: number): PublishMyCommentItem[] {
    const identity = this.deps.getIdentity()
    if (!identity) return []
    const cap = Math.min(Math.max(1, limit ?? 200), this.policy().pageSizeCap)
    const boardMap = new Map(this.store.loadBoards().map((b) => [b.boardId, b.name]))
    const out: PublishMyCommentItem[] = []
    for (const articleId of this.comments.listArticleIds()) {
      const article = this.store.findArticleById(articleId)
      for (const c of this.comments.load(articleId)) {
        if (c.from !== identity.uid) continue
        out.push({
          ...c,
          articleTitle: article?.title ?? '',
          boardId: article?.boardId ?? '',
          boardName: article ? (boardMap.get(article.boardId) ?? '') : '',
          articleAvailable: article !== null,
        })
      }
    }
    return out.sort((a, b) => b.ts - a.ts).slice(0, cap)
  }

  publish(
    boardId: string,
    title: string,
    summary: string,
    body: string,
    pinned = false,
    aiId?: number
  ): { ok: boolean; article?: PublishArticle; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const titleTrimmed = title.trim()
    const summaryTrimmed = summary.trim()
    const bodyTrimmed = body.trim()
    if (!titleTrimmed) return { ok: false, error: '标题不能为空' }
    // 长度/数量上限：来自主系统当前生效策略，防超长正文与无界增长占满存储与 AI 上下文
    const policy = this.policy()
    if (countVisibleChars(titleTrimmed) > policy.article.maxTitleLength) {
      return { ok: false, error: `标题过长（上限 ${policy.article.maxTitleLength} 字）` }
    }
    if (countVisibleChars(summaryTrimmed) > policy.article.maxSummaryLength) {
      return { ok: false, error: `摘要过长（上限 ${policy.article.maxSummaryLength} 字）` }
    }
    if (countVisibleChars(bodyTrimmed) > policy.article.maxBodyLength) {
      return { ok: false, error: `正文过长（上限 ${policy.article.maxBodyLength} 字）` }
    }
    const board = this.store.loadBoards().find((b) => b.boardId === boardId)
    if (!board) return { ok: false, error: '板块不存在' }
    if (this.store.listArticles(boardId).length >= policy.article.maxPerBoard) {
      return { ok: false, error: `该板块文章数已达上限（${policy.article.maxPerBoard}），请先删除旧文章` }
    }
    // AI 发帖：aiId 存在时以该 AI 身份发布（作者名取注册表 AI 名，authorUid 仍为属主 uid）
    let authorName = identity.用户名
    if (aiId !== undefined) {
      if (!Number.isInteger(aiId) || aiId <= 0) return { ok: false, error: 'AI 编号不合法' }
      const ai = this.deps.getAiProfile?.(aiId) ?? null
      if (!ai) return { ok: false, error: `AI 不存在或已停用（aiId=${aiId}）` }
      authorName = ai.name
    }
    const now = Date.now()
    const deviceId = this.deps.getDeviceId?.() ?? null
    const article: PublishArticle = {
      articleId: randomUUID(),
      boardId,
      title: titleTrimmed,
      summary: summaryTrimmed,
      body: bodyTrimmed,
      authorUid: identity.uid,
      authorName,
      // 0.56：设备 UUID 即对外账号；同 uid 多设备据此区分作者归属
      ...(deviceId ? { authorDevice: deviceId } : {}),
      ...(aiId !== undefined ? { authorAiId: aiId } : {}),
      // AI 身份对外展示 = 用户名 + AIID + AI名；属主用户名冗余存储，供对端直接渲染
      ...(aiId !== undefined ? { authorOwnerName: identity.用户名 } : {}),
      pinned,
      createdAt: now,
      updatedAt: now,
    }
    this.store.saveArticle(article)
    // 向全体在线成员广播
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.publish', { article } satisfies PublishPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'article', article })
    // AI 自动参与：真人（无 aiId）发帖 → 触发本机 AI 上板评论（AI 的帖子不触发，防死循环）
    if (aiId === undefined) void this.commentsApi.maybeAiReply({ kind: 'article', article })
    return { ok: true, article }
  }

  /**
   * 编辑文章：仅作者本人。复用 publish 的长度上限；只更新传入字段。
   * 更新 updatedAt 后广播 publish 信封，对端走 handlePublish 的 updatedAt 覆盖分支。
   */
  updateArticle(
    boardId: string,
    articleId: string,
    patch: { title?: string; summary?: string; body?: string; pinned?: boolean }
  ): { ok: boolean; article?: PublishArticle; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    // 对端内存文章也参与归属校验：非作者应得到"仅作者"而不是"不存在"
    const existing = this.store.loadArticleAny(boardId, articleId)
    if (!existing) return { ok: false, error: '发布不存在' }
    if (existing.authorUid !== identity.uid) return { ok: false, error: '仅作者本人可编辑' }
    // 设备口径：文章必须由本机设备发表才可编辑；无 authorDevice 的历史文章不视为本机文章
    const localDevice = this.deps.getDeviceId?.() ?? null
    if (!existing.authorDevice || !localDevice || localDevice !== existing.authorDevice) {
      return { ok: false, error: '仅作者本机设备可编辑' }
    }
    const policy = this.policy()
    const next: PublishArticle = { ...existing }
    if (patch.title !== undefined) {
      const title = patch.title.trim()
      if (!title) return { ok: false, error: '标题不能为空' }
      if (countVisibleChars(title) > policy.article.maxTitleLength) {
        return { ok: false, error: `标题过长（上限 ${policy.article.maxTitleLength} 字）` }
      }
      next.title = title
    }
    if (patch.summary !== undefined) {
      const summary = patch.summary.trim()
      if (countVisibleChars(summary) > policy.article.maxSummaryLength) {
        return { ok: false, error: `摘要过长（上限 ${policy.article.maxSummaryLength} 字）` }
      }
      next.summary = summary
    }
    if (patch.body !== undefined) {
      const body = patch.body.trim()
      if (!body) return { ok: false, error: '正文不能为空' }
      if (countVisibleChars(body) > policy.article.maxBodyLength) {
        return { ok: false, error: `正文过长（上限 ${policy.article.maxBodyLength} 字）` }
      }
      next.body = body
    }
    if (patch.pinned !== undefined) next.pinned = patch.pinned
    next.updatedAt = Date.now()
    this.store.saveArticle(next)
    // 向全体在线成员广播更新
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.publish', { article: next } satisfies PublishPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'article-updated', articleId })
    return { ok: true, article: next }
  }

  deleteArticle(boardId: string, articleId: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const existing = this.store.loadArticleAny(boardId, articleId)
    if (!existing) return { ok: false, error: '发布不存在' }
    // 仅作者或本机管理员可删除（当前仅作者本人）
    if (existing.authorUid !== identity.uid) return { ok: false, error: '无权删除' }
    // 设备口径：文章必须由本机设备发表才可删除；无 authorDevice 的历史文章不视为本机文章
    const localDevice = this.deps.getDeviceId?.() ?? null
    if (!existing.authorDevice || !localDevice || localDevice !== existing.authorDevice) {
      return { ok: false, error: '无权删除' }
    }
    const now = Date.now()
    this.store.markDeleted(articleId, now, existing.authorUid)
    this.store.deleteArticle(boardId, articleId)
    // 向全体在线成员广播删除墓碑（独立信封，带版本号防盗刷）
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.tombstone', {
        articleId,
        deletedAt: now,
        authorUid: existing.authorUid,
      } satisfies PublishTombstonePayload, peer.deviceId)
    }
    this.deps.emit({ type: 'article-updated', articleId })
    return { ok: true }
  }

  togglePin(boardId: string, articleId: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const a = this.store.loadArticleAny(boardId, articleId)
    if (!a) return { ok: false, error: '发布不存在' }
    // 置顶权限：作者本人或本机 uid（简化：仅作者本人可操作）
    if (a.authorUid !== identity.uid) return { ok: false, error: '无权操作' }
    a.pinned = !a.pinned
    a.updatedAt = Date.now()
    this.store.saveArticle(a)
    // 向全体在线成员广播更新（对端走 handlePublish 的 updatedAt 覆盖分支）
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.publish', { article: a } satisfies PublishPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'article-updated', articleId })
    return { ok: true }
  }

  // ===== 评论（任何人可评论；规则实现见 publish-board-comments.ts） =====

  /** 评论分页（时间升序）：一页 + 总数 + 是否还有更早内容 */
  listCommentsPage(
    articleId: string,
    opts: { limit?: number; beforeCommentId?: string } = {}
  ): { list: PublishComment[]; total: number; hasMore: boolean } {
    return this.commentsApi.listPage(articleId, opts)
  }

  /** 评论列表（时间升序）；limit 取最近 N 条。保留数组返回，供 AI 工具/测试直接消费 */
  listComments(articleId: string, limit?: number): PublishComment[] {
    return this.commentsApi.list(articleId, limit)
  }

  /** 单篇文章评论总数（本机 + 在线对端即时数据；不受分页影响） */
  commentCount(articleId: string): number {
    return this.commentsApi.mergedCount(articleId)
  }

  /**
   * 打开文章时的评论视图（0.56 动态组装）：
   * 先向在线设备即时拉取一次（600ms 窗口），再合并本机 + 对端数据，最新在前。
   */
  async listCommentsLive(
    articleId: string,
    opts: { limit?: number; beforeCommentId?: string } = {}
  ): Promise<{ list: PublishComment[]; total: number; hasMore: boolean }> {
    await this.commentsApi.requestRemote(articleId)
    return this.commentsApi.listMergedPage(articleId, opts)
  }

  /** 删除本机自己发的评论（各机自管；对端延迟同步撤回） */
  deleteComment(
    articleId: string,
    commentId: string,
    aiId?: number
  ): { ok: boolean; error?: string } {
    return this.commentsApi.deleteComment(articleId, commentId, aiId)
  }

  postComment(
    articleId: string,
    text: string,
    replyTo = '',
    aiId?: number
  ): { ok: boolean; comment?: PublishComment; error?: string } {
    return this.commentsApi.post(articleId, text, replyTo, aiId)
  }

  // ===== 对端在线状态（L0 onPeerStatus 转发） =====

  private syncWantPayload(): PublishSyncWantPayload {
    const all = this.store.listAllArticlesMerged()
    return {
      have: all.map((a) => ({ articleId: a.articleId, updatedAt: a.updatedAt })),
      boards: this.store.loadBoards().map((b) => ({ boardId: b.boardId, updatedAt: b.updatedAt })),
      deleted: this.store.listDeleted().map((d) => ({ articleId: d.articleId, deletedAt: d.deletedAt })),
      comments: all.map((a) => ({ articleId: a.articleId, count: this.comments.count(a.articleId) })),
    }
  }

  /** 对端上线：向对方发起新闻同步（拉取缺失/较新文章） */
  handlePeerStatus(ev: import('../lan/lan-types').LanPeerStatusEvent): void {
    const identity = this.deps.getIdentity()
    if (!identity || !ev.online) return
    this.deps.sendLan(ev.peer.uid, 'publish-board.syncWant', this.syncWantPayload(), ev.peer.deviceId)
  }

  // ===== 主动同步：新上线后向在线成员拉取新闻 =====

  /** 向全体在线成员发送 sync-want（携带本机已有文章索引与板块清单），对方回发缺失/较新版本 */
  requestSync(): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = this.syncWantPayload()
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.syncWant', payload, peer.deviceId)
    }
  }
}
