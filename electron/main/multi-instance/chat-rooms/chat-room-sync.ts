/**
 * @category 多实例
 * @summary 聊天室 sync 信封采纳规则（室主全量同步 / 成员更新 / 系统频道刷新）
 */
import type { LanPeer } from '../lan/lan-types'
import type { ChatRoomInfo } from './chat-room-types'

export type RoomSyncDecision = 'none' | 'accept' | 'system-refresh'

export function evaluateRoomSync(args: {
  incoming: ChatRoomInfo
  existing: ChatRoomInfo | null
  fromDevice: string
  myDevice: string | null
  roster: LanPeer[]
}): RoomSyncDecision {
  const { incoming, existing, fromDevice, myDevice, roster } = args
  if (incoming.isSystem) {
    if (!existing?.isSystem) return 'none'
    if (!fromDevice || !roster.some((p) => p.deviceId === fromDevice)) return 'none'
    return 'system-refresh'
  }
  if (!myDevice || !incoming.members.some((m) => m.deviceId === myDevice && !m.isAi)) return 'none'
  if (!fromDevice) return 'none'
  const fromOwner = !!incoming.ownerDeviceId && incoming.ownerDeviceId === fromDevice
  const trustedOwnerSync =
    fromOwner && (!existing || existing.ownerDeviceId === incoming.ownerDeviceId || incoming.updatedAt > existing.updatedAt)
  const memberUpdateSync =
    !!existing &&
    !fromOwner &&
    existing.ownerUid === incoming.ownerUid &&
    existing.ownerDeviceId === incoming.ownerDeviceId &&
    existing.members.some((m) => !m.isAi && m.deviceId === fromDevice) &&
    incoming.updatedAt > existing.updatedAt
  return trustedOwnerSync || memberUpdateSync ? 'accept' : 'none'
}