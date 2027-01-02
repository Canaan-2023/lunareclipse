/**
 * 为什么存在：前端 AI / 后端 AI 两个设置 Tab 的模型配置项重复，且原先「服务端发现」「当前模型」
 * 「可用模型清单」三处都能选模型、加模型，用户反馈选项繁杂。抽成统一精简表单，两 Tab 共用。
 * 作用：服务商胶囊单选 → 连接两项 → 单一模型选择（可输入可下拉，带刷新/测试）→ 模型池快捷芯片
 * → 折叠的高级参数（Temperature / Max Tokens / 思考强度）。默认只露出最常用的连接与模型。
 */
import { useId, useMemo, useState } from 'react'
import { ChevronDown, RefreshCw, SlidersHorizontal, X } from 'lucide-react'
import type { LLMConfig, LLMProvider } from '@shared/types'
import { PROVIDER_PRESETS } from '@shared/types'
import { Field } from '../Field'
import { useT } from '../../../i18n/useT'
import { PROVIDERS, ReasoningEffortSelect } from './llmShared'

export interface LlmConfigFormProps {
  cfg: LLMConfig
  onPatch: (patch: Partial<LLMConfig>) => void
  onBaseURLChange: (url: string) => void
  onSwitchProvider: (p: LLMProvider) => void
  onDiscoverModels: () => void
  fetchingModels: boolean
  onTestConnection: () => void
  testing: boolean
  testResult: string | null
  discoveredModels: string[]
  availableModels: string[]
  onAddModel: (model: string) => void
  onRemoveModel: (model: string) => void
  modelPlaceholder?: string
}

const INPUT_CLASS =
  'w-full rounded-btn border border-border bg-bg-elevated px-3 py-2 text-body text-fg-primary placeholder:text-fg-muted focus:border-accent focus:outline-none'

