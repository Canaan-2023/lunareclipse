/**
 * AI 元搜索配置区（ask_ai 工具）：管理多个 OpenAI 兼容平台，至少启用一个平台才会暴露 ask_ai。
 */
import { Sparkles, Plus, Trash2 } from 'lucide-react'
import type { AppConfig, AiAssistPlatform } from '@shared/types'
import { useT } from '../../../i18n/useT'

interface Props {
  config: AppConfig
  onChange: (next: AppConfig) => void
}

export function AiAssistSection({ config, onChange }: Props) {
  const t = useT()
  const platforms = config.aiAssist?.platforms ?? []

  const update = (next: AiAssistPlatform[]) => {
    onChange({ ...config, aiAssist: { platforms: next } })
  }
  const patch = (id: string, p: Partial<AiAssistPlatform>) => {
    update(platforms.map((item) => (item.id === id ? { ...item, ...p } : item)))
  }
  const add = () => {
    const id = `platform-${Date.now().toString(36)}`
    update([...platforms, { id, name: '', baseURL: '', apiKey: '', model: '', enabled: true }])
  }

  const inputCls =
    'w-full rounded-btn border border-border-subtle bg-bg-base px-2.5 py-1.5 text-caption text-fg-primary outline-none placeholder:text-fg-muted/50 focus:border-accent'

  return (
    <section className="rounded-btn border border-border-subtle p-3">
      <div className="flex items-center gap-2">
        <Sparkles size={14} className="text-accent" />
        <h3 className="text-body font-medium text-fg-primary">{t('settings.aiAssist.title')}</h3>
        <span className="ml-auto rounded-full bg-bg-muted px-2 py-0.5 text-[10px] text-fg-muted">{platforms.length}</span>
      </div>

      <div className="mt-3 space-y-2">
        {platforms.length === 0 && (
          <div className="py-3 text-center text-caption text-fg-muted">{t('settings.aiAssist.empty')}</div>
        )}
        {platforms.map((p) => (
          <div key={p.id} className="space-y-2 rounded-btn border border-border-subtle bg-bg-elevated p-2.5">
            <div className="flex items-center gap-2">
              <button
                role="switch"
                aria-checked={p.enabled}
                aria-label={t('settings.aiAssist.enabled')}
                onClick={() => patch(p.id, { enabled: !p.enabled })}
                className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${p.enabled ? 'bg-accent' : 'bg-bg-muted'}`}
              >
                <span
                  className={`absolute left-[2px] top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                    p.enabled ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
              <input
                value={p.name ?? ''}
                onChange={(e) => patch(p.id, { name: e.target.value })}
                placeholder={t('settings.aiAssist.name')}
                aria-label={t('settings.aiAssist.name')}
                className={`${inputCls} flex-1`}
              />
              <button
                onClick={() => update(platforms.filter((item) => item.id !== p.id))}
                title={t('settings.aiAssist.remove')}
                aria-label={t('settings.aiAssist.remove')}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-btn text-fg-muted transition-colors hover:bg-bg-muted hover:text-danger"
              >
                <Trash2 size={11} />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                value={p.baseURL}
                onChange={(e) => patch(p.id, { baseURL: e.target.value })}
                placeholder={t('settings.aiAssist.baseUrl')}
                aria-label={t('settings.aiAssist.baseUrl')}
                className={inputCls}
              />
              <input
                value={p.model}
                onChange={(e) => patch(p.id, { model: e.target.value })}
                placeholder={t('settings.aiAssist.model')}
                aria-label={t('settings.aiAssist.model')}
                className={inputCls}
              />
            </div>
            <input
              type="password"
              value={p.apiKey}
              onChange={(e) => patch(p.id, { apiKey: e.target.value })}
              placeholder={t('settings.aiAssist.apiKey')}
              aria-label={t('settings.aiAssist.apiKey')}
              className={inputCls}
            />
          </div>
        ))}
      </div>

      <button
        onClick={add}
        className="mt-3 flex items-center gap-1 rounded-btn border border-border-subtle bg-bg-elevated px-2.5 py-1.5 text-caption text-fg-secondary transition-all duration-150 hover:border-accent/50 active:scale-95"
      >
        <Plus size={11} />
        {t('settings.aiAssist.add')}
      </button>
    </section>
  )
}
