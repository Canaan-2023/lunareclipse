/**
 * 为什么存在：内部会话存储（双层会话 v11）的预算走 AppConfig 即时写入通道且需要生效值回显，
 * 独立设置区避免与 AppConfig 草稿保存互相影响。
 * 作用：渲染内部会话存储设置区——**全系统唯一的上下文 / RAW 统一预算输入**
 * （config.contextBudgetTokens，Token，默认 256000，改动即时写入）+ 生效值回显。
 *
 * 预算唯一性（0.56 收口）：上下文窗口、RAW 封口、内部会话换档是同一个数字。
 * 设置页曾经有三个入口——「角色 → 上下文窗口」、「记忆工作流 → RAW 记忆预算」（同一个 key
 * 的批量保存副本，该 Tab 因已无任何可配置项而整体删除）、这里的即时写入——三处互相覆盖。
 * 现在只剩这里一处可编辑，contextWindow 字段改由本预算派生（ConfigStore 统一重算）。
 * 只读常量（用户会话分片上限 500K）已移除：不可配置、也不是统计量。
 */
import { useState, useEffect } from 'react'
import { Database } from 'lucide-react'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import type { SessionSummaryEffectiveInfo } from '@shared/types'
import { Field } from '../Field'
import { useT } from '../../../i18n/useT'

/**
 * 内部会话存储（双层会话）
 * - 上下文/RAW 统一预算（config.contextBudgetTokens，单位 Token）可编辑：改动即时写入
 */
export function InternalSessionConfigSection() {
  const t = useT()
  const [contextBudgetTokens, setContextBudgetTokens] = useState<number>(DEFAULT_CONTEXT_BUDGET_TOKENS)
  const [effectiveInfo, setEffectiveInfo] = useState<SessionSummaryEffectiveInfo | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [appCfg, eff] = await Promise.all([
          window.lunareclipse.getConfig() as Promise<{ contextBudgetTokens?: number }>,
          window.lunareclipse.memoryWorkflowGetSessionSummaryEffective?.()
        ])
        if (!cancelled && typeof appCfg?.contextBudgetTokens === 'number' && appCfg.contextBudgetTokens > 0) {
          setContextBudgetTokens(appCfg.contextBudgetTokens)
        }
        if (!cancelled && eff) setEffectiveInfo(eff)
      } catch {
        // 拉取失败保持默认值，输入仍可用
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 上下文上限与 RAW 预算统一：直接写 config.contextBudgetTokens（单键增量合并，单位 Token）
  const applyBudgetTokens = async (v: number) => {
    if (!Number.isInteger(v) || v <= 0) return
    setContextBudgetTokens(v)
    setSaveState('idle')
    setErrorMsg(null)
    try {
      await window.lunareclipse.setConfig({ contextBudgetTokens: v })
      setSaveState('saved')
      // 生效值随模型窗口与 reserve 变化，写完重读一次（不是本地算，避免与主进程口径漂移）
      const eff = await window.lunareclipse.memoryWorkflowGetSessionSummaryEffective?.()
      if (eff) setEffectiveInfo(eff)
    } catch (err) {
      setSaveState('error')
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <section>
      <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
        <Database size={12} />
        <span>{t('settings.internalSessionBudget')}</span>
      </div>
      <div className="rounded-btn border border-border-subtle bg-bg-elevated p-3 space-y-3">
        <div className="text-caption text-fg-muted">
          {t('settings.internalSessionBudgetDesc')}
        </div>
        <Field label={t('settings.summaryBudgetChars')}>
          <input
            type="number"
            min="1"
            step="1000"
            value={contextBudgetTokens}
            onChange={(e) => {
              const v = Number(e.target.value)
              if (e.target.value && Number.isInteger(v) && v > 0) void applyBudgetTokens(v)
            }}
            className="w-full rounded-btn border border-border bg-bg-elevated px-3 py-2 text-body text-fg-primary focus:border-accent focus:outline-none"
          />
          <div className="mt-1 text-caption text-fg-muted">
            {t('settings.summaryBudgetCharsDesc')}
            {saveState === 'saved' && <span className="ml-2 text-accent">✓</span>}
            {saveState === 'error' && (
              <span className="ml-2 text-danger" title={errorMsg ?? ''}>✗</span>
            )}
          </div>
        </Field>
        {effectiveInfo && (
          <div className="flex items-center justify-between rounded-btn border border-border-subtle bg-bg-base px-3 py-2.5">
            <div className="text-caption text-fg-secondary">
              {t('internal.budgetEffective', { n: effectiveInfo.effective.toLocaleString() })}
            </div>
            <span className="text-caption text-fg-muted">
              {t('settings.summaryBudgetModelWindow', { n: effectiveInfo.modelWindow.toLocaleString() })}
            </span>
          </div>
        )}
      </div>
    </section>
  )
}
