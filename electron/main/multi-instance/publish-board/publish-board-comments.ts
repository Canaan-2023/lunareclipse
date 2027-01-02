/**
 * @category 主进程 · 多开实例
 * @summary 发布板评论域：分页、层级、限频、AI 跟评与局域网入站校验
 *
 * 为什么拆出来：评论是发布板里唯一「高频写 + 有规则」的域，原先和板块/文章/同步
 * 全部塞在 `publish-board-service.ts`（700+ 行）里，改一条评论规则要跨半个文件找
 * 调用点。这里只保留评论：分页游标、回复层级、限频窗口、AI 自动参与、入站校验；
 * 文章与板块仍由门面类负责，门面只做委托。
 */

import { randomUUID } from 'crypto'
import type { PublishBoardPolicy } from '@shared/publish-board/policy'
import { countVisibleChars } from '@shared/utils/text-length'
import { clampLimit } from './publish-board-view'
import { PublishCommentStore } from './publish-comment-store'
import type { PublishBoardStore } from './publish-board-store'
import type { LanSendResult } from '../lan/lan-service'
import type { PublishArticle, PublishComment, PublishCommentPayload, PublishEvent } from './publish-board-types'

/** 评论域需要门面提供的能力（存储与策略由门面共享，避免两份限频/两份策略实例） */
export interface PublishCommentDeps {
  comments: PublishCommentStore
  store: PublishBoardStore
  policy: () => PublishBoardPolicy
  getIdentity: () => { uid: number; 用户名: string } | null
  sendLan: (uid: number, type: string, payload: unknown, deviceId?: string) => LanSendResult
  listPeers: () => import('../lan/lan-types').LanPeer[]
  emit: (event: PublishEvent) => void
  /** 本机设备 UUID（对外账号；评论写入 fromDevice） */
  getDeviceId?: () => string | null
  aiConfig?: { isBoardEnabled(): boolean }
  getAiProfile?: (aiId: number) => { uid: number; aiId: number; name: string } | null
  listAiProfiles?: () => Array<{ uid: number; aiId: number; name: string }>
  aiReply?: (
    ai: { uid: number; aiId: number; name: string },
    trigger: { kind: 'article' | 'comment'; article?: PublishArticle; comment?: PublishComment },
    history: Array<PublishArticle | PublishComment>
  ) => Promise<string | null>
}

export class PublishCommentService {
  /**
   * 评论限频窗口：key = `${uid}:${aiId ?? 'human'}`，value = 时间窗内的发言时间戳。
   * 只驻留内存——限频是“短时间刷屏”护栏，进程重启重置可接受；
   * 不做跨重启持久化，避免为几十字节状态引入磁盘文件与损坏处理。
   */
  private readonly rates = new Map<string, number[]>()
  /**
   * 对端即时数据（0.56 动态组装）：只驻留内存，**不落盘**。
   * 打开文章时向在线设备拉取，进程退出即消失——符合"数据即时读取、不存储"。
   */
  private readonly remote = new Map<string, Map<string, PublishComment>>()

  constructor(private readonly deps: PublishCommentDeps) {}

  private remoteFor(articleId: string): Map<string, PublishComment> {
    let map = this.remote.get(articleId)
    if (!map) {
      map = new Map()
      this.remote.set(articleId, map)
    }
    return map
  }

  /** 合并视图：本机数据 + 在线对端即时数据（按 commentId 去重），时间升序 */
  merge(articleId: string): PublishComment[] {
    const map = new Map<string, PublishComment>()
    for (const c of this.deps.comments.load(articleId)) map.set(c.commentId, c)
    for (const [id, c] of this.remote.get(articleId) ?? []) {
      if (!map.has(id)) map.set(id, c)
    }
    return [...map.values()].sort((a, b) => a.ts - b.ts)
  }

  /** 合并后的评论总数（本机 + 对端即时数据） */
  mergedCount(articleId: string): number {
    const local = this.deps.comments.load(articleId)
    const ids = new Set(local.map((c) => c.commentId))
    let n = ids.size
    for (const id of this.remote.get(articleId)?.keys() ?? []) {
      if (!ids.has(id)) n++
    }
    return n
  }

