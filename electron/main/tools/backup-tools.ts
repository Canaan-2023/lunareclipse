/**
 * 备份工具：backup_file（手动备份指定路径）与 restore_file（按备份编号复原）。
 * 命令里改删的文件自动备份不到——run_command 说明里要求用命令改删文件前先调 backup_file。
 */
import type { Tool, ToolResult, ToolContext } from './base-tool'
import { resolveToolPath } from './base-tool'
import {
  backupPath,
  DEFAULT_BACKUP_MAX_BYTES,
  listBackups,
  restoreBackup
} from './backup-store'
import { currentSessionId } from '../api/session-scope'

function readMaxBytes(ctx?: ToolContext): number {
  const cfg = ctx?.config as { backupMaxBytes?: unknown } | undefined
  const n = cfg?.backupMaxBytes
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : DEFAULT_BACKUP_MAX_BYTES
}

function resolveSession(ctx?: ToolContext): string {
  return currentSessionId() ?? ctx?.sessionId ?? 'global'
}

export interface BackupFileParams {
  path: string
}

/** 手动备份指定文件或文件夹（按字节保存） */
export class BackupFileTool implements Tool<BackupFileParams> {
  name = 'backup_file'
  description =
    '手动把指定路径的文件或整个文件夹按字节备份到备份区，返回备份编号（backupId）。参数：path（必填，文件或文件夹路径）。用途：用 run_command 等命令改删文件前先调用本工具备份目标路径（命令内改删的文件不会自动备份）；Write/Edit/DeleteFile/MoveFile/CopyFile 工具调用本身会自动备份，无需手动调用。'
  parameters = [{ name: 'path', type: 'string' as const, description: '要备份的文件或文件夹路径', required: true }]

  behavior = { destructive: false, readOnly: false, concurrencySafe: true }

  async execute(params: BackupFileParams, ctx?: ToolContext): Promise<ToolResult> {
    if (typeof params.path !== 'string' || params.path.trim() === '') {
      return { ok: false, error: 'path 必填（非空路径）' }
    }
    const abs = resolveToolPath(params.path, ctx)
    try {
      const manifest = backupPath(abs, {
        tool: 'backup_file',
        sessionId: resolveSession(ctx),
        maxBytes: readMaxBytes(ctx)
      })
      if (!manifest) return { ok: false, error: `路径不存在，无法备份: ${abs}` }
      return {
        ok: true,
        data: {
          backupId: manifest.id,
          path: manifest.originalPath,
          kind: manifest.kind,
          size: manifest.size,
          ...(manifest.fileCount !== undefined ? { fileCount: manifest.fileCount } : {}),
          ...(manifest.sha256 ? { sha256: manifest.sha256 } : {}),
          ...(manifest.overLimit
            ? {
                overLimit: true,
                note: `本次备份大小（${manifest.size} 字节）超过备份区上限，已保留该备份且未清理旧备份（可调大 backupMaxBytes）`
              }
            : {})
        }
      }
    } catch (err) {
      return { ok: false, error: `备份失败: ${(err as Error).message}` }
    }
  }
}

export interface RestoreFileParams {
  backupId: string
}

/** 按备份编号复原文件/文件夹（复原前自动备份当前版本） */
export class RestoreFileTool implements Tool<RestoreFileParams> {
  name = 'restore_file'
  description =
    '按备份编号（backupId）把文件或整个文件夹复原到备份时的内容，逐字节一致。复原前会先把当前版本备份一份（返回 previousBackupId）。参数：backupId（必填，backup_file / 写改删工具结果里的 backupId，或 list_backups/my_actions 查到的编号）。'
  parameters = [{ name: 'backupId', type: 'string' as const, description: '备份编号（形如 会话/时间-序号）', required: true }]

  behavior = { destructive: true, readOnly: false, concurrencySafe: false }

  async execute(params: RestoreFileParams, ctx?: ToolContext): Promise<ToolResult> {
    if (typeof params.backupId !== 'string' || params.backupId.trim() === '') {
      return { ok: false, error: 'backupId 必填（备份编号）' }
    }
    try {
      const res = restoreBackup(params.backupId.trim(), {
        sessionId: resolveSession(ctx),
        maxBytes: readMaxBytes(ctx)
      })
      return {
        ok: true,
        data: {
          restoredPath: res.restoredPath,
          restoredFrom: res.manifest.id,
          kind: res.manifest.kind,
          size: res.manifest.size,
          ...(res.previousBackupId ? { previousBackupId: res.previousBackupId } : {})
        }
      }
    } catch (err) {
      return { ok: false, error: `复原失败: ${(err as Error).message}` }
    }
  }
}

/** 供设置页/工具复用的备份列表查询（不暴露为 AI 工具） */
export function queryBackups(opts: { sessionId?: string | null; limit?: number } = {}): ReturnType<typeof listBackups> {
  return listBackups(opts)
}
