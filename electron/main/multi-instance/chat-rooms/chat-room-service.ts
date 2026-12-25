/**
 * 为什么存在：多开实例成员需要一个跨实例共享的群聊空间，且消息信封经 LanService 直连而不经过主系统，需要独立业务服务。
 * 作用：聊天室业务门面：聚合房间/消息/邀请三个存储，封装创建加入退出、成员管理、消息收发、邀请流转与事件派发。
 */

import { randomUUID } from 'crypto'
import type { LanEnvelope, LanPeer, LanPeerStatusEvent } from '../lan/lan-types'
import { MAIN_AI_ID } from '../lan/lan-types'
import type { LanSendResult } from '../lan/lan-service'
import { ChatRoomStore } from './chat-room-store'
import { ChatRoomChatStore } from './chat-room-chat-store'
import { PendingInviteStore, type PendingInvite } from './pending-invite-store'
import { ChatRoomReadStateStore, type ChatRoomReadState } from './chat-room-read-state-store'
import { ChatRoomAiCoordinator } from './chat-room-ai-coordinator'
import { addAiSpeakerToRoom, removeAiSpeakerFromRoom } from './chat-room-ai-speakers'
import {
  baselineReadState,
  broadcastTargets,
  isManager,
  isMember,
  otherHumans,
  removeHumanMembers
} from './chat-room-helpers'
import { buildRoomDetail, buildRoomListItems, searchRoomContent } from './chat-room-views'
import { evaluateRoomSync } from './chat-room-sync'
import type {
  ChatRoomAiSpeaker,
  ChatRoomEvent,
  ChatRoomInfo,
  ChatRoomInvitePayload,
  ChatRoomListItem,
  ChatRoomMember,
  ChatRoomMemberChangePayload,
  ChatRoomMessage,
  ChatRoomMessagePayload
} from './chat-room-types'
import { SYSTEM_ROOM_GID } from './chat-room-types'

export { CHAT_ROOM_AI_REPLY_MAX_DEPTH, CHAT_ROOM_AI_TRIGGER_TTL_MS } from './chat-room-ai-coordinator'

/**
 * 聊天室功能（L2）业务门面：聊天室 + 聊天室消息，基于 L0 局域网底座。
 * - 创建聊天室/邀请/加入/离开/踢人/解散全部经局域网信封直连（chat-room.* 前缀）
 * - 聊天室消息消息：向所有在线成员逐个发送；离线成员由 L0 outbox 自动补投
 * - 聊天室信息存储：chat-rooms/{gid}.json（室主维护权威副本，成员各持本地副本）
 * - 聊天室消息存储：chat-rooms/{gid}/messages.json（整文件原子覆写，上限 2000 条）
 * - 前端事件：ChatRoomEvent 经 webContents 推送（由装配层注入 emit）

 * 全员频道（SYSTEM_ROOM_GID）：
 * - isSystem 聊天室，所有局域网账号（roster 动态）自动加入，不可退出/解散/改名/邀请
 * - 真人成员不持久化（实时 = roster 全体）
 * - 消息广播目标 = roster 全体；接收校验 = 发送者 uid 在 roster 中
 */
export interface ChatRoomServiceDeps {
  /** 数据根目录（federation/ 挂其下） */
  root: string
  /** 待处理邀请存储（缺省按 root 自建，测试可注入） */
  pendingInvites?: PendingInviteStore
  /** 当前登录用户（未登录返回 null） */
  getIdentity: () => { uid: number; 用户名: string } | null
  /** 经 L0 直连发送信封（单播）；deviceId 给定时只投该设备，缺省 uid fan-out */
  sendLan: (uid: number, type: string, payload: unknown, deviceId?: string) => LanSendResult
  /** 本机设备 UUID（对外账号）；未接线/未登录为 null，此时不做任何 uid 降级 */
  getDeviceId?: () => string | null
  /** 对端在线态 */
  listPeers: () => LanPeer[]
  /** 全体账号名单（roster；全员频道动态成员与消息广播目标） */
  listRoster?: () => LanPeer[]
  /** 事件推送（mainWindow.webContents.send('chat-room:event', event)） */
  emit: (event: ChatRoomEvent) => void
  /** AI 代理配置（聊天室级别开关查询） */
  aiConfig?: { isChatRoomEnabled(gid: string): boolean }
  /**
   * 注册表档案查询（AI 进场身份绑定）。返回该 aiId 在注册表（ai-registry.json）中的档案；
   * 找不到或已停用返回 null。装配层注入后，addAiSpeaker 强制要求 aiId 命中注册表，
   * 且名称/头像取档案值（防伪造 AI 身份进场，社交各入口身份一致）。
   * 未注入（旧调用/测试）时保留调用方自定义 name 的行为。
   */
  getAiProfile?: (aiId: number) => { uid: number; aiId: number; name: string; avatar?: string } | null
  /**
   * AI 回复生成器：本机拥有的 AI 发言身份收到真人消息后调用。
   * 返回回复文本（以该发言身份广播）或 null（不回复）。
   */
  aiReply?: (ai: ChatRoomAiSpeaker, room: ChatRoomInfo, msg: ChatRoomMessage, signal?: AbortSignal) => Promise<string | null>
}