export function LlmConfigForm({
  cfg,
  onPatch,
  onBaseURLChange,
  onSwitchProvider,
  onDiscoverModels,
  fetchingModels,
  onTestConnection,
  testing,
  testResult,
  discoveredModels,
  availableModels,
  onAddModel,
  onRemoveModel,
  modelPlaceholder
}: LlmConfigFormProps) {
  const t = useT()
  const datalistId = useId()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const preset = PROVIDER_PRESETS[cfg.provider] ?? PROVIDER_PRESETS.custom

  // 模型池 = 已保存清单（去重）；下拉建议再并入当前输入值与本轮服务端发现结果
  const modelPool = useMemo(() => {
    const out: string[] = []
    for (const m of availableModels) {
      const v = typeof m === 'string' ? m.trim() : ''
      if (v && !out.includes(v)) out.push(v)
    }
    return out
  }, [availableModels])

  const suggestions = useMemo(() => {
    const out = [...modelPool]
    const current = cfg.model.trim()
    if (current && !out.includes(current)) out.push(current)
    for (const m of discoveredModels) {
      if (m && !out.includes(m)) out.push(m)
    }
    return out
  }, [modelPool, cfg.model, discoveredModels])

  // 手动输入的新模型名在失焦/回车时并入模型池，让侧栏会话级模型切换也能看到它
  const commitModel = () => {
    const m = cfg.model.trim()
    if (m && !availableModels.includes(m)) onAddModel(m)
  }

  const testFailed = /^(失败|错误|未发现|Failed|Error|No models)/.test(testResult ?? '')

  return (
    <div className="space-y-4">
      {/* 服务商：胶囊单选（选项齐全但不占版面） */}
      <section>
        <div className="mb-2 text-caption text-fg-muted">{t('settings.provider')}</div>
        <div className="flex flex-wrap gap-1.5">
          {PROVIDERS.map((p) => {
            const active = cfg.provider === p.value
            return (
              <button
                key={p.value}
                type="button"
                onClick={() => onSwitchProvider(p.value)}
                title={PROVIDER_PRESETS[p.value].hint}
                className={`rounded-btn border px-2.5 py-1.5 text-caption transition-all duration-150 active:scale-95 ${
                  active
                    ? 'border-accent bg-accent/10 text-accent'
                    : 'border-border bg-bg-elevated text-fg-secondary hover:bg-bg-muted'
                }`}
              >
                {t(p.labelKey)}
              </button>
            )
          })}
        </div>
        <div className="mt-1.5 text-caption text-fg-muted">{preset.hint}</div>
      </section>

      {/* 连接 */}
      <div className="space-y-3">
        <Field label={t('settings.apiBaseUrl')}>
          <input
            type="text"
            value={cfg.baseURL}
            onChange={(e) => onBaseURLChange(e.target.value)}
            placeholder="https://api.openai.com/v1"
            className={INPUT_CLASS}
          />
        </Field>
        <Field label={t('settings.apiKey')}>
          <input
            type="password"
            value={cfg.apiKey}
            onChange={(e) => onPatch({ apiKey: e.target.value })}
            placeholder={preset.needsKey ? 'sk-...' : t('settings.apiKeyHint')}
            className={INPUT_CLASS}
          />
        </Field>
      </div>

      {/* 模型：单一选择入口（输入 + 下拉建议），旁边是刷新模型/测试连接 */}
      <section>
        <label
          htmlFor={`${datalistId}-model`}
          className="mb-1.5 block text-caption text-fg-secondary"
        >
          {t('settings.currentModel')}
        </label>
        <div className="flex gap-1.5">
          <input
            id={`${datalistId}-model`}
            type="text"
            list={datalistId}
            value={cfg.model}
            onChange={(e) => onPatch({ model: e.target.value })}
            onBlur={commitModel}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitModel()
                e.currentTarget.blur()
              }
            }}
            placeholder={modelPlaceholder ?? t('settings.manualAdd')}
            className={`${INPUT_CLASS} flex-1`}
          />
          <datalist id={datalistId}>
            {suggestions.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <button
            type="button"
            onClick={onDiscoverModels}
            disabled={fetchingModels}
            title={t('settings.fetchModelsTitle')}
            className="flex shrink-0 items-center justify-center rounded-btn border border-border bg-bg-elevated px-2.5 text-fg-secondary transition-all duration-150 hover:bg-bg-muted active:scale-95 disabled:opacity-50"
          >
            <RefreshCw size={13} className={fetchingModels ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={onTestConnection}
            disabled={testing}
            className="shrink-0 rounded-btn border border-border bg-bg-elevated px-3 py-2 text-caption text-fg-secondary transition-all duration-150 hover:bg-bg-muted active:scale-95 disabled:opacity-50"
          >
            {testing ? t('settings.testing') : t('settings.testConn')}
          </button>
        </div>
        {testResult && (
          <div className={`mt-1.5 text-caption ${testFailed ? 'text-danger' : 'text-accent'}`}>
            {testResult}
          </div>
        )}
        {modelPool.length > 0 && (
          <div className="mt-2">
            <div className="mb-1 text-[10px] uppercase tracking-wider text-fg-muted">
              {t('settings.modelList')}
            </div>
            <div className="flex flex-wrap gap-1">
              {modelPool.map((m) => {
                const active = cfg.model.trim() === m
                return (
                  <span
                    key={m}
                    className={`inline-flex items-center gap-1 rounded-btn border px-2 py-1 text-[11px] transition-colors ${
                      active
                        ? 'border-accent/40 bg-accent/10 text-accent'
                        : 'border-border-subtle bg-bg-elevated text-fg-secondary'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onPatch({ model: m })}
                      className="max-w-[220px] truncate"
                      title={m}
                    >
                      {m}
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveModel(m)}
                      title={t('settings.remove')}
                      className="text-fg-muted hover:text-danger"
                    >
                      <X size={10} />
                    </button>
                  </span>
                )
              })}
            </div>
          </div>
        )}
      </section>

      {/* 高级参数：默认折叠，减少首屏繁杂度 */}
      <section className="border-t border-border-subtle pt-3">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full items-center justify-between text-caption text-fg-secondary transition-colors hover:text-fg-primary"
        >
          <span className="flex items-center gap-1.5">
            <SlidersHorizontal size={12} />
            {t('settings.modelParams')}
          </span>
          <ChevronDown
            size={13}
            className={`transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
          />
        </button>
        {advancedOpen && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('settings.temperature')}>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="2"
                  value={cfg.temperature ?? ''}
                  onChange={(e) =>
                    onPatch({
                      temperature: e.target.value === '' ? undefined : Number(e.target.value)
                    })
                  }
                  placeholder="0.7"
                  className={INPUT_CLASS}
                />
              </Field>
              <Field label={t('settings.maxTokens')}>
                <input
                  type="number"
                  min="1"
                  value={cfg.maxTokens ?? ''}
                  onChange={(e) =>
                    onPatch({ maxTokens: e.target.value ? Number(e.target.value) : null })
                  }
                  placeholder={t('settings.unlimited')}
                  className={INPUT_CLASS}
                />
              </Field>
            </div>
            <ReasoningEffortSelect
              value={cfg.reasoningEffort}
              onChange={(v) => onPatch({ reasoningEffort: v })}
              baseURL={cfg.baseURL}
            />
            <label className="flex items-start gap-2 text-caption text-fg-secondary">
              <input
                type="checkbox"
                checked={cfg.visionEnabled !== false}
                onChange={(e) => onPatch({ visionEnabled: e.target.checked })}
                className="mt-0.5"
              />
              <span>{t('settings.visionEnabled')}</span>
            </label>
          </div>
        )}
      </section>
    </div>
  )
}
