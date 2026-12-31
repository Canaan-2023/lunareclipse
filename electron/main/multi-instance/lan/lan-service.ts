/**
 * 为什么存在：上层业务（好友/群聊/发布板）都依赖"发现-直连-投递"原语，需要集中一处装配服务器/客户端/对端表/离线信箱。
 * 作用：LAN 统一门面：启动/停止整套局域网底座，按 toUid 投递信封（直连或离线 outbox），上报对端与花名册状态。
 */

import { WebSocket } from 'ws'
import { randomUUID } from 'crypto'
import type { LanEnvelope, LanHello, LanPeer, LanPeerStatusEvent } from './lan-types'
import { LAN_DEFAULT_PORT, addressOfPeer } from './lan-types'
import { LanServer } from './lan-server'
import { openLanConnection } from './lan-client'
import { LanPeerStore } from './peer-store'
import { LanOutbox } from './outbox'
import { LanDiscovery } from './lan-discovery'
import { LanStreamManager, parseLanStreamFrame } from './lan-stream'
import type { LanStreamCallbacks, SendStreamResult, SendStreamSpec } from './lan-stream'

/**
 * 在线心跳周期（60s）：主系统 roster 以 lastSeen 距今 <90s 判定在线；ws 层的 20s ping
 * 只保连接存活、不刷新 lastSeen，所以需要应用层心跳把 lastSeen 保持在判定窗口内。
 * 60s = 判定窗口的 2/3，留出上报延迟与单次失败的余量；若调整此值，须同步理解 90s 判定窗口。
 */
const LAN_HEARTBEAT_INTERVAL_MS = 60_000

/**
 * 局域网通信层门面（L0 底座）：
 * - 启动：按 bindHost 绑定直连端口（缺省 127.0.0.1 仅本机）→ 上报在线（satellite 经主系统 /lan/online，master 本机即数据源）→ 拉 roster 刷 peers → 回连在线对端
 * - 发送：直连已存在 → 直接发；有地址无连接 → 出站握手后发；失败 → 入 outbox 落盘
 * - 接收：对端 hello 到达 → 记 online + lastSeen → 补投 outbox → onPeerStatus 通知上层
 * - 停机：上报离线 + 关闭连接与监听
 * 业务语义（好友/群/新闻）不在此层：信封原样转发给 onMessage。
 */
