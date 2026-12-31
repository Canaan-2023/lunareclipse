/**
 * @category 多实例
 * @summary 局域网发送门面（信封 / 流 / 字节 / 文件 / 目录）的统一入口
 */
import type { LanSendResult, LanService } from './lan/lan-service'
import type {
  LanDirectoryProgress,
  LanDirectoryResult,
  LanStreamRelayTag,
  SendStreamResult,
  SendStreamSpec
} from './lan/lan-stream'

export function sendLanVia(
  lan: LanService | null,
  uid: number,
  type: string,
  payload: unknown,
  deviceId?: string
): LanSendResult {
  if (!lan) return { ok: false, mode: 'outbox', error: '局域网未启动' }
  if (!deviceId) return { ok: false, mode: 'no-identity', error: '缺少对端设备 UUID，无法发送（对端不兼容）' }
  return lan.sendToAddress(uid, deviceId, type, payload)
}

export function sendLanStreamVia(
  lan: LanService | null,
  uid: number,
  spec: SendStreamSpec,
  options?: { windowSize?: number }
): Promise<SendStreamResult> {
  if (!lan) return Promise.resolve({ ok: false, error: '局域网未启动', ackedBytes: 0 })
  return lan.sendStream(uid, spec, options)
}

export function sendLanBytesVia(
  lan: LanService | null,
  uid: number,
  name: string,
  data: Buffer,
  options?: { chunkSize?: number; windowSize?: number; relay?: LanStreamRelayTag; transferId?: string; deviceId?: string }
): Promise<SendStreamResult> {
  if (!lan) return Promise.resolve({ ok: false, error: '局域网未启动', ackedBytes: 0 })
  if (!options?.deviceId) {
    return Promise.resolve({ ok: false, error: '缺少对端设备 UUID，无法发送数据（对端不兼容）', ackedBytes: 0 })
  }
  return lan.sendBytes(uid, name, data, options)
}

export function sendLanFileVia(
  lan: LanService | null,
  uid: number,
  filePath: string,
  options?: {
    name?: string
    chunkSize?: number
    windowSize?: number
    relPath?: string
    kind?: 'file' | 'dir'
    relay?: LanStreamRelayTag
    transferId?: string
    totalSha256?: string
    deviceId?: string
  }
): Promise<SendStreamResult> {
  if (!lan) return Promise.resolve({ ok: false, error: '局域网未启动', ackedBytes: 0 })
  if (!options?.deviceId) {
    return Promise.resolve({ ok: false, error: '缺少对端设备 UUID，无法发送文件（对端不兼容）', ackedBytes: 0 })
  }
  return lan.sendFileTo(uid, options.deviceId, filePath, options)
}

export function sendLanDirectoryVia(
  lan: LanService | null,
  uid: number,
  dirPath: string,
  options?: {
    chunkSize?: number
    windowSize?: number
    concurrency?: number
    ignore?: (relPath: string) => boolean
    onProgress?: (p: LanDirectoryProgress) => void
    relay?: LanStreamRelayTag
    transferId?: string
    deviceId?: string
  }
): Promise<LanDirectoryResult> {
  if (!lan) return Promise.resolve({ ok: false, error: '局域网未启动', ackedBytes: 0, files: 0, dirs: 0 })
  if (!options?.deviceId) {
    return Promise.resolve({
      ok: false,
      error: '缺少对端设备 UUID，无法发送目录（对端不兼容）',
      ackedBytes: 0,
      files: 0,
      dirs: 0
    })
  }
  return lan.sendDirectoryTo(uid, options.deviceId, dirPath, options)
}