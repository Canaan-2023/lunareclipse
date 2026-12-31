/**
 * 为什么存在：内部发布板（板块 + 条目 + 评论，LAN 广播）需要统一面板入口，
 * 事件驱动状态集中于主组件，视图拆给三个子组件（批次 E-5b 拆分产物）。
 * 作用：渲染发布板面板——视图状态机（板块/发布/详情）、onPublishBoardEvent 事件
 * 订阅、发布/编辑/删除条目与评论发布。
 */
import { useEffect, useState, useCallback, useRef } from 'react'
import { useAppStore } from '../../stores/appStore'
import { useT } from '../../i18n/useT'
import { useTransientTimer } from '../../hooks/useTransientTimer'
import type { PublishBoardPolicy } from '@shared/publish-board/policy'
import { countVisibleChars } from '@shared/utils/text-length'
import type { PublishBoardItem, PublishListItem, PublishArticleItem, PublishCommentItem, View } from './types'
import { BoardView } from './BoardView'
import { ArticleView } from './ArticleView'
import { PublishView } from './PublishView'
import { MySpeechView } from './MySpeechView'

/**
 * 内部发布板面板（右侧抽屉）：板块 + 发布条目 + 评论。
 * - 任何账号（主/分）均可发布条目/评论，经 L3 PublishBoardService → L0 LAN 直连广播
 * - 实时事件：onPublishBoardEvent（收到文章/评论/板块变更）驱动列表与评论追加
 * - 视图：板块栏（全部/按板块）→ 发布列表 → 详情+评论区；发布页覆盖
 * - 批次 E-5b 拆分：板块/文章/发布三视图已抽为受控子组件（状态仍全部驻留本组件，不下放）
 */
