/**
 * @category 多实例
 * @summary 聊天室 AI 发言身份的添加/移除规则（从 chat-room-service 拆出）
 */
import { parseIdentity } from '../lan/lan-types'
import type { ChatRoomInfo } from './chat-room-types'

export interface AiSpeakerAddResult {
  ok: boolean
  aiId?: number
  name?: string
  avatar?: string
  error?: string
}

export function addAiSpeakerToRoom(args: {
  g: ChatRoomInfo
  identity: { uid: number; 用户名: string }
  myDevice: string | null
  name: string
  aiId: number
  getAiProfile?: (aiId: number) => { uid: number; aiId: number; name: string; avatar?: string } | null
}): AiSpeakerAddResult {
  const { g, identity, myDevice, aiId, getAiProfile } = args
  if (g.isSystem) return { ok: false, error: '全员频道不支持 AI 发言身份' }
  if (!myDevice || !g.members.some((m) => m.deviceId === myDevice && !m.isAi)) {
    return { ok: false, error: '不在聊天室中' }
  }
  if (!Number.isInteger(aiId) || aiId <= 0) return { ok: false, error: 'AI 编号不合法' }
  let aiName = (args.name ?? '').trim()
  let aiAvatar: string | undefined
  const profile = getAiProfile?.(aiId)
  if (getAiProfile) {
    if (!profile) return { ok: false, error: `AI 不存在或已停用（aiId=${aiId}）` }
    aiName = profile.name
    aiAvatar = profile.avatar
  }
  if (!aiName) return { ok: false, error: 'AI 名称不能为空' }
  if (g.members.some((m) => m.isAi && m.uid === identity.uid && m.aiId === aiId)) {
    return { ok: false, error: '该 AI 已在聊天室中' }
  }
  if (g.members.some((m) => m.isAi && m.aiName === aiName)) return { ok: false, error: '同名 AI 已存在' }
  g.members.push({
    uid: identity.uid,
    role: 'member',
    joinedAt: Date.now(),
    isAi: true,
    aiId,
    aiName,
    ...(aiAvatar !== undefined ? { aiAvatar } : {})
  })
  return { ok: true, aiId, name: aiName, ...(aiAvatar !== undefined ? { avatar: aiAvatar } : {}) }
}

export function removeAiSpeakerFromRoom(
  g: ChatRoomInfo,
  identity: { uid: number; 用户名: string },
  aiIdentity: string
): { ok: boolean; error?: string } {
  if (g.isSystem) return { ok: false, error: '全员频道不支持 AI 发言身份' }
  const parsed = parseIdentity(aiIdentity)
  if (!parsed || parsed.aiId === undefined) return { ok: false, error: 'AI 身份格式应为 UID-AIID' }
  const idx = g.members.findIndex((m) => m.isAi && m.uid === parsed.uid && m.aiId === parsed.aiId)
  if (idx < 0) return { ok: false, error: 'AI 发言身份不存在' }
  const ai = g.members[idx]
  if (g.ownerUid !== identity.uid && ai.uid !== identity.uid) {
    return { ok: false, error: '仅 AI 属主或室主可移除' }
  }
  g.members.splice(idx, 1)
  return { ok: true }
}