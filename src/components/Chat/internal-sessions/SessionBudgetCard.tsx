/**
 * @category 前端组件
 * @summary 会话上下文上限配置小卡片（与 RAW 统一，改的是 config.contextBudgetTokens，单位 Token）
 * @note 上下文、RAW 与上下文窗口是同一个设置（Token）：默认 256000，估算口径见 shared/utils/token-estimate.ts。
 * 因此本卡片直接读写 AppConfig.contextBudgetTokens（与设置页「数据 → 内部会话存储」同一个 key，
 * 也是全系统唯一可写入口之一）；上下文窗口（history 截断窗口）由它派生，不再单独配置。
 */

import { useEffect, useState } from 'react'
import { Check, X, Settings2 } from 'lucide-react'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import type { SessionSummaryEffectiveInfo } from '@shared/types'
import { useT } from '../../../i18n/useT'

export function SessionBudgetCard({ onClose }: { onClose: () => void }) {
  const t = useT()
  const [budget, setBudget] = useState<number | null>(null)
  const [effective, setEffective] = useState<SessionSummaryEffectiveInfo | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState(false)
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      const [cfg, eff] = await Promise.all([
        window.lunareclipse.getConfig() as Promise<{ contextBudgetTokens?: number } | null>,
        window.lunareclipse.memoryWorkflowGetSessionSummaryEffective?.()
      ])
      const v = typeof cfg?.contextBudgetTokens === 'number' && cfg.contextBudgetTokens > 0 ? Math.floor(cfg.contextBudgetTokens) : DEFAULT_CONTEXT_BUDGET_TOKENS
      setBudget(v)
      setDraft(String(v))
      setEffective(eff ?? null)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const save = async () => {
    const v = Number(draft)
    if (!Number.isInteger(v) || v <= 0) {
      setDraftError(true)
      return
    }
    setDraftError(false)
    setBusy(true)
    setSaveState('idle')
    try {
      // 只传 contextBudgetTokens 单键做增量合并（切勿回传 getConfig 全量：里面的 apiKey 是打码值）
      const res = await window.lunareclipse.setConfig({ contextBudgetTokens: v }) as { ok?: boolean } | boolean | null
      if (res === false || (res && typeof res === 'object' && res.ok === false)) {
        setSaveState('error')
        return
      }
      setSaveState('saved')
      await load()
    } catch {
      setSaveState('error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2.5 rounded-card border border-border-subtle bg-bg-surface/80 p-3.5 shadow-lg backdrop-blur-sm">
      <div className="flex items-center gap-2">
        <Settings2 size={13} className="shrink-0 text-accent" />
        <span className="text-body font-medium text-fg-primary">{t('internal.budgetLabel')}</span>
        <button
          onClick={onClose}
          className="ml-auto flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted transition-all hover:bg-bg-muted hover:text-fg-secondary"
          title={t('common.close')}
          aria-label={t('common.close')}
        >
          <X size={12} />
        </button>
      </div>

      {loadFailed && budget === null ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-caption text-danger">{t('internal.budgetLoadFailed')}</span>
          <button
            onClick={() => void load()}
            className="flex h-7 items-center gap-1.5 rounded-btn border border-border-subtle px-2.5 text-caption text-fg-secondary transition-all hover:border-accent/30 hover:text-accent"
          >
            {t('view.refresh')}
          </button>
        </div>
      ) : budget !== null ? (
        <>
          <div className="space-y-1 rounded-btn border border-border-subtle bg-bg-elevated/60 px-3 py-2">
            <div className="text-body tabular-nums text-fg-primary">
              {t('internal.budgetEffective', { n: (effective?.effective ?? budget).toLocaleString() })}
            </div>
            <div className="text-caption text-fg-muted/80">{t('internal.budgetRawShared')}</div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                type="number"
                min="1"
                step="1000"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value)
                  setDraftError(false)
                  setSaveState('idle')
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void save()
                  if (e.key === 'Escape') { setDraft(String(budget)); setDraftError(false); setSaveState('idle') }
                }}
                aria-label={t('internal.budgetInput')}
                aria-invalid={draftError}
                className="min-w-0 flex-1 rounded-btn border border-border-subtle bg-bg-elevated px-2.5 py-1.5 text-body tabular-nums text-fg-primary outline-none focus:border-accent/40"
              />
              <button
                disabled={busy}
                onClick={() => void save()}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-btn bg-accent/15 px-3 text-caption font-medium text-accent transition-all hover:bg-accent/25 disabled:opacity-40"
              >
                <Check size={13} />
                {t('internal.budgetSave')}
              </button>
            </div>
            <div className="text-caption text-fg-muted/80">
              {draftError
                ? <span className="text-danger">{t('internal.budgetInvalid')}</span>
                : saveState === 'saved'
                  ? <span className="text-accent">{t('internal.budgetSaved')}</span>
                  : saveState === 'error'
                    ? <span className="text-danger">{t('internal.budgetSaveFailed')}</span>
                    : t('internal.budgetInputHint')}
            </div>
          </div>
        </>
      ) : (
        <div className="py-2 text-caption text-fg-muted/60">…</div>
      )}
    </div>
  )
}