export class ChatRoomService {
  readonly chatRooms: ChatRoomStore
  readonly chats: ChatRoomChatStore
  readonly pendingInvites: PendingInviteStore
  readonly readStates: ChatRoomReadStateStore
  private readonly ai: ChatRoomAiCoordinator

  constructor(private readonly deps: ChatRoomServiceDeps) {
    this.chatRooms = new ChatRoomStore(deps.root)
    this.chats = new ChatRoomChatStore(deps.root)
    this.pendingInvites = deps.pendingInvites ?? new PendingInviteStore(deps.root)
    this.readStates = new ChatRoomReadStateStore(deps.root)
    this.ai = new ChatRoomAiCoordinator({
      getIdentity: () => this.deps.getIdentity(),
      getDeviceId: () => this.deps.getDeviceId?.() ?? null,
      aiConfig: this.deps.aiConfig,
      aiReply: this.deps.aiReply,
      emit: (event) => this.deps.emit(event),
      loadRoom: (gid) => this.chatRooms.load(gid),
      loadMessages: (gid) => this.chats.load(gid),
      sendReply: (gid, text, aiId, depth) => this.sendMessage(gid, text, true, aiId, depth)
    })
    this.ensureSystemRoom()
  }

  // ===== 全员频道 =====

  /** 确保全员频道存在（本机网络角色变为协作模式时调一次；幂等） */
  private ensureSystemRoom(): void {
    if (this.chatRooms.load(SYSTEM_ROOM_GID)) return
    const now = Date.now()
    const info: ChatRoomInfo = {
      gid: SYSTEM_ROOM_GID,
      name: '全员频道',
      desc: '局域网内所有账号自动加入的系统频道',
      ownerUid: 0,
      members: [],
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    }
    this.chatRooms.save(info)
  }

  /** 本机设备 UUID（对外账号；未接线/未登录为 null） */
  private myDevice(): string | null {
    const d = this.deps.getDeviceId?.()
    return typeof d === 'string' && d.trim() ? d.trim() : null
  }

  /** 旧数据没有水位时，用当前最新消息建立一次性已读基线并落盘。 */
  private ensureReadBaseline(deviceId: string, gid: string, msgs: ChatRoomMessage[]): void {
    const states = this.readStates.load()
    if (states[deviceId]?.[gid]) return
    const bucket = states[deviceId] ?? (states[deviceId] = {})
    bucket[gid] = baselineReadState(msgs)
    this.readStates.save(states)
  }

  /** 清理某设备在某房间的已读水位（离开/被踢/房间解散/重新加入时）。 */
  private clearReadState(deviceId: string, gid: string): void {
    const states = this.readStates.load()
    if (!states[deviceId]?.[gid]) return
    delete states[deviceId][gid]
    if (Object.keys(states[deviceId]).length === 0) delete states[deviceId]
    this.readStates.save(states)
  }

  /** 当前局域网账号名单（roster；fallback peers） */
  private roster(): LanPeer[] {
    const r = this.deps.listRoster?.() ?? []
    return r.length > 0 ? r : this.deps.listPeers()
  }

  /** 向真实账号发送信封：AI 发言身份的 uid 是属主 uid，但发言仍由属主代发，不经此路径 */
  private sendTo(uid: number, type: string, payload: unknown, deviceId?: string): LanSendResult {
    if (uid <= 0) return { ok: false, mode: 'outbox', error: '非法 uid' }
    return this.deps.sendLan(uid, type, payload, deviceId)
  }

  /** 全员频道真人成员名（roster 用户名），消息 fromName 兜底用 */
  private rosterName(uid: number): string | undefined {
    return this.roster().find((p) => p.uid === uid)?.用户名
  }

  /** 权限校验：普通频道 owner/admin 判定 */
  private canManage(g: ChatRoomInfo, uid: number): boolean {
    const me = g.members.find((m) => m.uid === uid && !m.isAi)
    return !!me && (me.role === 'owner' || me.role === 'admin')
  }

  // ===== 局域网信封入口（L0 onMessage 转发） =====

