/**
 * @category 基础设施
 * @summary 局域网无中心发现：UDP 广播自身 + 监听同端口，按"最近见过"维护附近设备表
 *
 * 为什么存在：0.56 取消主/分系统后没有任何"名册数据源"，设备必须在对等条件下互相发现。
 * 现有 LAN 只认识"已上报地址的对端"，跨机发现实际不存在（`lan/` 下无 dgram/mDNS）。
 * 本模块只做发现（拿到 IP/端口/身份），连接与投递仍由 LanService 负责。
 *
 * 安全边界：
 * - 包体上限 4KB，字段白名单校验（v/type/deviceId/uid/用户名/port），非法包静默丢弃
 * - 只广播最小身份字段，不广播账号密码/内容
 * - 忽略自己 deviceId 的回声
 */

import { createSocket, type Socket, type RemoteInfo } from 'dgram'
import { networkInterfaces } from 'os'
import { isValidDeviceId } from '../node-identity'
import { isValidLanUid } from './lan-types'
import { LAN_DISCOVERY_PORT, type LanAnnounce, type LanPeer } from './lan-types'

/** 单包字节上限：announce 是固定结构，超限即视为异常来源 */
const MAX_ANNOUNCE_BYTES = 4096
/** 广播周期：2s（比直连 20s ping 更频繁，才能"很快看到附近设备"） */
const DEFAULT_INTERVAL_MS = 2_000
/** 过期阈值：6s 没再听到 = 离线（容忍丢 2 个包） */
const DEFAULT_TTL_MS = 6_000

/** 解析广播包；任何不符合白名单结构的输入返回 null（不做 try/catch 之外的猜测） */
export function parseLanAnnounce(raw: Buffer | string): LanAnnounce | null {
  const text = typeof raw === 'string' ? raw : raw.toString('utf-8')
  if (!text || text.length > MAX_ANNOUNCE_BYTES) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const p = data as Partial<LanAnnounce>
  if (p.v !== 1 || p.type !== 'lunareclipse.announce') return null
  if (!isValidDeviceId(p.deviceId)) return null
  if (!isValidLanUid(p.uid)) return null
  if (typeof p.用户名 !== 'string' || !p.用户名.trim() || p.用户名.length > 64) return null
  if (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port <= 0 || p.port > 65535) return null
  return {
    v: 1,
    type: 'lunareclipse.announce',
    deviceId: p.deviceId,
    uid: p.uid,
    用户名: p.用户名,
    port: p.port,
    ts: typeof p.ts === 'number' ? p.ts : 0,
  }
}

/** IPv4 点分地址 ↔ 整数（用于由 IP+掩码推算广播地址） */
function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) + (Number(part) & 0xff)) >>> 0, 0) >>> 0
}

function intToIpv4(n: number): string {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff).join('.')
}

/**
 * 广播目标列表：全局广播 + 各网卡子网广播 + 回环（同机多开时可互相发现）。
 * 不用 mDNS：避免额外依赖与组播加入失败带来的平台差异。
 */
export function listBroadcastTargets(): string[] {
  const targets = new Set<string>(['255.255.255.255', '127.0.0.1'])
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family !== 'IPv4' || item.internal) continue
        const ip = ipv4ToInt(item.address)
        const mask = item.netmask ? ipv4ToInt(item.netmask) : 0
        if (!mask) continue
        const broadcast = (ip | (~mask >>> 0)) >>> 0
        const addr = intToIpv4(broadcast)
        if (addr !== '255.255.255.255') targets.add(addr)
      }
    }
  } catch {
    // 网卡枚举失败：退化为全局广播 + 回环
  }
  return [...targets]
}

/**
 * 本机网卡地址集合（含回环）。
 * 为什么需要：广播目标里有 127.0.0.1 和各网段广播地址，**本机会收到自己刚发的包**；
 * 同机多开（reuseAddr 绑同一端口）时更会互相收到。若不区分来源，同 UUID 判断会把
 * 「自己的回声」误报成「撞机」，界面上就会常驻一条永不消失的「UUID 重复」。
 */
export function collectLocalAddresses(): Set<string> {
  const set = new Set<string>(['127.0.0.1', '0.0.0.0'])
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family !== 'IPv4') continue
        set.add(item.address)
      }
    }
  } catch {
    // 枚举失败只剩回环：此时同网段自回声可能仍被当成对端，但不影响功能正确性
  }
  return set
}

