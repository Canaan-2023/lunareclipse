import { describe, expect, it } from 'vitest'
import type { LanAnnounce } from '../electron/main/multi-instance/lan/lan-types'
import {
  AnnounceTable,
  LanDiscovery,
  collectLocalAddresses,
  isLocalSourceAddress,
  listBroadcastTargets,
  parseLanAnnounce,
} from '../electron/main/multi-instance/lan/lan-discovery'

const VALID: LanAnnounce = {
  v: 1,
  type: 'lunareclipse.announce',
  deviceId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  uid: 1,
  用户名: '月蚀用户',
  port: 62003,
  ts: 1700000000000,
}

describe('lan-discovery：无中心发现（UDP 广播）', () => {
  it('接受合法 announce', () => {
    expect(parseLanAnnounce(JSON.stringify(VALID))).toEqual(VALID)
  })

  it('拒绝非法包：协议/设备号/端口/名称/超长', () => {
    expect(parseLanAnnounce('not json')).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, type: 'other' }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, v: 2 }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, deviceId: 'abc' }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, port: 70000 }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, uid: 0 }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, 用户名: '' }))).toBeNull()
    expect(parseLanAnnounce(JSON.stringify({ ...VALID, 用户名: 'x'.repeat(65) }))).toBeNull()
    expect(parseLanAnnounce('x'.repeat(5000))).toBeNull()
  })

  it('候选表：upsert 刷新最近见到的时间与地址', () => {
    const table = new AnnounceTable()
    table.upsert(VALID, '192.168.1.8', 1000)
    const updated = table.upsert({ ...VALID, port: 62010 }, '192.168.1.9', 2000)
    expect(updated.lanIp).toBe('192.168.1.9')
    expect(updated.lanPort).toBe(62010)
    expect(table.list()).toHaveLength(1)
  })

  it('候选表：超过 TTL 淘汰并返回 deviceId', () => {
    const table = new AnnounceTable()
    table.upsert(VALID, '192.168.1.8', 1000)
    expect(table.sweep(5000, 6000)).toEqual([])
    expect(table.sweep(8000, 6000)).toEqual([VALID.deviceId])
    expect(table.list()).toHaveLength(0)
  })

  it('广播目标包含全局广播与回环（同机多开也能互相发现）', () => {
    const targets = listBroadcastTargets()
    expect(targets).toContain('255.255.255.255')
    expect(targets).toContain('127.0.0.1')
  })
})

describe('lan-discovery：撞机（同 UUID）判据', () => {
  it('本机来源不算撞机：回环、本机网卡、空地址', () => {
    const locals = new Set(['127.0.0.1', '0.0.0.0', '192.168.1.5'])
    expect(isLocalSourceAddress('127.0.0.1', locals)).toBe(true)
    expect(isLocalSourceAddress('192.168.1.5', locals)).toBe(true)
    expect(isLocalSourceAddress('', locals)).toBe(true)
  })

  it('外来地址才算撞机', () => {
    const locals = new Set(['127.0.0.1', '0.0.0.0', '192.168.1.5'])
    expect(isLocalSourceAddress('192.168.1.99', locals)).toBe(false)
    expect(isLocalSourceAddress('10.0.0.7', locals)).toBe(false)
  })

  it('本机地址集合至少含回环', () => {
    expect(collectLocalAddresses().has('127.0.0.1')).toBe(true)
  })

  it('自己的回声不上报撞机（真实 UDP 回环，广播目标含 127.0.0.1）', async () => {
    const collisions: Array<{ lanIp: string }> = []
    const seen: unknown[] = []
    const discovery = new LanDiscovery({
      deviceId: VALID.deviceId,
      port: 0,
      intervalMs: 60_000,
      ttlMs: 60_000,
      getAnnounce: () => ({ uid: VALID.uid, 用户名: VALID.用户名, port: VALID.port }),
      onSelfUuidSeen: (peer) => collisions.push(peer),
      onSeen: (peer) => seen.push(peer),
    })
    const started = await discovery.start()
    expect(started.ok).toBe(true)
    expect(started.port).toBeGreaterThan(0)
    discovery.announce()
    await new Promise((resolve) => setTimeout(resolve, 400))
    discovery.stop()
    expect(collisions).toHaveLength(0)
    expect(seen).toHaveLength(0)
    expect(discovery.table.list()).toHaveLength(0)
  })
})
