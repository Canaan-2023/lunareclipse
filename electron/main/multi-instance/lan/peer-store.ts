/**
 * 为什么存在：对端身份与花名册变化慢，落盘可避免每次重启重复广播发现与拉取。
 * 作用：读写 federation/peers.json 与 roster-cache.json，提供在线对端与花名册的查询/删除/刷新。
 *
 * 0.57 主键：peers 表以设备 UUID（唯一对外身份）为键，不存在按 uid 寻址。
 * 缺设备 UUID 的旧记录直接忽略（协议里没有区分同 uid 多设备的依据）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { renameFileWithRetry } from '../../utils/atomic-write'
import { join } from 'path'
import { isValidDeviceId } from '../node-identity'
import type { LanPeer } from './lan-types'

/**
 * 局域网对端表持久化（federation/ 目录，不在 oplog 同步白名单内）：
 * - roster-cache.json：全员名册（含 UDP 装备的 lanIp/lanPort/online），拉取后写缓存
 * - peers.json：本机已知直连对端（键 = 设备 UUID）
 * 崩溃安全：每次整文件覆写（写临时文件再 rename，避免半写 JSON）。
 */
export interface RosterCache {
  fetchedAt: string
  items: LanPeer[]
}

interface PeersFile {
  updatedAt: string
  peers: Record<string, LanPeer>
}

export class LanPeerStore {
  private readonly federationDir: string
  private rosterPath: string
  private peersPath: string

  constructor(root: string) {
    this.federationDir = join(root, 'federation')
    this.rosterPath = join(this.federationDir, 'roster-cache.json')
    this.peersPath = join(this.federationDir, 'peers.json')
    mkdirSync(this.federationDir, { recursive: true })
  }

  // ===== roster-cache（名册快照） =====

  loadRosterCache(): RosterCache | null {
    try {
      if (!existsSync(this.rosterPath)) return null
      const raw = JSON.parse(readFileSync(this.rosterPath, 'utf-8')) as RosterCache
      if (!Array.isArray(raw.items)) return null
      // 缺设备 UUID 的旧名册条目直接丢弃：没有 UUID 的对端视为不兼容
      return { ...raw, items: raw.items.filter((p): p is LanPeer => !!p && isValidDeviceId(p.deviceId)) }
    } catch {
      return null
    }
  }

  saveRosterCache(items: LanPeer[]): void {
    this.atomicWrite(this.rosterPath, { fetchedAt: new Date().toISOString(), items } satisfies RosterCache)
  }

  // ===== peers（本机直连对端，含最后活跃时间） =====

  /** 载入对端表：键只接受设备 UUID；缺 UUID 的旧记录忽略 */
  loadPeers(): Record<string, LanPeer> {
    try {
      if (!existsSync(this.peersPath)) return {}
      const raw = JSON.parse(readFileSync(this.peersPath, 'utf-8')) as PeersFile
      if (typeof raw.peers !== 'object' || raw.peers === null) return {}
      const out: Record<string, LanPeer> = {}
      for (const [, peer] of Object.entries(raw.peers)) {
        if (!peer || typeof peer !== 'object' || !peer.deviceId) continue
        out[peer.deviceId] = peer.role ? peer : { ...peer, role: 'standalone' }
      }
      return out
    } catch {
      return {}
    }
  }

  /** 合并保存：保持已有 peer 的 lastSeen；只写有设备 UUID 的记录 */
  savePeers(peers: Record<string, LanPeer>): void {
    const prev = this.loadPeers()
    for (const peer of Object.values(peers)) {
      if (!peer.deviceId) continue
      const old = prev[peer.deviceId]
      if (old) peer.lastSeen = old.lastSeen ?? peer.lastSeen ?? null
      prev[peer.deviceId] = peer
    }
    this.atomicWrite(this.peersPath, { updatedAt: new Date().toISOString(), peers: prev } satisfies PeersFile)
  }

  /** 单点更新（直连成功 / 收到 hello / 心跳到达时写 lastSeen 与 online） */
  updatePeer(peer: LanPeer): void {
    if (!peer.deviceId) return
    const peers = this.loadPeers()
    peers[peer.deviceId] = { ...(peers[peer.deviceId] ?? {}), ...peer }
    this.atomicWrite(this.peersPath, { updatedAt: new Date().toISOString(), peers } satisfies PeersFile)
  }

  /** 按设备 UUID 查对端（唯一主键） */
  getPeerByAddress(deviceId: string): LanPeer | null {
    if (!deviceId) return null
    return this.loadPeers()[deviceId] ?? null
  }

  /** 按设备 UUID 找对端（同 getPeerByAddress；保留命名供调用方语义清晰） */
  getPeerByDevice(deviceId: string): LanPeer | null {
    return this.getPeerByAddress(deviceId)
  }

  listPeers(): LanPeer[] {
    return Object.values(this.loadPeers())
  }

  /** 由 roster 刷新，保留在线态与 lastSeen（roster 的 online 来自 UDP 发现，可合并）；缺 UUID 的项忽略 */
  applyRoster(items: LanPeer[]): void {
    const peers = this.loadPeers()
    for (const item of items) {
      if (!item.deviceId) continue
      peers[item.deviceId] = { ...item, lastSeen: peers[item.deviceId]?.lastSeen ?? item.lastSeen ?? null }
    }
    this.atomicWrite(this.peersPath, { updatedAt: new Date().toISOString(), peers } satisfies PeersFile)
  }

  /** peers.json 落盘（原子替换） */
  private atomicWrite(path: string, data: unknown): void {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
    // rename 在同一目录内原子替换；Windows 文件锁容错走公共助手（EPERM 重试 + 删目标兜底）
    renameFileWithRetry(tmp, path)
  }
}
