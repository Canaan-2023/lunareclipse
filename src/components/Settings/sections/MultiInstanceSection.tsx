/**
 * 为什么存在：0.56 取消主/分系统后，多设备协同不再有"主系统/接入码"这类中心概念，
 * 每台月蚀都是平等节点，靠局域网自动发现互相可见。
 * 作用：只读展示本机设备 UUID（对外账号）与附近设备列表；不再提供升级/接入/轮换入口。
 */
import { useState, useEffect } from 'react'
import { Network, RefreshCw } from 'lucide-react'
import { useT } from '../../../i18n/useT'

interface DeviceView {
  deviceId: string
  createdAt: string
  nearby: Array<{ deviceId: string; 用户名: string; online: boolean; lanIp: string | null; lanPort: number }>
}

/** 本机设备与附近设备（无主从：所有设备平等，自动发现） */
export function MultiInstanceSection() {
  const t = useT()
  const [device, setDevice] = useState<DeviceView>({ deviceId: '', createdAt: '', nearby: [] })

  const refresh = async () => {
    const api = window.lunareclipse
    if (!api?.lanGetDevice) return
    const d = await api.lanGetDevice()
    if (d?.ok) setDevice({ deviceId: d.deviceId, createdAt: d.createdAt, nearby: d.nearby })
  }

  useEffect(() => {
    void refresh()
  }, [])

  return (
    <div className="space-y-5">
      <section>
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
            <Network size={12} />
            <span>{t('settings.multi.title')}</span>
          </div>
          <button
            onClick={() => void refresh()}
            className="rounded-btn border border-border-subtle px-2 py-1 text-[11px] text-fg-muted transition-all duration-150 hover:border-accent/40 hover:text-accent active:scale-95"
            title={t('lan.refresh')}
          >
            <RefreshCw size={11} />
          </button>
        </div>

        {/* 本机设备：UUID 即对外账号 */}
        <div className="rounded-btn border border-border-subtle bg-bg-elevated p-3">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-fg-muted">{t('settings.multi.deviceId')}</div>
          <div className="select-all break-all font-mono text-[11px] leading-relaxed text-fg-primary">
            {device.deviceId || '—'}
          </div>
        </div>

        {/* 附近设备：自动发现，含已连接设备 */}
        <div className="mt-3">
          <div className="mb-2 text-[10px] uppercase tracking-wider text-fg-muted">{t('lan.nearby')}</div>
          {device.nearby.length === 0 ? (
            <div className="rounded-btn border border-border-subtle bg-bg-elevated px-3 py-4 text-center text-caption text-fg-muted">
              {t('lan.noNearby')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {device.nearby.map((n) => (
                <div
                  key={n.deviceId}
                  className="flex items-center justify-between rounded-btn border border-border-subtle bg-bg-elevated px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate text-caption text-fg-primary">{n.用户名}</div>
                    <div className="truncate font-mono text-[10px] text-fg-muted">{n.deviceId}</div>
                  </div>
                  <span className={`text-[10px] ${n.online ? 'text-accent' : 'text-fg-muted'}`}>
                    {n.online ? t('lan.online') : t('lan.offline')}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
