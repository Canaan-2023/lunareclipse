/**
 * 改动感知（任务 7）：Write/Edit/DeleteFile/MoveFile 动到「读过之后又变了」的文件，
 * 或 Write 整个覆盖一个没读过的已有文件时，照常执行但在结果里写明并附备份编号。
 * 只提醒，不拦截。
 */
import { existsSync } from 'node:fs'
import type { ToolResult } from './base-tool'
import { checkReadChanged, forgetFileRead, recordFileWrite } from './read-tracker'
import type { ToolBackupOutcome } from './tool-backup'

export interface ChangeIssue {
  path: string
  kind: 'changed-after-read' | 'unread-overwrite'
}

function listPaths(toolName: string, params: Record<string, unknown>): string[] {
  const out: string[] = []
  if (toolName === 'DeleteFile') {
    if (Array.isArray(params.file_paths)) for (const p of params.file_paths) if (typeof p === 'string' && p.trim()) out.push(p)
    return out
  }
  if (toolName === 'MoveFile') {
    for (const k of ['source_path', 'target_path']) {
      const p = params[k]
      if (typeof p === 'string' && p.trim()) out.push(p)
    }
    return out
  }
  const p = toolName === 'NotebookEdit' ? params.notebook_path : params.file_path
  if (typeof p === 'string' && p.trim()) out.push(p)
  return out
}

/** 执行前检查（必须在写前备份移动删除目标之前调用，否则 DeleteFile 看到的是已被移走的状态） */
export function assessToolTargets(
  toolName: string,
  params: Record<string, unknown>,
  resolvePath: (p: string) => string,
  sessionId: string
): ChangeIssue[] {
  if (!['Write', 'Edit', 'NotebookEdit', 'DeleteFile', 'MoveFile'].includes(toolName)) return []
  const issues: ChangeIssue[] = []
  for (const raw of listPaths(toolName, params)) {
    let abs: string
    try {
      abs = resolvePath(raw)
    } catch {
      continue
    }
    const st = checkReadChanged(sessionId, abs)
    if (st.tracked && st.changed) {
      issues.push({ path: abs, kind: 'changed-after-read' })
      continue
    }
    if (toolName === 'Write' && !st.tracked && existsSync(abs)) {
      issues.push({ path: abs, kind: 'unread-overwrite' })
    }
  }
  return issues
}

/** 结合本次备份编号生成给 AI 看的提醒文案 */
export function formatChangeWarnings(issues: ChangeIssue[], backupOutcome: ToolBackupOutcome | undefined): string[] {
  return issues.map((issue) => {
    const backupId = backupOutcome?.entries.find((e) => e.path === issue.path && e.backupId)?.backupId
    const backupNote = backupId ? `旧内容已备份（备份编号：${backupId}，可用 backup（action=restore） 复原）` : '这次没有备份成功（见 backupWarning）'
    if (issue.kind === 'changed-after-read') {
      return `文件「${issue.path}」在读取之后被外部修改过（磁盘内容与读取时不一致），本次操作照常执行；${backupNote}。`
    }
    return `本次 Write 整个覆盖了一个未读取过的已有文件「${issue.path}」；${backupNote}。`
  })
}

/** 把提醒并入工具结果（data.changeWarnings） */
export function attachChangeWarnings(result: ToolResult, warnings: string[]): ToolResult {
  if (warnings.length === 0) return result
  const base =
    result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? { ...(result.data as Record<string, unknown>) }
      : {}
  const prev = Array.isArray(base.changeWarnings) ? (base.changeWarnings as unknown[]) : []
  return { ...result, data: { ...base, changeWarnings: [...prev, ...warnings] } }
}

/** 工具执行成功后更新读取追踪（AI 自己的写入/移动视为最新基准；删除/移走源清除记录） */
export function updateTrackingAfterTool(
  toolName: string,
  params: Record<string, unknown>,
  result: ToolResult,
  resolvePath: (p: string) => string,
  sessionId: string
): void {
  if (!result.ok) return
  try {
    if (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') {
      const p = toolName === 'NotebookEdit' ? params.notebook_path : params.file_path
      if (typeof p === 'string' && p.trim()) recordFileWrite(sessionId, resolvePath(p))
    } else if (toolName === 'DeleteFile' && Array.isArray(params.file_paths)) {
      for (const p of params.file_paths) if (typeof p === 'string' && p.trim()) forgetFileRead(sessionId, resolvePath(p))
    } else if (toolName === 'MoveFile') {
      const src = typeof params.source_path === 'string' ? params.source_path : ''
      const dst = typeof params.target_path === 'string' ? params.target_path : ''
      if (src) forgetFileRead(sessionId, resolvePath(src))
      if (dst) recordFileWrite(sessionId, resolvePath(dst))
    }
  } catch {
    /* 追踪失败不影响工具结果 */
  }
}
