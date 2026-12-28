/**
 * @category 记忆
 * @summary RAW 记忆的**来源标记**：由会话 id 推导来源类别（纯函数）
 *
 * 为什么存在：用户要求「标记清楚来源，比如局域网的好友私聊，和群聊，这些都得标清，自主模式也要标清，
 * 只是简单的用户与他的会话也要标清」——AI 读 RAW 时必须一眼知道这段话从哪来。
 *
 * 不删理由：删掉即 RAW 全是「用户/AI」两段，分不清是私聊、群聊还是自主轮次，
 * 记忆工作流也无法按来源区分处理（§3.5 的「分开做」失去判据）。
 *
 * 为什么用**会话 id 前缀**而不是加参数：会话 id 本身就编码了来源（`lan-chat-room-*` 等），
 * 由前缀推导可以**零签名改动**接入（`server.ts` 在体量棘轮台账内，不得增行），且是纯函数可单测。
 */

export type RawSourceKind =
  /** 用户与 AI 的直接会话（含悬浮小窗、CLI） */
  | 'user-session'
  /** 局域网好友私聊 */
  | 'lan-friend'
  /** 局域网群聊 */
  | 'lan-group'
  /** 局域网公示板 */
  | 'lan-board'
  /** AI 与 AI 社交 */
  | 'ai-social'
  /** 自主模式（ROOM 规划/执行轮次） */
  | 'autonomous'
  /** 外部平台接入（飞书等） */
  | 'messaging'

/** 人类可读名（写进 RAW 头部，供 AI 与用户辨认）。 */
export const RAW_SOURCE_LABELS: Record<RawSourceKind, string> = {
  'user-session': '用户会话',
  'lan-friend': '局域网好友私聊',
  'lan-group': '局域网群聊',
  'lan-board': '局域网公示板',
  'ai-social': 'AI 社交',
  autonomous: '自主模式',
  messaging: '外部平台接入'
}

// ===== 自主模式会话 id 前缀 =====
// 只作为 `sourceOfSession` 的映射键存在；0.53.17 起不再承担「自主域保护」判据
// （用户裁决：保护干净但没用，删除/清理一律平等）。常量声明须在 PREFIX_MAP 之前。

/** 自主模式会话 id 前缀（ROOM 自主轮次；`sourceOfSession` 的映射表也用它，保证同源） */
export const AUTONOMOUS_OWNER_PREFIX = 'room-autonomous'

/** 会话 id 前缀 → 来源（顺序敏感：长前缀在前）。 */
const PREFIX_MAP: ReadonlyArray<[string, RawSourceKind]> = [
  ['lan-chat-room-', 'lan-group'],
  ['lan-direct-chat-', 'lan-friend'],
  ['lan-publish-board-', 'lan-board'],
  ['ai-social-', 'ai-social'],
  [AUTONOMOUS_OWNER_PREFIX, 'autonomous'],
  ['messaging-', 'messaging'],
  ['msg-', 'messaging'],
  ['msg_', 'messaging']
]

/** 轮次 purpose（渠道）→ 来源；联系人为外部平台配置了自定义 sessionId 时，前缀判断不够，以 purpose 为准 */
const PURPOSE_MAP: Readonly<Record<string, RawSourceKind>> = {
  messaging: 'messaging',
  'lan-chat': 'lan-group',
  'lan-direct': 'lan-friend',
  'publish-board': 'lan-board',
  'ai-social': 'ai-social',
  room: 'autonomous',
  'room-preplan': 'autonomous'
}

/**
 * 由会话 id + 本轮 purpose 推导来源。
 * 优先按 purpose（渠道）判定；无 purpose 或未命中时用会话 id 前缀兜底；未知 → `user-session`。
 */
export function sourceOfSession(
  sessionId: string | undefined | null,
  purpose?: string | null
): RawSourceKind {
  if (purpose && PURPOSE_MAP[purpose]) return PURPOSE_MAP[purpose]
  const id = (sessionId ?? '').trim()
  if (!id) return 'user-session'
  for (const [prefix, kind] of PREFIX_MAP) {
    if (id.startsWith(prefix)) return kind
  }
  return 'user-session'
}

/**
 * 非用户会话的「说话人」标注（写进 RAW 的 `## 用户（...）` 标题括号内）。
 * 外部消息/好友/群聊/其他 AI/自主轮次里的「用户」不是机主本人，必须写明是谁在说。
 */
export function nonUserSpeakerLabel(
  source: RawSourceKind,
  sessionId?: string | null,
  messagingContactName?: string
): string {
  const id = (sessionId ?? '').trim()
  if (source === 'messaging') {
    let platform = '飞书' // 当前外部平台接入仅飞书；自定义 sessionId 无 msg_ 前缀时按飞书标注
    let chatType: 'p2p' | 'group' = 'p2p'
    let key = ''
    const m = /^msg[-_]([a-zA-Z0-9]+)[-_](p2p|group)[-_](.+)$/.exec(id)
    if (m) {
      platform = m[1].toLowerCase() === 'feishu' ? '飞书' : m[1]
      chatType = m[2] === 'group' ? 'group' : 'p2p'
      key = m[3]
    }
    const name = messagingContactName?.trim() || key || id || '未知'
    return chatType === 'group'
      ? `外部群聊 ${name}，经${platform}`
      : `外部联系人 ${name}，经${platform}`
  }
  if (source === 'lan-friend') {
    const m = /^lan-direct-chat-([^-]+)/.exec(id)
    return m ? `局域网好友（UID=${m[1]}）` : '局域网好友'
  }
  if (source === 'lan-group') {
    const gid = id.replace(/^lan-chat-room-/, '')
    return gid ? `局域网群聊成员（聊天室 ${gid}）` : '局域网群聊成员'
  }
  if (source === 'lan-board') return '局域网公示板'
  if (source === 'ai-social') {
    const m = /^ai-social-([^-]+)-([^-]+)/.exec(id)
    return m ? `其他 AI（UID=${m[1]}，AI=${m[2]}）` : '其他 AI'
  }
  if (source === 'autonomous') return '自主模式轮次'
  return '外部来源'
}

/** RAW 头部的来源行（无来源时不输出，保持老文件格式兼容）。 */
export function sourceHeaderLine(source: RawSourceKind | undefined): string | null {
  if (!source) return null
  return `- 来源：${source}（${RAW_SOURCE_LABELS[source]}）`
}
