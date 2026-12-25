/**
 * 内部会话管理：左侧可搜索索引，右侧原位查看与编辑。
 * 列表只暴露内容信息；文件路径、继承 ID 等存储细节不再干扰日常管理。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { InternalSessionSummary, InternalSessionPage } from '../../../shared/types'
import { FlatSessionCard } from './internal-sessions/FlatSessionCard'
import { CreateForm } from './internal-sessions/CreateForm'
import { useT } from '../../i18n/useT'

interface Props {
  sessionId: string
}

/** 每页消息条数：2000 条长会话首次只加载最近 50 条 */
const MESSAGE_PAGE_SIZE = 50

export function InternalSessionsView({ sessionId }: Props) {
  const t = useT()
  const [list, setList] = useState<InternalSessionSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [creating, setCreating] = useState(false)
  const [detail, setDetail] = useState<InternalSessionPage | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editSummary, setEditSummary] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const loadList = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    try {
      const [result, currentActiveId] = await Promise.all([
        window.lunareclipse.listInternalSessions(sessionId),
        window.lunareclipse.getActiveInternalSession(sessionId)
      ])
      setList(result)
      setActiveId(currentActiveId)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    setDetail(null)
    setEditingId(null)
    setQuery('')
  }, [sessionId])

  useEffect(() => {
    void loadList()
  }, [loadList, refreshKey])

  const openDetail = useCallback(async (ownerId: string, internalId: string) => {
    try {
      const page = await window.lunareclipse.getInternalSessionPage(ownerId, internalId, {
        offset: 0,
        limit: MESSAGE_PAGE_SIZE,
      })
      if (page) {
        setDetail(page)
        setEditingId(null)
        setEditTitle(page.title)
        setEditSummary(page.summary)
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }, [])

  /** 向更早方向加载一页并前置拼接，不清空当前已看内容 */
  const loadOlder = useCallback(async () => {
    if (!sessionId || !detail || !detail.hasMore || loadingOlder) return
    setLoadingOlder(true)
    try {
      const page = await window.lunareclipse.getInternalSessionPage(sessionId, detail.id, {
        offset: detail.nextOffset,
        limit: MESSAGE_PAGE_SIZE,
      })
      if (page) {
        setDetail((cur) => cur && cur.id === page.id ? {
          ...cur,
          messages: [...page.messages, ...cur.messages],
          nextOffset: page.nextOffset,
          hasMore: page.hasMore,
          totalMessages: page.totalMessages,
          totalChars: page.totalChars,
        } : cur)
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoadingOlder(false)
    }
  }, [sessionId, detail, loadingOlder])

  // 外部修改内部会话文件后：定时只刷新摘要列表（不读正文）；详情在 updatedAt 变化时按需重载
  useEffect(() => {
    if (!sessionId) return
    const timer = window.setInterval(() => { void loadList() }, 15000)
    return () => window.clearInterval(timer)
  }, [sessionId, loadList])

  useEffect(() => {
    if (!detail || editingId) return
    const current = list.find((item) => item.id === detail.id)
    if (!current) {
      setDetail(null)
      return
    }
    if (current.updatedAt !== detail.updatedAt) {
      void openDetail(sessionId, detail.id)
    }
  }, [list, detail, editingId, sessionId, openDetail])

  const handleSelect = useCallback(async (internalId: string) => {
    if (!sessionId) return
    try {
      await window.lunareclipse.setActiveInternalSession(sessionId, internalId)
      setActiveId(internalId)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [sessionId])

  const handleCreate = useCallback(async (title: string, content: string) => {
    if (!sessionId) return
    try {
      const created = await window.lunareclipse.createInternalSession(sessionId, title, content)
      setCreating(false)
      if (created) await openDetail(sessionId, created.id)
      setRefreshKey((k) => k + 1)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [sessionId])

  // 标题与摘要一次写盘，避免两个并发 update 互相覆盖。
  const handleSave = useCallback(async () => {
    if (!sessionId || !editingId || !detail) return
    try {
      const updated = await window.lunareclipse.updateInternalSession(sessionId, editingId, {
        title: editTitle,
        summary: editSummary
      })
      if (!updated) {
        setError(t('chatRoom.operateFailed'))
        return
      }
      // 只取元数据更新本地页状态，不把整份消息数组存进详情状态
      setDetail((cur) => cur ? {
        ...cur,
        title: updated.title,
        summary: updated.summary,
        totalChars: updated.totalChars,
        totalMessages: updated.messages.length,
        updatedAt: updated.updatedAt,
      } : cur)
      setEditingId(null)
      setRefreshKey((k) => k + 1)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [sessionId, editingId, detail, editTitle, editSummary])

  const handleDelete = useCallback(async () => {
    if (!sessionId || !deletingId) return
    try {
      await window.lunareclipse.deleteInternalSession(sessionId, deletingId)
      if (detail?.id === deletingId) setDetail(null)
      if (activeId === deletingId) setActiveId(null)
      setDeletingId(null)
      setRefreshKey((k) => k + 1)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [sessionId, deletingId, detail, activeId])

  const visibleList = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase()
    return list
      .filter((item) => !keyword || `${item.title}\n${item.summary}`.toLocaleLowerCase().includes(keyword))
      .sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId) || b.updatedAt - a.updatedAt)
  }, [list, query, activeId])

  return (
    <div className="flex h-full flex-col overflow-hidden bg-bg-base">
      <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3">
        <div>
          <h2 className="text-body font-medium text-fg-primary">{t('internal.flatTitle')}</h2>
          <p className="mt-0.5 text-caption text-fg-muted">{t('internal.flatCount', { count: list.length })}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="rounded-btn bg-accent/15 px-3 py-1.5 text-caption text-accent transition-colors hover:bg-accent/25"
            onClick={() => setCreating(true)}
          >
            {t('internal.newBlank')}
          </button>
          <button
            className="rounded-btn px-3 py-1.5 text-caption text-fg-muted transition-colors hover:bg-bg-muted hover:text-fg-secondary disabled:opacity-40"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={loading}
          >
            {t('internal.refresh')}
          </button>
        </div>
      </div>

      {error && <div className="shrink-0 border-b border-danger/20 bg-danger/10 px-5 py-2 text-caption text-danger">{error}</div>}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[300px] shrink-0 flex-col border-r border-border-subtle bg-bg-surface/40">
          <div className="shrink-0 p-2.5">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('common.search')}
              aria-label={t('common.search')}
              className="w-full rounded-btn border border-border-subtle bg-bg-base px-3 py-2 text-caption text-fg-primary outline-none placeholder:text-fg-muted focus:border-accent/50"
            />
          </div>
          <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
            {loading && list.length === 0 && (
              <div className="py-12 text-center text-caption text-fg-muted">{t('internal.loadingFiles')}</div>
            )}
            {!loading && list.length === 0 && (
              <div className="px-4 py-12 text-center text-caption leading-6 text-fg-muted">{t('internal.emptyFiles')}</div>
            )}
            {list.length > 0 && visibleList.length === 0 && (
              <div className="py-12 text-center text-caption text-fg-muted">{t('internal.noSearchResults')}</div>
            )}
            {visibleList.map((item) => (
              <FlatSessionCard
                key={item.id}
                session={item}
                isActive={item.id === activeId}
                isOpen={item.id === detail?.id}
                onOpen={(id) => void openDetail(sessionId, id)}
                onSelect={(id) => void handleSelect(id)}
                onDelete={(id) => setDeletingId(id)}
              />
            ))}
          </div>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col bg-bg-base">
          {!detail ? (
            <div className="flex flex-1 items-center justify-center px-8 text-center text-caption text-fg-muted">
              {t('internal.selectPrompt')}
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-3 border-b border-border-subtle px-5 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-body font-medium text-fg-primary">{detail.title}</h3>
                    {detail.id === activeId && <span className="shrink-0 text-micro text-accent">{t('internal.activeBadge')}</span>}
                  </div>
                  <div className="mt-0.5 text-micro text-fg-muted">
                    {t('internal.messages', { count: detail.totalMessages })} · {t('internal.totalChars', { count: detail.totalChars })}
                  </div>
                </div>
                <button
                  className="rounded-btn px-2.5 py-1 text-caption text-fg-muted hover:bg-bg-muted hover:text-fg-secondary"
                  onClick={() => { setEditingId(detail.id); setEditTitle(detail.title); setEditSummary(detail.summary) }}
                >
                  {t('internal.edit')}
                </button>
                <button
                  className="rounded-btn px-2.5 py-1 text-caption text-fg-muted hover:bg-bg-muted hover:text-fg-secondary"
                  onClick={() => { setDetail(null); setEditingId(null) }}
                >
                  {t('internal.close')}
                </button>
              </div>

              <div className="flex-1 overflow-y-auto">
                <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 p-5">
                  {editingId === detail.id ? (
                    <>
                      <input
                        aria-label={t('internal.editTitle')}
                        className="w-full rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2 text-body text-fg-primary outline-none focus:border-accent/50"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                      />
                      <textarea
                        aria-label={t('internal.summaryPlaceholder')}
                        className="min-h-40 w-full resize-y rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2 text-body leading-6 text-fg-primary outline-none focus:border-accent/50"
                        value={editSummary}
                        onChange={(e) => setEditSummary(e.target.value)}
                      />
                      <div className="flex justify-end gap-2">
                        <button className="rounded-btn px-3 py-1.5 text-caption text-fg-muted hover:bg-bg-muted" onClick={() => setEditingId(null)}>{t('internal.cancel')}</button>
                        <button className="rounded-btn bg-accent/15 px-3 py-1.5 text-caption text-accent hover:bg-accent/25" onClick={() => void handleSave()}>{t('internal.save')}</button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="rounded-card border border-border-subtle bg-bg-surface/60 p-4">
                        <div className="whitespace-pre-wrap break-words text-caption leading-6 text-fg-secondary">
                          {detail.summary || t('internal.noSummary')}
                        </div>
                      </div>
                      {detail.hasMore && (
                        <div className="flex justify-center">
                          <button
                            className="rounded-btn bg-bg-muted px-3 py-1.5 text-caption text-fg-secondary transition-colors hover:bg-bg-elevated disabled:opacity-40"
                            onClick={() => void loadOlder()}
                            disabled={loadingOlder}
                          >
                            {loadingOlder ? t('internal.loadingFiles') : t('internal.loadOlder')}
                          </button>
                        </div>
                      )}
                      <div className="space-y-2">
                        {detail.messages.map((message) => (
                          <article key={message.id} className="rounded-card border border-border-subtle bg-bg-surface/40 p-4">
                            <div className="mb-2 text-micro text-fg-muted">
                              {message.role === 'user' ? t('internal.role.user') : message.role === 'assistant' ? t('internal.role.assistant') : t('internal.role.note')}
                            </div>
                            <div className="whitespace-pre-wrap break-words text-body leading-6 text-fg-primary">{message.content}</div>
                          </article>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      {creating && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-[520px] max-w-full"><CreateForm onSubmit={handleCreate} onCancel={() => setCreating(false)} /></div>
        </div>
      )}

      {deletingId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-80 rounded-card border border-border-subtle bg-bg-surface p-5 shadow-xl">
            <h3 className="mb-2 text-body font-medium text-fg-primary">{t('internal.deleteConfirmTitle')}</h3>
            <p className="mb-4 text-caption leading-5 text-fg-muted">{t('internal.deleteConfirmBody')}</p>
            <div className="flex justify-end gap-2">
              <button className="rounded-btn px-3 py-1.5 text-caption text-fg-muted hover:bg-bg-muted" onClick={() => setDeletingId(null)}>{t('internal.cancel')}</button>
              <button className="rounded-btn bg-danger/15 px-3 py-1.5 text-caption text-danger" onClick={() => void handleDelete()}>{t('internal.deleteAction')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