  /**
   * 动态组装页（最新在前）：合并本机与在线对端数据，按时间倒序。
   * beforeCommentId 语义不变——传当前已加载的最早一条，返回比它更早的一页。
   */
  listMergedPage(
    articleId: string,
    opts: { limit?: number; beforeCommentId?: string } = {}
  ): { list: PublishComment[]; total: number; hasMore: boolean } {
    const all = this.merge(articleId).sort((a, b) => b.ts - a.ts)
    const policy = this.deps.policy()
    const n = clampLimit(opts.limit, policy.comment.pageSize, policy.pageSizeCap)
    let start = 0
    if (opts.beforeCommentId) {
      const idx = all.findIndex((c) => c.commentId === opts.beforeCommentId)
      if (idx >= 0) start = idx + 1
    }
    const list = all.slice(start, start + n)
    return { list, total: all.length, hasMore: start + n < all.length }
  }

  /**
   * 打开文章时向在线设备即时拉取评论（不要求对端持久化、不回写本机磁盘）。
   * 等待窗口很短：宁可先展示已有数据，也不要让 UI 卡住；后续到达的数据由事件刷新。
   */
  requestRemote(articleId: string, timeoutMs = 600): Promise<void> {
    const peers = this.deps.listPeers().filter((p) => p.online)
    if (peers.length === 0) return Promise.resolve()
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.commentsWant', { articleId }, peer.deviceId)
    }
    return new Promise((resolve) => setTimeout(resolve, timeoutMs))
  }

  /** 应答对端"你现在有什么评论"（只回本机持有的数据，不落盘到对端） */
  handleWant(articleId: string, requesterUid: number, requesterDeviceId?: string): void {
    if (!articleId) return
    const comments = this.merge(articleId)
    if (comments.length === 0) return
    this.deps.sendLan(requesterUid, 'publish-board.commentsHave', { articleId, comments }, requesterDeviceId)
  }

  /** 收到对端评论应答：入内存并按 commentId 去重，事件通知 UI 刷新 */
  handleHave(articleId: string, incoming: unknown): void {
    if (!articleId || !Array.isArray(incoming)) return
    const map = this.remoteFor(articleId)
    let changed = false
    for (const raw of incoming.slice(0, 2000)) {
      const c = this.sanitize(raw)
      if (!c || c.articleId !== articleId) continue
      if (!map.has(c.commentId)) {
        map.set(c.commentId, c)
        changed = true
      }
    }
    if (changed) this.deps.emit({ type: 'article-updated', articleId })
  }

  /** 入站评论的基本卫生校验（不发散：只保留字段合法的评论） */
  private sanitize(raw: unknown): PublishComment | null {
    if (!raw || typeof raw !== 'object') return null
    const c = raw as Partial<PublishComment>
    if (typeof c.commentId !== 'string' || !c.commentId) return null
    if (typeof c.articleId !== 'string' || !c.articleId) return null
    if (typeof c.text !== 'string' || !c.text.trim()) return null
    if (!Number.isFinite(c.ts)) return null
    if (!Number.isInteger(c.from) || (c.from as number) <= 0) return null
    if (c.fromAiId !== undefined && (!Number.isInteger(c.fromAiId) || c.fromAiId <= 0)) return null
    if (countVisibleChars(c.text) > this.deps.policy().comment.maxLength) return null
    return {
      commentId: c.commentId,
      articleId: c.articleId,
      replyTo: typeof c.replyTo === 'string' ? c.replyTo : '',
      from: c.from as number,
      fromName: typeof c.fromName === 'string' ? c.fromName : '',
      ...(c.fromAiId !== undefined ? { fromAiId: c.fromAiId } : {}),
      ...(typeof c.fromOwnerName === 'string' ? { fromOwnerName: c.fromOwnerName } : {}),
      ...(typeof c.fromDevice === 'string' ? { fromDevice: c.fromDevice } : {}),
      text: c.text.trim(),
      ts: c.ts as number,
    }
  }

  /**
   * 评论分页（时间升序），返回一页 + 总数 + 是否还有更早内容。
   *
   * beforeCommentId 游标：传当前已加载的最早一条评论 id，返回比它更早的一页；
   * 用 id 而不是时间戳做游标，避免同一毫秒多条评论在边界处漏读或重读。
   */
  listPage(
    articleId: string,
    opts: { limit?: number; beforeCommentId?: string } = {}
  ): { list: PublishComment[]; total: number; hasMore: boolean } {
    const all = this.merge(articleId).sort((a, b) => a.ts - b.ts)
    const policy = this.deps.policy()
    const n = clampLimit(opts.limit, policy.comment.pageSize, policy.pageSizeCap)
    let end = all.length
    if (opts.beforeCommentId) {
      const idx = all.findIndex((c) => c.commentId === opts.beforeCommentId)
      // 游标丢失（对端同步覆盖/文件损坏）时回落到最新一页；前端按 commentId 去重
      if (idx >= 0) end = idx
    }
    const start = Math.max(0, end - n)
    return { list: all.slice(start, end), total: all.length, hasMore: start > 0 }
  }

  /** 评论列表（时间升序）；limit 取最近 N 条。保留数组返回，供 AI 工具/测试直接消费 */
  list(articleId: string, limit?: number): PublishComment[] {
    return this.listPage(articleId, { limit }).list
  }

  /** 单篇文章评论总数（本机 + 在线对端即时数据；不受分页影响） */
  count(articleId: string): number {
    return this.mergedCount(articleId)
  }

  /** 某条评论的层级（顶层=1）；不存在或 replyTo 链断裂/成环返回 null（防脏数据） */
  private depth(articleId: string, commentId: string): number | null {
    // 用合并视图：允许回复"点开时才从对端拿到"的评论（0.56 动态组装）
    const byId = new Map(this.merge(articleId).map((c) => [c.commentId, c]))
    let current = byId.get(commentId)
    if (!current) return null
    let depth = 1
    const maxReplyDepth = this.deps.policy().comment.maxReplyDepth
    while (current.replyTo) {
      // 防御环与超深脏数据：走超过配置层级即判定非法，避免无限循环
      if (depth > maxReplyDepth) return null
      const parent = byId.get(current.replyTo)
      if (!parent) return null
      current = parent
      depth++
    }
    return depth
  }

  /**
   * 评论限频：同一身份（真人 uid / 某个 AI 的 uid+aiId）在时间窗内超限则返回提示文案。
   * 返回 null 表示放行；放行时记录本次发言时间戳。
   */
  private checkRate(uid: number, aiId?: number): string | null {
    const { rateMaxPerWindow, rateWindowMs } = this.deps.policy().comment
    const key = `${uid}:${aiId ?? 'human'}`
    const now = Date.now()
    const recent = (this.rates.get(key) ?? []).filter((t) => now - t < rateWindowMs)
    if (recent.length >= rateMaxPerWindow) {
      this.rates.set(key, recent)
      const waitSeconds = Math.max(1, Math.ceil((rateWindowMs - (now - recent[0])) / 1000))
      return `评论太频繁（${rateWindowMs / 1000} 秒内最多 ${rateMaxPerWindow} 条），请 ${waitSeconds} 秒后再试`
    }
    recent.push(now)
    this.rates.set(key, recent)
    return null
  }

  post(
    articleId: string,
    text: string,
    replyTo = '',
    aiId?: number
  ): { ok: boolean; comment?: PublishComment; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, error: '评论内容不能为空' }
    // 字数按可见字符计数（emoji/组合字符算 1 个），与前端评论框剩余额度同口径
    const policy = this.deps.policy()
    if (countVisibleChars(trimmed) > policy.comment.maxLength) {
      return { ok: false, error: `评论过长（上限 ${policy.comment.maxLength} 字）` }
    }
    // 验证 articleId 是否存在（任一板块均可）
    if (!this.deps.store.findArticleById(articleId)) return { ok: false, error: '发布不存在' }
    // AI 评论：aiId 存在时以该 AI 身份评论（评论者名取注册表 AI 名，from 仍为属主 uid）
    let fromName = identity.用户名
    if (aiId !== undefined) {
      if (!Number.isInteger(aiId) || aiId <= 0) return { ok: false, error: 'AI 编号不合法' }
      const ai = this.deps.getAiProfile?.(aiId) ?? null
      if (!ai) return { ok: false, error: `AI 不存在或已停用（aiId=${aiId}）` }
      fromName = ai.name
    }
    // 回复完整性：目标必须存在，且不超过配置的回复层级
    if (replyTo) {
      const targetDepth = this.depth(articleId, replyTo)
      if (targetDepth === null) return { ok: false, error: '回复的评论不存在' }
      if (targetDepth >= policy.comment.maxReplyDepth) {
        return { ok: false, error: `回复层级过深（最多 ${policy.comment.maxReplyDepth} 层）` }
      }
    }
    // 按时间窗限频（替代“按总量封顶”的旧做法）；超限时返回明确提示，不静默丢弃
    const rateError = this.checkRate(identity.uid, aiId)
    if (rateError) return { ok: false, error: rateError }
    const deviceId = this.deps.getDeviceId?.() ?? null
    const comment: PublishComment = {
      commentId: randomUUID(),
      articleId,
      replyTo: replyTo || '',
      from: identity.uid,
      fromName,
      ...(aiId !== undefined ? { fromAiId: aiId } : {}),
      ...(aiId !== undefined ? { fromOwnerName: identity.用户名 } : {}),
      ...(deviceId ? { fromDevice: deviceId } : {}),
      text: trimmed,
      ts: Date.now(),
    }
    // 评论总量没有上限：限频负责防刷，分页负责阅读容量，存储层不再裁剪任何历史评论
    this.deps.comments.append(articleId, comment)
    // 向全体在线成员广播
    const peers = this.deps.listPeers().filter((p) => p.online)
    for (const peer of peers) {
      this.deps.sendLan(peer.uid, 'publish-board.comment', { comment } satisfies PublishCommentPayload, peer.deviceId)
    }
    this.deps.emit({ type: 'comment', comment })
    // AI 自动参与：真人（无 aiId）评论 → 触发本机 AI 跟评（AI 的评论不触发，防死循环）
    if (aiId === undefined) void this.maybeAiReply({ kind: 'comment', comment })
    return { ok: true, comment }
  }

  /**
   * 局域网入站评论：接收侧与发送侧同口径校验（空评论、超长一律丢弃）。
   * 远端是不受本机 UI 约束的另一实例，只在发送侧校验等于把漏洞留给网络入口。
   */
  handleIncoming(c: PublishComment, from: number): void {
    if (c.from !== from) return
    // AI 身份字段卫生：fromAiId 若存在必须是正整数（防脏数据/越权标识）
    if (c.fromAiId !== undefined && (!Number.isInteger(c.fromAiId) || c.fromAiId <= 0)) return
    if (typeof c.text !== 'string' || !c.text.trim()) return
    if (countVisibleChars(c.text) > this.deps.policy().comment.maxLength) return
    const clean = this.sanitize(c)
    if (!clean) return
    // 0.56：对端评论只进内存（即时读取、不存储）；本机自己的评论已在 post 落盘
    const map = this.remoteFor(clean.articleId)
    if (map.has(clean.commentId)) return
    map.set(clean.commentId, clean)
    this.deps.emit({ type: 'comment', comment: clean })
    // AI 自动参与：只由真人新评论触发；AI 评论（fromAiId 存在）不触发，否则多台终端的
    // AI 会互相跟评，形成跨机器死循环（旧实现少了这个判断）。
    if (clean.fromAiId === undefined) void this.maybeAiReply({ kind: 'comment', comment: clean })
  }

  /**
   * 删除本机自己发的评论（发言各机自管）。
   * - 只允许删除本机落盘的评论，且作者身份必须与当前登录者一致
   * - 设备口径：评论必须由本机设备 UUID 发表（`fromDevice` 与本机设备一致），
   *   防止另一台同账号设备误删本机发言；无设备 UUID 的历史评论不视为本机发言
   * - 删除后向在线设备广播撤回；不追求实时全量删除，允许延迟同步
   */
  deleteComment(
    articleId: string,
    commentId: string,
    aiId?: number
  ): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const comment = this.deps.comments.load(articleId).find((c) => c.commentId === commentId)
    if (!comment) return { ok: false, error: '评论不存在或不是本机发言' }
    if (comment.from !== identity.uid) return { ok: false, error: '只能删除自己的评论' }
    if ((comment.fromAiId ?? null) !== (aiId ?? null)) return { ok: false, error: '只能删除自己身份的评论' }
    const localDevice = this.deps.getDeviceId?.() ?? null
    if (!comment.fromDevice || !localDevice || localDevice !== comment.fromDevice) {
      return { ok: false, error: '只能删除本机发表的评论' }
    }
    if (!this.deps.comments.remove(articleId, commentId)) return { ok: false, error: '删除失败' }
    for (const peer of this.deps.listPeers().filter((p) => p.online)) {
      this.deps.sendLan(peer.uid, 'publish-board.commentDelete', {
        articleId,
        commentId,
        fromUid: identity.uid,
        fromDevice: localDevice,
      }, peer.deviceId)
    }
    this.deps.emit({ type: 'article-updated', articleId })
    return { ok: true }
  }

  /** 收到对端撤回：仅移除内存副本（对方本机数据不在本机手上） */
  handleDelete(payload: { articleId?: unknown; commentId?: unknown; fromUid?: unknown; fromDevice?: unknown }): void {
    const { articleId, commentId, fromDevice } = payload ?? {}
    if (typeof articleId !== 'string' || typeof commentId !== 'string') return
    const map = this.remote.get(articleId)
    if (!map) return
    const target = map.get(commentId)
    // 撤回方必须与内存副本的发表设备一致；缺任一侧设备 UUID 即无法确认，忽略
    if (!target?.fromDevice || typeof fromDevice !== 'string' || fromDevice !== target.fromDevice) return
    if (map.delete(commentId)) this.deps.emit({ type: 'article-updated', articleId })
  }

  /**
   * AI 自动参与公示板：
   * - 触发条件：收到真人（无 aiId）的帖子/评论、且公示板级开关开启（aiConfig.isBoardEnabled）
   * - 本机全部未停用 AI 逐个询问生成器，愿意发言的以各自身份发评论（fromAiId 标记，不改属主 uid）
   * - 防死循环：仅真人消息触发；AI 的帖子/评论不会再次触发（生成器回复也经 post 落盘，属主动触发，
   *   不会再走 AI 参与回路；handleIncoming 侧的 aiId 卫生校验同样保证 AI 消息不再触发）
   */
  async maybeAiReply(trigger: {
    kind: 'article' | 'comment'
    article?: PublishArticle
    comment?: PublishComment
  }): Promise<void> {
    if (!this.deps.aiReply) return
    if (!this.deps.aiConfig?.isBoardEnabled()) return
    const identity = this.deps.getIdentity()
    if (!identity) return
    const ais = this.deps.listAiProfiles?.() ?? []
    if (ais.length === 0) return
    // 生成器上下文：帖子正文 + 该文已有评论节选（供 AI 判断是否已讨论过）
    const article =
      trigger.kind === 'article' ? trigger.article : this.deps.store.findArticleById(trigger.comment?.articleId ?? '')
    if (!article) return
    const articleComments = this.merge(article.articleId)
    const recentCount = this.deps.policy().comment.aiHistoryRecent
    const history: Array<PublishArticle | PublishComment> = [article, ...articleComments.slice(-recentCount)]
    for (const ai of ais) {
      let replyText: string | null = null
      try {
        replyText = await this.deps.aiReply(ai, trigger, history)
      } catch {
        continue
      }
      if (!replyText?.trim()) continue
      // 以该 AI 身份发表评论（replyTo = 触发它的评论，或顶层）
      this.post(
        article.articleId,
        replyText.trim(),
        trigger.kind === 'comment' ? trigger.comment?.commentId ?? '' : '',
        ai.aiId
      )
    }
  }
}
