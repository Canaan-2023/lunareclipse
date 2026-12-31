/**
 * 为什么存在：文章正文 + 评论区是浏览后进入的详情层（批次 E-5b 拆出），
 * 独立视图便于聚焦阅读与评论交互。
 * 作用：渲染文章详情视图——正文（可折叠展开）、评论列表与评论发布框、
 * 置顶/编辑/删除与 AI 发帖标识。
 */
import { useEffect, useRef } from 'react'
import { Newspaper, Pin, PinOff, Pencil, Trash2, Send, RefreshCw, Bot, X } from 'lucide-react'
import type { PublishBoardPolicy } from '@shared/publish-board/policy'
import { countVisibleChars } from '@shared/utils/text-length'
import type { TFunc } from '../../i18n/useT'
import type { PublishArticleItem, PublishCommentItem } from './types'
import { formatTime, splitLinks } from './utils'
import { PanelHeader } from './PanelHeader'

/** 焦点可见样式（a11y）：与 ChatRooms/Friends 面板一致的键盘聚焦提示，操作按钮均需，不可删 */
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40'

interface ArticleViewProps {
  article: PublishArticleItem
  myUid: number
  comments: PublishCommentItem[]
  /** 评论总数（不受分页影响）；标题计数用总数，避免“只加载一页”时谎报条数 */
  commentTotal: number
  /** 生效评论策略（主系统下发）；null=尚未取得，禁止发言并提示，不拿本地常量兜底 */
  commentPolicy: PublishBoardPolicy['comment'] | null
  /** 是否还有更早评论可加载（分页替代旧的 200 条静默截断） */
  hasEarlierComments: boolean
  loadingEarlier: boolean
  onLoadEarlier: () => void
  bodyExpanded: boolean
  onToggleBody: () => void
  commentDraft: string
  onCommentDraftChange: (v: string) => void
  commenting: boolean
  busyId: string | null
  onBack: () => void
  onTogglePin: (article: PublishArticleItem) => void
  onEdit: (article: PublishArticleItem) => void
  onDelete: (article: PublishArticleItem) => void
  onPostComment: () => void
  /** 删除本人发言（0.56 各机自管：只允许删自己发的评论；对端延迟同步撤回） */
  onDeleteComment: (c: PublishCommentItem) => void
  /** 当前回复目标（null=顶层评论）；后端按 replyTo 计算层级，UI 只负责选人 */
  replyTarget: PublishCommentItem | null
  onSetReplyTarget: (c: PublishCommentItem | null) => void
  onRefresh: () => void
  showClose: boolean
  onClose: () => void
  t: TFunc
}

