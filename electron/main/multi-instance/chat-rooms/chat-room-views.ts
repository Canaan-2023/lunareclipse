/**
 * @category 多实例
 * @summary 聊天室列表/详情/搜索的纯展示构造（从 chat-room-service 拆出）
 */
import type { LanPeer } from '../lan/lan-types'
import type { ChatRoomInfo, ChatRoomListItem, ChatRoomMessage } from './chat-room-types'
import type { ChatRoomReadStateMap } from './chat-room-read-state-store'
import { baselineReadState, isAfterRead, isOwnMessage } from './chat-room-helpers'

export function buildRoomListItems(args: {
  rooms: ChatRoomInfo[]
  loadMessages: (gid: string) => ChatRoomMessage[]
  readStates: ChatRoomReadStateMap
  myDevice: string
  uid: number
  roster: LanPeer[]
}): { items: ChatRoomListItem[]; dirty: boolean } {
  const { rooms, loadMessages, readStates, myDevice, uid, roster } = args
  const items: ChatRoomListItem[] = []
  let dirty = false
  for (const g of rooms) {
    const me = g.members.find((m) => m.deviceId === myDevice && !m.isAi)
    const isSystemMember = g.isSystem && roster.some((p) => p.deviceId === myDevice)
    if (!me && !isSystemMember) continue
    const msgs = loadMessages(g.gid)
    const last = msgs.at(-1) ?? null
    let state = readStates[myDevice]?.[g.gid]
    if (!state) {
      state = baselineReadState(msgs)
      const bucket = readStates[myDevice] ?? (readStates[myDevice] = {})
      bucket[g.gid] = state
      dirty = true
    }
    const unread = msgs.filter((m) => !isOwnMessage(m, myDevice, uid) && isAfterRead(m, state)).length
    items.push({
      gid: g.gid,
      name: g.name,
      desc: g.desc,
      ownerUid: g.ownerUid,
      myRole: me?.role ?? 'member',
      memberCount: g.isSystem ? roster.length : g.members.length,
      lastMessage: last?.text ?? null,
      lastTs: last?.ts ?? null,
      unread
    })
  }
  return { items: items.sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0)), dirty }
}

export function buildRoomDetail(g: ChatRoomInfo, roster: LanPeer[]): ChatRoomInfo {
  const nameByUid = new Map(roster.map((p) => [p.uid, p.用户名]))
  if (!g.isSystem) {
    return {
      ...g,
      members: g.members.map((m) => {
        if (m.isAi) return m
        const name = nameByUid.get(m.uid)
        return name ? { ...m, 用户名: name } : m
      })
    }
  }
  const rosterMembers = roster
    .filter((p) => !!p.deviceId)
    .map((p) => ({
      uid: p.uid,
      role: 'member' as const,
      joinedAt: g.createdAt,
      用户名: p.用户名,
      deviceId: p.deviceId as string
    }))
  return { ...g, members: rosterMembers }
}

export function searchRoomContent(args: {
  items: ChatRoomListItem[]
  loadMessages: (gid: string) => ChatRoomMessage[]
  keyword: string
  gid?: string
  limit?: number
}): {
  rooms: ChatRoomListItem[]
  messages: Array<{ gid: string; message: ChatRoomMessage }>
} {
  const { items, loadMessages, keyword, gid, limit } = args
  const kw = keyword.trim().toLowerCase()
  if (!kw) return { rooms: [], messages: [] }
  const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50
  const rooms: ChatRoomListItem[] = []
  const messages: Array<{ gid: string; message: ChatRoomMessage }> = []
  for (const item of items) {
    if (gid !== undefined && item.gid !== gid) continue
    if (item.name.toLowerCase().includes(kw) || (item.desc ?? '').toLowerCase().includes(kw)) rooms.push(item)
    for (const m of loadMessages(item.gid)) {
      if (m.text.toLowerCase().includes(kw)) messages.push({ gid: item.gid, message: m })
    }
  }
  return { rooms: rooms.slice(0, max), messages: messages.slice(-max) }
}