/** 纯函数：来源地址是否属于本机（自己的回声 / 同机多开）。空地址按本机处理（无从判断时宁可不上报） */
export function isLocalSourceAddress(ip: string, locals: Set<string>): boolean {
  if (!ip) return true
  return ip === '127.0.0.1' || ip === '0.0.0.0' || locals.has(ip)
}

/** 附近设备表（纯数据结构，可单测：注入 now 便于验证过期淘汰） */export interface DiscoveryCandidate {
  deviceId: string
  uid: number
  用户名: string
  lanIp: string
  lanPort: number
  lastSeen: number
}

export class AnnounceTable {
  private readonly items = new Map<string, DiscoveryCandidate>()

  upsert(a: LanAnnounce, ip: string, now: number): DiscoveryCandidate {
    const next: DiscoveryCandidate = {
      deviceId: a.deviceId,
      uid: a.uid,
      用户名: a.用户名,
      lanIp: ip,
      lanPort: a.port,
      lastSeen: now,
    }
    this.items.set(a.deviceId, next)
    return next
  }

  /** 淘汰超时项，返回被淘汰的 deviceId 列表 */
  sweep(now: number, ttlMs = DEFAULT_TTL_MS): string[] {
    const expired: string[] = []
    for (const [deviceId, item] of this.items) {
      if (now - item.lastSeen > ttlMs) {
        this.items.delete(deviceId)
        expired.push(deviceId)
      }
    }
    return expired
  }

  list(): DiscoveryCandidate[] {
    return [...this.items.values()]
  }

  get(deviceId: string): DiscoveryCandidate | null {
    return this.items.get(deviceId) ?? null
  }

  clear(): void {
    this.items.clear()
  }
}

export interface LanDiscoveryOptions {
  /** 本机设备 UUID */
  deviceId: string
  /** 本机要广播的身份；未登录返回 null（跳过本轮广播） */
  getAnnounce: () => { uid: number; 用户名: string; port: number } | null
  /** 监听/广播端口（缺省 LAN_DISCOVERY_PORT；测试传 0 由系统分配，但此时跨进程发现不可用） */
  port?: number
  intervalMs?: number
  ttlMs?: number
  /** 看到/刷新一个附近设备（调用方负责连接） */
  onSeen?: (peer: LanPeer) => void
  /** 一个附近设备超时离线 */
  onExpired?: (deviceId: string) => void
  /**
   * 听到**与本机 deviceId 相同**的广播（撞机）。默认行为是把同 UUID 当成自己静默忽略——
   * 那正是问题所在：复制安装目录 / 克隆系统 / 迁移备份都会带出同一份 node.json，
   * 两台机器于是互相看不见、房间与好友也认错人，而界面上毫无提示。
   * 这里把「听到了同一个 UUID」如实上报，让上层提示用户重新生成 UUID。
   * 只上报**非本机来源**的：广播目标含 127.0.0.1 与本网段，本机会收到自己的包，
   * 同机多开也会互收——那些一律静默丢弃，否则界面常驻假警告。
   */
  onSelfUuidSeen?: (peer: { lanIp: string; lanPort: number; uid: number }) => void
}

/**
 * 发现服务：一个 UDP socket 同时负责发广播与收广播。
 * reuseAddr 允许同机多开（多个实例绑同一端口），便于本机自测。
 */
export class LanDiscovery {
  readonly table = new AnnounceTable()
  private socket: Socket | null = null
  private sendTimer: ReturnType<typeof setInterval> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private listenPort = LAN_DISCOVERY_PORT
  private running = false
  private readonly intervalMs: number
  /** 本机地址缓存（10s 过期）：网卡变动（插拔网线/VPN）后能自愈，又不必每个包都枚举网卡 */
  private localsCache: { at: number; set: Set<string> } | null = null
  private readonly ttlMs: number

