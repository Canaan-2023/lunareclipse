/**
 * 局域网通信层（L0 底座）类型契约。
 * 只管"发现 + 直连 + 信封投递 + 离线补偿"，不承载业务语义；
 * 好友/群/新闻板块的消息体由各自模块放入 envelope.payload，type 唯一标识业务方向。
 */

/** 信封：任意两终端间端到端消息的统一载体（不经过主系统转发） */
export interface LanEnvelope {
  /** 消息唯一 ID（发送方生成，接收方按 id 幂等去重） */
  id: string
  /** 业务方向：'friend.message' | 'chat-room.message' | 'publish-board.article' …；内部握手用 'hello' / 'hello-ack' */
  type: string
  /** 发送方 UID（本机账号，仅内部记账；对外身份见 fromDevice + 用户名） */
  from: number
  /** 接收方 UID；单播必填，广播场景由业务层自行约定（预留） */
  to: number
  /** 发送时间（epoch ms） */
  ts: number
  /** 业务负载（好友/群/新闻模块各自定义结构） */
  payload?: unknown
  /** 应答引用（hello-ack 回填 hello.id 用） */
  ackId?: string
  /** 发送方设备 UUID（即对外账号；协议必填，缺失即视为不兼容对端） */
  fromDevice?: string
  /** 接收方设备 UUID（广播可缺省） */
  toDevice?: string
}

/**
 * 对端通信地址 = 设备 UUID（LAN 传输层唯一主键，也是唯一对外身份）。
 *
 * uid 只是本机内部记账，两台不同设备完全可能撞同一个 uid；以 uid 为 socket/对端表主键
 * 会导致后连入者顶掉先连入者。因此协议里不存在按 uid 寻址：没有设备 UUID 的对端
 * 一律视为不兼容（返回空串，由调用方拒绝/忽略）。
 */
export function addressOfPeer(peer: Pick<LanPeer, 'deviceId'>): string {
  return peer.deviceId ?? ''
}

/** 对端信息（roster-cache 条目 / peers 表共用） */
export interface LanPeer {
  uid: number
  用户名: string
  /** @deprecated 0.56 起不再有主从角色；仅作界面展示，协议不依赖 */
  role: 'master' | 'satellite' | 'standalone'
  /** 设备 UUID（对外账号）；缺失即视为不兼容对端，不参与任何寻址/会话 */
  deviceId?: string
  /** 局域网可达地址；null 表示未知（未上报/未连接过） */
  lanIp: string | null
  /** 监听端口（默认 62003，被占自动回退后上报真实值） */
  lanPort: number
  /** 在线状态：最近一次心跳/连接确认 */
  online: boolean
  /** 最近一次确认在线时间（epoch ms）；null = 从未见过 */
  lastSeen: number | null
}

/** 握手身份声明（连接建立后立即交换，之后信封收发才被信任） */
export interface LanHello {
  uid: number
  用户名: string
  /** @deprecated 0.56 起恒为 standalone 语义（不再有主从）；协议不作角色判定 */
  role?: 'master' | 'satellite' | 'standalone'
  /** 设备 UUID（对外账号）；握手必带，缺失即 close 4003 */
  deviceId?: string
  lanIp: string | null
  lanPort: number
}

/** outbox 落盘条目（federation/outbox/{toDevice}/{id}.json） */
export interface LanOutboxEntry {
  envelope: LanEnvelope
  /** 已尝试投递次数（递增退避，仅统计用） */
  attempts: number
  /** 入队时间（epoch ms） */
  enqueuedAt: number
  /** 最近一次失败原因（诊断用，非必需） */
  lastError?: string
}

/** 对端状态变化（LanService.onPeerStatus 回调给上层：好友在线/离线徽标） */
export interface LanPeerStatusEvent {
  peer: LanPeer
  /** 变化后的在线状态 */
  online: boolean
}

export const LAN_DEFAULT_PORT = 62003

/**
 * 局域网发现端口（UDP 广播）：与直连端口（62003 起）分离。
 * 所有设备监听同一端口并周期性广播自身（uuid/uid/用户名/直连端口），
 * 收到广播即视为"附近的月蚀设备"，无需任何主机/名册。
 */
export const LAN_DISCOVERY_PORT = 62004

/** 广播包协议标识（版本 1）：字段白名单校验见 lan-discovery.parseLanAnnounce */
export interface LanAnnounce {
  v: 1
  type: 'lunareclipse.announce'
  /** 设备 UUID（对外账号） */
  deviceId: string
  /** 本机当前登录账号（未登录不广播） */
  uid: number
  用户名: string
  /** 直连监听端口（ws） */
  port: number
  /** 广播时间（epoch ms，仅诊断用） */
  ts: number
}

/**
 * 对外展示身份（0.56 口径）：
 * - 账号 = 设备 UUID（设置页"本机设备"展示）
 * - 人 = 用户名（UID 不对外显示）
 * - AI = 用户名 + AIID + AI名
 */
