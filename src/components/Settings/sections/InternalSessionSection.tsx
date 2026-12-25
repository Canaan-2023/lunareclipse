/**
 * 为什么存在：内部会话存储（双层会话 v11）走独立的 MonitorConfig 通道且含
 * 只读上限说明，独立设置区避免与 AppConfig 保存互相影响。
 * 作用：渲染内部会话存储设置区——rawMaxChars 即时写入、生效预算回显与错误提示。
 */
import { useState, useEffect } from 'react'
import { Database } from 'lucide-react'
import type { MonitorConfig } from '@shared/types'
import { Field } from '../Field'
import { useT } from '../../../i18n/useT'

/**
 * 内部会话存储（双层会话）
 * - 独立的 MonitorConfig 通道（memoryWorkflow:config:get/update），与 AppConfig 保存互不影响
 * - summaryBudgetChars 可编辑：改动即时写入（后端 updateConfig 深合并 sessionSummary）
 * - userShardMaxBytes 只读说明：500K 分片上限为代码内常量，防止误改导致分片行为异常
 */
export function InternalSessionConfigSection() {
  const t = useT()
  const [sessionSummaryCfg, setSessionSummaryCfg] = useState<MonitorConfig['sessionSummary'] | null>(null)
  const [rawMaxChars, setRawMaxChars] = useState<number>(20000)
  const [saveState, setSaveState] = useState<'idle' | 'saved' | 'error'>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [cfg, appCfg] = await Promise.all([
          window.lunareclipse.memoryWorkflowGetConfig(),
          window.lunareclipse.getConfig() as Promise<{ rawMaxChars?: number }>
        ])
        if (!cancelled && cfg?.sessionSummary) setSessionSummaryCfg(cfg.sessionSummary)
        if (!cancelled && typeof appCfg?.rawMaxChars === 'number' && appCfg.rawMaxChars > 0) {
          setRawMaxChars(appCfg.rawMaxChars)
        }
      } catch {
        // 拉取失败保持 null，展示"未加载"提示
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 上下文上限与 RAW 上限统一：直接写 config.rawMaxChars（单键增量合并，不碰其它配置）
  const applyRawMaxChars = async (v: number) => {
    if (!Number.isInteger(v) || v <= 0) return
    setRawMaxChars(v)
    setSaveState('idle')
    setErrorMsg(null)
    try {
      await window.lunareclipse.setConfig({ rawMaxChars: v })
      setSaveState('saved')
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
        {!sessionSummaryCfg ? (
          <div className="text-caption text-fg-muted">…</div>
        ) : (
          <>
            <Field label={t('settings.summaryBudgetChars')}>
              <input
                type="number"
                min="1"
                step="1000"
                value={rawMaxChars}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  if (e.target.value && Number.isInteger(v) && v > 0) void applyRawMaxChars(v)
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
            <div className="flex items-center justify-between rounded-btn border border-border-subtle bg-bg-base px-3 py-2.5">
              <div>
                <div className="text-body text-fg-primary">{t('settings.userShardMaxBytes')}</div>
                <div className="text-caption text-fg-muted">
                  {t('settings.userShardMaxBytesDesc', { n: sessionSummaryCfg.userShardMaxBytes })}
                </div>
              </div>
              <span className="text-caption text-fg-muted">
                {(sessionSummaryCfg.userShardMaxBytes / 1024).toLocaleString()} KB
              </span>
            </div>
          </>
        )}
      </div>
    </section>
  )
}