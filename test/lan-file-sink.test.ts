import { describe, it, expect } from 'vitest'
import { mkdtempSync, readdirSync, existsSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { LanFileSink } from '../electron/main/multi-instance/lan/lan-file-sink'
import type { LanStreamBeginMeta } from '../electron/main/multi-instance/lan/lan-stream'

/**
 * 文件收件器测试：权限判定 / 路径校验 / 幂等 / 威胁内容防线 / 失败清理。
 * 收端安全语义与业务信封通道一致：任一防线不过则整载荷丢弃、不产出正式文件。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function meta(name: string, size: number): LanStreamBeginMeta {
  return { name, size, chunkSize: 1024 * 1024, chunkCount: Math.max(1, Math.ceil(size / (1024 * 1024))), totalSha256: '' }
}

/** 完整收一条流：begin + 分两次 data + end；返回等待 rename 完成的 promise */
async function feed(sink: LanFileSink, peerDeviceId: string, streamId: number, name: string, payload: Buffer): Promise<void> {
  sink.onBegin(0, streamId, meta(name, payload.length), peerDeviceId)
  const half = Math.floor(payload.length / 2)
  sink.onData(0, streamId, 0, payload.subarray(0, half), peerDeviceId)
  sink.onData(0, streamId, half, payload.subarray(half), peerDeviceId)
  sink.onEnd(0, streamId, { name, size: payload.length }, undefined, peerDeviceId)
  // onEnd 在 write stream flush 回调中 rename，等待落位
  await sleep(80)
}

/** 收件目录内的正式文件（排除 .part） */
function listIncoming(root: string, peerDeviceId: string): string[] {
  const dir = join(root, 'incoming', peerDeviceId)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => !f.endsWith('.part'))
}

