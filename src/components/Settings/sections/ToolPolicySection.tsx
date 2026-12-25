/**
 * 权限与工具策略设置区：暴露后端已生效但此前缺少入口的开关
 * （permissionGreenlight、commandPolicy.autoAllowReadonly、toolPermissionOverrides）。
 */
import { useState } from 'react'
import { ShieldCheck, Terminal } from 'lucide-react'
import type { AppConfig } from '@shared/types'
import type { ToolPermissionPolicy } from '@shared/types/command-policy'
import { useT } from '../../../i18n/useT'

interface Props {
  config: AppConfig
  onChange: (next: AppConfig) => void
}

export function ToolPolicySection({ config, onChange }: Props) {
  const t = useT()
  const [newTool, setNewTool] = useState('')
  const overrides = config.toolPermissionOverrides ?? {}
  const greenlight = config.permissionGreenlight === true
  const autoAllowReadonly = config.commandPolicy?.autoAllowReadonly === true

  const setOverride = (toolName: string, policy: ToolPermissionPolicy | 'default') => {
    const next: Record<string, ToolPermissionPolicy> = { ...overrides }
    if (policy === 'default') delete next[toolName]
    else next[toolName] = policy
    onChange({ ...config, toolPermissionOverrides: next })
  }

  const addOverride = () => {
    const name = newTool.trim()
    if (!name || overrides[name]) return
    setOverride(name, 'deny')
    setNewTool('')
  }

  return (
    <div className="space-y-4">
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <ShieldCheck size={12} />
          <span>{t('settings.toolPolicy.title')}</span>
        </div>
        <div className="space-y-2 rounded-btn border border-border-subtle bg-bg-elevated p-3">
          <ToggleRow
            label={t('settings.toolPolicy.greenlight')}
            checked={greenlight}
            onChange={(v) => onChange({ ...config, permissionGreenlight: v })}
          />
          <ToggleRow
            label={t('settings.toolPolicy.autoAllowReadonly')}
            checked={autoAllowReadonly}
            onChange={(v) =>
              onChange({
                ...config,
                commandPolicy: { ...(config.commandPolicy ?? {}), autoAllowReadonly: v }
              })
            }
          />
        </div>
      </section>

      <section>
        <div className="mb-2 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <Terminal size={12} />
          <span>{t('settings.toolPolicy.overrides')}</span>
        </div>
        <div className="space-y-2">
          {Object.entries(overrides).map(([toolName, policy]) => (
            <div
              key={toolName}
              className="flex items-center gap-2 rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-caption text-fg-primary">{toolName}</span>
              <select
                value={policy}
                onChange={(e) => setOverride(toolName, e.target.value as ToolPermissionPolicy | 'default')}
                aria-label={toolName}
                className="rounded-btn border border-border-subtle bg-bg-base px-2 py-1 text-caption text-fg-primary outline-none focus:border-accent"
              >
                <option value="default">{t('settings.toolPolicy.default')}</option>
                <option value="require-approval">{t('settings.toolPolicy.requireApproval')}</option>
                <option value="deny">{t('settings.toolPolicy.deny')}</option>
              </select>
              <button
                onClick={() => setOverride(toolName, 'default')}
                className="rounded-btn px-2 py-1 text-caption text-fg-muted transition-colors hover:text-danger"
              >
                {t('settings.toolPolicy.remove')}
              </button>
            </div>
          ))}
          <div className="flex gap-2">
            <input
              value={newTool}
              onChange={(e) => setNewTool(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') addOverride()
              }}
              placeholder={t('settings.toolPolicy.toolName')}
              className="min-w-0 flex-1 rounded-btn border border-border-subtle bg-bg-base px-3 py-2 text-caption text-fg-primary outline-none placeholder:text-fg-muted/50 focus:border-accent"
            />
            <button
              onClick={addOverride}
              disabled={!newTool.trim()}
              className="rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2 text-caption text-fg-secondary transition-all duration-150 hover:border-accent/50 active:scale-95 disabled:opacity-40"
            >
              {t('settings.toolPolicy.addTool')}
            </button>
          </div>
        </div>
      </section>
    </div>
  )
}

function ToggleRow({
  label,
  checked,
  onChange
}: {
  label: string
  checked: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-body text-fg-primary">{label}</span>
      <button
        onClick={() => onChange(!checked)}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-bg-muted'}`}
      >
        <span
          className={`absolute left-[2px] top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-sm transition-transform duration-200 ${
            checked ? 'translate-x-4' : 'translate-x-0'
          }`}
        />
      </button>
    </div>
  )
}