  private readonly lanHandlers: Record<string, (env: LanEnvelope) => void> = {
    'chat-room.invite': (e) => this.handleInvite(e),
    'chat-room.join': (e) => this.handleJoin(e),
    'chat-room.leave': (e) => this.handleLeave(e),
    'chat-room.kick': (e) => this.handleKick(e),
    'chat-room.message': (e) => this.handleMessage(e),
    'chat-room.sync': (e) => this.handleSync(e),
    'chat-room.disband': (e) => this.handleDisband(e),
  }

  handleLanEnvelope(env: LanEnvelope): void {
    this.lanHandlers[env.type]?.(env)
  }
  /** 对端在线状态变化（聊天室成员在线徽标；系统频道成员动态=roster，一并刷新） */
  handlePeerStatus(ev: LanPeerStatusEvent): void {
    // 遍历所有聊天室，若该 peer 是成员则推送更新
    const uid = ev.peer.uid
    for (const g of this.chatRooms.listAll()) {
      if (g.isSystem || g.members.some((m) => m.uid === uid)) {
        this.deps.emit({ type: 'updated', gid: g.gid })
      }
    }
  }

  // ===== 聊天室操作 =====

  /** 创建聊天室：本机为室主，写入本地；不自动广播（邀请后才通知成员） */
  create(name: string, desc?: string): { ok: boolean; gid?: string; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const gid = randomUUID()
    const now = Date.now()
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID，无法创建聊天室' }
    const info: ChatRoomInfo = {
      gid,
      name: name.trim() || '未命名聊天室',
      desc,
      ownerUid: identity.uid,
      ...(myDevice ? { ownerDeviceId: myDevice } : {}),
      members: [{ uid: identity.uid, role: 'owner', joinedAt: now, ...(myDevice ? { deviceId: myDevice } : {}) }],
      createdAt: now,
      updatedAt: now,
    }
    this.chatRooms.save(info)
    return { ok: true, gid }
  }

  /** 列出本机参与的所有聊天室，合并最近消息/未读/在线成员数。全员频道对 roster 全体可见，成员数动态计算 */
  list(): ChatRoomListItem[] {
    const identity = this.deps.getIdentity()
    const myDevice = this.myDevice()
    if (!identity || !myDevice) return []
    const states = this.readStates.load()
    const { items, dirty } = buildRoomListItems({
      rooms: this.chatRooms.listAll(),
      loadMessages: (gid) => this.chats.load(gid),
      readStates: states,
      myDevice,
      uid: identity.uid,
      roster: this.roster()
    })
    if (dirty) this.readStates.save(states)
    return items
  }

  /**
   * 推进已读水位到当前最后一条消息。只在用户实际打开房间并看到最新消息时调用。
   * 水位只前进不回退（并发/乱序调用安全）。
   */
  markRead(gid: string): { ok: boolean; error?: string; lastReadTs?: number; lastReadMessageId?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (!isMember(g, myDevice, myDevice, this.roster())) return { ok: false, error: '不在聊天室中' }
    const msgs = this.chats.load(gid)
    const last = msgs.at(-1)
    const next: ChatRoomReadState = {
      lastReadTs: last?.ts ?? Date.now(),
      ...(last ? { lastReadMessageId: last.id } : {}),
    }
    const states = this.readStates.load()
    const bucket = states[myDevice] ?? (states[myDevice] = {})
    const prev = bucket[gid]
    if (
      prev &&
      (prev.lastReadTs > next.lastReadTs ||
        (prev.lastReadTs === next.lastReadTs && prev.lastReadMessageId === next.lastReadMessageId))
    ) {
      return { ok: true, lastReadTs: prev.lastReadTs, lastReadMessageId: prev.lastReadMessageId }
    }
    bucket[gid] = next
    this.readStates.save(states)
    return { ok: true, ...next }
  }

  /** 聊天室详情（全员频道返回动态成员=roster 全体） */
  detail(gid: string): ChatRoomInfo | null {
    const identity = this.deps.getIdentity()
    if (!identity) return null
    const g = this.chatRooms.load(gid)
    if (!g || !isMember(g, this.myDevice(), this.myDevice(), this.roster())) return null
    return buildRoomDetail(g, this.roster())
  }

