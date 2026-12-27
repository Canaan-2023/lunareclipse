import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  deriveUidBase,
  generateDeviceUuid,
  isValidDeviceId,
  loadNodeIdentity,
  readNodeIdentityUuid,
  resetNodeIdentityCacheForTest,
  saveNodeIdentityUuid,
} from '../electron/main/multi-instance/node-identity'

describe('node-identity：设备 UUID（对外账号）', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'node-identity-'))
    resetNodeIdentityCacheForTest()
  })

  afterEach(() => {
    resetNodeIdentityCacheForTest()
    rmSync(root, { recursive: true, force: true })
  })

  it('首次调用生成合法 UUID 并写入 node.json', () => {
    const id = loadNodeIdentity(root)
    expect(isValidDeviceId(id.uuid)).toBe(true)
    const onDisk = JSON.parse(readFileSync(join(root, 'node.json'), 'utf-8'))
    expect(onDisk.uuid).toBe(id.uuid)
    expect(onDisk.version).toBe(1)
  })

  it('幂等：同一 root 多次读取返回同一 UUID，且不重写文件', () => {
    const first = loadNodeIdentity(root)
    const raw = readFileSync(join(root, 'node.json'), 'utf-8')
    // 绕过进程内缓存（模拟重启）也应读到同一值
    resetNodeIdentityCacheForTest()
    const second = loadNodeIdentity(root)
    expect(second.uuid).toBe(first.uuid)
    expect(readFileSync(join(root, 'node.json'), 'utf-8')).toBe(raw)
  })

  it('只新增 node.json：不创建/不改写 instance.json', () => {
    writeFileSync(join(root, 'instance.json'), JSON.stringify({ role: 'master' }), 'utf-8')
    const before = readFileSync(join(root, 'instance.json'), 'utf-8')
    loadNodeIdentity(root)
    expect(readFileSync(join(root, 'instance.json'), 'utf-8')).toBe(before)
  })

  it('文件损坏时重建 UUID（不抛错）', () => {
    writeFileSync(join(root, 'node.json'), '{ broken', 'utf-8')
    const id = loadNodeIdentity(root)
    expect(isValidDeviceId(id.uuid)).toBe(true)
  })

  it('派生 UID 起始号：6 位且不同设备不同（降低跨机撞号）', () => {
    const a = deriveUidBase('3f2504e0-4f89-41d3-9a0c-0305e82c3301')
    const b = deriveUidBase('9c858901-8a57-4791-81fe-4c455b099bc9')
    expect(a).toBeGreaterThanOrEqual(100_000)
    expect(a).toBeLessThan(1_000_000)
    expect(a).not.toBe(b)
    // 同一 UUID 必须稳定（跨重启不变）
    expect(deriveUidBase('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe(a)
  })

  it('用户改 UUID：落盘 + 下次启动读到新值，且保留原 createdAt', () => {
    const original = loadNodeIdentity(root)
    const target = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
    const saved = saveNodeIdentityUuid(root, target.toUpperCase())
    expect(saved.uuid).toBe(target) // 统一小写
    expect(saved.createdAt).toBe(original.createdAt)

    // 本次运行内缓存仍是旧值（运行中换值会让 LAN/路由栈对不上，故设计为重启生效）
    expect(loadNodeIdentity(root).uuid).toBe(original.uuid)

    // 模拟重启：清缓存后读到新值
    resetNodeIdentityCacheForTest()
    expect(loadNodeIdentity(root).uuid).toBe(target)
  })

  it('用户改 UUID：非法格式抛错且不改动磁盘', () => {
    const original = loadNodeIdentity(root)
    const before = readFileSync(join(root, 'node.json'), 'utf-8')
    expect(() => saveNodeIdentityUuid(root, 'not-a-uuid')).toThrow()
    expect(() => saveNodeIdentityUuid(root, '')).toThrow()
    expect(readFileSync(join(root, 'node.json'), 'utf-8')).toBe(before)
    expect(loadNodeIdentity(root).uuid).toBe(original.uuid)
  })

  it('生成新 UUID：v4 且每次不同', () => {
    const a = generateDeviceUuid()
    const b = generateDeviceUuid()
    expect(isValidDeviceId(a)).toBe(true)
    expect(isValidDeviceId(b)).toBe(true)
    expect(a).not.toBe(b)
  })

  it('读磁盘 UUID：无文件为 null、改后能立刻读到新值、损坏为 null', () => {
    // 没落盘过
    expect(readNodeIdentityUuid(root)).toBeNull()

    const original = loadNodeIdentity(root)
    expect(readNodeIdentityUuid(root)).toBe(original.uuid)

    // 关键回归：改完 UUID 后，运行中缓存仍是旧值，但设置页要显示磁盘上的新值
    const target = '9c858901-8a57-4791-81fe-4c455b099bc9'
    saveNodeIdentityUuid(root, target)
    expect(loadNodeIdentity(root).uuid).toBe(original.uuid)
    expect(readNodeIdentityUuid(root)).toBe(target)

    writeFileSync(join(root, 'node.json'), '{ broken', 'utf-8')
    expect(readNodeIdentityUuid(root)).toBeNull()
    writeFileSync(join(root, 'node.json'), JSON.stringify({ version: 1, uuid: 'nope' }), 'utf-8')
    expect(readNodeIdentityUuid(root)).toBeNull()
  })
})
