/**
 * 为什么存在：数据目录/预算、联网搜索、内部会话存储、账号管理同属"数据"域，
 * 聚合为一个设置 Tab，便于集中管理磁盘与账号相关配置。
 * 作用：渲染数据 Tab——配置文件路径、数据目录与预算、联网搜索、内部会话存储与账号管理区块。
 */
import { useCallback, useEffect, useState } from 'react'
import { Database, FolderOpen } from 'lucide-react'
import type { AppConfig } from '@shared/types'
import { Field } from '../Field'
import { useT } from '../../../i18n/useT'
import { InternalSessionConfigSection } from './InternalSessionSection'
import { AccountManagementSection } from './AccountManagementSection'

/** 数据 Tab：数据目录/预算、联网搜索、内部会话存储、账号管理 */
export function DataSection({
  local,
  setLocal
}: {
  local: AppConfig
  setLocal: (updater: AppConfig | ((prev: AppConfig) => AppConfig)) => void
}) {
  const t = useT()
  // 配置文件绝对路径（configStore.getFilePath，main config.ts:88）
  const [configPath, setConfigPath] = useState<string | null>(null)
  // 数据目录绝对路径（主进程 dataPaths.root；config.dataDir 只是 `./data` 标记）
  const [dataDir, setDataDir] = useState<string | null>(null)
  const [dataDirOpenFailed, setDataDirOpenFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    window.lunareclipse
      ?.getConfigFilePath()
      .then((p) => {
        if (!cancelled && p) setConfigPath(p)
      })
      .catch(() => {
        if (!cancelled) setConfigPath(null)
      })
    window.lunareclipse
      ?.getDataDir?.()
      .then((p) => {
        if (!cancelled) setDataDir(p)
      })
      .catch(() => {
        if (!cancelled) setDataDir(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  /** 打开数据目录：路径由主进程解析，这里只触发并如实反馈失败（不做静默吞掉） */
  const openDataDir = useCallback(async () => {
    const ok = await window.lunareclipse?.openDataDir?.()
    setDataDirOpenFailed(ok === false)
  }, [])

  return (
    <div className="space-y-5">
      {/* 配置文件路径（设置持久化位置，便于手工备份/迁移） */}
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <Database size={12} />
          <span>{t('settings.configFilePath')}</span>
        </div>
        <div className="rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2.5">
          <div className="text-caption text-fg-primary">{t('settings.configFilePathDesc')}</div>
          {configPath ? (
            <div className="mt-2 flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-btn bg-bg-base px-2.5 py-1.5 font-mono text-[11px] text-fg-secondary">
                {configPath}
              </code>
              <button
                onClick={() => void window.lunareclipse?.showItemInFolder(configPath)}
                className="flex shrink-0 items-center gap-1.5 rounded-btn border border-border-subtle px-2.5 py-1.5 text-caption text-fg-secondary transition-colors hover:bg-bg-muted hover:text-fg-primary"
                title={t('settings.openInFolder')}
              >
                <FolderOpen size={11} />
                {t('settings.openInFolder')}
              </button>
            </div>
          ) : (
            <div className="mt-2 text-caption text-fg-muted">{t('settings.configPathLoadFail')}</div>
          )}
        </div>
      </section>

      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <Database size={12} />
          <span>{t('settings.dataBudget')}</span>
        </div>
        <div className="space-y-3">
          <Field label={t('settings.dataDir')}>
            {/*
              为什么显示主进程解析出的绝对路径而不是 config.dataDir：后者是可移植标记 `./data`
              （相对锚点），既看不出真实位置，也没法交给「在文件夹中显示」（那条通道要求路径在
              允许根目录内，数据目录通常在 exe 旁 → 会被拒掉，表现就是点了没反应）。
            */}
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={dataDir ?? ''}
                readOnly
                title={t('settings.dataDirReadonly')}
                placeholder={dataDir === null ? t('settings.dataDirLoadFail') : ''}
                className="min-w-0 flex-1 cursor-not-allowed rounded-btn border border-border bg-bg-elevated px-3 py-2 font-mono text-[11px] text-fg-secondary focus:border-accent focus:outline-none"
              />
              <button
                onClick={() => void openDataDir()}
                disabled={!dataDir}
                className="flex shrink-0 items-center gap-1.5 rounded-btn border border-border-subtle px-2.5 py-2 text-caption text-fg-secondary transition-colors hover:bg-bg-muted hover:text-fg-primary disabled:opacity-40"
                title={t('settings.openDataDir')}
              >
                <FolderOpen size={11} />
                {t('settings.openInFolder')}
              </button>
            </div>
            {dataDirOpenFailed && (
              <p className="mt-1 text-[10px] text-danger">{t('settings.openDataDirFail')}</p>
            )}
          </Field>
          <div className="flex items-center justify-between rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2.5">
            <div className="text-body text-fg-primary">{t('settings.webSearch')}</div>
            <button
              onClick={() => setLocal({ ...local, webSearchEnabled: !local.webSearchEnabled })}
              role="switch"
              aria-checked={local.webSearchEnabled}
              aria-label={t('settings.webSearch')}
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                local.webSearchEnabled ? 'bg-accent' : 'bg-bg-muted'
              }`}
              title={local.webSearchEnabled ? t('settings.clickDisable') : t('settings.clickEnable')}
            >
              <span
                className={`absolute left-[2px] top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                  local.webSearchEnabled ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
          {local.webSearchEnabled && (
            <div className="rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2.5 space-y-2">
              <div className="text-body text-fg-primary">{t('settings.bochaKey')}</div>
              <input
                type="password"
                value={local.bochaApiKey ?? ''}
                onChange={(e) => setLocal({ ...local, bochaApiKey: e.target.value })}
                placeholder={t('settings.bochaPlaceholder')}
                className="w-full rounded-btn border border-border bg-bg-elevated px-3 py-2 text-body text-fg-primary placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
              <div className="text-caption text-fg-muted pt-1 border-t border-border-subtle">
                {t('settings.searchSources')}：<br />
                <span className="text-fg-secondary">{t('settings.searchGeneral')}：</span>auto / bocha / baidu / bing / duckduckgo / custom <br />
                <span className="text-fg-secondary">{t('settings.searchCommunity')}：</span>zhihu / douban / bilibili / tieba / weibo <br />
                <span className="text-fg-secondary">{t('settings.searchWiki')}：</span>baike / moegirl <br />
                <span className="text-fg-secondary">{t('settings.searchClassic')}：</span>gushiwen
              </div>
            </div>
          )}

          {/* 时间与位置感知开关：默认开启（0.54.0 起；老配置由 config-store 迁移补齐），
              关闭后停用系统定位链路——隐私口径不变：坐标不落日志/记忆/缓存 */}
          <div className="flex items-center justify-between rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-body text-fg-primary">{t('settings.preciseLocation')}</div>
            </div>
            <button
              onClick={() =>
                setLocal((prev) => ({
                  ...prev,
                  geo: { ...(prev.geo ?? {}), preciseLocationEnabled: !(prev.geo?.preciseLocationEnabled ?? false) }
                }))
              }
              role="switch"
              aria-checked={local.geo?.preciseLocationEnabled ?? false}
              aria-label={t('settings.preciseLocation')}
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                local.geo?.preciseLocationEnabled ? 'bg-accent' : 'bg-bg-muted'
              }`}
              title={
                local.geo?.preciseLocationEnabled
                  ? t('settings.clickDisable')
                  : t('settings.clickEnable')
              }
            >
              <span
                className={`absolute left-[2px] top-1/2 h-4 w-4 -translate-y-1/2 rounded-full bg-white shadow-sm transition-transform duration-200 ${
                  local.geo?.preciseLocationEnabled ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        </div>
      </section>

      {/* 内部会话存储：全系统唯一的上下文 / RAW 统一预算入口（换档阈值 = 历史截断窗口 = RAW 封口） */}
      <InternalSessionConfigSection />

      {/* 写前备份区：上限设置 + 最近备份列表（可复原） */}
      <BackupSection local={local} setLocal={setLocal} />

      {/* 账号管理：改密码 + 清理本机工作域（数据清理唯一入口）+ 注销账号（默认保留记忆数据） */}
      <AccountManagementSection />
    </div>
  )
}

interface BackupListItem {
  id: string
  session: string
  tool: string
  createdAt: number
  originalPath: string
  kind: 'file' | 'dir'
  size: number
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

function BackupSection({
  local,
  setLocal
}: {
  local: AppConfig
  setLocal: (updater: AppConfig | ((prev: AppConfig) => AppConfig)) => void
}) {
  const t = useT()
  const [backups, setBackups] = useState<BackupListItem[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null)
  const maxBytes = typeof local.backupMaxBytes === 'number' && local.backupMaxBytes > 0 ? local.backupMaxBytes : 5 * 1024 * 1024 * 1024
  const maxGB = Math.max(0.1, Math.round((maxBytes / (1024 * 1024 * 1024)) * 100) / 100)

  const refresh = useCallback(async () => {
    try {
      const res = await window.lunareclipse?.backupList?.({ limit: 80 })
      if (res?.ok) {
        setBackups(res.backups ?? [])
        setLoadError(null)
      } else {
        setLoadError(res?.error ?? 'load failed')
      }
    } catch (err) {
      setLoadError((err as Error).message)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const restore = useCallback(
    async (id: string) => {
      setRestoringId(id)
      setRestoreMsg(null)
      try {
        const res = await window.lunareclipse?.backupRestore?.(id)
        if (res?.ok) {
          setRestoreMsg(`已复原：${res.restoredPath ?? ''}`)
          await refresh()
        } else {
          setRestoreMsg(`复原失败：${res?.error ?? ''}`)
        }
      } catch (err) {
        setRestoreMsg(`复原失败：${(err as Error).message}`)
      } finally {
        setRestoringId(null)
      }
    },
    [refresh]
  )

  return (
    <section>
      <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
        <Database size={12} />
        <span>{t('settings.backupSection')}</span>
      </div>
      <div className="space-y-3">
        <Field label={t('settings.backupMaxGB')}>
          <input
            type="number"
            min="0.1"
            step="0.5"
            value={maxGB}
            onChange={(e) => {
              const v = Number(e.target.value)
              if (!Number.isFinite(v) || v <= 0) return
              setLocal({ ...local, backupMaxBytes: Math.round(v * 1024 * 1024 * 1024) })
            }}
            className="w-full rounded-btn border border-border bg-bg-base px-3 py-2 text-body text-fg-primary focus:border-accent focus:outline-none"
          />
        </Field>
        <div className="text-caption text-fg-muted">{t('settings.backupDesc')}</div>
        <div className="rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2.5 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body text-fg-primary">{t('settings.backupList')}</span>
            <button
              onClick={() => void refresh()}
              className="rounded-btn border border-border-subtle px-2 py-0.5 text-caption text-fg-secondary hover:bg-bg-muted"
            >
              {t('settings.backupRefresh')}
            </button>
          </div>
          {loadError && <div className="text-[10px] text-danger">{loadError}</div>}
          {restoreMsg && <div className="text-[10px] text-fg-secondary">{restoreMsg}</div>}
          {backups.length === 0 ? (
            <div className="text-caption text-fg-muted">{t('settings.backupEmpty')}</div>
          ) : (
            <div className="max-h-60 space-y-1 overflow-y-auto">
              {backups.map((b) => (
                <div
                  key={b.id}
                  className="flex items-center gap-2 rounded-btn bg-bg-base/60 px-2 py-1 text-[11px]"
                >
                  <span className="shrink-0 tabular-nums text-fg-muted">
                    {new Date(b.createdAt).toLocaleString()}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-fg-secondary" title={`${b.tool} · ${b.originalPath}`}>
                    {b.tool} · {b.originalPath}
                  </span>
                  <span className="shrink-0 text-fg-muted">{formatBytes(b.size)}</span>
                  <button
                    disabled={restoringId !== null}
                    onClick={() => void restore(b.id)}
                    className="shrink-0 rounded-btn border border-border-subtle px-1.5 py-0.5 text-caption text-accent hover:bg-bg-muted disabled:opacity-50"
                    title={b.id}
                  >
                    {restoringId === b.id ? t('settings.backupRestoring') : t('settings.backupRestore')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}