export interface LanServiceDeps {
  /** 数据根目录（federation/ 挂其下） */
  root: string
  /**
   * @deprecated 0.56 起所有设备平等，不再有主从角色；
   * 仅保留给旧配置（satellite 上报在线）兼容，新装配不传。
   */
  role?: 'master' | 'satellite'
  /** 本机设备 UUID（对外账号）；提供时启用 UDP 发现 */
  deviceId?: string
  /** UDP 发现开关（缺省开启；测试可显式关闭） */
  discovery?: { enabled?: boolean; port?: number }
  /**
   * 监听绑定地址（透传给 LanServer；缺省 127.0.0.1 仅本机）。
   * 跨机协作由上层读 config.json 的 lan.bindHost 显式放开到 '0.0.0.0'。
   */
  bindHost?: string
  /**
   * 监听端口基址（透传给 LanServer；缺省 62003 起 +1 回退）。
   * **测试传 0 = 系统临时端口**：避免与正在运行的应用 / 并行测试抢同一段端口
   * （0.53.5 健康检查实测：停掉的端口被别的服务占走后，客户端会连到一个「不是它」的对端）。
   */
  port?: number
  /** 当前登录用户的（UID, 用户名）；未登录返回 null（LAN 不发送） */
  getIdentity: () => { uid: number; 用户名: string } | null
  /** 本机局域网可达 IPv4（无则 LAN 不发、不上报地址） */
  pickLanIp: () => string | null
  /** master 模式：本地构造全员名册（registry 卫星 + users，含各自地址与在线态） */
  getLocalRoster?: () => LanPeer[]
  /** satellite 模式：向主系统上报在线/离线（lanIp/lanPort/online） */
  reportLanStatus?: (info: { lanIp: string | null; lanPort: number; online: boolean }) => Promise<{ ok: boolean; error?: string }>
  /** satellite 模式：从主系统拉全员名册（含地址） */
  fetchRoster?: () => Promise<LanPeer[]>
  /** server 绑定端口后回调（master 模式据此写入本机地址，再拉 roster） */
  onLanStarted?: (port: number) => void
  /** 业务信封回调（收到对端发来的非 hello 消息） */
  onMessage?: (env: LanEnvelope) => void
  /**
   * 撞机上报：听到与**本机 deviceId 相同**的广播（复制安装目录/克隆系统带出了同一份 node.json）。
   * 这类对端默认被当自己静默忽略，届时两台机器互相看不见却毫无提示——由上层记一笔给界面看。
   */
  onSelfUuidSeen?: (peer: { lanIp: string; lanPort: number; uid: number }) => void
  /** 对端在线状态变化（好友列表/群成员徽标用） */
  onPeerStatus?: (ev: LanPeerStatusEvent) => void
  /**
   * 路由兜底（B1b）：直连不可达时调用，由路由层算最短路径并逐跳转发。
   * 返回 true = 已接管（消息已交给首跳，不再入 outbox）；false/未注入 = 保持既有行为（落 outbox）。
   * 为什么用回调而不是让 LAN 依赖路由层：LAN 是 L0 底座，路由是上层能力；
   * 反向依赖会让底座被路由的演进牵制，也会让 LAN 单测必须拉起整条路由链。
   */
  routeFallback?: (env: LanEnvelope, toAddress?: string) => boolean
  /**
   * 二进制流接收回调（任意文件类型的传输通道，与信封通道互补）：
   * onData 按 offset 提供已通过块级 sha256 校验的原始字节，业务层负责落盘/路径校验；
   * onEnd 携带整体校验结论（error 非空 = 校验失败）；onAbort 表示流中途失败。
   */
  onStream?: LanStreamCallbacks
}

export interface LanSendResult {
  ok: boolean
  /** 直连送达 | 经多跳路由转发 | 入 outbox 待补投 | 发送源不可用 */
  mode: 'direct' | 'routed' | 'outbox' | 'no-identity'
  error?: string
}

export class LanService {
  private readonly server: LanServer
  private readonly peers: LanPeerStore
  private readonly outbox: LanOutbox
  /** 二进制流管理器：同一 ws 连接上承载 LMST 流帧（与 JSON 信封按 magic 分流共存） */
  private readonly streams: LanStreamManager
  private started = false
  private stopped = false
  /** 正在尝试出站连接的对端地址（防对同一设备并发建多个连接） */
  private readonly connecting = new Set<string>()
  /** 分系统在线心跳定时器：主系统 roster 以 lastSeen 距今 <90s 判在线，仅启动/停机各上报一次会 90s 后失真 */
  private lanHeartbeat: ReturnType<typeof setInterval> | null = null
  /** UDP 无中心发现（0.56）：deviceId 存在且未显式关闭时启用 */
  private discovery: LanDiscovery | null = null

