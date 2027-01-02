/**
 * 动作记录（记性）：每次非只读工具调用追加一行到 {userData}/activity/<日期>.jsonl，
 * 重启后可查（my_actions 工具 / file-history 的持久化来源）。
 *
 * 记录字段：时间、会话、工具、关键参数、成败、退出码、备份编号、文件编辑明细（Write/Edit/NotebookEdit）。
 * 写入失败不抛错，由 executeTool 把“这次没记上”和原因写进工具结果。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getUserDataRoot } from '../services/userdata-root'

export interface ActivityEditDetail {
  id: number
  sessionId: string
  op: 'Write' | 'Edit' | 'NotebookEdit'
  filePath: string
  bytes: number
  addedLines: number
  removedLines: number
  sha256: string
  timestamp: number
}

export interface ActivityEntry {
  id: string
  /** epoch ms */
  ts: number
  /** ISO 时间 */
  time: string
  sessionId: string
  tool: string
  params: Record<string, unknown>
  ok: boolean
  error?: string
  exitCode?: number | null
  backupId?: string
  backups?: Array<{ path: string; backupId?: string }>
  filePath?: string
  edit?: ActivityEditDetail
}

export interface ActivityContext {
  editDetail?: ActivityEditDetail
}

const activityStorage = new AsyncLocalStorage<ActivityContext>()

/** 工具执行期间的上下文（收集 recordFileEdit 的明细，由 executeTool 统一落一行记录） */
export function runWithActivityContext<T>(ctx: ActivityContext, fn: () => T): T {
  return activityStorage.run(ctx, fn)
}

export function getActivityContext(): ActivityContext | undefined {
  return activityStorage.getStore()
}

let entrySeq = 0

function activityDir(): string {
  return join(getUserDataRoot(), 'activity')
}

function localDate(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export type ActivityInput = Omit<ActivityEntry, 'id' | 'time'> & { id?: string; time?: string }

/** 追加一行动作记录（同步落盘；失败返回 ok:false 与原因，不抛错） */
export function appendActivity(input: ActivityInput): { ok: boolean; id?: string; error?: string } {
  try {
    const dir = activityDir()
    mkdirSync(dir, { recursive: true })
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now()
    const id = input.id ?? `${ts}-${String(++entrySeq).padStart(4, '0')}`
    const entry: ActivityEntry = {
      ...input,
      id,
      ts,
      time: input.time ?? new Date(ts).toISOString()
    }
    appendFileSync(join(dir, `${localDate(ts)}.jsonl`), JSON.stringify(entry) + '\n', 'utf-8')
    return { ok: true, id }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

function listActivityFiles(): string[] {
  const dir = activityDir()
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .map((f) => join(dir, f))
  } catch {
    return []
  }
}

export interface ActivityFilter {
  sessionId?: string
  /** 起始时间（epoch ms 或 ISO/日期字符串） */
  since?: number | string
  /** 结束时间（epoch ms 或 ISO/日期字符串） */
  until?: number | string
  /** 文件路径（精确或包含匹配；匹配 filePath 与关键参数中的路径） */
  filePath?: string
  tool?: string
  limit?: number
}

function parseTimeBound(v: number | string | undefined, endOfDay = false): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'number') return v
  const s = String(v).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = new Date(`${s}T00:00:00`).getTime()
    if (!Number.isFinite(t)) return undefined
    return endOfDay ? t + 24 * 60 * 60 * 1000 - 1 : t
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : undefined
}

function normalizePathText(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

/** 读取动作记录（按时间升序；limit 取最后 N 条） */
export function readActivity(filter: ActivityFilter = {}): ActivityEntry[] {
  const since = parseTimeBound(filter.since, false)
  const until = parseTimeBound(filter.until, true)
  const out: ActivityEntry[] = []
  const fileNeedle = filter.filePath ? normalizePathText(filter.filePath) : null
  for (const file of listActivityFiles()) {
    let text: string
    try {
      text = readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let e: ActivityEntry
      try {
        e = JSON.parse(line) as ActivityEntry
      } catch {
        continue // 坏行跳过，不拖垮整份查询
      }
      if (!e || typeof e.ts !== 'number') continue
      if (filter.sessionId && e.sessionId !== filter.sessionId) continue
      if (since !== undefined && e.ts < since) continue
      if (until !== undefined && e.ts > until) continue
      if (filter.tool && e.tool !== filter.tool) continue
      if (fileNeedle) {
        const hay = [e.filePath ?? '', e.edit?.filePath ?? '']
        const p = e.params ?? {}
        for (const k of ['file_path', 'path', 'notebook_path', 'source_path', 'target_path', 'cwd']) {
          if (typeof p[k] === 'string') hay.push(p[k] as string)
        }
        if (Array.isArray(p.file_paths)) for (const x of p.file_paths) if (typeof x === 'string') hay.push(x)
        if (!hay.some((h) => normalizePathText(h).includes(fileNeedle))) continue
      }
      out.push(e)
    }
  }
  out.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
  const limit = filter.limit && filter.limit > 0 ? filter.limit : 0
  return limit > 0 && out.length > limit ? out.slice(out.length - limit) : out
}

/** 清除文件编辑记录（file-history.clearFileHistory 的语义实现；可传会话或清全部） */
export function clearEditActivity(sessionId?: string | null): void {
  for (const file of listActivityFiles()) {
    let text: string
    try {
      text = readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    const kept: string[] = []
    let changed = false
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line) as ActivityEntry
        if (e?.edit && (sessionId === undefined || sessionId === null || e.sessionId === sessionId)) {
          changed = true
          continue
        }
      } catch {
        /* 保留坏行原样（不丢数据） */
      }
      kept.push(line)
    }
    if (changed) {
      try {
        writeFileSync(file, kept.length > 0 ? kept.join('\n') + '\n' : '', 'utf-8')
      } catch {
        /* 清理失败不抛错 */
      }
    }
  }
}

/** 提取关键参数（去掉大段正文/敏感长文本，每项截断，供记录与查询） */
export function extractKeyParams(toolName: string, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const keys = [
    'action',
    'view',
    'file_path',
    'file_paths',
    'notebook_path',
    'source_path',
    'target_path',
    'path',
    'command',
    'cwd',
    'pattern',
    'query',
    'url',
    'taskId',
    'backupId',
    'old_string',
    'new_string',
    'content'
  ]
  for (const k of keys) {
    if (!(k in params)) continue
    const v = params[k]
    if (typeof v === 'string') {
      const isBody = k === 'content' || k === 'old_string' || k === 'new_string'
      out[k] = isBody ? `[${v.length} 字符]` : v.length > 500 ? v.slice(0, 500) + '…' : v
    } else if (Array.isArray(v)) {
      out[k] = v.filter((x) => typeof x === 'string').map((x) => (x.length > 300 ? x.slice(0, 300) + '…' : x)).slice(0, 50)
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v
    }
  }
  return out
}
