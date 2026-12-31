/**
 * 局域网管理 preload 域：状态 / 启停 / 拓扑 / 路径记录。
 * 为什么存在：渲染进程不能直连主进程服务；B2 的局域网地图 UI 需要这四个通道的数据。
 * 作用：把 `lan:*` 通道暴露为 `window.lunareclipse.lanXxx()`。
 */
import { ipcRenderer } from 'electron'

export interface LanNodeView {
  /** 节点键 = 设备 UUID */
  uid: string
  role: 'master' | 'satellite'
  online: boolean
  lastSeen: number | null
  latencyMs: number | null
  forwardWilling: boolean
}

export interface LanTraceView {
  pathId: string
  from: string
  to: string
  path: string[]
  perHopStatus: Array<{ uid: string; state: 'pending' | 'forwarded' | 'delivered' | 'rejected' | 'failed' }>
  failureReason?: string
  rejectedBy?: string
  createdAt: number
}

export interface LanDeviceView {
  deviceId: string
  用户名: string
  online: boolean
  lanIp: string | null
  lanPort: number
}

export const api = {
  lanGetStatus: () =>
    ipcRenderer.invoke('lan:getStatus') as Promise<{
      ok: boolean
      enabled: boolean
      running: boolean
      role: string
      nodeCount: number
    }>,
  /** 本机设备 UUID（对外账号）+ 撞机检测 + 附近设备（UDP 发现） */
  lanGetDevice: () =>
    ipcRenderer.invoke('lan:getDevice') as Promise<{
      ok: boolean
      /** 磁盘上的 UUID（下次启动生效的身份）；改过未重启时与 activeDeviceId 不同 */
      deviceId: string
      /** 本次运行实际在用的 UUID（广播/路由身份） */
      activeDeviceId: string
      pendingRestart: boolean
      createdAt: string
      duplicateUuid: { lanIp: string; lanPort: number; at: number } | null
      nearby: LanDeviceView[]
    }>,
  /** 改本机设备 UUID（下次启动生效；传 'random' 由主进程生成并保存新 UUID —— 撞机时就点这个） */
  lanSetDeviceId: (uuid: string) =>
    ipcRenderer.invoke('lan:setDeviceId', uuid) as Promise<{
      ok: boolean
      error?: string
      deviceId?: string
      restartRequired?: boolean
    }>,
  lanSetEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('lan:setEnabled', enabled) as Promise<{ ok: boolean; error?: string }>,
  lanGetTopology: () =>
    ipcRenderer.invoke('lan:getTopology') as Promise<{
      ok: boolean
      nodes: LanNodeView[]
      links: Array<{ from: string; to: string }>
    }>,
  lanGetTraces: () =>
    ipcRenderer.invoke('lan:getTraces') as Promise<{ ok: boolean; traces: LanTraceView[] }>
}