  constructor(private readonly deps: LanServiceDeps) {
    this.peers = new LanPeerStore(deps.root)
    this.outbox = new LanOutbox(deps.root)
    this.streams = new LanStreamManager(
      {
        onBegin: (peerUid, streamId, meta, deviceId) => this.deps.onStream?.onBegin?.(peerUid, streamId, meta, deviceId),
        onData: (peerUid, streamId, offset, data, deviceId) => this.deps.onStream?.onData(peerUid, streamId, offset, data, deviceId),
        onEnd: (peerUid, streamId, meta, error, deviceId) => this.deps.onStream?.onEnd?.(peerUid, streamId, meta, error, deviceId),
        onAbort: (peerUid, streamId, reason, deviceId) => this.deps.onStream?.onAbort?.(peerUid, streamId, reason, deviceId),
        onProgress: this.deps.onStream?.onProgress
          ? (peerUid, streamId, received, total, deviceId) =>
              this.deps.onStream!.onProgress!(peerUid, streamId, received, total, deviceId)
          : undefined
      }
    )
    this.server = new LanServer(
      () => this.makeHello(),
      {
        onHello: (peer, socket) => this.handlePeerHello(peer, socket),
        onEnvelope: (env) => this.deps.onMessage?.(env),
        onPeerClose: (address, uid) => this.handlePeerClose(address, uid),
        // 二进制帧直通流管理器；握手期（wire 的 hello 监听）天然按 JSON 处理，流帧在握手后才会出现
        onStreamFrame: (uid, raw, address) => {
          const frame = parseLanStreamFrame(raw)
          if (frame) this.streams.handleFrame(address, frame)
        },
        // 连接登记（入站/出站统一路径）后桥接：该对端（通信地址）的流帧经此 socket 收发
        onSocketAttached: (uid, socket, address) => this.streams.attachSocket(uid, socket, address)
      },
      { bindHost: deps.bindHost, ...(deps.port != null ? { port: deps.port } : {}) }
    )
  }

  /** 启动 LAN：绑定端口 → 上报在线 → 拉 roster → 回连在线对端 */
  async start(): Promise<{ ok: boolean; port?: number; error?: string }> {
    if (this.started) return { ok: true, port: this.server.getPort() }
    try {
      const port = await this.server.start()
      this.started = true
      this.stopped = false
      const hello = this.makeHello()

      // 0. 绑定完成后回调（master 模式写入本机地址供 roster 组装）
      this.deps.onLanStarted?.(port)

      // 0.5 UDP 无中心发现：所有设备平等地广播自身并监听同端口，不依赖任何名册。
      // 收到的候选写入 peers 并尝试直连；已连接的对端同样会被反复刷新（"包括它已连接的机器"）。
      if (this.deps.deviceId && this.deps.discovery?.enabled !== false) {
        const discovery = new LanDiscovery({
          deviceId: this.deps.deviceId,
          getAnnounce: () => {
            const identity = this.deps.getIdentity()
            if (!identity) return null
            return { uid: identity.uid, 用户名: identity.用户名, port }
          },
          ...(this.deps.discovery?.port != null ? { port: this.deps.discovery.port } : {}),
          onSeen: (peer) => {
            if (peer.deviceId === this.deps.deviceId) return
            this.peers.updatePeer(peer)
            this.deps.onPeerStatus?.({ peer, online: true })
            void this.ensureConnected(peer)
          },
          onExpired: (deviceId) => {
            const peer = this.peers.getPeerByDevice(deviceId)
            // 连接仍存活时不判离线（UDP 丢包不等于设备消失）
            if (!peer || this.server.hasPeer(addressOfPeer(peer))) return
            this.peers.updatePeer({ ...peer, online: false })
            this.deps.onPeerStatus?.({ peer: { ...peer, online: false }, online: false })
          },
          // 撞机（同 UUID 对端）：不上表，但如实上报给上层提示
          ...(this.deps.onSelfUuidSeen
            ? { onSelfUuidSeen: (peer) => this.deps.onSelfUuidSeen?.(peer) }
            : {})
        })
        const discovered = await discovery.start()
        if (discovered.ok) {
          this.discovery = discovery
          console.log(`[lan] UDP 发现已启动：端口 ${discovered.port}`)
        } else {
          console.warn('[lan] UDP 发现未启动（不影响已配置对端的直连）:', discovered.error)
        }
      }

      // 1. 上报在线（仅旧 satellite 配置保留此兼容路径；0.56 新装配不传 role）
      if (this.deps.role === 'satellite' && this.deps.reportLanStatus) {
        try {
          await this.deps.reportLanStatus({ lanIp: hello?.lanIp ?? null, lanPort: port, online: true })
        } catch (err) {
          console.warn('[lan] 上报在线失败（后续心跳补偿）:', (err as Error).message)
        }
        // 主系统 roster 以 lastSeen 距今 <90s 判定在线：仅启动上报一次会在 90s 后把仍存活的
        // 分系统误标为离线（ws 20s ping 只保连接、不刷 lastSeen）。心跳维持 lastSeen 新鲜；
        // 心跳失败静默（下一次心跳续上），stop() 清理定时器。
        this.lanHeartbeat = setInterval(() => {
          const h = this.makeHello()
          void this.deps.reportLanStatus?.({ lanIp: h?.lanIp ?? null, lanPort: port, online: true }).catch(() => {})
        }, LAN_HEARTBEAT_INTERVAL_MS)
      }

      // 2. 拉 roster 刷 peers 与缓存
      try {
        const roster = this.deps.role === 'master' ? this.deps.getLocalRoster?.() : await this.deps.fetchRoster?.()
        if (roster && roster.length > 0) {
          this.peers.saveRosterCache(roster)
          this.peers.applyRoster(roster)
        }
      } catch (err) {
        console.warn('[lan] 拉取名册失败（保留历史 peers）:', (err as Error).message)
      }

      // 3. 回连在线且已知地址的对端（失败静默，稍后可按需重连）；只认设备 UUID，自己按 deviceId 排除
      const selfDeviceId = this.deps.deviceId
      const targets = this.peers.listPeers().filter((p) => {
        if (!p.online || !p.lanIp || !p.deviceId) return false
        return selfDeviceId ? p.deviceId !== selfDeviceId : true
      })
      for (const peer of targets.slice(0, 32)) {
        void this.ensureConnected(peer)
      }

      console.log(`[lan] 局域网直连服务已启动：端口 ${port}，已登记 ${targets.length} 个在线对端`)
      return { ok: true, port }
    } catch (err) {
      this.started = false
      return { ok: false, error: (err as Error).message }
    }
  }

