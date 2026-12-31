/**
 * file-history.ts
 * 文件编辑历史（会话级审计）：改由动作记录（activity/<日期>.jsonl）持久化读取，重启后仍可查。
 * 对外接口（recordFileEdit / getFileHistory / clearFileHistory / sha256Of / FileEditRecord）保持不变：
 * - recordFileEdit 在 executeTool 的活动记录上下文里只暂存明细，由执行链统一写一行；
 *   脱离执行链直接调用（单测/旧调用方）时立即追加到动作记录；
 * - getFileHistory 从动作记录里筛出 Write/Edit/NotebookEdit 明细，返回最近 MAX_RECORDS_PER_SESSION 条；
 * - clearFileHistory 移除动作记录里的编辑明细（可指定会话或全部）。
 */
import { createHash } from 'crypto'
import {
  appendActivity,
  clearEditActivity,
  getActivityContext,
  readActivity,
  type ActivityEditDetail
} from './activity-log'

export interface FileEditRecord {
  /** 记录 id（单调递增，便于排序与 UI key） */
  id: number
  /** 会话标识（ctx.sessionId ?? 'global'） */
  sessionId: string
  /** 操作类型：Write（覆盖写）/ Edit（字符串替换）/ NotebookEdit（按单元格改 ipynb） */
  op: 'Write' | 'Edit' | 'NotebookEdit'
  /** 落盘文件的绝对路径 */
  filePath: string
  /** 写入字节数 */
  bytes: number
  /** 新增行数（与工具返回的 addedLines 同口径） */
  addedLines: number
  /** 删除行数（与工具返回的 removedLines 同口径） */
  removedLines: number
  /** 写后内容 sha256（16 进制小写） */
  sha256: string
  /** 记录时间（epoch ms） */
  timestamp: number
}

/** 每会话保留的记录上限：100 条足够会话内审计追溯，防止长会话无限增长 */
export const MAX_RECORDS_PER_SESSION = 100

const GLOBAL_SESSION = 'global'

let lastId = 0
function nextId(): number {
  const candidate = Date.now() * 1000
  lastId = candidate > lastId ? candidate : lastId + 1
  return lastId
}

function keyOf(sessionId: string | null | undefined): string {
  return sessionId ?? GLOBAL_SESSION
}

export interface RecordFileEditInput {
  sessionId?: string | null
  op: FileEditRecord['op']
  filePath: string
  bytes: number
  addedLines: number
  removedLines: number
  sha256: string
  /** 执行链写前备份编号（由 executeTool 经 ctx.currentBackupId 传入） */
  backupId?: string
}

/** 落盘成功后记录一条编辑审计（同步写入动作记录；记录失败不影响主流程） */
export function recordFileEdit(input: RecordFileEditInput): FileEditRecord {
  const sessionId = keyOf(input.sessionId)
  const record: FileEditRecord = {
    id: nextId(),
    sessionId,
    op: input.op,
    filePath: input.filePath,
    bytes: input.bytes,
    addedLines: input.addedLines,
    removedLines: input.removedLines,
    sha256: input.sha256,
    timestamp: Date.now()
  }
  const ctx = getActivityContext()
  if (ctx) {
    // 执行链上下文：暂存明细，由 executeTool 连同备份编号/成败统一落一行
    ctx.editDetail = { ...record } as ActivityEditDetail
    return { ...record }
  }
  appendActivity({
    ts: record.timestamp,
    sessionId,
    tool: record.op,
    params: { file_path: record.filePath },
    ok: true,
    filePath: record.filePath,
    edit: { ...record },
    ...(input.backupId ? { backupId: input.backupId } : {})
  })
  return { ...record }
}

/** 查询某会话的编辑历史（只读快照，按记录顺序返回；不传 sessionId 查 global） */
export function getFileHistory(sessionId?: string | null): FileEditRecord[] {
  const key = keyOf(sessionId)
  const entries = readActivity({ sessionId: key })
  const list: FileEditRecord[] = []
  for (const e of entries) {
    if (!e.edit) continue
    list.push({
      id: e.edit.id,
      sessionId: e.edit.sessionId,
      op: e.edit.op,
      filePath: e.edit.filePath,
      bytes: e.edit.bytes,
      addedLines: e.edit.addedLines,
      removedLines: e.edit.removedLines,
      sha256: e.edit.sha256,
      timestamp: e.edit.timestamp
    })
  }
  const capped = list.length > MAX_RECORDS_PER_SESSION ? list.slice(list.length - MAX_RECORDS_PER_SESSION) : list
  return capped.map((r) => ({ ...r }))
}

/** 清空编辑历史：传 sessionId 只清该会话；不传清空全部（测试/会话切换用） */
export function clearFileHistory(sessionId?: string | null): void {
  if (sessionId === undefined || sessionId === null) {
    clearEditActivity(undefined)
    return
  }
  clearEditActivity(keyOf(sessionId))
}

/** 计算内容 sha256（16 进制小写）：审计摘要用，与写后验证（字节比较）不同用途 */
export function sha256Of(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}