/** 发布板面板 · 文章详情视图（正文 + 评论区；受控组件，状态不下放） */
export function ArticleView({
  article,
  myUid,
  comments,
  commentTotal,
  commentPolicy,
  hasEarlierComments,
  loadingEarlier,
  onLoadEarlier,
  bodyExpanded,
  onToggleBody,
  commentDraft,
  onCommentDraftChange,
  commenting,
  busyId,
  onBack,
  onTogglePin,
  onEdit,
  onDelete,
  onPostComment,
  onDeleteComment,
  replyTarget,
  onSetReplyTarget,
  onRefresh,
  showClose,
  onClose,
  t,
}: ArticleViewProps) {
  const isMine = article.authorUid === myUid
  // 字数按可见字符计数（emoji 算 1 个），与后端拒绝阈值同口径
  const visibleChars = countVisibleChars(commentDraft)
  const maxLength = commentPolicy?.maxLength ?? 0
  const overLimit = Boolean(commentPolicy) && visibleChars > maxLength
  const canSend = Boolean(commentPolicy) && !commenting && Boolean(commentDraft.trim()) && !overLimit
  const inputRef = useRef<HTMLTextAreaElement>(null)

  /**
   * 同 uid 多设备消歧：仅当同一 uid 在本文（真人作者 + 真人评论）出现多台设备时，
   * 在名字后追加设备短码；缺设备字段的条目不追加；界面不展示 uid。
   * AI 身份已由「用户名 + AIID + AI名」唯一标识，不参与设备消歧。
   */
  const deviceCountByUid = new Map<number, Set<string>>()
  const noteDevice = (uid: number, device?: string) => {
    if (!device) return
    const set = deviceCountByUid.get(uid) ?? new Set<string>()
    set.add(device)
    deviceCountByUid.set(uid, set)
  }
  if (article.authorAiId === undefined) noteDevice(article.authorUid, article.authorDevice)
  for (const c of comments) {
    if (c.fromAiId === undefined) noteDevice(c.from, c.fromDevice)
  }
  const deviceTag = (uid: number, device?: string): string =>
    device && (deviceCountByUid.get(uid)?.size ?? 0) > 1 ? device.slice(0, 8) : ''
  const authorDeviceTag = article.authorAiId === undefined ? deviceTag(article.authorUid, article.authorDevice) : ''

  // 评论框随内容自动增高（最高约 6 行），避免长评论只能在一行里横向滚动
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`
  }, [commentDraft])

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg-surface">
      <PanelHeader
        title={t('publishBoard.article')}
        icon={<Newspaper size={13} className="text-accent" />}
        onBack={onBack}
        onRefresh={onRefresh}
        showClose={showClose}
        onClose={onClose}
        t={t}
        extra={
          <>
            {isMine && (
              <button
                onClick={() => void onTogglePin(article)}
                disabled={busyId === article.articleId}
                className={`flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted hover:bg-bg-muted hover:text-accent disabled:opacity-40 ${FOCUS}`}
                title={article.pinned ? t('publishBoard.unpin') : t('publishBoard.pin')}
                aria-label={article.pinned ? t('publishBoard.unpin') : t('publishBoard.pin')}
              >
                {article.pinned ? <PinOff size={11} /> : <Pin size={11} />}
              </button>
            )}
            {isMine && (
              <button
                onClick={() => onEdit(article)}
                className={`flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted hover:bg-bg-muted hover:text-accent ${FOCUS}`}
                title={t('publishBoard.edit')}
                aria-label={t('publishBoard.edit')}
              >
                <Pencil size={11} />
              </button>
            )}
            {isMine && (
              <button
                onClick={() => void onDelete(article)}
                disabled={busyId === article.articleId}
                className={`flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted hover:bg-bg-muted hover:text-danger disabled:opacity-40 ${FOCUS}`}
                title={t('publishBoard.deleteArticle')}
                aria-label={t('publishBoard.deleteArticle')}
              >
                <Trash2 size={11} />
              </button>
            )}
          </>
        }
      />

      <div className="flex-1 overflow-y-auto p-3">
        <div className="mb-1 flex items-center gap-1.5">
          {article.pinned && <Pin size={11} className="text-accent" />}
          <h3 className="text-[13px] font-medium leading-snug text-fg-primary">{article.title}</h3>
        </div>
        <div className="mb-2 flex items-center gap-1 text-[9px] text-fg-muted">
          {article.authorAiId !== undefined ? (
            <span className="flex items-center gap-0.5 rounded bg-accent/15 px-1 py-0.5 text-accent" title={t('publishBoard.aiAuthor')} aria-label={t('publishBoard.aiAuthor')}>
              <Bot size={8} />
              {article.authorOwnerName ? `${article.authorOwnerName} · ` : ''}AI{article.authorAiId} {article.authorName}
            </span>
          ) : (
            <span>{article.authorName}</span>
          )}
          {authorDeviceTag && (
            <span className="font-mono text-[8px] text-fg-muted">{authorDeviceTag}</span>
          )}
          <span>· {formatTime(article.createdAt)}</span>
        </div>
        {article.summary && (
          <div className="mb-2 rounded-card border border-border-subtle bg-bg-muted/50 px-2.5 py-1.5 text-caption text-fg-secondary">
            {splitLinks(article.summary)}
          </div>
        )}
        {/* 超长正文默认折叠，避免滚动过长 */}
        <div className="whitespace-pre-wrap break-words text-caption leading-relaxed text-fg-primary">
          {splitLinks(
            !bodyExpanded && article.body.length > 1200
              ? `${article.body.slice(0, 1200)}…`
              : article.body,
          )}
        </div>
        {article.body.length > 1200 && (
          <button
            onClick={onToggleBody}
            className={`mt-2 text-[10px] text-accent hover:underline ${FOCUS}`}
          >
            {bodyExpanded ? t('publishBoard.showLess') : t('publishBoard.showMore')}
          </button>
        )}

        {/* 评论区 */}
        <div className="mt-4 border-t border-border-subtle pt-2">
          <div className="mb-2 text-[10px] font-medium text-fg-secondary">
            {t('publishBoard.comments', { count: commentTotal })}
          </div>
          {hasEarlierComments && (
            <button
              onClick={onLoadEarlier}
              disabled={loadingEarlier}
              className={`mb-2 flex w-full items-center justify-center gap-1 rounded-btn border border-border-subtle bg-bg-base py-1.5 text-[10px] text-fg-secondary hover:border-accent hover:text-accent disabled:opacity-50 ${FOCUS}`}
            >
              {loadingEarlier && <RefreshCw size={10} className="animate-spin" />}
              {loadingEarlier ? t('publishBoard.loadingEarlier') : t('publishBoard.loadEarlierComments')}
            </button>
          )}
          {comments.length === 0 ? (
            <div className="px-3 py-4 text-center text-caption text-fg-muted">{t('publishBoard.noComments')}</div>
          ) : (
            comments.map((c) => {
              // 楼中楼在平铺列表里用“回复 @名称”前缀表达；父评论不在当前页时就不显示前缀
              const parent = c.replyTo ? comments.find((x) => x.commentId === c.replyTo) : undefined
              const cDeviceTag = c.fromAiId === undefined ? deviceTag(c.from, c.fromDevice) : ''
              return (
                <div key={c.commentId} className="mb-1.5 rounded-card border border-border-subtle bg-bg-elevated px-2.5 py-1.5">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1">
                      {c.fromAiId !== undefined ? (
                        <span className="flex items-center gap-0.5 rounded bg-accent/15 px-1 py-0.5 text-[9px] font-medium text-accent" title={t('publishBoard.aiAuthor')} aria-label={t('publishBoard.aiAuthor')}>
                          <Bot size={8} />
                          {c.fromOwnerName ? `${c.fromOwnerName} · ` : ''}AI{c.fromAiId} {c.fromName}
                        </span>
                      ) : (
                        <span className="text-[9px] font-medium text-fg-secondary">{c.fromName}</span>
                      )}
                      {cDeviceTag && (
                        <span className="font-mono text-[8px] text-fg-muted">{cDeviceTag}</span>
                      )}
                    </span>
                    <span className="flex items-center gap-1.5">
                      {c.from === myUid && (
                        <button
                          type="button"
                          onClick={() => onDeleteComment(c)}
                          disabled={busyId === c.commentId}
                          className={`text-[9px] text-fg-muted transition-colors hover:text-danger disabled:opacity-50 ${FOCUS}`}
                          title={t('publishBoard.deleteComment')}
                        >
                          {t('publishBoard.delete')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          onSetReplyTarget(replyTarget?.commentId === c.commentId ? null : c)
                          // 选完回复对象直接把焦点交给输入框，少一次点击
                          inputRef.current?.focus()
                        }}
                        className={`text-[9px] text-fg-muted transition-colors hover:text-accent ${FOCUS}`}
                      >
                        {t('publishBoard.reply')}
                      </button>
                      <span className="text-[9px] text-fg-muted">{formatTime(c.ts)}</span>
                    </span>
                  </div>
                  {parent && (
                    <div className="mt-0.5 truncate border-l-2 border-accent/30 pl-1.5 text-[9px] text-fg-muted">
                      {t('publishBoard.replyTo', { name: parent.fromName })}
                    </div>
                  )}
                  <div className="mt-0.5 whitespace-pre-wrap break-words text-caption text-fg-primary">{splitLinks(c.text)}</div>
                </div>
              )
            })
          )}
        </div>
      </div>

      <div className="border-t border-border-subtle p-2">
        <div className="flex items-end gap-1.5">
          <textarea
            ref={inputRef}
            rows={1}
            value={commentDraft}
            onChange={(e) => onCommentDraftChange(e.target.value)}
            onKeyDown={(e) => {
              // Enter 发送、Shift+Enter 换行；超限时不提交（按钮与键盘路径同一判定）
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (canSend) void onPostComment()
              }
            }}
            disabled={!commentPolicy}
            placeholder={commentPolicy ? t('publishBoard.commentPlaceholder') : t('publishBoard.policyUnavailable')}
            className="max-h-24 min-h-[30px] min-w-0 flex-1 resize-none rounded-btn border border-border-subtle bg-bg-base px-2.5 py-1.5 text-caption leading-relaxed text-fg-primary outline-none focus:border-accent disabled:opacity-50"
          />
          <button
            onClick={() => void onPostComment()}
            disabled={!canSend}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-btn bg-accent/15 text-accent hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40 ${FOCUS}`}
            title={t('input.send')}
            aria-label={t('input.send')}
          >
            {commenting ? <RefreshCw size={12} className="animate-spin" /> : <Send size={12} />}
          </button>
        </div>
        {/* 回复目标提示：点评论上的“回复”后出现，可取消；层级上限仍由后端按 replyTo 链判定 */}
        {replyTarget && (
          <div className="mt-1 flex items-center gap-1 text-[10px] text-fg-muted">
            <span className="min-w-0 truncate">{t('publishBoard.replyTo', { name: replyTarget.fromName })}</span>
            <button
              type="button"
              onClick={() => onSetReplyTarget(null)}
              className={`shrink-0 rounded p-0.5 text-fg-muted hover:text-fg-primary ${FOCUS}`}
              title={t('publishBoard.cancelReply')}
              aria-label={t('publishBoard.cancelReply')}
            >
              <X size={9} />
            </button>
          </div>
        )}
        {/* 字数提示：超限红字明确说明超了多少，不截断输入；未超限显示剩余额度 */}
        {commentPolicy && (visibleChars > 0 || overLimit) && (
          <div className={`mt-1 text-right text-[10px] ${overLimit ? 'text-danger' : 'text-fg-muted'}`}>
            {overLimit
              ? t('publishBoard.commentOverLimit', { over: visibleChars - maxLength, max: maxLength })
              : t('publishBoard.commentRemaining', { remaining: maxLength - visibleChars })}
          </div>
        )}
      </div>
    </div>
  )
}