  /** 停机：上报离线 + 关闭监听与全部连接 */
  async stop(): Promise<void> {
    if (!this.started) {
      this.stopped = true
      return
    }
    this.stopped = true
    if (this.lanHeartbeat) {
      clearInterval(this.lanHeartbeat)
      this.lanHeartbeat = null
    }
    if (this.discovery) {
      this.discovery.stop()
      this.discovery = null
    }
    if (this.deps.role === 'satellite' && this.deps.reportLanStatus) {
      try {
        await this.deps.reportLanStatus({ lanIp: null, lanPort: this.server.getPort(), online: false })
      } catch {
        // 主系统不可达时忽略（对端按心跳超时判定离线）
      }
    }
    this.server.stop()
    // 终止流管理器：中止全部活跃流并回收哈希 worker 池（防句柄泄漏）
    this.streams.destroy()
    this.started = false
  }

  getPort(): number {
    return this.server.getPort()
  }

  isRunning(): boolean {
    return this.started && !this.stopped
  }

  /** 全员名册（roster-cache 刷新后即最新；send/UI 用） */
  listRoster(): LanPeer[] {
    return this.peers.loadRosterCache()?.items ?? this.peers.listPeers()
  }

  /** 直连对端表（含 lastSeen/online） */
  listPeers(): LanPeer[] {
    return this.peers.listPeers()
  }

  /** 本机设备 UUID（对外账号；未注入时为 null） */
  getDeviceId(): string | null {
    return this.deps.deviceId ?? null
  }

  /** 附近设备（0.56 无中心发现的结果）：只含带 deviceId 的对端 */
  listNearbyDevices(): LanPeer[] {
    return this.peers.listPeers().filter((p) => !!p.deviceId)
  }

  /** UDP 发现是否在跑（UI/诊断用） */
  isDiscoveryRunning(): boolean {
    return this.discovery?.isRunning() ?? false
  }

