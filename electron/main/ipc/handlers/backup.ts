/**
 * 备份区 IPC：设置页查看备份列表、改动卡片“撤销”按钮调用复原。
 */
import { ipcMain } from 'electron'
import type { ConfigStore } from '../../api/config-store'
import {
  DEFAULT_BACKUP_MAX_BYTES,
  listBackups,
  restoreBackup,
  type BackupManifest
} from '../../tools/backup-store'

function configuredMaxBytes(configStore?: ConfigStore): number {
  const n = configStore?.get?.()?.backupMaxBytes
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : DEFAULT_BACKUP_MAX_BYTES
}

export function registerBackupHandlers(ipc: typeof ipcMain, configStore?: ConfigStore): void {
  ipc.handle('backup:list', (_e, opts?: { sessionId?: string; limit?: number }) => {
    try {
      const backups: BackupManifest[] = listBackups(opts ?? {})
      return { ok: true, backups }
    } catch (err) {
      return { ok: false, backups: [], error: (err as Error).message }
    }
  })
  ipc.handle('backup:restore', (_e, backupId: string) => {
    try {
      const res = restoreBackup(String(backupId ?? ''), { maxBytes: configuredMaxBytes(configStore) })
      return { ok: true, restoredPath: res.restoredPath, previousBackupId: res.previousBackupId ?? null }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })
}