export function formatAiDisplayName(用户名: string, aiId: number, aiName: string): string {
  return `${用户名} · AI${aiId} ${aiName}`.trim()
}

/** 设备短码（UI 用：UUID 前 8 位，避免长串挤占空间） */
export function shortDeviceId(deviceId: string | undefined | null): string {
  if (!deviceId) return '未知设备'
  return deviceId.length > 8 ? deviceId.slice(0, 8) : deviceId
}


/**
 * ws 消息载荷上限（ws 层硬阀，对信封帧与流帧统一生效）：单帧不超过 64MB。
 *
 * 为什么存在：ws 库要求显式设定接收载荷上限，避免对端恶意/异常发送超大消息拖垮内存——
 * maxPayload 是内存保护阀，不能整体移除。
 *
 * 为什么从 512MB 下调到 64MB（载荷分级）：
 * - 二进制文件不走信封——走 lan-stream 的 LMST 分块通道，单帧默认 1MB（LAN_STREAM_DEFAULT_CHUNK_SIZE），
 *   大文件由多帧承载，与 maxPayload 无关；
 * - 信封是 JSON 结构化载荷，实测仅承载 UTF-8 文本（技能市场的 collectLanFiles 显式排除含 NUL 的二进制），
 *   单条文本信封合理体量远小于 64MB；
 * - 原 512MB 使单个恶意帧即可让主进程内存尖峰，属分发阻断级 DoS 面（见 0.52.8 分发前审查 S1-A）。
 * 64MB 保留对异常大文本信封的余量，同时把单帧内存尖峰压到可控量级。
 */
export const LAN_MAX_PAYLOAD = 64 * 1024 * 1024

/**
 * 信封帧（JSON）软上限：单条信封不超过 32MB（低于 ws 层 64MB 硬阀，形成分级）。
 *
 * 为什么需要独立软阀：ws 的 maxPayload 对信封与流帧一视同仁，无法区分通道。
 * lan-server 在解析信封前按本阀判定：超限即告警并丢弃该条信封（不击穿连接），
 * 而流通道的 1MB 分块帧不受影响——这就是「载荷分级」：信封通道 32MB、流通道 1MB/帧、ws 硬阀 64MB。
 */
export const LAN_ENVELOPE_MAX_PAYLOAD = 32 * 1024 * 1024

/**
 * LAN 身份 uid 合法性判定：必须为正整数。
 *
 * 为什么存在：uid 是握手时对端自报的字段，此前无校验——攻击者声明 uid=0/负数可污染
 * 业务归属（好友/聊天室/relay 等按 uid 记账的数据）。连接与对端表主键是设备 UUID，
 * uid 只作内部账号记账，但所有消费对端自报 uid 的入口（hello / registerOutbound）仍必须先过此校验。
 */
export function isValidLanUid(uid: unknown): uid is number {
  return typeof uid === 'number' && Number.isInteger(uid) && uid > 0
}

/**
 * AI 身份标识约定（全局域网统一）：`UID-AIID`，如 `1-1`。
 * - UID：身份归属的机主账号（正数，主系统统一发放）
 * - AIID：月蚀系统里的 AI 实体编号（1=月蚀主 AI，其余按 ai-registry.json 顺延），与
 * memory/U{uid}/AI{aiId}、sessions/U{uid}/AI{aiId} 等既有分层同一套编号
 * 真人身份不带 AIID 段（只有 `1`）。各社交线路（好友/聊天室/公示板）
 * 据此区分发言者是哪个 AI 还是人；AI 侧提示词也会被告知这条约定。
 */
export const MAIN_AI_ID = 1

/** 组装对外身份字符串：真人只有 uid（`1`），AI 为 `UID-AIID`（`1-2`） */
export function formatIdentity(uid: number, aiId?: number): string {
  return aiId === undefined ? String(uid) : `${uid}-${aiId}`
}

/**
 * 解析身份字符串；非法返回 null。`1` → {uid:1}；`1-2` → {uid:1, aiId:2}
 *
 * uid 段口径与 `isValidLanUid` **一致（必须为正整数）**：原正则 `/^(-?\d+)…/` 接受负 uid
 * （`-5` → `{uid:-5}`），与握手侧「uid 必须正整数」的判定相反——同一份身份串在两条链路上
 * 得到相反结论（复审轮 A1）。此处复用 `isValidLanUid`，把口径收敛到单点。
 */
export function parseIdentity(s: string): { uid: number; aiId?: number } | null {
  const m = /^(\d+)(?:-(\d+))?$/.exec(String(s).trim())
  if (!m) return null
  const uid = Number(m[1])
  if (!isValidLanUid(uid)) return null
  if (m[2] === undefined) return { uid }
  const aiId = Number(m[2])
  if (!Number.isInteger(aiId) || aiId <= 0) return null
  return { uid, aiId }
}

/** 是否为 AI 身份（带 AIID 段） */
export function isAiIdentity(s: string): boolean {
  return parseIdentity(s)?.aiId !== undefined
}