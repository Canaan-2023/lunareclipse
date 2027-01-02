/**
 * @category 多实例
 * @summary master 模式本地名册组装（users.json 全体 + 分系统账本地址）
 */
import type { LanPeer } from './lan/lan-types'
import { LAN_DEFAULT_PORT } from './lan/lan-types'

export interface RosterUser {
  UID: number
  用户名: string
}

export interface RosterSatellite {
  uid: number
  lanIp?: string | null
  lanPort?: number | null
  status?: string
  lastSeen?: number | null
}

export interface RosterMasterLan {
  lanIp: string | null
  lanPort: number
}

export function buildLocalRoster(args: {
  users: RosterUser[]
  satellites: RosterSatellite[]
  masterLan: RosterMasterLan | null
  now: number
}): LanPeer[] {
  const { users, satellites, masterLan, now } = args
  const uidToSat = new Map(satellites.map((s) => [s.uid, s]))
  return users.map((u): LanPeer => {
    const sat = uidToSat.get(u.UID)
    if (!sat) {
      return {
        uid: u.UID,
        用户名: u.用户名,
        role: 'master',
        lanIp: masterLan?.lanIp ?? null,
        lanPort: masterLan?.lanPort ?? LAN_DEFAULT_PORT,
        online: masterLan != null,
        lastSeen: masterLan ? now : null
      }
    }
    return {
      uid: u.UID,
      用户名: u.用户名,
      role: 'satellite',
      lanIp: sat.lanIp ?? null,
      lanPort: sat.lanPort ?? LAN_DEFAULT_PORT,
      online: sat.status === 'active' && sat.lastSeen != null && now - sat.lastSeen < 90_000,
      lastSeen: sat.lastSeen ?? null
    }
  })
}