  /**
   * 邀请成员：仅室主/管理员可发；向目标单播 invite 信封（deviceId 给定时只投该设备）。
   * 全员频道为系统频道，所有账号自动加入，不支持邀请。
   */
  invite(gid: string, uid: number, deviceId?: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (g.isSystem) return { ok: false, error: '全员频道无需邀请' }
    if (!isManager(g, this.myDevice())) {
      return { ok: false, error: '仅室主或管理员可邀请' }
    }
    // 聊天室邀请一律按设备 UUID 精确定位：缺设备 UUID 无法邀请（协议不存在 uid 扇出）
    if (!deviceId) return { ok: false, error: '缺少被邀请设备 UUID（不兼容对端）' }
    // 成员判定按设备 UUID：同 uid 的另一台设备仍可被邀请
    if (g.members.some((m) => (m.deviceId ?? '') === deviceId)) {
      return { ok: false, error: '已是成员' }
    }
    this.sendTo(uid, 'chat-room.invite', {
      gid,
      chatRoomName: g.name,
      fromName: identity.用户名,
      ownerUid: g.ownerUid,
      ownerDeviceId: g.ownerDeviceId,
    } satisfies ChatRoomInvitePayload, deviceId)
    return { ok: true }
  }

  /** 接受邀请：本地写入聊天室副本（member），向室主发 join 信封同步。全员频道自动加入，无需接受 */
  acceptInvite(gid: string, ownerUid?: number, ownerDeviceId?: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID，无法加入聊天室' }
    const existing = this.chatRooms.load(gid)
    if (existing?.isSystem) return { ok: false, error: '全员频道无需接受邀请' }
    // 本设备已在室则拒绝；同 uid 的另一台设备不受影响
    const selfEntry = existing?.members.find((m) => !m.isAi && m.deviceId === myDevice)
    if (selfEntry) return { ok: false, error: '已在聊天室中' }
    // 曾加入过但已离开时本地仍残留旧副本（含旧室主/旧成员），不能直接复用：
    // 用邀请携带的室主重建空壳，确保 join 发给当前室主；旧成员列表随 sync 覆盖
    const now = Date.now()
    const owner = ownerUid ?? existing?.ownerUid ?? 0
    const ownerDevice = ownerDeviceId ?? existing?.ownerDeviceId
    if (!ownerDevice) return { ok: false, error: '缺少室主设备 UUID，无法加入聊天室' }
    const stub: ChatRoomInfo = {
      gid,
      name: existing?.name ?? '未知聊天室',
      ownerUid: owner,
      ownerDeviceId: ownerDevice,
      members: [{ uid: identity.uid, role: 'member', joinedAt: now, deviceId: myDevice }],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (!existing || existing.ownerUid !== owner) this.chatRooms.save(stub)
    // 向室主设备请求同步完整信息；同 UID 不同设备仍需回连，只有本机室主跳过
    if (stub.ownerUid > 0 && ownerDevice !== myDevice) {
      this.sendTo(stub.ownerUid, 'chat-room.join', { gid, uid: identity.uid } satisfies { gid: string; uid: number }, ownerDevice)
    }
    // 已接受：从待处理邀请中移除，重启后不再出现
    this.pendingInvites.remove(gid)
    // 曾加入过低水位已清；重新加入后从当前消息重新建立基线
    this.clearReadState(myDevice, gid)
    return { ok: true }
  }

  /** 待处理邀请列表（入站 invite 落盘，重启后仍可见） */
  listInvites(): PendingInvite[] {
    return this.pendingInvites.list()
  }

  /** 忽略邀请：仅从待处理列表移除，不进入聊天室 */
  declineInvite(gid: string): { ok: boolean; error?: string } {
    if (!gid) return { ok: false, error: '参数不合法' }
    this.pendingInvites.remove(gid)
    return { ok: true }
  }

  /** 离开聊天室：本机移除成员；向室主发 leave。全员频道不可退出 */
  leave(gid: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (g.isSystem) return { ok: false, error: '全员频道不可退出' }
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID' }
    // 只移除本机设备（成员身份一律按设备 UUID）
    const idx = g.members.findIndex((m) => !m.isAi && m.deviceId === myDevice)
    if (idx < 0) return { ok: false, error: '不在聊天室中' }
    this.clearReadState(myDevice, gid)
    const wasOwner = g.members[idx].role === 'owner'
    g.members.splice(idx, 1)
    // 真人成员全走光（只剩 AI 发言身份）时聊天室随之解散
    const humans = g.members.filter((m) => !m.isAi)
    if (humans.length === 0) {
      this.chatRooms.delete(gid)
      return { ok: true }
    }
    if (wasOwner) {
      // 室主离开：顺延第一个真人成员为新室主（设备身份一并顺延）
      humans[0].role = 'owner'
      g.ownerUid = humans[0].uid
      if (humans[0].deviceId) g.ownerDeviceId = humans[0].deviceId
      else delete g.ownerDeviceId
    }
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    this.sendTo(g.ownerUid, 'chat-room.leave', {
      gid,
      uid: identity.uid,
      deviceId: myDevice,
      action: 'leave',
      actorUid: identity.uid,
    } satisfies ChatRoomMemberChangePayload, g.ownerDeviceId)
    this.deps.emit({ type: 'member-change', gid, uid: identity.uid, deviceId: myDevice, action: 'leave', actorUid: identity.uid })
    return { ok: true }
  }

  /**
   * 踢人：仅室主/管理员。全员频道不可踢（真人成员由 roster 动态计算）。
   * 必须指定被移除设备的 UUID；缺失即无法定位成员（不兼容对端），直接拒绝。
   */
  kick(gid: string, uid: number, deviceId?: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (g.isSystem) return { ok: false, error: '全员频道不可移除成员' }
    if (!isManager(g, this.myDevice())) {
      return { ok: false, error: '仅室主或管理员可踢人' }
    }
    if (!deviceId) return { ok: false, error: '缺少被移除设备 UUID（不兼容对端）' }
    if (removeHumanMembers(g, uid, deviceId) === 0) {
      return { ok: false, error: '成员不在聊天室中' }
    }
    if (deviceId === this.myDevice()) this.clearReadState(deviceId, gid)
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    const change: ChatRoomMemberChangePayload = {
      gid,
      uid,
      deviceId,
      action: 'kick',
      actorUid: identity.uid,
    }
    // 只通知被踢的那台设备
    this.sendTo(uid, 'chat-room.kick', change, deviceId)
    // 通知其余真人成员
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.kick', change, t.deviceId)
    }
    this.deps.emit({ type: 'member-change', gid, uid, deviceId, action: 'kick', actorUid: identity.uid })
    return { ok: true }
  }

