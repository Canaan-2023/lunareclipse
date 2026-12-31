/**
 * 工具执行链的写前备份接线：executeTool 在执行写/删/移/复制工具前调用这里，
 * 把被覆盖/删除的旧内容存进备份区，并把备份编号/失败说明写回工具结果。
 */
import type { ToolResult } from './base-tool'
import {
  backupPath,
  movePathToBackup,
  type BackupManifest
} from './backup-store'

export const BACKUP_TARGET_TOOLS: ReadonlySet<string> = new Set([
  'Write',
  'Edit',
  'NotebookEdit',
  'DeleteFile',
  'MoveFile',
  'CopyFile'
])

export interface PreDeleteBackupInfo {
  backupId?: string
  warning?: string
}

export interface ToolBackupEntry {
  path: string
  backupId?: string
  size?: number
  kind?: 'file' | 'dir'
  /** target=会被覆盖/删除的目标；source=MoveFile 的源文件（会被移走，也留一份备份便于复原） */
  role?: 'target' | 'source'
  /** DeleteFile：该路径已被移入备份区 */
  moved?: boolean
  error?: string
}

export interface ToolBackupOutcome {
  entries: ToolBackupEntry[]
  /** DeleteFile 用：原路径 → 已移入备份区信息（DeleteFile 工具据此把已移走视为删除成功） */
  preDelete?: Map<string, PreDeleteBackupInfo>
}

export interface ToolBackupContext {
  resolvePath: (input: string) => string
  sessionId?: string | null
  maxBytes?: number
}

function pathList(toolName: string, params: Record<string, unknown>): Array<{ raw: string; role: 'target' | 'source' }> {
  const raw: Array<{ raw: string; role: 'target' | 'source' }> = []
  if (toolName === 'DeleteFile') {
    if (Array.isArray(params.file_paths)) {
      for (const p of params.file_paths) if (typeof p === 'string' && p.trim()) raw.push({ raw: p, role: 'target' })
    }
    return raw
  }
  if (toolName === 'MoveFile') {
    // 目标会被盖掉必须备份；源文件会被移走，也留一份（改动感知提醒要附备份编号，可复原）
    const s = params.source_path
    if (typeof s === 'string' && s.trim()) raw.push({ raw: s, role: 'source' })
    const t = params.target_path
    if (typeof t === 'string' && t.trim()) raw.push({ raw: t, role: 'target' })
    return raw
  }
  if (toolName === 'CopyFile') {
    const t = params.target_path
    if (typeof t === 'string' && t.trim()) raw.push({ raw: t, role: 'target' })
    return raw
  }
  const p = toolName === 'NotebookEdit' ? params.notebook_path : params.file_path
  if (typeof p === 'string' && p.trim()) raw.push({ raw: p, role: 'target' })
  return raw
}

/**
 * 执行工具前做备份。永不抛错：单个目标备份失败只记录 error，由结果说明“这次没有备份”。
 */
export function prepareToolBackups(
  toolName: string,
  params: Record<string, unknown>,
  ctx: ToolBackupContext
): ToolBackupOutcome | undefined {
  if (!BACKUP_TARGET_TOOLS.has(toolName)) return undefined
  const raws = pathList(toolName, params)
  if (raws.length === 0) return undefined
  const entries: ToolBackupEntry[] = []
  const preDelete = toolName === 'DeleteFile' ? new Map<string, PreDeleteBackupInfo>() : undefined
  for (const { raw: rawPath, role } of raws) {
    let abs: string
    try {
      abs = ctx.resolvePath(rawPath)
    } catch (err) {
      const error = (err as Error).message
      entries.push({ path: rawPath, error, role })
      if (preDelete) preDelete.set(rawPath, { warning: `这次没有备份：${error}` })
      continue
    }
    const opts = {
      tool: toolName,
      sessionId: ctx.sessionId ?? null,
      ...(ctx.maxBytes !== undefined ? { maxBytes: ctx.maxBytes } : {})
    }
    try {
      if (toolName === 'DeleteFile') {
        const manifest: BackupManifest = movePathToBackup(abs, opts)
        entries.push({ path: abs, backupId: manifest.id, size: manifest.size, kind: manifest.kind, moved: true, role })
        preDelete?.set(abs, { backupId: manifest.id })
      } else {
        const manifest = backupPath(abs, opts)
        if (manifest) {
          entries.push({ path: abs, backupId: manifest.id, size: manifest.size, kind: manifest.kind, role })
        }
      }
    } catch (err) {
      const error = (err as Error).message
      entries.push({ path: abs, error, role })
      preDelete?.set(abs, { warning: `这次没有备份：${error}` })
    }
  }
  return { entries, ...(preDelete ? { preDelete } : {}) }
}

/** 把备份编号/警告并入工具结果（不改变工具原返回值字段语义，只追加） */
export function attachBackupInfoToResult(
  toolName: string,
  result: ToolResult,
  outcome: ToolBackupOutcome | undefined
): ToolResult {
  if (!outcome || outcome.entries.length === 0) return result
  const okEntries = outcome.entries.filter((e) => e.backupId)
  const failed = outcome.entries.filter((e) => e.error)
  const baseData =
    result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? { ...(result.data as Record<string, unknown>) }
      : {}
  const data: Record<string, unknown> = { ...baseData }

  if (okEntries.length > 0) {
    const backups = okEntries.map((e) => ({ path: e.path, backupId: e.backupId }))
    data.backups = backups
    const targetOk = okEntries.filter((e) => e.role !== 'source')
    if (targetOk.length === 1) data.backupId = targetOk[0].backupId
    else if (okEntries.length === 1) data.backupId = okEntries[0].backupId
  }
  if (toolName === 'MoveFile' || toolName === 'CopyFile') {
    const targetOk = okEntries.filter((e) => e.role === 'target' || e.role === undefined)
    if (targetOk.length > 0) {
      data.overwrittenTarget = true
      const ids = targetOk.map((e) => e.backupId).join('、')
      data.note = `目标路径原本已存在，旧内容已被覆盖；覆盖前已备份（备份编号：${ids}），可用 restore_file 复原。`
    }
    if (toolName === 'MoveFile') {
      const srcOk = okEntries.filter((e) => e.role === 'source')
      if (srcOk.length > 0 && !data.backupId) data.backupId = srcOk[0].backupId
    }
  }
  if (failed.length > 0) {
    data.backupWarning = `这次没有备份：${failed.map((e) => `${e.path}（${e.error}）`).join('；')}`
  }
  if (Object.keys(data).length === Object.keys(baseData).length) return result
  return { ...result, data }
}
