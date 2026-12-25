/**
 * @category 前端组件
 * @summary 旧逆生树节点卡片（保留供 TreeCanvas 历史实现使用；平铺列表使用 FlatSessionCard）
 */
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Clock, MessageSquare, Pencil, Trash2, ChevronLeft } from 'lucide-react'
import { useAppStore } from '../../../stores/appStore'
import { InternalSessionSummary } from '@shared/types'
import { useT } from '../../../i18n/useT'
import { TREE_CARD_H } from '../session-chains'
import { formatTime } from './shared'

export function SessionCard({
  sessionId,
  summary,
  gen,
  isRoot,
  isLatest,
  isFrozen,
  isActive,
  isTimeFork,
  isTimeLocked,
  isNewTopic,
  hasDescendants,
  isCollapsed,
  dense,
  onToggle,
  onOpen
}: {
  sessionId: string
  summary: InternalSessionSummary
  gen: number
  isRoot: boolean
  isLatest: boolean
  isFrozen: boolean
  isActive: boolean
  isTimeFork: boolean
  isTimeLocked: boolean
  isNewTopic: boolean
  hasDescendants: boolean
  isCollapsed: boolean
  dense: boolean
  onToggle: () => void
  onOpen: () => void
}) {
  const t = useT()
  const updateInternalSession = useAppStore((s) => s.updateInternalSession)
  const deleteInternalSession = useAppStore((s) => s.deleteInternalSession)
  const [editingTitle, setEditingTitle] = useState(false)
  const [draftTitle, setDraftTitle] = useState(summary.title)
  const [editingSummary, setEditingSummary] = useState(false)
  const [draftSummary, setDraftSummary] = useState(summary.summary)
  const inputRef = useRef<HTMLInputElement>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editingTitle) inputRef.current?.focus()
    if (editingSummary) areaRef.current?.focus()
  }, [editingTitle, editingSummary])

  const commitTitle = async () => {
    setEditingTitle(false)
    if (draftTitle.trim() && draftTitle.trim() !== summary.title) {
      await updateInternalSession(sessionId, summary.id, { title: draftTitle.trim() })
    }
  }
  const commitSummary = async () => {
    setEditingSummary(false)
    if (draftSummary !== summary.summary) {
      await updateInternalSession(sessionId, summary.id, { summary: draftSummary })
    }
  }

  if (dense) {
    const dotColor = isActive ? 'bg-accent' : isLatest ? 'bg-success' : isTimeFork ? 'bg-warning' : isFrozen ? 'bg-fg-muted' : 'bg-fg-muted/50'
    return (
      <div
        className={`group flex w-[320px] flex-col items-center justify-center rounded-card border bg-bg-surface/30 transition-all ${isActive ? 'border-accent bg-accent/10' : 'border-border-subtle'} hover:border-accent/25 hover:bg-bg-surface/60`}
        style={{ minHeight: TREE_CARD_H }}
      >
        <div className="flex max-w-full items-center gap-1.5 px-2 py-1">
          {hasDescendants && (
            <button
              onClick={onToggle}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-muted transition-all hover:bg-bg-muted hover:text-fg-secondary"
              title={isCollapsed ? t('internal.expand') : t('internal.collapse')}
              aria-label={isCollapsed ? t('internal.expand') : t('internal.collapse')}
              aria-expanded={!isCollapsed}
            >
              {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} aria-hidden="true" />
          <button onClick={onOpen} className="min-w-0 max-w-[230px] flex-1 truncate text-left text-caption font-medium text-fg-secondary transition-colors hover:text-accent" title={summary.title}>
            {summary.title || t('internal.titlePlaceholder')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={`group flex w-[320px] shrink-0 flex-col rounded-card border bg-bg-surface/30 transition-all ${isActive ? 'border-accent bg-accent/10' : isTimeLocked ? 'border-border-subtle opacity-70' : isLatest ? 'border-accent/40' : 'border-border-subtle'} hover:border-accent/25 hover:bg-bg-surface/60`}>
      <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-1.5">
        {hasDescendants && (
          <button
            onClick={onToggle}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-muted transition-all hover:bg-bg-muted hover:text-fg-secondary"
            title={isCollapsed ? t('internal.expand') : t('internal.collapse')}
            aria-label={isCollapsed ? t('internal.expand') : t('internal.collapse')}
            aria-expanded={!isCollapsed}
          >
            {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
        )}
        <span className={`rounded-full px-1.5 py-0.5 text-caption font-medium ${isRoot ? 'bg-accent/15 text-accent' : isLatest ? 'bg-success/15 text-success' : 'bg-bg-muted/80 text-fg-muted'}`}>
          {isRoot ? t('internal.genRoot') : t('internal.gen', { n: gen })}
        </span>
        {isActive && <span className="rounded-full bg-accent/20 px-1.5 py-0.5 text-caption font-medium text-accent">{t('internal.activeBadge')}</span>}
        {isLatest && !isActive && <span className="rounded-full bg-success/15 px-1.5 py-0.5 text-caption font-medium text-success">{t('internal.latest')}</span>}
        {isFrozen && <span className="rounded-full bg-bg-muted/80 px-1.5 py-0.5 text-caption font-medium text-fg-secondary" title={t('internal.frozenHint')}>{t('internal.frozenBadge')}</span>}
        {isTimeFork && <span className="flex items-center gap-0.5 rounded-full bg-warning/15 px-1.5 py-0.5 text-caption font-medium text-warning"><Clock size={10} />{t('internal.forkBadge')}</span>}
        {isNewTopic && <span className="rounded-full border border-dashed border-accent/40 bg-accent/5 px-1.5 py-0.5 text-caption font-medium text-accent">{t('internal.newBadge')}</span>}
        {isTimeLocked && <span className="rounded-full bg-bg-muted/80 px-1.5 py-0.5 text-caption font-medium text-fg-muted">{t('internal.timeLocked')}</span>}
        <span className="ml-auto truncate text-caption tabular-nums text-fg-muted/70">{formatTime(summary.updatedAt)}</span>
      </div>

      <div className="flex items-center gap-2 px-3 pt-1">
        {editingTitle ? (
          <input
            ref={inputRef}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={() => void commitTitle()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void commitTitle()
              if (e.key === 'Escape') { setDraftTitle(summary.title); setEditingTitle(false) }
            }}
            className="min-w-0 flex-1 rounded-btn border border-accent/40 bg-bg-elevated px-2 py-1 text-body font-medium text-fg-primary outline-none"
          />
        ) : (
          <>
            <MessageSquare size={14} className="shrink-0 text-accent/70" />
            <button onClick={onOpen} className="min-w-0 flex-1 truncate text-left text-body font-medium text-fg-primary transition-colors hover:text-accent" title={summary.title}>
              {summary.title || t('internal.titlePlaceholder')}
            </button>
            <button
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted/40 opacity-0 transition-all hover:bg-bg-muted hover:text-accent group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              title={t('internal.editTitle')}
              aria-label={t('internal.editTitle')}
              onClick={() => { setEditingTitle(true); setDraftTitle(summary.title) }}
            >
              <Pencil size={12} />
            </button>
            <button
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted/40 opacity-0 transition-all hover:bg-danger/10 hover:text-danger group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
              title={t('internal.delete')}
              aria-label={t('internal.delete')}
              onClick={() => {
                if (!window.confirm(t('chatui.deleteInternalSessionConfirm', { title: summary.title || summary.id }))) return
                void deleteInternalSession(sessionId, summary.id)
              }}
            >
              <Trash2 size={12} />
            </button>
          </>
        )}
      </div>

      <div className="w-full px-3 pb-0.5 pt-0.5">
        {editingSummary ? (
          <textarea
            ref={areaRef}
            value={draftSummary}
            onChange={(e) => setDraftSummary(e.target.value)}
            onBlur={() => void commitSummary()}
            onKeyDown={(e) => { if (e.key === 'Escape') { setDraftSummary(summary.summary); setEditingSummary(false) } }}
            rows={2}
            className="w-full resize-none rounded-btn border border-accent/40 bg-bg-elevated px-2.5 py-1.5 text-caption text-fg-secondary outline-none"
          />
        ) : (
          <button onClick={onOpen} className="line-clamp-3 w-full text-left text-caption leading-relaxed text-fg-muted transition-colors hover:text-fg-secondary" title={summary.summary || undefined}>
            {summary.summary || <span className="text-fg-muted/50">{t('internal.summaryPlaceholder')}</span>}
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-border-subtle/60 px-3 py-1 text-caption tabular-nums text-fg-muted/70">
        <span>{t('internal.messages', { count: summary.messageCount })}</span>
        <span>·</span>
        <span>{t('internal.totalChars', { count: summary.totalChars })}</span>
        <button className="ml-auto flex h-7 w-7 items-center justify-center rounded-btn text-fg-muted/50 transition-all hover:bg-bg-muted hover:text-accent" title={t('internal.open')} aria-label={t('internal.open')} onClick={onOpen}>
          <ChevronLeft size={14} className="rotate-180" />
        </button>
      </div>
    </div>
  )
}
