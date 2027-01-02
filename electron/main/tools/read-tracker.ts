/**
 * 读取追踪（改动感知）：按会话记下 Read 过的文件大小与内容哈希；
 * AI 自己写入成功后更新记录。写入/编辑/删除/移动前比对，发现文件在读取后被外部改动过就提醒（不拦截）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'

export interface ReadState {
  size: number
  sha256: string
}

const store = new Map<string, Map<string, ReadState>>()

function sessionKey(sessionId?: string | null): string {
  return sessionId ?? 'global'
}

function sha256OfFile(absPath: string): ReadState | null {
  try {
    if (!existsSync(absPath)) return null
    const st = statSync(absPath)
    if (!st.isFile()) return null
    const buf = readFileSync(absPath)
    return { size: buf.length, sha256: createHash('sha256').update(buf).digest('hex') }
  } catch {
    return null
  }
}

/** Read 成功后记录文件大小与哈希 */
export function recordFileRead(sessionId: string | null | undefined, absPath: string): void {
  const state = sha256OfFile(absPath)
  if (!state) return
  const key = sessionKey(sessionId)
  let map = store.get(key)
  if (!map) {
    map = new Map()
    store.set(key, map)
  }
  map.set(absPath, state)
}

/** AI 自己写入成功（或移动目标落位）后更新记录 */
export function recordFileWrite(sessionId: string | null | undefined, absPath: string): void {
  recordFileRead(sessionId, absPath)
}

/** 删除/移走源文件后移除记录 */
export function forgetFileRead(sessionId: string | null | undefined, absPath: string): void {
  store.get(sessionKey(sessionId))?.delete(absPath)
}

export function getReadState(sessionId: string | null | undefined, absPath: string): ReadState | undefined {
  return store.get(sessionKey(sessionId))?.get(absPath)
}

export interface ReadChangeStatus {
  /** 该会话读过这个文件 */
  tracked: boolean
  /** 读过之后磁盘内容变了（含被删除/大小或哈希变化） */
  changed: boolean
}

/** 比对文件在 AI 读过之后是否变了 */
export function checkReadChanged(sessionId: string | null | undefined, absPath: string): ReadChangeStatus {
  const prev = getReadState(sessionId, absPath)
  if (!prev) return { tracked: false, changed: false }
  const cur = sha256OfFile(absPath)
  if (!cur) return { tracked: true, changed: true }
  if (cur.size !== prev.size) return { tracked: true, changed: true }
  if (cur.sha256 !== prev.sha256) return { tracked: true, changed: true }
  return { tracked: true, changed: false }
}

/** 清空追踪（测试/会话清理用） */
export function clearReadTracking(sessionId?: string | null): void {
  if (sessionId === undefined || sessionId === null) store.clear()
  else store.delete(sessionKey(sessionId))
}
