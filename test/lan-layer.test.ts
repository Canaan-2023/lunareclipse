import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { LanService } from '../electron/main/multi-instance/lan/lan-service'
import { LanPeerStore } from '../electron/main/multi-instance/lan/peer-store'
import type { LanEnvelope, LanPeer } from '../electron/main/multi-instance/lan/lan-types'

/**
 * L0 局域网通信层冒烟测试（0.57 纯设备 UUID 契约）：
 * 1. 两个终端（uid=1 / uid=2）各自启动 LanService，各带自己的设备 UUID
 * 2. 注入全员 roster（含双方设备 UUID 与地址）→ 模拟主系统名册下发
 * 3. 验证：按设备 UUID 直连送达 / 双向可通 / 离线入 outbox / 上线补投 / 在线状态维护
 *
 * 注意竞态窗口：对端进程停止后，本端 close 事件是异步传播的；
 * 在传播完成前发送可能 false-positive 为 direct（TCP 语义固有，
 * 需上层 ack 才能根除）。测试中对关闭传播显式等待，模拟真实时序。
 */
describe('lan-layer L0', () => {
  const rootA = mkdtempSync(join(tmpdir(), 'lan-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'lan-b-'))
  const receivedA: LanEnvelope[] = []
  const receivedB: LanEnvelope[] = []
  /** 设备 UUID 即唯一对外账号（uid 只做内部记账） */
  const DEV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const DEV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  let a: LanService
  let b: LanService
  /** B 重启后的实际监听端口（重启后 B 的 hello 会携带该值，A 侧连接表据此记录） */
  let bCurrentPort = 0

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  beforeAll(async () => {
    a = new LanService({
      root: rootA,
      role: 'master',
      deviceId: DEV_A,
      discovery: { enabled: false },
      getIdentity: () => ({ uid: 1, 用户名: 'master-user' }),
      pickLanIp: () => '127.0.0.1',
      // 系统临时端口：不与正在运行的应用 / 并行 LAN 测试抢 62003+ 端口段
      port: 0,
      onMessage: (env) => receivedA.push(env)
    })
    b = new LanService({
      root: rootB,
      role: 'satellite',
      deviceId: DEV_B,
      discovery: { enabled: false },
      getIdentity: () => ({ uid: 2, 用户名: 'sat-user' }),
      pickLanIp: () => '127.0.0.1',
      port: 0,
      onMessage: (env) => receivedB.push(env)
    })

    const ra = await a.start()
    const rb = await b.start()
    expect(ra.ok).toBe(true)
    expect(rb.ok).toBe(true)

    // 模拟主系统名册下发：双方都拿到全员 roster（含设备 UUID 与地址）
    const roster: LanPeer[] = [
      { uid: 1, deviceId: DEV_A, 用户名: 'master-user', role: 'master', lanIp: '127.0.0.1', lanPort: ra.port!, online: true, lastSeen: Date.now() },
      { uid: 2, deviceId: DEV_B, 用户名: 'sat-user', role: 'satellite', lanIp: '127.0.0.1', lanPort: rb.port!, online: true, lastSeen: Date.now() }
    ]
    new LanPeerStore(rootA).saveRosterCache(roster)
    new LanPeerStore(rootA).applyRoster(roster)
    new LanPeerStore(rootB).saveRosterCache(roster)
    new LanPeerStore(rootB).applyRoster(roster)
  })

  afterAll(async () => {
    await a?.stop()
    await b?.stop()
    rmSync(rootA, { recursive: true, force: true })
    rmSync(rootB, { recursive: true, force: true })
  })

  it('握手后可直连送达（master → satellite，按设备 UUID 寻址）', async () => {
    const result = a.sendToAddress(2, DEV_B, 'friend.message', { text: 'hello from master' })
    expect(result.ok).toBe(true)
    await sleep(800)
    expect(receivedB.length).toBeGreaterThan(0)
    expect(receivedB[0].type).toBe('friend.message')
    expect(receivedB[0].payload).toEqual({ text: 'hello from master' })
    expect(receivedB[0].from).toBe(1)
    expect(receivedB[0].toDevice).toBe(DEV_B)
  })

  it('双向可通（satellite → master）', async () => {
    b.sendToAddress(1, DEV_A, 'friend.message', { text: 'reply from satellite' })
    await sleep(800)
    expect(receivedA.length).toBeGreaterThan(0)
    expect(receivedA[0].type).toBe('friend.message')
    expect(receivedA[0].from).toBe(2)
    expect(receivedA[0].toDevice).toBe(DEV_A)
  })

  it('对端离线时消息入 outbox，上线后补投', async () => {
    // 优雅停止 B，等待 close 事件传播到 A（对端在线状态更新为离线、连接表清理）
    await b.stop()
    await sleep(300)
    expect(new LanPeerStore(rootA).getPeerByDevice(DEV_B)?.online).toBe(false)

    // 此刻发送 → 应**同步**入 A 的 outbox（记录发送时刻窗口：补投信封 ts 必须落在其中）。
    // 断言不等待：`sendToAddress` 返回 mode='outbox' 时，消息必须已经在盘上——
    // 否则异步建连卡在旧端口时会有一段「调用方以为已排队、实际没落盘」的丢失窗口。
    const sentBefore = Date.now()
    const result = a.sendToAddress(2, DEV_B, 'publish-board.article', { title: 'offline message' })
    const sentAfter = Date.now()
    expect(result.ok).toBe(true)
    expect(result.mode).toBe('outbox')
    // outbox 目录名即收件设备 UUID（不再有旧数字 uid 目录）
    const outboxDir = join(rootA, 'federation', 'outbox', DEV_B)
    let files: string[] = []
    try {
      files = readdirSync(outboxDir).filter((f) => f.endsWith('.json'))
    } catch {
      files = []
    }
    expect(files.length).toBeGreaterThan(0)

    // B 重启 → B 主动回连 A（roster 中 A 在线）→ A 收到 hello 后补投 outbox
    const rb = await b.start()
    expect(rb.ok).toBe(true)
    bCurrentPort = rb.port!
    await sleep(1500)
    const receivedAfter = receivedB.filter((env) => env.type === 'publish-board.article')
    expect(receivedAfter.length).toBeGreaterThan(0)
    expect(receivedAfter[0].payload).toEqual({ title: 'offline message' })
    // 时间戳保真：补投信封 ts = 原始发送时刻（落在发送窗口内），而非补投时刻
    expect(receivedAfter[0].ts).toBeGreaterThanOrEqual(sentBefore)
    expect(receivedAfter[0].ts).toBeLessThanOrEqual(sentAfter)
    // 远早于补投到达时刻（发送后至少等待了 300+300+1500ms）
    expect(receivedAfter[0].ts).toBeLessThanOrEqual(Date.now() - 1000)
  })

  it('对端在连接表中记录 lastSeen 与在线态', async () => {
    // 上一用例结束时 B 已在线且 A 已登记。
    // 端口断言不用 beforeAll 时的首次启动快照——B 重启后可能拿到新的临时端口；
    // 因此以「B 重启后的实际端口」为准：A 的连接表应记录 B 当前真实监听端口。
    const peer2 = new LanPeerStore(rootA).getPeerByDevice(DEV_B)
    expect(peer2).not.toBeNull()
    expect(peer2!.online).toBe(true)
    expect(peer2!.lastSeen).toBeTypeOf('number')
    expect(peer2!.lanPort).toBe(bCurrentPort)
  })
})

/**
 * 0.57 LAN 对端表主键：uid 只是内部记账（可能撞车），通信地址必须是设备 UUID。
 * 若仍以 uid 为键，同 uid 的两台设备会互相覆盖/顶掉对端位。
 */
describe('lan 对端表主键（设备 UUID）', () => {
  const root = mkdtempSync(join(tmpdir(), 'lan-peer-key-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('同 uid 的两台设备按各自 UUID 并存，按设备 UUID 精确查询', () => {
    const store = new LanPeerStore(root)
    store.updatePeer({ uid: 7, deviceId: 'uuid-aaa', 用户名: '同号A', role: 'standalone', lanIp: '10.0.0.2', lanPort: 62003, online: false, lastSeen: Date.now() })
    store.updatePeer({ uid: 7, deviceId: 'uuid-bbb', 用户名: '同号B', role: 'standalone', lanIp: '10.0.0.3', lanPort: 62003, online: true, lastSeen: Date.now() })
    const peers = store.listPeers().filter((p) => p.uid === 7)
    expect(peers).toHaveLength(2)
    expect(store.getPeerByAddress('uuid-aaa')?.用户名).toBe('同号A')
    expect(store.getPeerByDevice('uuid-bbb')?.用户名).toBe('同号B')
  })

  it('名册缓存里缺设备 UUID 的旧条目直接丢弃（无 UUID 对端不兼容）', () => {
    const store = new LanPeerStore(root)
    writeFileSync(
      join(root, 'federation', 'roster-cache.json'),
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        items: [
          { uid: 1, 用户名: '旧记录', role: 'standalone', online: false, lastSeen: null },
          { uid: 7, deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 用户名: '新记录', role: 'standalone', online: true, lastSeen: Date.now() }
        ]
      })
    )
    expect((store.loadRosterCache()?.items ?? []).map((p) => p.用户名)).toEqual(['新记录'])
  })
})
