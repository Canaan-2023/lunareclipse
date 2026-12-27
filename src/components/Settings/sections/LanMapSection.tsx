/**
 * 为什么存在：交接单 §6⑤ 与 B2 要求「局域网节点管理 UI：启停 + 链接可视化 + 路径与被拒原因」。
 * 局域网默认开启但只绑 127.0.0.1（0.54.0 起；0.52.9~0.53.21 是默认关闭），用户需要一个可见入口
 * 来决定是否关掉/改成跨机监听，并看清「谁连着谁、数据按哪条路径走、在哪一跳被拒」。
 * 作用：局域网管理区——开关 + 拓扑地图（环形布局 SVG）+ 节点表 + 路径记录（含被拒原因）。
 * 不删理由：删掉即 LAN 只有配置项、没有管理面；AI 侧 `lan_control` 与用户侧开关共用同一配置。
 */
import { useState, useEffect, useCallback } from 'react'
import { Network, RefreshCw, Power, Copy, Check } from 'lucide-react'
import { useT } from '../../../i18n/useT'
import { useTransientTimer } from '../../../hooks/useTransientTimer'
import { copyText } from '../../../utils/clipboard'

/** 节点键 = 设备 UUID（对外账号） */
type NodeKey = string

interface NodeView {
  uid: NodeKey
  role: 'master' | 'satellite' | 'standalone'
  online: boolean
  lastSeen: number | null
  latencyMs: number | null
  forwardWilling: boolean
}

interface TraceView {
  pathId: string
  from: NodeKey
  to: NodeKey
  path: NodeKey[]
  perHopStatus: Array<{ uid: NodeKey; state: string }>
  failureReason?: string
  rejectedBy?: NodeKey
  createdAt: number
}

/** 节点键展示：设备 UUID 取前 8 位 */
function keyLabel(key: NodeKey): string {
  return key.length > 8 ? key.slice(0, 8) : key
}

const MAP = 280
const R = 104