  /**
   * 仅直连发送（不经路由兜底）：供路由层逐跳转发使用。
   * 为什么单列：若路由层复用 `sendToAddress`，`sendToAddress → routeFallback → sendToAddress` 会无限递归。
   * 只接受设备 UUID（协议不存在按 uid 寻址）。
   */
  sendDirect(address: string, env: LanEnvelope): boolean {
    return !!address && this.server.sendTo(address, env)
  }

  /** 待补投消息数（管理窗口展示用） */
  getPendingCount(): number {
    return this.outbox.countPending()
  }

  /**
   * 按**设备 UUID** 发送业务信封（唯一寻址方式）。
   *
   * 直连可达 → 立即送达；不可达但已知地址 → 出站握手再发；仍失败 → 入该地址 outbox 补投；
   * 再不可达才尝试多跳路由（目标地址）。没有设备 UUID 即无法定位对端，直接视为不兼容。
   */
  sendToAddress(uid: number, address: string, type: string, payload: unknown): LanSendResult {
    const identity = this.deps.getIdentity()
    if (!identity) return { ok: false, mode: 'no-identity', error: '未登录，无法发送' }
    if (!address) return { ok: false, mode: 'no-identity', error: '缺少对端设备 UUID，无法发送（对端不兼容）' }
    const selfDevice = this.deps.deviceId
    const env: LanEnvelope = {
      id: randomUUID(),
      type,
      from: identity.uid,
      to: uid,
      ts: Date.now(),
      payload,
      ...(selfDevice ? { fromDevice: selfDevice } : {}),
      toDevice: address
    }
    if (!this.isRunning()) {
      this.outbox.enqueue(identity.uid, uid, payload, type, address, env.ts, selfDevice)
      return { ok: true, mode: 'outbox', error: '局域网未启动，消息已入补投队列，启动后将自动补投' }
    }
    if (this.server.sendTo(address, env)) return { ok: true, mode: 'direct' }
    const peer = this.peers.getPeerByAddress(address)
    if (peer?.lanIp) {
      const queuedEnv = this.outbox.enqueue(identity.uid, uid, payload, type, address, env.ts, selfDevice)
      void this.ensureConnectedAndSend(peer, queuedEnv).then((sent) => {
        if (sent) this.outbox.remove(address, queuedEnv.id)
      })
      return { ok: true, mode: 'outbox', error: '对端不在线，已入补投队列（直连尝试中）' }
    }
    if (this.tryRouteFallback(env, address)) return { ok: true, mode: 'routed' }
    this.outbox.enqueue(identity.uid, uid, payload, type, address, env.ts, selfDevice)
    return { ok: true, mode: 'outbox', error: '对端地址未知，已入补投队列' }
  }

  /** 路由兜底尝试（B1b）：未注入路由层或算不出路径时返回 false，调用方继续走 outbox。 */
  private tryRouteFallback(env: LanEnvelope, toAddress?: string): boolean {
    try {
      return this.deps.routeFallback?.(env, toAddress) === true
    } catch (err) {
      console.warn('[lan] 路由兜底异常（按不可达处理）:', (err as Error).message)
      return false
    }
  }

  /**
   * 发送二进制流到指定 uid（不受文件类型限制：data 帧为原始字节，块级 sha256 + 整体校验）。
   * 与 sendTo 的信封通道互补：文本/结构化载荷走信封，大文件/二进制走流。
   * 流帧与信封帧在同一条 ws 连接上按 magic 分流，互不阻塞。
   * 需要多线路并发时并发调用多次（不同 streamId 交错发送），或用 windowSize 调滑窗深度。
   */
  sendStream(uid: number, spec: SendStreamSpec, options?: { windowSize?: number }): Promise<SendStreamResult> {
    return this.streams.sendStream(uid, spec, options)
  }

  /** 便捷：发送内存 Buffer（自动切块 + 整体哈希） */
  sendBytes(
    uid: number,
    name: string,
    data: Buffer,
    options?: { chunkSize?: number; windowSize?: number; deviceId?: string }
  ): Promise<SendStreamResult> {
    return this.streams.sendBytes(uid, name, data, options)
  }