export function PublishBoardPanel({ embedded, externalQuery }: { embedded?: boolean; externalQuery?: string } = {}) {
  const open = useAppStore((s) => (embedded || s.activeDrawer === 'publishBoard') && !s.vizPanelOpen && !s.settingsOpen)
  const closeDrawer = useAppStore((s) => s.closeDrawer)
  const t = useT()

  const [ready, setReady] = useState<boolean | null>(null)
  const [view, setView] = useState<View>('board')
  const [activeBoard, setActiveBoard] = useState<string | null>(null)
  const [activeArticle, setActiveArticle] = useState<PublishArticleItem | null>(null)
  const [boards, setBoards] = useState<PublishBoardItem[]>([])
  const [articles, setArticles] = useState<PublishListItem[]>([])
  // 当前板块文章总数（>articles.length 说明被分页截断，提示用搜索定位）
  const [total, setTotal] = useState(0)
  // 文章列表窗口大小：null = 用主系统策略的 listPageSize；点“加载更多”逐轮翻倍。
  // 早先列表一次性拉 300 条，靠“用搜索定位”兜底；现在默认一页，看得到、点得动。
  const [articleLimit, setArticleLimit] = useState<number | null>(null)
  const [comments, setComments] = useState<PublishCommentItem[]>([])
  // 评论总数与“是否还有更早评论”：列表只分页展示最新一页，旧内容靠按钮加载，不再静默隐藏
  const [commentsTotal, setCommentsTotal] = useState(0)
  const [commentsHasMore, setCommentsHasMore] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  // 已加载评论 id 集合：事件推送与本地提交都会追加同一条，靠它保证总数只加一次
  const commentIds = useRef<Set<string>>(new Set())
  // 生效评论策略（主系统下发/主系统配置）：字数计数与后端校验同口径，渲染层不写死数字
  const [commentPolicy, setCommentPolicy] = useState<PublishBoardPolicy['comment'] | null>(null)
  // 操作错误反馈（发布/删除/评论失败时展示，可自动消失）
  const [error, setError] = useState<string | null>(null)
  // 自动消失提示的计时器句柄（卸载清理 + 重复调度先取消，不再裸 setTimeout）
  const { schedule: scheduleErrorClear } = useTransientTimer()
  // 发布表单
  const [showCreateBoard, setShowCreateBoard] = useState(false)
  const [boardName, setBoardName] = useState('')
  const [boardDesc, setBoardDesc] = useState('')
  const [pubTitle, setPubTitle] = useState('')
  const [pubSummary, setPubSummary] = useState('')
  const [pubBody, setPubBody] = useState('')
  // 编辑态：非 null 时发布表单复用为编辑表单，提交走 updateArticle
  const [editingId, setEditingId] = useState<string | null>(null)
  const [commentDraft, setCommentDraft] = useState('')
  /** 回复目标：点某条评论的“回复”后置入，发表时作为 replyTo；null=顶层评论 */
  const [replyTarget, setReplyTarget] = useState<PublishCommentItem | null>(null)
  // 异步防重：发布/创建板块/评论/单条操作（置顶/删除）
  const [publishing, setPublishing] = useState(false)
  const [creatingBoard, setCreatingBoard] = useState(false)
  const [commenting, setCommenting] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  // 超长正文折叠
  const [bodyExpanded, setBodyExpanded] = useState(false)
  // 关键词搜索（本地过滤已加载列表；避免全量注入/全量渲染）
  const [query, setQuery] = useState('')
  // 后端全量搜索（搜索全部历史发布，含分页截断部分；与本地过滤互补，避免漏掉未加载的更早内容）
  const [fullSearch, setFullSearch] = useState<{ keyword: string; items: PublishListItem[] } | null>(null)
  const [fullSearching, setFullSearching] = useState(false)
  // 手动向局域网成员请求同步（requestSync 广播 sync-want，成员回发缺失/较新发布）
  const [syncing, setSyncing] = useState(false)

  // 外部搜索框（SocialBrowserPanel 地址栏）作为查询源之一：
  // 地址栏输入关键词时同步到面板内查询，让地址栏真正过滤发布板列表，
  // 否则该输入框只更新面包屑文本、对列表毫无作用（社交面板搜索框无效按钮问题的根因）
  useEffect(() => {
    if (externalQuery !== undefined) setQuery(externalQuery)
  }, [externalQuery])

  const reportError = useCallback((msg: string) => {
    setError(msg)
    scheduleErrorClear(() => setError((cur) => (cur === msg ? null : cur)), 4000)
  }, [])

  const loadBoards = useCallback(async () => {
    const r = await window.lunareclipse.publishBoardListBoards()
    if (r.ok && r.list) {
      setBoards(r.list)
      setReady(true)
    } else {
      setReady(false)
    }
  }, [])

  const loadArticles = useCallback(async (boardId?: string, limit: number | null = articleLimit) => {
    const r = await window.lunareclipse.publishBoardListArticles(boardId, limit ?? undefined)
    if (r.ok && r.list) {
      setArticles(r.list)
      if (typeof r.total === 'number') setTotal(r.total)
      // 列表刷新后若当前详情被删除，退回列表
      setActiveArticle((cur) => {
        if (cur && !r.list!.some((a) => a.articleId === cur.articleId)) {
          setView('board')
          return null
        }
        return cur
      })
    } else {
      // 列表加载失败不能静默吞掉：否则用户会误以为"该板块无发布"
      reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
    }
  }, [articleLimit, reportError, t])

  /** 加载更多文章：窗口翻倍重新拉（列表本地分页，无需后端游标；封顶由策略 pageSizeCap 决定） */
  const loadMoreArticles = useCallback(() => {
    const next = Math.max(articles.length * 2, 20)
    setArticleLimit(next)
    void loadArticles(activeBoard ?? undefined, next)
  }, [articles.length, activeBoard, loadArticles])

  /** 读取当前生效评论策略（主系统下发；分系统缓存）。失败不清空：继续用上一次已知策略 */
  const loadCommentPolicy = useCallback(async () => {
    const r = await window.lunareclipse.publishBoardGetPolicy()
    if (r.ok && r.policy) setCommentPolicy(r.policy.comment)
  }, [])

  /** 追加一条评论（事件与本地提交共用）：按 commentId 去重；0.56 列表最新在前，故插到头部 */
  const appendComment = useCallback((c: PublishCommentItem) => {
    if (commentIds.current.has(c.commentId)) return
    commentIds.current.add(c.commentId)
    setComments((cur) => [c, ...cur])
    setCommentsTotal((n) => n + 1)
  }, [])

  const loadComments = useCallback(async (articleId: string) => {
    const r = await window.lunareclipse.publishBoardListComments(articleId)
    if (r.ok && r.list) {
      commentIds.current = new Set(r.list.map((c) => c.commentId))
      setComments(r.list)
      setCommentsTotal(typeof r.total === 'number' ? r.total : r.list.length)
      setCommentsHasMore(Boolean(r.hasMore))
    } else {
      // 评论加载失败不能静默吞掉：否则"暂无评论"会误导用户
      reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
    }
  }, [reportError, t])

  /** 加载更早评论：以当前最早一条（列表末位）为游标，向后取更早一页并追加到末尾 */
  const loadEarlierComments = useCallback(async () => {
    if (loadingEarlier || !activeArticle || comments.length === 0) return
    setLoadingEarlier(true)
    try {
      const r = await window.lunareclipse.publishBoardListComments(
        activeArticle.articleId,
        undefined,
        comments[comments.length - 1]?.commentId
      )
      if (r.ok && r.list) {
        for (const c of r.list) commentIds.current.add(c.commentId)
        setComments((cur) => {
          const seen = new Set(cur.map((c) => c.commentId))
          return [...cur, ...r.list!.filter((c) => !seen.has(c.commentId))]
        })
        if (typeof r.total === 'number') setCommentsTotal(r.total)
        setCommentsHasMore(Boolean(r.hasMore))
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setLoadingEarlier(false)
    }
  }, [loadingEarlier, activeArticle, comments, reportError, t])

  const refresh = useCallback(() => {
    void loadBoards()
    void loadArticles(activeBoard ?? undefined)
    void loadCommentPolicy()
    if (activeArticle) void loadComments(activeArticle.articleId)
  }, [loadBoards, loadArticles, loadCommentPolicy, loadComments, activeBoard, activeArticle])

  /**
   * 后端全量搜索：调用 publish-board:searchArticles 搜全部历史（含未加载的截断部分）。
   * 空关键词无意义（后端对空串返回空列表），直接退出全量模式回到普通列表。
   */
  const runFullSearch = useCallback(async (keyword: string) => {
    const kw = keyword.trim()
    if (fullSearching || !kw) {
      if (!kw) setFullSearch(null)
      return
    }
    setFullSearching(true)
    try {
      // 条数交给主系统策略（searchPageSize/pageSizeCap），前端不再写死 100
      const r = await window.lunareclipse.publishBoardSearchArticles(kw, activeBoard ?? undefined)
      if (r.ok) setFullSearch({ keyword: kw, items: r.list ?? [] })
      else reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
    } finally {
      setFullSearching(false)
    }
  }, [activeBoard, fullSearching, reportError, t])

  /** 手动请求局域网同步（防重 + 成功后本地刷新一轮；成员回发的更新由事件订阅继续承接） */
  const manualSync = useCallback(async () => {
    if (syncing) return
    setSyncing(true)
    try {
      const r = await window.lunareclipse.publishBoardRequestSync()
      if (!r.ok) reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      else void refresh()
    } finally {
      setSyncing(false)
    }
  }, [syncing, refresh, reportError, t])

  useEffect(() => {
    if (!open) return
    void loadBoards()
    void loadArticles()
    // 策略随主系统更新：每次打开面板取一次，不用重启客户端
    void loadCommentPolicy()
  }, [open, loadBoards, loadArticles, loadCommentPolicy])

  useEffect(() => {
    if (!open) return
    const unsubscribe = window.lunareclipse.onPublishBoardEvent((ev) => {
      if (ev.type === 'article' && ev.article) {
        // 新文章：若属于当前板块或看全部，刷新列表；若正在查看该文章则同步正文
        const a = ev.article
        if (!activeBoard || a.boardId === activeBoard || activeArticle?.articleId === a.articleId) {
          void loadArticles(activeBoard ?? undefined)
        }
        if (activeArticle?.articleId === a.articleId) {
          setActiveArticle(a)
        }
      }
      if (ev.type === 'comment' && ev.comment) {
        // 新评论：正在查看该文章时追加评论（appendComment 去重并同步总数）
        if (activeArticle?.articleId === ev.comment.articleId) appendComment(ev.comment)
        void loadArticles(activeBoard ?? undefined)
      }
      if (ev.type === 'article-updated' || ev.type === 'board-updated' || ev.type === 'board-deleted') {
        void loadBoards()
        void loadArticles(activeBoard ?? undefined)
        if (ev.type === 'board-deleted' && ev.boardId === activeBoard) {
          setActiveBoard(null)
          setView('board')
        }
      }
    })
    return () => { unsubscribe?.() }
  }, [open, activeBoard, activeArticle, loadBoards, loadArticles, appendComment])

  const openBoard = (boardId: string | null) => {
    setActiveBoard(boardId)
    setView('board')
    // 切换板块后：分页窗口与上一板块的全量搜索结果都失效，回到默认一页
    setArticleLimit(null)
    setFullSearch(null)
    void loadArticles(boardId ?? undefined, null)
  }

  const openArticle = async (item: { boardId: string; articleId: string }) => {
    const r = await window.lunareclipse.publishBoardGetArticle(item.boardId, item.articleId)
    if (r.ok && r.article) {
      setActiveArticle(r.article)
      setBodyExpanded(false)
      setView('article')
      // 切换文章：清空上一篇文章的评论与游标，避免把旧评论算进新文章
      setComments([])
      setCommentsTotal(0)
      setCommentsHasMore(false)
      setReplyTarget(null)
      commentIds.current = new Set()
      void loadComments(item.articleId)
    } else {
      // 打开详情失败必须提示：否则用户点击列表行无任何反应，也不知道详情为何没加载
      reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
    }
  }

  const createBoard = async () => {
    const name = boardName.trim()
    if (creatingBoard || !name) return
    setCreatingBoard(true)
    try {
      const r = await window.lunareclipse.publishBoardCreateBoard(name, boardDesc.trim() || undefined)
      if (r.ok) {
        setShowCreateBoard(false)
        setBoardName('')
        setBoardDesc('')
        void loadBoards()
        if (r.board) openBoard(r.board.boardId)
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setCreatingBoard(false)
    }
  }

  const deleteBoard = async (boardId: string) => {
    if (busyId || !window.confirm(t('publishBoard.confirmDeleteBoard'))) return
    setBusyId(boardId)
    try {
      const r = await window.lunareclipse.publishBoardDeleteBoard(boardId)
      if (r.ok) {
        if (activeBoard === boardId) {
          setActiveBoard(null)
          setView('board')
        }
        void loadBoards()
        void loadArticles()
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setBusyId(null)
    }
  }

  const publish = async () => {
    if (publishing || !activeBoard || !pubTitle.trim()) return
    setPublishing(true)
    try {
      // 编辑态：走 updateArticle（仅作者本人可改）
      if (editingId) {
        const r = await window.lunareclipse.publishBoardUpdateArticle(activeBoard, editingId, {
          title: pubTitle,
          summary: pubSummary,
          body: pubBody,
        })
        if (r.ok && r.article) {
          setPubTitle('')
          setPubSummary('')
          setPubBody('')
          setEditingId(null)
          setActiveArticle(r.article)
          setBodyExpanded(false)
          setView('article')
          void loadArticles(activeBoard)
        } else {
          reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
        }
        return
      }
      const r = await window.lunareclipse.publishBoardPublish(activeBoard, pubTitle, pubSummary, pubBody)
      if (r.ok && r.article) {
        setPubTitle('')
        setPubSummary('')
        setPubBody('')
        // 发布成功：进入详情并刷新列表
        const item = r.article
        setActiveArticle(item)
        setBodyExpanded(false)
        setView('article')
        void loadComments(item.articleId)
        void loadArticles(activeBoard)
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setPublishing(false)
    }
  }

  /** 进入发布表单（新建态：清空编辑标记与字段） */
  const openPublishForm = () => {
    setEditingId(null)
    setPubTitle('')
    setPubSummary('')
    setPubBody('')
    setView('publish')
  }

  /** 进入编辑表单：复用发布表单，填充原文，提交走 update */
  const openEditForm = (article: PublishArticleItem) => {
    setEditingId(article.articleId)
    setPubTitle(article.title)
    setPubSummary(article.summary)
    setPubBody(article.body)
    setView('publish')
  }

  const togglePin = async (article: PublishArticleItem) => {
    if (busyId) return
    setBusyId(article.articleId)
    try {
      const r = await window.lunareclipse.publishBoardTogglePin(article.boardId, article.articleId)
      if (!r.ok) reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      await loadArticles(activeBoard ?? undefined)
    } finally {
      setBusyId(null)
    }
  }

  const deleteArticle = async (article: PublishArticleItem) => {
    const { boardId, articleId } = article
    if (busyId || !window.confirm(t('publishBoard.confirmDeleteArticle'))) return
    setBusyId(articleId)
    try {
      const r = await window.lunareclipse.publishBoardDeleteArticle(boardId, articleId)
      if (r.ok) {
        setActiveArticle(null)
        setView('board')
        void loadArticles(activeBoard ?? undefined)
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setBusyId(null)
    }
  }

  const postComment = async () => {
    const text = commentDraft.trim()
    if (commenting || !activeArticle || !text) return
    // 前端与后端同口径：字数上限来自主系统策略；后端仍是最终权威
    if (commentPolicy && countVisibleChars(text) > commentPolicy.maxLength) {
      reportError(t('publishBoard.commentOverLimit', {
        over: countVisibleChars(text) - commentPolicy.maxLength,
        max: commentPolicy.maxLength,
      }))
      return
    }
    setCommenting(true)
    try {
      const r = await window.lunareclipse.publishBoardPostComment(activeArticle.articleId, text, replyTarget?.commentId)
      if (r.ok && r.comment) {
        setCommentDraft('')
        setReplyTarget(null)
        // 事件推送也会到达，appendComment 内部去重，不会重复计数
        appendComment(r.comment)
        void loadArticles(activeBoard ?? undefined)
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setCommenting(false)
    }
  }

  /** 删除本人发言（0.56：各机自管，删除后向在线对端广播撤回） */
  const deleteComment = async (c: PublishCommentItem) => {
    if (busyId || !activeArticle) return
    if (!window.confirm(t('publishBoard.deleteComment'))) return
    setBusyId(c.commentId)
    try {
      const r = await window.lunareclipse.publishBoardDeleteComment(
        activeArticle.articleId,
        c.commentId,
        c.fromAiId
      )
      if (r.ok) {
        commentIds.current.delete(c.commentId)
        setComments((cur) => cur.filter((x) => x.commentId !== c.commentId))
        setCommentsTotal((n) => Math.max(0, n - 1))
        if (replyTarget?.commentId === c.commentId) setReplyTarget(null)
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setBusyId(null)
    }
  }

  const myUid = useAppStore((s) => s.currentUser?.UID ?? 0)

  if (!open) return null

  const showClose = !embedded
  const board = activeBoard !== null ? boards.find((b) => b.boardId === activeBoard) : undefined

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg-surface">
      {error && (
        <div className="border-b border-danger/30 bg-danger-soft/60 px-3 py-1.5 text-[11px] text-danger">
          {error}
        </div>
      )}
      {view === 'board' && (
        <BoardView
          ready={ready}
          boards={boards}
          activeBoard={activeBoard}
          articles={articles}
          total={total}
          query={query}
          onQueryChange={setQuery}
          fullSearch={fullSearch}
          fullSearching={fullSearching}
          onRunFullSearch={runFullSearch}
          onClearFullSearch={() => setFullSearch(null)}
          syncing={syncing}
          onSync={manualSync}
          showCreateBoard={showCreateBoard}
          onOpenCreateBoard={() => setShowCreateBoard(true)}
          onCloseCreateBoard={() => setShowCreateBoard(false)}
          boardName={boardName}
          boardDesc={boardDesc}
          onBoardNameChange={setBoardName}
          onBoardDescChange={setBoardDesc}
          creatingBoard={creatingBoard}
          onCreateBoard={() => void createBoard()}
          onOpenBoard={openBoard}
          onLoadMore={loadMoreArticles}
          onDeleteBoard={(boardId) => void deleteBoard(boardId)}
          onOpenArticle={(item) => void openArticle(item)}
          onOpenMine={() => setView('mine')}
          onOpenPublish={openPublishForm}
          onRefresh={refresh}
          showClose={showClose}
          onClose={closeDrawer}
          t={t}
        />
      )}
      {view === 'article' && activeArticle && (
        <ArticleView
          article={activeArticle}
          myUid={myUid}
          comments={comments}
          commentTotal={commentsTotal}
          commentPolicy={commentPolicy}
          hasEarlierComments={commentsHasMore}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={() => void loadEarlierComments()}
          bodyExpanded={bodyExpanded}
          onToggleBody={() => setBodyExpanded((v) => !v)}
          commentDraft={commentDraft}
          onCommentDraftChange={setCommentDraft}
          commenting={commenting}
          busyId={busyId}
          onBack={() => setView('board')}
          onTogglePin={(a) => void togglePin(a)}
          onEdit={openEditForm}
          onDelete={(a) => void deleteArticle(a)}
          onPostComment={() => void postComment()}
          onDeleteComment={(c) => void deleteComment(c)}
          replyTarget={replyTarget}
          onSetReplyTarget={setReplyTarget}
          onRefresh={refresh}
          showClose={showClose}
          onClose={closeDrawer}
          t={t}
        />
      )}
      {view === 'mine' && (
        <MySpeechView
          onBack={() => setView('board')}
          onOpenArticle={(ref) => void openArticle(ref)}
          onChanged={() => void loadArticles(activeBoard ?? undefined)}
          reportError={reportError}
          showClose={showClose}
          onClose={closeDrawer}
          t={t}
        />
      )}
      {view === 'publish' && activeBoard && (
        <PublishView
          editingId={editingId}
          boardName={board?.name ?? ''}
          pubTitle={pubTitle}
          onPubTitleChange={setPubTitle}
          pubSummary={pubSummary}
          onPubSummaryChange={setPubSummary}
          pubBody={pubBody}
          onPubBodyChange={setPubBody}
          publishing={publishing}
          onCancel={() => { setEditingId(null); setView('board') }}
          onPublish={() => void publish()}
          onRefresh={refresh}
          showClose={showClose}
          onClose={closeDrawer}
          t={t}
        />
      )}
    </div>
  )
}