export function LanMapSection() {
  const t = useT()
  const [status, setStatus] = useState({ enabled: false, running: false, nodeCount: 0 })
  const [device, setDevice] = useState<{
    /** 磁盘上的 UUID：下次启动生效的身份（改过未重启时与 activeDeviceId 不同） */
    deviceId: string
    /** 本次运行实际在用的 UUID */
    activeDeviceId: string
    pendingRestart: boolean
    createdAt: string
    /** 撞机：最近一次听到同 UUID 的对端（复制安装目录/克隆系统会带出同一份 node.json） */
    duplicateUuid: { lanIp: string; lanPort: number; at: number } | null
    nearby: Array<{ deviceId: string; 用户名: string; online: boolean; lanIp: string | null; lanPort: number }>
  }>({ deviceId: '', activeDeviceId: '', pendingRestart: false, createdAt: '', duplicateUuid: null, nearby: [] })
  const [nodes, setNodes] = useState<NodeView[]>([])
  const [links, setLinks] = useState<Array<{ from: NodeKey; to: NodeKey }>>([])
  const [traces, setTraces] = useState<TraceView[]>([])
  const [busy, setBusy] = useState(false)
  // 启停后的延迟回读计时器：卸载时取消，避免对已卸载组件 setState
  const { schedule: scheduleRefresh } = useTransientTimer()
  // 复制本机 UUID 的「已复制」反馈：独立槽位（与上面的延迟回读互不打断）
  const { schedule: scheduleCopiedReset } = useTransientTimer()
  const [copied, setCopied] = useState(false)

  /** 复制本机 UUID（对外账号）：局域网邀请/排障都要它，避免手选一长串字符 */
  const copyDeviceId = useCallback(async () => {
    if (!device.deviceId) return
    const ok = await copyText(device.deviceId)
    if (!ok) return
    setCopied(true)
    scheduleCopiedReset(() => setCopied(false), 1500)
  }, [device.deviceId, scheduleCopiedReset])

  // ===== 设备 UUID 编辑（本机账号）=====
  const [editingId, setEditingId] = useState(false)
  const [draftId, setDraftId] = useState('')
  const [idError, setIdError] = useState('')
  const [idNote, setIdNote] = useState('')

  const startEdit = useCallback(() => {
    setDraftId(device.deviceId)
    setIdError('')
    setIdNote('')
    setEditingId(true)
  }, [device.deviceId])

  const cancelEdit = useCallback(() => {
    setEditingId(false)
    setIdError('')
  }, [])

  /** 保存新 UUID：格式在前端先挡一次（主进程还会用同一套规则再校验），成功后如实提示需重启 */
  const saveDeviceId = useCallback(async () => {
    const value = draftId.trim()
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      setIdError(t('lan.idInvalid'))
      return
    }
    const res = await window.lunareclipse.lanSetDeviceId?.(value)
    if (!res?.ok) {
      setIdError(res?.error || t('lan.idSaveFail'))
      return
    }
    setIdError('')
    setEditingId(false)
    // 立刻把新值显示出来（磁盘值 = 下次启动的身份）；轮询回来也是同一个值，不会被旧值覆盖
    setDevice((prev) => ({
      ...prev,
      deviceId: res.deviceId ?? prev.deviceId,
      pendingRestart: !!res.restartRequired,
    }))
    setIdNote(res.restartRequired ? t('lan.idSavedRestart') : t('lan.idSaved'))
  }, [draftId, t])

  /**
   * 随机生成并**立即保存**（一键）：撞机（复制安装目录/克隆系统带出同一份 node.json）时，
   * 用户要的是一次点击换掉，不是「点生成 → 再点保存」两步。主进程 `setDeviceId('random')`
   * 就是这条路径（生成 + 校验 + 原子写 node.json），这里只负责反馈。
   */
  const regenerateDeviceId = useCallback(async () => {
    const res = await window.lunareclipse.lanSetDeviceId?.('random')
    if (!res?.ok) {
      setIdError(res?.error || t('lan.idSaveFail'))
      return
    }
    setIdError('')
    setEditingId(false)
    setDraftId(res.deviceId ?? '')
    // 新 UUID 必须当场看得见：以前这里只更新提示、不更新 deviceId，界面数字一动不动，
    // 用户只会认为「点了没随机出来」
    setDevice((prev) => ({
      ...prev,
      deviceId: res.deviceId ?? prev.deviceId,
      pendingRestart: !!res.restartRequired,
      // 撞机提示同时消掉：磁盘上的 UUID 已换，重启后即不再撞
      duplicateUuid: null,
    }))
    setIdNote(res.restartRequired ? t('lan.idRegeneratedRestart') : t('lan.idSaved'))
  }, [t])

  /** 只回读本机设备（UUID / 撞机 / 附近）：撞机是「有则显」的实时状态，值得轻量轮询 */
  const refreshDevice = useCallback(async () => {
    const api = window.lunareclipse
    if (!api?.lanGetDevice) return
    const d = await api.lanGetDevice()
    if (!d?.ok) return
    setDevice({
      deviceId: d.deviceId,
      activeDeviceId: d.activeDeviceId ?? d.deviceId,
      pendingRestart: !!d.pendingRestart,
      createdAt: d.createdAt,
      duplicateUuid: d.duplicateUuid ?? null,
      nearby: d.nearby,
    })
  }, [])

  const refresh = useCallback(async () => {
    const api = window.lunareclipse
    if (!api?.lanGetStatus) return
    const s = await api.lanGetStatus()
    if (s?.ok) setStatus({ enabled: s.enabled, running: s.running, nodeCount: s.nodeCount })
    // 0.56：本机设备 UUID（对外账号）+ 附近设备（UDP 发现，无需任何主机）
    await refreshDevice()
    const topo = await api.lanGetTopology()
    if (topo?.ok) {
      setNodes(topo.nodes)
      setLinks(topo.links)
    }
    const tr = await api.lanGetTraces()
    if (tr?.ok) setTraces(tr.traces as TraceView[])
  }, [refreshDevice])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    // 5s 一次：撞机出现/消失（对端重启或换号）不必重开设置页才能看到
    const id = setInterval(() => {
      void refreshDevice()
    }, 5_000)
    return () => clearInterval(id)
  }, [refreshDevice])

  const toggle = async () => {
    const api = window.lunareclipse
    if (!api?.lanSetEnabled) return
    setBusy(true)
    await api.lanSetEnabled(!status.enabled)
    // 起停由主进程配置订阅异步落地，稍后回读（计时器随组件卸载取消）
    scheduleRefresh(() => {
      void refresh()
      setBusy(false)
    }, 500)
  }

  const pos = (uid: NodeKey) => {
    const i = nodes.findIndex((n) => n.uid === uid)
    const n = Math.max(1, nodes.length)
    const a = (2 * Math.PI * i) / n - Math.PI / 2
    return { x: MAP / 2 + R * Math.cos(a), y: MAP / 2 + R * Math.sin(a) }
  }

  const badge = (n: NodeView) =>
    n.online ? (n.forwardWilling ? 'text-success' : 'text-warning') : 'text-fg-muted'

  return (
    <div className="space-y-5">
      {/* ===== 开关与状态 ===== */}
      <section>
        <div className="mb-3 flex items-center gap-2 text-caption uppercase tracking-wider text-fg-muted">
          <Network size={12} />
          {t('lan.title')}
        </div>
        <div className="flex items-center justify-between rounded-card border border-border-subtle bg-bg-elevated px-3 py-3">
          <div className="space-y-1">
            <div className="text-body text-fg-primary">
              {status.enabled ? t('lan.enabled') : t('lan.disabled')}
            </div>
            <div className="text-[11px] text-fg-muted">
              {t('lan.nodes')}: {status.nodeCount}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void refresh()}
              className="rounded-btn border border-border-subtle px-3 py-2 text-caption text-fg-secondary transition-all duration-150 active:scale-95 hover:border-accent/50"
              title={t('lan.refresh')}
            >
              <RefreshCw size={12} />
            </button>
            <button
              onClick={() => void toggle()}
              disabled={busy}
              className={`flex items-center gap-2 rounded-btn px-3 py-2 text-caption transition-all duration-150 active:scale-95 disabled:opacity-40 ${
                status.enabled ? 'bg-bg-muted text-fg-secondary' : 'bg-accent text-accent-fg'
              }`}
            >
              <Power size={12} />
              {status.enabled ? t('lan.toggleOff') : t('lan.toggleOn')}
            </button>
          </div>
        </div>
      </section>

      {/* ===== 本机账号（设备 UUID）：对外账号，可复制、可改（改后需重启） ===== */}
      <section>
        <div className="mb-2 text-caption uppercase tracking-wider text-fg-muted">{t('lan.device')}</div>
        <div className="rounded-card border border-border-subtle bg-bg-elevated px-3 py-2.5">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-secondary">
              {device.deviceId || '—'}
            </span>
            {copied && <span className="shrink-0 text-[10px] text-success">{t('lan.copiedId')}</span>}
            {device.deviceId && (
              <button
                onClick={() => void copyDeviceId()}
                title={copied ? t('lan.copiedId') : t('lan.copyDeviceId')}
                aria-label={t('lan.copyDeviceId')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[4px] text-fg-muted transition-all duration-150 hover:text-accent active:scale-90"
              >
                {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
              </button>
            )}
            <button
              onClick={() => void regenerateDeviceId()}
              title={t('lan.randomIdHint')}
              className="shrink-0 rounded-btn border border-border-subtle px-2 py-1 text-[10px] text-fg-secondary transition-colors hover:bg-bg-muted hover:text-fg-primary"
            >
              {t('lan.randomId')}
            </button>
            <button
              onClick={() => (editingId ? cancelEdit() : startEdit())}
              className="shrink-0 rounded-btn border border-border-subtle px-2 py-1 text-[10px] text-fg-secondary transition-colors hover:bg-bg-muted hover:text-fg-primary"
            >
              {editingId ? t('lan.cancel') : t('lan.editId')}
            </button>
          </div>

          {device.pendingRestart && (
            <div className="mt-1.5 text-[10px] leading-relaxed text-fg-muted">
              {t('lan.pendingIdHint')}
              <span className="ml-1 font-mono text-fg-secondary">{device.activeDeviceId}</span>
            </div>
          )}

          {/* 撞机：听到同 UUID 的对端（复制安装目录/克隆系统）。不提示的话，用户只会觉得「对方明明开着却看不到我」 */}
          {device.duplicateUuid && (
            <div className="mt-2 rounded-btn border border-warning/40 bg-warning/10 px-2.5 py-2 text-[10px] leading-relaxed text-warning">
              <div>{t('lan.dupUuid')}</div>
              <div className="mt-0.5 font-mono opacity-80">
                {device.duplicateUuid.lanIp}:{device.duplicateUuid.lanPort}
              </div>
              <button
                onClick={() => void regenerateDeviceId()}
                className="mt-1 rounded-btn border border-warning/50 px-2 py-0.5 text-[10px] text-warning transition-colors hover:bg-warning/15"
              >
                {t('lan.dupUuidFix')}
              </button>
            </div>
          )}

          {editingId && (
            <div className="mt-2 space-y-1.5 border-t border-border-subtle pt-2">
              <input
                value={draftId}
                onChange={(e) => {
                  setDraftId(e.target.value)
                  setIdError('')
                }}
                spellCheck={false}
                aria-label={t('lan.device')}
                className="w-full rounded-btn border border-border bg-bg-base px-2.5 py-1.5 font-mono text-[11px] text-fg-primary focus:border-accent focus:outline-none"
              />
              {idError && <div className="text-[10px] text-danger">{idError}</div>}
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => void saveDeviceId()}
                  className="rounded-btn bg-accent px-2.5 py-1 text-[10px] text-accent-fg transition-all active:scale-95"
                >
                  {t('lan.saveId')}
                </button>
                {/* 这里只做「手动填一个已知 UUID」；换随机值走上面那个一键按钮（生成即保存） */}
                <span className="text-[10px] text-fg-muted">{t('lan.idHint')}</span>
              </div>
            </div>
          )}

          {idNote && <div className="mt-1.5 text-[10px] text-success">{idNote}</div>}
        </div>
      </section>

      {/* ===== 附近设备（0.56 无中心发现）：每台设备平等广播，无主从 ===== */}
      <section>
        <div className="mb-2 text-caption uppercase tracking-wider text-fg-muted">{t('lan.nearby')}</div>
        {device.nearby.length === 0 ? (
          <div className="rounded-card border border-border-subtle bg-bg-elevated px-3 py-4 text-center text-caption text-fg-muted">
            {t('lan.noNearby')}
          </div>
        ) : (
          <div className="space-y-1.5">
            {device.nearby.map((n) => (
              <div
                key={n.deviceId}
                className="flex items-center justify-between rounded-card border border-border-subtle bg-bg-elevated px-3 py-2"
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
      </section>

      {/* ===== 拓扑地图 ===== */}
      <section>
        <div className="mb-3 text-caption uppercase tracking-wider text-fg-muted">{t('lan.map')}</div>
        {nodes.length === 0 ? (
          <div className="rounded-card border border-border-subtle bg-bg-elevated px-3 py-6 text-center text-caption text-fg-muted">
            {t(status.running ? 'lan.noNodes' : 'lan.noNodesOff')}
          </div>
        ) : (
          <div className="rounded-card border border-border-subtle bg-bg-elevated p-2">
            <svg viewBox={`0 0 ${MAP} ${MAP}`} className="w-full" style={{ maxHeight: 300 }}>
              {links.map((l, i) => {
                const a = pos(l.from)
                const b = pos(l.to)
                return (
                  <line
                    key={`${l.from}-${l.to}-${i}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke="currentColor"
                    className="text-border"
                    strokeWidth={1}
                  />
                )
              })}
              {nodes.map((n) => {
                const p = pos(n.uid)
                return (
                  <g key={String(n.uid)}>
                    <circle cx={p.x} cy={p.y} r={16} fill="currentColor" className={badge(n)} opacity={0.15} />
                    <circle cx={p.x} cy={p.y} r={16} fill="none" stroke="currentColor" className={badge(n)} strokeWidth={1.5} />
                    <text x={p.x} y={p.y + 4} textAnchor="middle" fontSize={11} fill="currentColor" className="text-fg-primary">
                      {keyLabel(n.uid)}
                    </text>
                  </g>
                )
              })}
            </svg>
            <div className="mt-2 space-y-1">
              {nodes.map((n) => (
                <div key={String(n.uid)} className="flex items-center justify-between text-[11px] text-fg-muted">
                  <span>
                    <span className={badge(n)}>●</span> {keyLabel(n.uid)}
                    {n.latencyMs != null ? ` · ${n.latencyMs}ms` : ''}
                  </span>
                  <span>{n.forwardWilling ? t('lan.willing') : t('lan.notWilling')}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* ===== 路径记录 ===== */}
      <section>
        <div className="mb-3 text-caption uppercase tracking-wider text-fg-muted">{t('lan.traces')}</div>
        {traces.length === 0 ? (
          <div className="rounded-card border border-border-subtle bg-bg-elevated px-3 py-4 text-center text-caption text-fg-muted">
            {t('lan.noTraces')}
          </div>
        ) : (
          <div className="space-y-2">
            {[...traces].reverse().slice(0, 20).map((tr) => (
              <div key={tr.pathId} className="rounded-card border border-border-subtle bg-bg-elevated px-3 py-2">
                <div className="flex items-center justify-between text-caption text-fg-secondary">
                  <span>
                    {keyLabel(tr.from)} → {keyLabel(tr.to)}
                  </span>
                  <span className="text-[11px] text-fg-muted">{tr.path.map(keyLabel).join(' → ')}</span>
                </div>
                <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-fg-muted">
                  {tr.perHopStatus.map((h) => (
                    <span key={String(h.uid)} className={h.state === 'rejected' || h.state === 'failed' ? 'text-danger' : ''}>
                      {keyLabel(h.uid)}:{h.state}
                    </span>
                  ))}
                </div>
                {tr.failureReason && (
                  <div className="mt-1 text-[11px] text-danger">
                    {tr.rejectedBy != null ? `${t('lan.rejectedBy')} ${keyLabel(tr.rejectedBy)}：` : ''}
                    {tr.failureReason}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