  /** 便捷：发送本地文件（流式随机读盘，不整文件载入内存） */
  sendFile(uid: number, filePath: string, options?: { name?: string; chunkSize?: number; windowSize?: number; relPath?: string; kind?: 'file' | 'dir'; transferId?: string; totalSha256?: string; deviceId?: string }): Promise<SendStreamResult> {
    return this.streams.sendFile(uid, filePath, options)
  }

  /** 便捷：发送整个目录（递归保结构；目录项流 + 文件流多线路并发；聚合进度回调） */
  sendDirectory(
    uid: number,
    dirPath: string,
    options?: {
      chunkSize?: number
      windowSize?: number
      concurrency?: number
      ignore?: (relPath: string) => boolean
      onProgress?: (p: import('./lan-stream').LanDirectoryProgress) => void
      transferId?: string
      deviceId?: string
    }
  ): Promise<import('./lan-stream').LanDirectoryResult> {
    return this.streams.sendDirectory(uid, dirPath, options)
  }

  /**
   * 按设备 UUID 精确发送文件流（0.57）：先尝试建立到该设备的直连（若只知道地址未连接），
   * 再只把流投给这一台设备——同 uid 的另一台设备不会被牵连。
   * 对端无该设备信息/连不上时直接失败（流通道无 outbox，不能静默改投其他设备）。
   */
  async sendFileTo(
    uid: number,
    deviceId: string,
    filePath: string,
    options?: { name?: string; transferId?: string; totalSha256?: string }
  ): Promise<SendStreamResult> {
    await this.ensureConnectedByDevice(uid, deviceId)
    return this.streams.sendFile(uid, filePath, { ...options, deviceId })
  }

  /** 按设备 UUID 精确发送整目录（目录内全部流都只投该设备） */
  async sendDirectoryTo(
    uid: number,
    deviceId: string,
    dirPath: string,
    options?: { transferId?: string; onProgress?: (p: import('./lan-stream').LanDirectoryProgress) => void }
  ): Promise<import('./lan-stream').LanDirectoryResult> {
    await this.ensureConnectedByDevice(uid, deviceId)
    return this.streams.sendDirectory(uid, dirPath, { ...options, deviceId })
  }

  /** 确保与指定设备存在连接（已有直连则直接复用；找不到该设备/IP 时静默返回） */
  private async ensureConnectedByDevice(uid: number, deviceId: string): Promise<void> {
    if (this.streams.hasAddress(deviceId)) return
    if (this.server.hasPeer(deviceId)) return
    const peer = this.peers.getPeerByDevice(deviceId) ?? null
    if (peer) await this.ensureConnected(peer)
  }

  /** 诊断/测试：流管理器实例（活跃流数、哈希池大小） */
  getStreamManager(): LanStreamManager {
    return this.streams
  }

  /**
   * 尝试直连并立即投递（调用方**已经**把消息落盘；本函数只负责尝试，不重复入队）。
   * 返回 true = 已直连送达或已交给路由层（调用方据此撤掉 outbox 条目）。
   */
  private async ensureConnectedAndSend(peer: LanPeer, env: LanEnvelope): Promise<boolean> {
    const socket = await this.ensureConnected(peer)
    const fresh = this.peers.getPeerByAddress(addressOfPeer(peer)) ?? peer
    if (socket && this.server.sendTo(addressOfPeer(fresh), env)) return true
    return this.tryRouteFallback(env, addressOfPeer(fresh))
  }