describe('lan-file-sink 收件器（默认安全：未放行不落盘）', () => {
  const DEV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const DEV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const DEV_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const DEV_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const DEV_E = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const DEV_F = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const DEV_9 = '99999999-9999-4999-8999-999999999999'

  it('权限判定：allowPeer 拒绝 → 整流被丢弃，incoming 下零文件、无 .part 残留', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-deny-'))
    const sink = new LanFileSink({ root, allowPeer: () => false })
    await feed(sink, DEV_A, 1, 'secret.bin', randomBytes(128))
    expect(listIncoming(root, DEV_A)).toEqual([])
    const peerDir = join(root, 'incoming', DEV_A)
    expect(existsSync(peerDir) ? readdirSync(peerDir).filter((f) => f.endsWith('.part')) : []).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })

  it('权限判定：setAllowPeer 放开后按新规则落盘（无需重建收件器）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-allow-'))
    const sink = new LanFileSink({ root })
    sink.setAllowPeer((deviceId) => deviceId === DEV_9)
    const payload = randomBytes(64)
    await feed(sink, DEV_9, 1, 'ok.bin', payload)
    const files = listIncoming(root, DEV_9)
    expect(files).toHaveLength(1)
    expect(files[0]).toBe(`1-ok.bin`)
    expect(readFileSync(join(root, 'incoming', DEV_9, files[0])).equals(payload)).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('无设备 UUID 的对端一律拒收（不落盘）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-nouuid-'))
    const sink = new LanFileSink({ root, allowPeer: () => true })
    sink.onBegin(0, 1, meta('anon.bin', 4))
    sink.onData(0, 1, 0, Buffer.from([1, 2, 3, 4]))
    sink.onEnd(0, 1, { name: 'anon.bin', size: 4 })
    await sleep(80)
    expect(readdirSync(join(root, 'incoming'))).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })

  it('路径校验：../ 与 Windows 绝对路径素材被剥成单层文件名，绝不越界写盘', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-path-'))
    const sink = new LanFileSink({ root, allowPeer: () => true })
    const payload = randomBytes(32)
    await feed(sink, DEV_B, 1, '../../escape.bin', payload)
    await feed(sink, DEV_B, 2, 'C:\\evil\\rootkit.exe', payload)
    // 越界路径不存在；incoming/{DEV_B} 下仅两个安全单层文件
    expect(existsSync(join(root, 'escape.bin'))).toBe(false)
    expect(existsSync(join(root, 'incoming', '..', '..', 'escape.bin'))).toBe(false)
    expect(existsSync(join(root, 'rootkit.exe'))).toBe(false)
    const files = listIncoming(root, DEV_B)
    // 两个物料分别落成单层安全名（首段为 streamId 前缀；路径成分已被剥除）
    expect(files).toHaveLength(2)
    expect(files.some((f) => f.startsWith('1-') && !f.includes('/') && !f.includes('\\') && !f.includes('..'))).toBe(true)
    expect(files.some((f) => f.startsWith('2-') && !f.includes('/') && !f.includes('\\') && !f.includes('..'))).toBe(true)
    expect(readFileSync(join(root, 'incoming', DEV_B, files[0])).equals(payload)).toBe(true)
    expect(readFileSync(join(root, 'incoming', DEV_B, files[1])).equals(payload)).toBe(true)
    rmSync(root, { recursive: true, force: true })
  })

  it('幂等：同对端同 streamId 已收过 → 重复 begin/data 不重复落盘（无重复文件）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-idem-'))
    const sink = new LanFileSink({ root, allowPeer: () => true })
    const payload = randomBytes(64)
    await feed(sink, DEV_C, 1, 'same.bin', payload)
    expect(listIncoming(root, DEV_C)).toEqual(['1-same.bin'])
    // 重放同一流（begin 幂等命中）
    await feed(sink, DEV_C, 1, 'same.bin', payload)
    expect(listIncoming(root, DEV_C)).toEqual(['1-same.bin'])
    rmSync(root, { recursive: true, force: true })
  })

  it('威胁内容防线：scanContent 命中 → 整流丢弃，.part 被删除、不产出正式文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-threat-'))
    const sink = new LanFileSink({
      root,
      allowPeer: () => true,
      scanContent: (raw) => (raw.includes(Buffer.from('MALWR')) ? '命中伪装载荷' : null)
    })
    const payload = Buffer.concat([randomBytes(16), Buffer.from('MALWR'), randomBytes(16)])
    await feed(sink, DEV_D, 1, 'fake.txt', payload)
    expect(listIncoming(root, DEV_D)).toEqual([])
    expect(readdirSync(join(root, 'incoming', DEV_D)).filter((f) => f.endsWith('.part'))).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })

  it('失败路径：onEnd 携带协议校验错误 → .part 删除、无正式文件；onAbort → .part 清理', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-fail-'))
    const sink = new LanFileSink({ root, allowPeer: () => true })
    sink.onBegin(0, 1, meta('bad.bin', 8), DEV_E)
    sink.onData(0, 1, 0, randomBytes(8), DEV_E)
    sink.onEnd(0, 1, { name: 'bad.bin', size: 8 }, '整体 sha256 校验失败', DEV_E)
    await sleep(80)
    expect(listIncoming(root, DEV_E)).toEqual([])
    expect(readdirSync(join(root, 'incoming', DEV_E)).filter((f) => f.endsWith('.part'))).toEqual([])

    sink.onBegin(0, 2, meta('aborted.bin', 8), DEV_E)
    sink.onData(0, 2, 0, randomBytes(8), DEV_E)
    sink.onAbort(0, 2, '对端重置连接', DEV_E)
    await sleep(80)
    expect(listIncoming(root, DEV_E)).toEqual([])
    expect(readdirSync(join(root, 'incoming', DEV_E)).filter((f) => f.endsWith('.part'))).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })

  it('reset：未收齐的 .part 被清理（服务停止/对端离线时不留半成品）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lan-sink-reset-'))
    const sink = new LanFileSink({ root, allowPeer: () => true })
    sink.onBegin(0, 1, meta('half.bin', 1024), DEV_F)
    sink.onData(0, 1, 0, randomBytes(512), DEV_F)
    sink.reset(DEV_F)
    const dir = join(root, 'incoming', DEV_F)
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([])
    rmSync(root, { recursive: true, force: true })
  })
})
