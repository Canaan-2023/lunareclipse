/** 内部会话列表项：展示用户需要管理的内容，物理路径与继承 ID 留给存储层。 */
import type { InternalSessionSummary } from '../../../../shared/types'
import { useT } from '../../../i18n/useT'
import { formatTime } from './shared'

interface Props {
  session: InternalSessionSummary
  isActive: boolean
  isOpen?: boolean
  onOpen: (id: string) => void
  onSelect: (id: string) => void
  onDelete: (id: string) => void
}

export function FlatSessionCard({ session, isActive, isOpen = false, onOpen, onSelect, onDelete }: Props) {
  const t = useT()
  return (
    <div
      data-session-card={session.id}
      className={[
        'group relative flex w-full flex-col rounded-lg border px-3 py-2.5 transition-colors',
        isOpen
          ? 'border-accent/40 bg-accent/10'
          : isActive
            ? 'border-accent/20 bg-accent/5 hover:bg-accent/10'
            : 'border-transparent hover:border-border-subtle hover:bg-bg-muted/60'
      ].join(' ')}
    >
      <div className="flex items-center gap-2">
        <button className="min-w-0 flex-1 text-left" onClick={() => onOpen(session.id)}>
          <span className="block truncate text-body font-medium text-fg-primary">{session.title}</span>
        </button>
        {isActive && (
          <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 text-micro text-accent">
            {t('internal.activeBadge')}
          </span>
        )}
        <button
          className="shrink-0 rounded px-1 text-body text-fg-muted opacity-0 transition-opacity hover:bg-danger/10 hover:text-danger focus:opacity-100 group-hover:opacity-100"
          onClick={() => onDelete(session.id)}
          title={t('internal.deleteSession')}
          aria-label={`${t('internal.deleteSession')}: ${session.title}`}
        >
          ×
        </button>
      </div>

      <button className="mt-1 text-left" onClick={() => onOpen(session.id)}>
        <p className="line-clamp-2 whitespace-pre-wrap break-words text-caption leading-5 text-fg-muted">
          {session.summary || t('internal.noSummary')}
        </p>
      </button>

      <div className="mt-2 flex items-center justify-between gap-2 text-micro text-fg-muted">
        <span className="truncate">{formatTime(session.updatedAt)} · {t('internal.messages', { count: session.messageCount })}</span>
        {isActive ? (
          <span className="shrink-0 text-accent">{t('internal.activeState')}</span>
        ) : (
          <button
            className="shrink-0 rounded px-1.5 py-0.5 text-fg-muted transition-colors hover:bg-bg-muted hover:text-accent"
            onClick={() => onSelect(session.id)}
          >
            {t('internal.setActive')}
          </button>
        )}
      </div>
    </div>
  )
}