  /** 解散聊天室：仅室主。全员频道不可解散 */
  disband(gid: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (g.isSystem) return { ok: false, error: '全员频道不可解散' }
    if (g.ownerUid !== identity.uid) return { ok: false, error: '仅室主可解散' }
    this.chatRooms.delete(gid)
    const myDevice = this.myDevice()
    if (myDevice) this.clearReadState(myDevice, gid)
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.disband', { gid }, t.deviceId)
    }
    this.deps.emit({ type: 'updated', gid })
    return { ok: true }
  }

  /** 更新聊天室信息：仅室主/管理员。全员频道不可改名/改简介 */
  update(gid: string, patch: { name?: string; desc?: string }): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (g.isSystem) return { ok: false, error: '全员频道不可修改' }
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID' }
    const me = g.members.find((m) => m.deviceId === myDevice && !m.isAi)
    if (!me || (me.role !== 'owner' && me.role !== 'admin')) {
      return { ok: false, error: '仅室主或管理员可修改' }
    }
    if (patch.name !== undefined) g.name = patch.name.trim() || g.name
    if (patch.desc !== undefined) g.desc = patch.desc
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    // 广播 sync 给所有真人成员
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.sync', g, t.deviceId)
    }
    this.deps.emit({ type: 'updated', gid })
    return { ok: true }
  }

  // ===== AI 发言身份（房间成员可让自己的 AI 进场） =====

  /** 当前聊天室内 AI 发言身份集合（判定是否已存在同名 AI） */
  private aiSpeakers(g: ChatRoomInfo): ChatRoomMember[] {
    return g.members.filter((m) => m.isAi)
  }

  /** 添加 AI 发言身份：仅本机成员可添加自己的 AI；名称/头像在注入档案时以注册表为准。 */
  addAiSpeaker(gid: string, name: string, aiId: number = MAIN_AI_ID): {
    ok: boolean
    aiId?: number
    name?: string
    avatar?: string
    error?: string
  } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    const res = addAiSpeakerToRoom({
      g,
      identity,
      myDevice: this.myDevice(),
      name,
      aiId,
      getAiProfile: this.deps.getAiProfile
    })
    if (!res.ok) return res
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.sync', g, t.deviceId)
    }
    this.deps.emit({ type: 'updated', gid })
    return res
  }

  /** 移除 AI 发言身份（UID-AIID）：仅 AI 属主或室主；广播 sync 让对端同步。 */
  removeAiSpeaker(gid: string, aiIdentity: string): { ok: boolean; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    const res = removeAiSpeakerFromRoom(g, identity, aiIdentity)
    if (!res.ok) return res
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.sync', g, t.deviceId)
    }
    this.deps.emit({ type: 'updated', gid })
    return { ok: true }
  }
  /** 聊天室内指定 AI 发言身份（uid + aiId 唯一，无则 null） */
  private aiSpeaker(g: ChatRoomInfo, uid: number, aiId: number): ChatRoomMember | undefined {
    return g.members.find((m) => m.isAi && m.uid === uid && m.aiId === aiId)
  }

  // ===== 聊天室消息 =====

  /** 拉取聊天室消息（仅成员可见） */
  messages(gid: string): ChatRoomMessage[] {
    const identity = this.deps.getIdentity()
    if (!identity) return []
    const g = this.chatRooms.load(gid)
    if (!g || !isMember(g, this.myDevice(), this.myDevice(), this.roster())) return []
    return this.chats.load(gid)
  }

  /** 关键词搜索（本地全量，不外发）：gid 指定搜该室，否则搜室名/简介与全部所在室消息。 */
  search(keyword: string, gid?: string, limit = 50): {
    rooms: ChatRoomListItem[]
    messages: Array<{ gid: string; message: ChatRoomMessage }>
  } {
    if (!this.deps.getIdentity()) return { rooms: [], messages: [] }
    return searchRoomContent({
      items: this.list(),
      loadMessages: (roomGid) => this.chats.load(roomGid),
      keyword,
      gid,
      limit
    })
  }
  /** 发聊天室消息：向所有真人成员（含自己）单播；本机同步落盘。AI 发言身份由属主代发（isAi + aiId）。 */
  sendMessage(gid: string, text: string, isAiGenerated?: boolean, aiId?: number, aiDepth?: number): { ok: boolean; mode?: string; error?: string } {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, error: '未登录' }
    const g = this.chatRooms.load(gid)
    if (!g) return { ok: false, error: '聊天室不存在' }
    if (!isMember(g, this.myDevice(), this.myDevice(), this.roster())) return { ok: false, error: '不在聊天室中' }
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, error: '消息为空' }
    // AI 发言身份发言：只能以「本机 uid 下已进场的 AI」名义；from 仍是属主 uid，另带 aiId
    let fromName = identity.用户名
    const isAi = typeof aiId === 'number'
    if (isAi) {
      const ai = this.aiSpeaker(g, identity.uid, aiId)
      if (!ai) return { ok: false, error: 'AI 发言身份不存在（只能是本机 uid 下已进场的 AI 编号）' }
      fromName = ai.aiName ?? fromName
    }
    const from = identity.uid
    const myDevice = this.myDevice()
    if (!myDevice) return { ok: false, error: '本机缺少设备 UUID' }
    const id = `${from}_${randomUUID()}`
    const message: ChatRoomMessage = {
      id,
      gid,
      from,
      text: trimmed,
      ts: Date.now(),
      fromName,
      fromDevice: myDevice,
      isAiGenerated,
      isAi: isAi || undefined,
      aiId: isAi ? aiId : undefined,
      ...(aiDepth !== undefined ? { aiDepth } : {}),
    }
    this.chats.append(gid, message)
    const payload: ChatRoomMessagePayload = { id, gid, text: trimmed, fromName, isAiGenerated, isAi: isAi || undefined, aiId: isAi ? aiId : undefined, ...(aiDepth !== undefined ? { aiDepth } : {}) }
    let lastMode = 'direct'
    for (const t of broadcastTargets(g, this.myDevice(), this.roster())) {
      const res = this.sendTo(t.uid, 'chat-room.message', payload, t.deviceId)
      if (res.mode === 'outbox') lastMode = 'outbox'
    }
    this.deps.emit({ type: 'message', gid, message })
    // 触发 AI 自动回复：真人消息、以及 AI 发言身份消息都触发（同账号 AI 间可互聊）；
    // 仅 AI 自动回复（isAiGenerated）不触发级联（防死循环）。
    if (!isAiGenerated) {
      for (const ai of g.members) {
        if (ai.isAi) void this.maybeAiReply(g, message, ai)
      }
    }
    return { ok: true, mode: lastMode }
  }

  // ===== 信封处理（内部） =====

  private handleInvite(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    const fromDevice = typeof env.fromDevice === 'string' && env.fromDevice.trim() ? env.fromDevice.trim() : undefined
    // 只屏蔽本机回环；同 UID 的另一台设备仍是独立对端
    if (!identity || !fromDevice || fromDevice === this.myDevice()) return
    const payload = env.payload as ChatRoomInvitePayload | undefined
    if (!payload?.gid) return
    // 已是成员则不再作为待处理邀请落盘（避免重复打扰）
    const existing = this.chatRooms.load(payload.gid)
    const myDevice = this.myDevice()
    const alreadyMember = !!myDevice && !!existing?.members.some((m) => !m.isAi && m.deviceId === myDevice)
    if (!alreadyMember) {
      this.pendingInvites.add({
        gid: payload.gid,
        chatRoomName: payload.chatRoomName ?? '',
        fromUid: env.from,
        fromName: payload.fromName ?? '',
        ownerUid: payload.ownerUid ?? 0,
        ownerDeviceId: payload.ownerDeviceId,
        ts: env.ts ?? Date.now(),
      })
    }
    // 仅推送事件，由前端决定是否接受
    this.deps.emit({
      type: 'invite',
      gid: payload.gid,
      chatRoomName: payload.chatRoomName,
      fromUid: env.from,
      fromName: payload.fromName,
      ownerUid: payload.ownerUid ?? 0,
      ownerDeviceId: payload.ownerDeviceId,
    })
  }

  private handleJoin(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as { gid: string; uid: number } | undefined
    if (!payload?.gid) return
    // join 必须声明自己的 uid，防止对端代他人入聊天室
    if (typeof payload.uid !== 'number' || payload.uid !== env.from) return
    const g = this.chatRooms.load(payload.gid)
    if (!g || g.ownerUid !== identity.uid) return
    const deviceId = typeof env.fromDevice === 'string' && env.fromDevice.trim() ? env.fromDevice.trim() : undefined
    // 没有设备 UUID 的对端不兼容：无法作为成员记账，忽略 join
    if (!deviceId) return
    // 该设备已是成员：无需变更
    if (g.members.some((m) => !m.isAi && m.deviceId === deviceId)) return
    g.members.push({ uid: payload.uid, role: 'member', joinedAt: env.ts ?? Date.now(), deviceId })
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    // 向全体真人成员广播完整聊天室信息：新成员补全 + 旧成员感知成员变动
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.sync', g, t.deviceId)
    }
    this.deps.emit({ type: 'member-change', gid: g.gid, uid: payload.uid, deviceId, action: 'join', actorUid: payload.uid })
  }

  private handleLeave(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as ChatRoomMemberChangePayload | undefined
    if (!payload?.gid) return
    const g = this.chatRooms.load(payload.gid)
    if (!g) return
    // 只处理两类来源：
    // 1) 本人主动离开（payload.uid === env.from，信封声明者=被移除者）
    // 2) 室主/管理员移除成员（env.from 角色为 owner/admin）
    const selfDeclared = payload.uid === env.from
    const fromDevice = typeof env.fromDevice === 'string' && env.fromDevice.trim() ? env.fromDevice.trim() : undefined
    const canRemove = isManager(g, fromDevice)
    if (!selfDeclared && !canRemove) return
    // 本人离开用发送方设备；管理员移除用负载声明的目标设备（缺任一侧设备 UUID 即无法定位，忽略）
    const deviceId = selfDeclared ? fromDevice : (payload.deviceId || undefined)
    if (!deviceId) return
    const targetWasOwner = g.ownerDeviceId === deviceId
    if (removeHumanMembers(g, payload.uid, deviceId) === 0) return
    if (deviceId === this.myDevice()) this.clearReadState(deviceId, payload.gid)
    const humans = g.members.filter((m) => !m.isAi)
    if (humans.length === 0) {
      this.chatRooms.delete(payload.gid)
      this.deps.emit({ type: 'member-change', gid: payload.gid, uid: payload.uid, deviceId, action: 'leave', actorUid: payload.actorUid })
      return
    }
    if (targetWasOwner) {
      humans[0].role = 'owner'
      g.ownerUid = humans[0].uid
      if (humans[0].deviceId) g.ownerDeviceId = humans[0].deviceId
      else delete g.ownerDeviceId
    }
    g.updatedAt = Date.now()
    this.chatRooms.save(g)
    // 向其余真人成员广播最新聊天室信息（除被移除者）
    for (const t of otherHumans(g, this.myDevice())) {
      this.sendTo(t.uid, 'chat-room.sync', g, t.deviceId)
    }
    this.deps.emit({ type: 'member-change', gid: payload.gid, uid: payload.uid, deviceId, action: 'leave', actorUid: payload.actorUid })
  }

  private handleKick(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as ChatRoomMemberChangePayload | undefined
    if (!payload?.gid) return
    const g = this.chatRooms.load(payload.gid)
    if (!g) return
    // 只接受两类 kick 信封：本人被踢（自证）或室主/管理员执行（有权限），防成员伪造踢人
    const myDevice = this.myDevice()
    const deviceId = typeof payload.deviceId === 'string' && payload.deviceId.trim() ? payload.deviceId.trim() : undefined
    if (!deviceId) return
    const isSelf = payload.uid === identity.uid && deviceId === myDevice
    const canKick = isManager(g, typeof env.fromDevice === 'string' ? env.fromDevice : undefined)
    if (!isSelf && !canKick) return
    // 只移除声明的设备（成员身份一律按设备 UUID）
    if (removeHumanMembers(g, payload.uid, deviceId) > 0) {
      if (deviceId === myDevice) this.clearReadState(deviceId, payload.gid)
      if (g.members.filter((m) => !m.isAi).length === 0) {
        this.chatRooms.delete(payload.gid)
        return
      }
      g.updatedAt = Date.now()
      this.chatRooms.save(g)
    }
    this.deps.emit({ type: 'member-change', gid: payload.gid, uid: payload.uid, deviceId, action: 'kick', actorUid: payload.actorUid })
  }

  private handleMessage(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as ChatRoomMessagePayload | undefined
    if (!payload?.id || typeof payload.text !== 'string') return
    const fromDevice = typeof env.fromDevice === 'string' && env.fromDevice.trim() ? env.fromDevice.trim() : undefined
    // 只屏蔽本机回环；同 UID 的另一台设备是独立成员，不能按 UID 提前丢弃
    if (!fromDevice || fromDevice === this.myDevice()) return
    const g = this.chatRooms.load(payload.gid)
    if (!g || !isMember(g, fromDevice, this.myDevice(), this.roster())) return
    // 幂等：outbox 补投会重复投递同一信封，重复落盘会二次触发整轮 LLM
    const prior = this.chats.load(payload.gid)
    if (prior.some((m) => m.id === payload.id)) return
    // 入站新消息落盘前先为无水位设备建立基线，避免第一条未读被基线吞掉
    const myDevice = this.myDevice()
    if (myDevice) this.ensureReadBaseline(myDevice, payload.gid, prior)
    // AI 发言身份发言：aiId 必须是本房间内 env.from 名下的 AI 发言身份（防伪造他人 AI）
    const from = env.from
    let fromName = payload.fromName ?? this.rosterName(env.from)
    let isAi = false
    let aiId: number | undefined
    if (payload.isAi) {
      if (typeof payload.aiId !== 'number') return
      const ai = this.aiSpeaker(g, env.from, payload.aiId)
      if (!ai) return
      fromName = ai.aiName ?? fromName
      isAi = true
      aiId = payload.aiId
    }
    const message: ChatRoomMessage = {
      id: payload.id,
      gid: payload.gid,
      from,
      text: payload.text,
      ts: env.ts ?? Date.now(),
      fromName,
      ...(fromDevice ? { fromDevice } : {}),
      isAiGenerated: payload.isAiGenerated,
      isAi: isAi || undefined,
      aiId,
      ...(payload.aiDepth !== undefined ? { aiDepth: payload.aiDepth } : {}),
    }
    this.chats.append(payload.gid, message)
    this.deps.emit({ type: 'message', gid: payload.gid, message })
    // 入站消息均可交给 maybeAiReply 做设备级自聊过滤；
    // 同 UID 另一设备的真人/AI 消息允许触发，本机回环已在入口拦截。
    for (const ai of g.members) {
      if (ai.isAi) void this.maybeAiReply(g, message, ai)
    }
  }

  private maybeAiReply(g: ChatRoomInfo, trigger: ChatRoomMessage, ai: ChatRoomMember): void {
    this.ai.maybeReply(g, trigger, ai)
  }

  /** 关闭自动回复/离开房间时调用：取消该房间所有排队与生成中的 AI 回复。 */
  cancelAiReplies(gid?: string): void {
    this.ai.cancel(gid)
  }
  private handleSync(env: LanEnvelope): void {
    if (!this.deps.getIdentity()) return
    const g = env.payload as ChatRoomInfo | undefined
    if (!g?.gid) return
    const existing = this.chatRooms.load(g.gid)
    const fromDevice = typeof env.fromDevice === 'string' && env.fromDevice.trim() ? env.fromDevice.trim() : ''
    const decision = evaluateRoomSync({ incoming: g, existing, fromDevice, myDevice: this.myDevice(), roster: this.roster() })
    if (decision === 'system-refresh' && existing) {
      existing.updatedAt = Math.max(existing.updatedAt, g.updatedAt)
      this.chatRooms.save(existing)
      this.deps.emit({ type: 'updated', gid: g.gid })
    } else if (decision === 'accept') {
      this.chatRooms.save(g)
      this.deps.emit({ type: 'updated', gid: g.gid })
    }
  }
  private handleDisband(env: LanEnvelope): void {
    const identity = this.deps.getIdentity()
    if (!identity) return
    const payload = env.payload as { gid: string } | undefined
    if (!payload?.gid) return
    const g = this.chatRooms.load(payload.gid)
    if (!g || !g.members.some((m) => m.deviceId === this.myDevice() && !m.isAi)) return
    this.chatRooms.delete(payload.gid)
    const myDevice = this.myDevice()
    if (myDevice) this.clearReadState(myDevice, payload.gid)
    this.deps.emit({ type: 'updated', gid: payload.gid })
  }
}
