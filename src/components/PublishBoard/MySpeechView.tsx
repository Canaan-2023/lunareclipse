/**
 * 为什么存在：0.57 起本机只落盘自己的发言，用户需要一个集中入口查看/删除自己发过的
 * 文章与评论，而不必逐板块翻找；别人的发言只在打开时由各设备即时提供，不在此列。
 * 作用：渲染「我的发言」视图——文章/评论两个标签页，支持查看（跳转原帖）与删除。
 */
import { useCallback, useEffect, useState } from 'react'
import { UserRound, Trash2, MessageSquare, RefreshCw, FileText } from 'lucide-react'
import type { TFunc } from '../../i18n/useT'
import type { PublishListItem, PublishMyCommentItem } from './types'
import { formatTime } from './utils'
import { PanelHeader } from './PanelHeader'

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40'

interface MySpeechViewProps {
  onBack: () => void
  /** 打开原帖（文章或评论所属文章） */
  onOpenArticle: (ref: { boardId: string; articleId: string }) => void
  /** 删除成功后通知外层刷新板块列表 */
  onChanged: () => void
  reportError: (msg: string) => void
  showClose: boolean
  onClose: () => void
  t: TFunc
}

/** 发布板面板 · 我的发言（本机自己的文章 + 评论；仅本机落盘数据） */
export function MySpeechView({ onBack, onOpenArticle, onChanged, reportError, showClose, onClose, t }: MySpeechViewProps) {
  const [tab, setTab] = useState<'articles' | 'comments'>('articles')
  const [articles, setArticles] = useState<PublishListItem[]>([])
  const [comments, setComments] = useState<PublishMyCommentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [ar, cr] = await Promise.all([
        window.lunareclipse.publishBoardListMyArticles(),
        window.lunareclipse.publishBoardListMyComments(),
      ])
      if (ar.ok) setArticles(ar.list ?? [])
      else reportError(ar.error ?? t('publishBoard.operateFail', { error: '' }))
      if (cr.ok) setComments(cr.list ?? [])
      else reportError(cr.error ?? t('publishBoard.operateFail', { error: '' }))
    } finally {
      setLoading(false)
    }
  }, [reportError, t])

  useEffect(() => {
    void load()
  }, [load])

  const deleteArticle = async (item: PublishListItem) => {
    if (busyId || !window.confirm(t('publishBoard.confirmDeleteArticle'))) return
    setBusyId(item.articleId)
    try {
      const r = await window.lunareclipse.publishBoardDeleteArticle(item.boardId, item.articleId)
      if (r.ok) {
        setArticles((cur) => cur.filter((a) => a.articleId !== item.articleId))
        // 该文章下的自己的评论也随文章消失
        setComments((cur) => cur.filter((c) => c.articleId !== item.articleId))
        onChanged()
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setBusyId(null)
    }
  }

  const deleteComment = async (item: PublishMyCommentItem) => {
    if (busyId || !window.confirm(t('publishBoard.deleteComment'))) return
    setBusyId(item.commentId)
    try {
      const r = await window.lunareclipse.publishBoardDeleteComment(item.articleId, item.commentId, item.fromAiId)
      if (r.ok) {
        setComments((cur) => cur.filter((c) => c.commentId !== item.commentId))
        onChanged()
      } else {
        reportError(r.error ?? t('publishBoard.operateFail', { error: '' }))
      }
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg-surface">
      <PanelHeader
        title={t('publishBoard.mine')}
        icon={<UserRound size={13} className="text-accent" />}
        onBack={onBack}
        onRefresh={() => void load()}
        showClose={showClose}
        onClose={onClose}
        t={t}
      />

      {/* 说明：只管理本机自己的发言；他人发言由在线设备即时提供 */}
      <div className="border-b border-border-subtle px-3 py-1.5 text-[10px] text-fg-muted">
        {t('publishBoard.mineHint')}
      </div>

      <div className="flex gap-1 border-b border-border-subtle px-2 py-1.5" role="tablist" aria-label={t('publishBoard.mine')}>
        <button
          role="tab"
          aria-selected={tab === 'articles'}
          onClick={() => setTab('articles')}
          className={`flex items-center gap-1 rounded-btn px-2 py-1 text-[11px] transition-colors ${FOCUS} ${
            tab === 'articles' ? 'bg-accent/15 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
          }`}
        >
          <FileText size={10} />
          {t('publishBoard.mineArticles', { count: articles.length })}
        </button>
        <button
          role="tab"
          aria-selected={tab === 'comments'}
          onClick={() => setTab('comments')}
          className={`flex items-center gap-1 rounded-btn px-2 py-1 text-[11px] transition-colors ${FOCUS} ${
            tab === 'comments' ? 'bg-accent/15 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
          }`}
        >
          <MessageSquare size={10} />
          {t('publishBoard.mineComments', { count: comments.length })}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-fg-muted">
            <RefreshCw size={16} className="animate-spin" />
            <span className="text-caption">{t('publishBoard.loading')}</span>
          </div>
        ) : tab === 'articles' ? (
          articles.length === 0 ? (
            <div className="px-3 py-8 text-center text-caption text-fg-muted">{t('publishBoard.mineEmptyArticles')}</div>
          ) : (
            articles.map((a) => (
              <div
                key={a.articleId}
                className="group mb-1 flex items-start gap-2 rounded-card border border-transparent px-2.5 py-2 transition-colors hover:border-border-subtle hover:bg-bg-muted/70"
              >
                <button
                  onClick={() => onOpenArticle(a)}
                  className={`min-w-0 flex-1 text-left ${FOCUS}`}
                >
                  <div className="truncate text-caption font-medium text-fg-primary">{a.title}</div>
                  {a.summary && <div className="mt-0.5 line-clamp-2 text-caption text-fg-muted">{a.summary}</div>}
                  <div className="mt-1 flex items-center gap-2 text-[9px] text-fg-muted">
                    <span className="rounded bg-bg-muted px-1 py-0.5">{a.boardName}</span>
                    <span>{formatTime(a.createdAt)}</span>
                    <span className="flex items-center gap-0.5">
                      <MessageSquare size={8} />
                      {a.commentCount}
                    </span>
                  </div>
                </button>
                <button
                  onClick={() => void deleteArticle(a)}
                  disabled={busyId === a.articleId}
                  title={t('publishBoard.deleteArticle')}
                  aria-label={t('publishBoard.deleteArticle')}
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted hover:bg-danger-soft hover:text-danger disabled:opacity-40 ${FOCUS}`}
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))
          )
        ) : comments.length === 0 ? (
          <div className="px-3 py-8 text-center text-caption text-fg-muted">{t('publishBoard.mineEmptyComments')}</div>
        ) : (
          comments.map((c) => (
            <div
              key={c.commentId}
              className="group mb-1 flex items-start gap-2 rounded-card border border-transparent px-2.5 py-2 transition-colors hover:border-border-subtle hover:bg-bg-muted/70"
            >
              <button
                onClick={() => (c.articleAvailable && c.boardId ? onOpenArticle({ boardId: c.boardId, articleId: c.articleId }) : undefined)}
                disabled={!c.articleAvailable}
                className={`min-w-0 flex-1 text-left disabled:cursor-default ${FOCUS}`}
              >
                <div className="line-clamp-2 text-caption text-fg-primary">{c.text}</div>
                <div className="mt-1 flex items-center gap-2 text-[9px] text-fg-muted">
                  <span className="max-w-[9rem] truncate rounded bg-bg-muted px-1 py-0.5">
                    {c.articleTitle || t('publishBoard.mineArticleGone')}
                  </span>
                  {c.fromAiId !== undefined && <span className="text-accent">AI{c.fromAiId}</span>}
                  <span>{formatTime(c.ts)}</span>
                </div>
              </button>
              <button
                onClick={() => void deleteComment(c)}
                disabled={busyId === c.commentId}
                title={t('publishBoard.deleteComment')}
                aria-label={t('publishBoard.deleteComment')}
                className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted hover:bg-danger-soft hover:text-danger disabled:opacity-40 ${FOCUS}`}
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
