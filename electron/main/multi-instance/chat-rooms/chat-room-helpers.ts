/**
 * @category 多实例
 * @summary 聊天室成员判定、投递目标与已读水位纯工具（从 chat-room-service 拆出）
 */
import type { LanPeer } from '../lan/lan-types'
import type { ChatRoomInfo, ChatRoomMember, ChatRoomMessage } from './chat-room-types'
import type { ChatRoomReadState } from './chat-room-read-state-store'

/** 是否本机设备发出的消息：优先按设备 UUID 判定（同 uid 多设备互不算己），旧消息回退 uid。 */
export function isOwnMessage(m: ChatRoomMessage, myDevice: string, uid: number): boolean {
  return m.fromDevice ? m.fromDevice === myDevice : m.from === uid
}

/** 消息是否位于已读水位之后（同毫秒用消息 ID 区分）。 */
export function isAfterRead(m: ChatRoomMessage, state: ChatRoomReadState): boolean {
  if (m.ts > state.lastReadTs) return true
  if (m.ts < state.lastReadTs) return false
  return !!state.lastReadMessageId && state.lastReadMessageId !== m.id
}

/** 旧数据没有水位时，用当前最新消息建立一次性已读基线。 */
export function baselineReadState(msgs: ChatRoomMessage[]): ChatRoomReadState {
  const last = msgs.at(-1)
  return { lastReadTs: last?.ts ?? 0, ...(last ? { lastReadMessageId: last.id } : {}) }
}

/** 新水位是否严格前进（相同或更旧返回 false，保证水位不回退）。 */
export function shouldAdvanceRead(prev: ChatRoomReadState | undefined, next: ChatRoomReadState): boolean {
  if (!prev) return true
  if (prev.lastReadTs > next.lastReadTs) return false
  return !(prev.lastReadTs === next.lastReadTs && prev.lastReadMessageId === next.lastReadMessageId)
}

/** 成员账号键 = 设备 UUID（唯一对外身份）。 */
export function memberKey(m: Pick<ChatRoomMember, 'uid' | 'deviceId'>): string {
  return m.deviceId ?? ''
}

/** 其余真人成员的投递目标（跳过本机设备；只投带设备 UUID 的成员）。 */
export function otherHumans(g: ChatRoomInfo, myDevice: string | null): Array<{ uid: number; deviceId: string }> {
  const out: Array<{ uid: number; deviceId: string }> = []
  for (const m of g.members) {
    if (m.isAi || m.uid <= 0 || !m.deviceId) continue
    if (m.deviceId === myDevice) continue
    out.push({ uid: m.uid, deviceId: m.deviceId })
  }
  return out
}

/** 按设备 UUID 移除真人成员；未给设备 UUID（无法定位）不移除。返回移除数量。 */
export function removeHumanMembers(g: ChatRoomInfo, uid: number, deviceId?: string): number {
  if (!deviceId) return 0
  const before = g.members.length
  g.members = g.members.filter((m) => m.isAi || m.uid !== uid || m.deviceId !== deviceId)
  return before - g.members.length
}

/** 管理层判定（室主/管理员）：只按设备 UUID 匹配。 */
export function isManager(g: ChatRoomInfo, deviceId?: string | null): boolean {
  if (!deviceId) return false
  const m = g.members.find((x) => !x.isAi && x.deviceId === deviceId)
  return !!m && (m.role === 'owner' || m.role === 'admin')
}

/** 聊天室成员判定：系统频道=本机设备或局域网名册中的设备；普通聊天室=成员列表包含。 */
export function isMember(
  g: ChatRoomInfo,
  deviceId: string | null,
  myDevice: string | null,
  roster: LanPeer[]
): boolean {
  if (!deviceId) return false
  if (g.isSystem) return deviceId === myDevice || roster.some((p) => p.deviceId === deviceId)
  return g.members.some((m) => !m.isAi && m.deviceId === deviceId)
}

/** 聊天室消息广播目标：系统频道=roster 全体；普通=真人成员；跳过本机自身。 */
export function broadcastTargets(
  g: ChatRoomInfo,
  myDevice: string | null,
  roster: LanPeer[]
): Array<{ uid: number; deviceId: string }> {
  const all: Array<{ uid: number; deviceId: string }> = g.isSystem
    ? roster
        .filter((p): p is LanPeer & { deviceId: string } => !!p.deviceId)
        .map((p) => ({ uid: p.uid, deviceId: p.deviceId }))
    : g.members
        .filter((m): m is ChatRoomMember & { deviceId: string } => !m.isAi && !!m.deviceId)
        .map((m) => ({ uid: m.uid, deviceId: m.deviceId }))
  const seen = new Set<string>()
  return all.filter((t) => {
    if (t.uid <= 0) return false
    if (seen.has(t.deviceId)) return false
    seen.add(t.deviceId)
    return t.deviceId !== myDevice
  })
}