/**
 * @category 多实例
 * @summary 聊天室 AI 自动回复队列（按房间+设备+AI 串行、可取消、带轮次上限与失败诊断）
 */
import type { ChatRoomAiSpeaker, ChatRoomEvent, ChatRoomInfo, ChatRoomMember, ChatRoomMessage } from './chat-room-types'

/** AI 对聊最大链式深度：真人消息为 0，每条 AI 自动回复 +1；达到上限后不再触发下一轮。 */
export const CHAT_ROOM_AI_REPLY_MAX_DEPTH = 6
/** 触发消息超过该时长仍未开始生成则丢弃，避免重启/积压后回复过期消息。 */
export const CHAT_ROOM_AI_TRIGGER_TTL_MS = 5 * 60 * 1000

export interface ChatRoomAiCoordinatorDeps {
  getIdentity: () => { uid: number; 用户名: string } | null
  getDeviceId?: () => string | null
  aiConfig?: { isChatRoomEnabled(gid: string): boolean }
  aiReply?: (ai: ChatRoomAiSpeaker, room: ChatRoomInfo, msg: ChatRoomMessage, signal?: AbortSignal) => Promise<string | null>
  emit: (event: ChatRoomEvent) => void
  loadRoom: (gid: string) => ChatRoomInfo | null
  loadMessages: (gid: string) => ChatRoomMessage[]
  sendReply: (gid: string, text: string, aiId: number, depth: number) => void
}

export class ChatRoomAiCoordinator {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly active = new Map<string, AbortController>()
  private readonly epochs = new Map<string, number>()

  constructor(private readonly deps: ChatRoomAiCoordinatorDeps) {}

  private myDevice(): string | null {
    const d = this.deps.getDeviceId?.()
    return typeof d === 'string' && d.trim() ? d.trim() : null
  }

  /** 真人消息、以及「别的月蚀实例」的 AI 发言都会触发；同房间同 AI 严格串行排队。 */
  maybeReply(g: ChatRoomInfo, trigger: ChatRoomMessage, ai: ChatRoomMember): void {
    if (!this.deps.aiReply) return
    const identity = this.deps.getIdentity()
    if (!identity || ai.uid !== identity.uid) return
    const aiId = ai.aiId ?? 1
    // 防自聊：仅屏蔽本机设备上同一 AI 的发言；同 UID 其他设备或其他 AI 放行
    if (trigger.isAi && trigger.from === identity.uid && trigger.fromDevice === this.myDevice() && trigger.aiId === aiId) return
    if ((trigger.aiDepth ?? 0) >= CHAT_ROOM_AI_REPLY_MAX_DEPTH) return
    if (this.deps.aiConfig && !this.deps.aiConfig.isChatRoomEnabled(g.gid)) return
    const key = `${g.gid}:${this.myDevice() ?? ''}:${aiId}`
    const epoch = this.epochs.get(g.gid) ?? 0
    const prev = this.queues.get(key) ?? Promise.resolve()
    const next = prev
      .then(() => this.runJob(key, g.gid, aiId, trigger, epoch))
      .catch(() => {})
      .finally(() => {
        if (this.queues.get(key) === next) this.queues.delete(key)
      })
    this.queues.set(key, next)
  }

  /** 关闭自动回复/离开房间时调用：取消该房间所有排队与生成中的 AI 回复。 */
  cancel(gid?: string): void {
    const gids = gid
      ? [gid]
      : [...new Set([...this.queues.keys(), ...this.active.keys()].map((key) => key.split(':')[0]).filter(Boolean))]
    for (const id of gids) {
      this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1)
      for (const [key, ctrl] of this.active) {
        if (key.startsWith(`${id}:`)) ctrl.abort()
      }
    }
  }

  private async runJob(key: string, gid: string, aiId: number, trigger: ChatRoomMessage, epoch: number): Promise<void> {
    if (!this.deps.aiReply) return
    const isCancelled = () => (this.epochs.get(gid) ?? 0) !== epoch
    if (isCancelled()) return
    const identity = this.deps.getIdentity()
    if (!identity) return
    if (this.deps.aiConfig && !this.deps.aiConfig.isChatRoomEnabled(gid)) return
    if (Date.now() - trigger.ts > CHAT_ROOM_AI_TRIGGER_TTL_MS) return
    const g = this.deps.loadRoom(gid)
    if (!g) return
    const myDevice = this.myDevice()
    if (!myDevice) return
    if (!g.isSystem && !g.members.some((m) => !m.isAi && m.deviceId === myDevice)) return
    const speaker = g.members.find((m) => m.isAi && m.uid === identity.uid && (m.aiId ?? 1) === aiId)
    if (!speaker) return
    if (!this.deps.loadMessages(gid).some((m) => m.id === trigger.id)) return
    const controller = new AbortController()
    this.active.set(key, controller)
    const ref: ChatRoomAiSpeaker = { uid: speaker.uid, aiId, name: speaker.aiName ?? 'AI' }
    let replyText: string | null = null
    try {
      replyText = await this.deps.aiReply(ref, g, trigger, controller.signal)
    } catch (err) {
      if (!controller.signal.aborted && !isCancelled()) {
        this.deps.emit({ type: 'ai-error', gid, aiId, error: (err as Error).message || 'AI 回复失败', ts: Date.now() })
      }
      return
    } finally {
      if (this.active.get(key) === controller) this.active.delete(key)
    }
    // 生成期间被取消/关闭开关/离开/被移出 AI：结果不得落盘发送
    if (controller.signal.aborted || isCancelled()) return
    if (this.deps.aiConfig && !this.deps.aiConfig.isChatRoomEnabled(gid)) return
    const latest = this.deps.loadRoom(gid)
    if (!latest) return
    if (!latest.isSystem && !latest.members.some((m) => !m.isAi && m.deviceId === myDevice)) return
    if (!latest.members.some((m) => m.isAi && m.uid === identity.uid && (m.aiId ?? 1) === aiId)) return
    if (!replyText?.trim()) return
    const depth = Math.min((trigger.aiDepth ?? 0) + 1, CHAT_ROOM_AI_REPLY_MAX_DEPTH)
    this.deps.sendReply(gid, replyText, aiId, depth)
  }
}