  /** 确保与对端（通信地址）存在活跃出站连接；已连接返回现有 socket；失败返回 null 并置离线 */
  private async ensureConnected(peer: LanPeer): Promise<WebSocket | null> {
    if (!peer.lanIp) return null
    const address = addressOfPeer(peer)
    if (this.server.hasPeer(address)) return this.server.getSocket(address)
    if (this.connecting.has(address)) return null
    this.connecting.add(address)
    try {
      const hello = this.makeHello()
      if (!hello) return null
      const { socket, peer: remoteHello, pending } = await openLanConnection(hello, peer.lanIp, peer.lanPort || LAN_DEFAULT_PORT)
      // **身份校验**（0.57）：地址是缓存，可能已被另一个进程/另一个用户复用。
      // 连上了不等于连对了：必须核对设备 UUID；任一侧报不出 UUID 即视为不兼容。
      const identityMismatch = !peer.deviceId || !remoteHello.deviceId || peer.deviceId !== remoteHello.deviceId
      if (identityMismatch) {
        try {
          socket.terminate()
        } catch {
          // 忽略
        }
        throw new Error(
          `对端身份不符：期望 ${peer.deviceId ?? '缺失设备 UUID'}，实际 ${remoteHello.deviceId ?? '缺失设备 UUID'}`
        )
      }
      const remoteAddress = addressOfPeer(remoteHello)
      if (!this.server.registerOutbound(remoteAddress, remoteHello.uid, socket, pending)) {
        // 本出站连接在双向同时建连中落败：对端保留的是既有连接（本机该地址已有存活连接），直接复用它
        return this.server.getSocket(remoteAddress) ?? this.server.getSocket(address) ?? null
      }
      // 出站握手完成：登记对端在线并补投
      this.handlePeerHello(remoteHello, socket)
      return socket
    } catch (err) {
      // 直连失败：标记离线（保留地址供下次重连），不重试（上层按需再次调用）
      this.peers.updatePeer({ ...peer, online: false, lastSeen: peer.lastSeen })
      this.deps.onPeerStatus?.({ peer: { ...peer, online: false }, online: false })
      void err
      return null
    } finally {
      this.connecting.delete(address)
    }
  }

  /**
   * 收到对端 hello（入站或出站握手完成）：
   * 登记在线态 → 更新地址 → 补投 outbox → 通知上层。
   */
  private handlePeerHello(peer: LanHello, socket: WebSocket): void {
    if (!peer.deviceId) return
    const prev = this.peers.getPeerByAddress(peer.deviceId)
    const merged: LanPeer = {
      uid: peer.uid,
      用户名: peer.用户名,
      role: peer.role ?? prev?.role ?? 'standalone',
      deviceId: peer.deviceId,
      lanIp: peer.lanIp ?? prev?.lanIp ?? null,
      lanPort: peer.lanPort || prev?.lanPort || LAN_DEFAULT_PORT,
      online: true,
      lastSeen: Date.now()
    }
    this.peers.updatePeer(merged)
    const address = addressOfPeer(merged)
    if (!address) return
    const delivered = this.outbox.flushTo(address, (env) => this.server.sendTo(address, env))
    if (delivered > 0) {
      console.log(`[lan] 对端在线，补投 ${delivered} 条消息 → ${address}`)
    }
    this.deps.onPeerStatus?.({ peer: merged, online: true })
    void socket
  }

  /** 对端连接关闭：置离线并通知上层（地址保留供重连；同 uid 的其他设备不受影响） */
  private handlePeerClose(address: string, _uid: number): void {
    this.streams.detachSocket(address)
    const peer = this.peers.getPeerByAddress(address)
    if (!peer) return
    this.peers.updatePeer({ ...peer, online: false })
    this.deps.onPeerStatus?.({ peer: { ...peer, online: false }, online: false })
  }

  /** 本机 hello 身份声明（未登录返回 null） */
  private makeHello(): LanHello | null {
    const identity = this.deps.getIdentity()
    if (!identity) return null
    return {
      uid: identity.uid,
      用户名: identity.用户名,
      role: this.deps.role ?? 'standalone',
      ...(this.deps.deviceId ? { deviceId: this.deps.deviceId } : {}),
      lanIp: this.deps.pickLanIp(),
      lanPort: this.started ? this.server.getPort() : LAN_DEFAULT_PORT
    }
  }
}