/**
 * 限制面板（**设置页与房间授权页共用的同一个组件**）。
 *
 * 现状（限制体系收敛后）：除「可能清空数据的危险命令」黑名单外，不再有逐项授权、
 * 不再有告知义务确认、不再有「哪些永远开不了」的清单——那些内容本身就是在把
 * 「月蚀不能做什么」写进产品里。面板因此只保留两件事：
 * 1. 一句现状说明（唯一拦截 = 黑名单，且不可关闭）；
 * 2. 审计尾部（每次放行/拒绝各落一行，方便回看发生过什么）。
 *    审计**按次运行留存**：启动时清空、退出时清理（主进程 `audit-log#clearAuditLog`），
 *    所以这里看到的永远只有「本次开启之后」的记录，不跨运行累积。
 *
 * 不删理由：审计是唯一能回答「刚才那条命令为什么被拦」的地方；删掉面板等于把
 * 黑名单拦截变成静默行为。`focusKey` 仍保留在签名里，供设置页/采集器沿用原来的
 * 跳转入口（新面板没有可聚焦的能力行，参数被忽略）。
 */
import { useCallback, useEffect, useState } from 'react'
import type { AuditEntry } from '@shared/types'
import { useT } from '../../i18n/useT'

/** 审计尾部展示条数（够看清最近发生了什么，又不把 DOM 撑大） */
const AUDIT_TAIL = 50

/** 兼容既有 import：范围解析的唯一实现在 `./scope-input` */
export { splitScopeLines } from './scope-input'

/** 时间戳 → `YYYY-MM-DD HH:MM`（只依赖入参，不读当前时刻） */
export function formatStamp(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function SecurityPanel(_props: { focusKey?: string }) {
  const t = useT()
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [loadFailed, setLoadFailed] = useState(false)

  const refreshAudit = useCallback(async () => {
    try {
      const a = await window.lunareclipse?.securityListAudit?.(AUDIT_TAIL)
      if (a?.ok) setAudit((a.entries ?? []) as AuditEntry[])
      else setLoadFailed(true)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void refreshAudit()
  }, [refreshAudit])

  return (
    <div className="space-y-3">
      {loadFailed && (
        <p className="text-[11px] text-danger" role="alert">
          {t('security.loadFailed')}
        </p>
      )}

      {/* 审计：唯一能回答「刚才为什么被拦」的地方 */}
      <section className="rounded-card border-2 border-border-subtle bg-bg-surface p-2.5">
        <div className="mb-1.5 flex items-baseline gap-2">
          <span className="font-mono text-micro tracking-wider text-fg-muted">{t('security.audit.title')}</span>
          <span className="text-[10px] text-fg-muted/70">{t('security.audit.hint')}</span>
        </div>
        {audit.length === 0 ? (
          <p className="text-[11px] text-fg-muted">{t('security.audit.empty')}</p>
        ) : (
          <ul className="space-y-1">
            {[...audit].reverse().map((e, i) => (
              <li key={`${e.id}-${i}`} className="text-micro leading-5">
                <span className="text-fg-muted">{formatStamp(e.ts)}</span>
                <span className={`ml-1.5 ${e.decision === 'allow' ? 'text-success' : 'text-danger'}`}>
                  {e.decision === 'allow' ? t('security.audit.allow') : t('security.audit.deny')}
                </span>
                <span className="ml-1.5 font-mono text-fg-secondary">{e.action}</span>
                <span className="ml-1.5 text-fg-muted">{e.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