  constructor(private readonly options: LanDiscoveryOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  async start(): Promise<{ ok: boolean; port: number; error?: string }> {
    if (this.running) return { ok: true, port: this.listenPort }
    const requested = this.options.port ?? LAN_DISCOVERY_PORT
    try {
      const socket = createSocket({ type: 'udp4', reuseAddr: true })
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          socket.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = (): void => {
          socket.removeListener('error', onError)
          resolve()
        }
        socket.once('error', onError)
        socket.once('listening', onListening)
        socket.bind(requested, '0.0.0.0')
      })
      try {
        socket.setBroadcast(true)
      } catch {
        // 某些受限网络下关闭广播能力：仍可接收同机/单播发现
      }
      const addr = socket.address()
      this.listenPort = typeof addr === 'object' && addr ? addr.port : requested
      this.socket = socket
      this.running = true
      socket.on('message', (msg, rinfo) => this.handleMessage(msg, rinfo))
      socket.on('error', (err) => {
        console.warn('[lan-discovery] socket 错误（发现功能降级）:', err.message)
      })
      this.sendTimer = setInterval(() => this.announce(), this.intervalMs)
      this.sweepTimer = setInterval(() => {
        for (const deviceId of this.table.sweep(Date.now(), this.ttlMs)) {
          this.options.onExpired?.(deviceId)
        }
      }, Math.max(500, Math.min(this.intervalMs, this.ttlMs / 2)))
      this.announce()
      return { ok: true, port: this.listenPort }
    } catch (err) {
      return { ok: false, port: 0, error: (err as Error).message }
    }
  }

  stop(): void {
    if (this.sendTimer) {
      clearInterval(this.sendTimer)
      this.sendTimer = null
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.socket) {
      try {
        this.socket.close()
      } catch {
        // 忽略关闭异常
      }
      this.socket = null
    }
    this.table.clear()
    this.running = false
  }

  isRunning(): boolean {
    return this.running
  }

  getPort(): number {
    return this.listenPort
  }

  /** 立即广播一次（测试/UI 手动刷新用） */
  announce(): void {
    const socket = this.socket
    if (!socket) return
    const identity = this.options.getAnnounce()
    if (!identity) return
    const packet: LanAnnounce = {
      v: 1,
      type: 'lunareclipse.announce',
      deviceId: this.options.deviceId,
      uid: identity.uid,
      用户名: identity.用户名,
      port: identity.port,
      ts: Date.now(),
    }
    const payload = Buffer.from(JSON.stringify(packet), 'utf-8')
    for (const target of listBroadcastTargets()) {
      try {
        socket.send(payload, this.listenPort, target, () => {
          // 单个目标发送失败（如无该网段）不影响其余目标
        })
      } catch {
        // 发送异常忽略
      }
    }
  }

  /** 来源是不是本机（自己的回声 / 同机多开）；缓存 10s，网卡变动后自动刷新 */
  private isLocalSource(ip: string): boolean {
    const now = Date.now()
    if (!this.localsCache || now - this.localsCache.at > 10_000) {
      this.localsCache = { at: now, set: collectLocalAddresses() }
    }
    return isLocalSourceAddress(ip, this.localsCache.set)
  }

  private handleMessage(msg: Buffer, rinfo: RemoteInfo): void {
    try {
      const announce = parseLanAnnounce(msg)
      if (!announce) return
      // 同 UUID：可能是撞机（复制安装目录/克隆系统带出同一份 node.json），也可能是自己的回声。
      // 广播目标含 127.0.0.1 与本网段广播，本机必收到自己的包；同机多开还会互收。
      // 判据只能是来源地址：本机来的静默丢弃，外来地址才如实上报给界面。
      if (announce.deviceId === this.options.deviceId) {
        if (this.isLocalSource(rinfo.address)) return
        this.options.onSelfUuidSeen?.({ lanIp: rinfo.address, lanPort: announce.port, uid: announce.uid })
        return
      }
      const candidate = this.table.upsert(announce, rinfo.address, Date.now())
      this.options.onSeen?.({
        uid: candidate.uid,
        用户名: candidate.用户名,
        role: 'standalone',
        deviceId: candidate.deviceId,
        lanIp: candidate.lanIp,
        lanPort: candidate.lanPort,
        online: true,
        lastSeen: candidate.lastSeen,
      })
    } catch (err) {
      // 回调异常不能冒泡到 socket 事件循环（会让主进程崩溃）
      console.warn('[lan-discovery] 处理广播失败:', (err as Error).message)
    }
  }
}
