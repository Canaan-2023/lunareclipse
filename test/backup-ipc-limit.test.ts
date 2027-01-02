/**
 * 回归：界面复原点复原时把配置里的 backupMaxBytes 传给 restoreBackup，而不是用默认 5GB。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const restoreMock = vi.hoisted(() => vi.fn())

vi.mock('../electron/main/tools/backup-store', () => ({
  DEFAULT_BACKUP_MAX_BYTES: 5 * 1024 * 1024 * 1024,
  listBackups: vi.fn(() => []),
  restoreBackup: restoreMock
}))

import { registerBackupHandlers } from '../electron/main/ipc/handlers/backup'

type Handler = (event: unknown, ...args: unknown[]) => unknown

function setup(config: Record<string, unknown>): Record<string, Handler> {
  const handlers: Record<string, Handler> = {}
  const fakeIpc = {
    handle: (channel: string, fn: Handler) => {
      handlers[channel] = fn
    }
  } as unknown as Parameters<typeof registerBackupHandlers>[0]
  const fakeConfigStore = { get: () => config } as unknown as Parameters<typeof registerBackupHandlers>[1]
  registerBackupHandlers(fakeIpc, fakeConfigStore)
  return handlers
}

beforeEach(() => {
  restoreMock.mockReset()
  restoreMock.mockReturnValue({
    manifest: { id: 's/d', kind: 'file', size: 1, originalPath: '/x' },
    restoredPath: '/x'
  })
})

describe('backup:restore IPC 透传配置的备份上限', () => {
  it('配置了 20GB 时 restoreBackup 收到 20GB', () => {
    const twentyGB = 20 * 1024 * 1024 * 1024
    const handlers = setup({ backupMaxBytes: twentyGB })
    const res = handlers['backup:restore'](null, 's/d') as { ok: boolean }
    expect(res.ok).toBe(true)
    expect(restoreMock).toHaveBeenCalledWith('s/d', { maxBytes: twentyGB })
  })

  it('未配置时使用默认 5GB', () => {
    const handlers = setup({})
    handlers['backup:restore'](null, 's/d')
    expect(restoreMock).toHaveBeenCalledWith('s/d', { maxBytes: 5 * 1024 * 1024 * 1024 })
  })
})
