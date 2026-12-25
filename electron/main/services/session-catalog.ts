/**
 * 当前账号的只读会话目录：统一枚举所有 AI 的用户会话与内部会话。
 * 写入仍由 SessionStore / InternalSessionStore 负责；本服务只读、按需分页，不修改承接。
 */
import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from 'fs'
import { basename, dirname, join } from 'path'

export interface CatalogMessage {
  id?: string
  role?: string
  content?: unknown
  toolCalls?: unknown
  toolSummaries?: string[]
  createdAt?: number
}

export interface SessionCatalogEntry {
  key: string
  kind: 'user' | 'internal'
  id: string
  sessionId: string
  ownerSessionId: string
  aiId: number
  title: string
  summary: string
  createdAt: number
  updatedAt: number
  messageCount: number
  totalChars: number
  filePath: string
  indexFile: string
}

export interface SessionCatalogPage {
  entry: SessionCatalogEntry
  messages: CatalogMessage[]
  offset: number
  limit: number
  total: number
  nextOffset: number | null
}

interface Scope {
  accountRoot: string
  currentAiId: number
  scoped: boolean
}

function scopeOf(sessionsDir: string): Scope {
  const dir = sessionsDir.replace(/[\\/]+$/, '')
  const aiMatch = /[\\/]AI(\d+)$/i.exec(dir)
  if (aiMatch) {
    const userDir = dirname(dir)
    if (/^U\d+$/i.test(basename(userDir))) {
      return { accountRoot: userDir, currentAiId: Number(aiMatch[1]), scoped: true }
    }
  }
  return { accountRoot: dir, currentAiId: 1, scoped: false }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return null
  }
}

function objectAt(path: string): Record<string, unknown> | null {
  const value = readJson(path)
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function stringOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function mtime(path: string): number {
  try { return statSync(path).mtimeMs } catch { return 0 }
}

function messagesOf(value: unknown): CatalogMessage[] {
  return Array.isArray(value)
    ? value.filter((m): m is CatalogMessage => Boolean(m) && typeof m === 'object' && !Array.isArray(m))
    : []
}

function textLength(messages: CatalogMessage[]): number {
  return messages.reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0)
}

export class SessionCatalog {
  private readonly scope: Scope

  constructor(readonly sessionsDir: string) {
    this.scope = scopeOf(sessionsDir)
  }

  get currentAiId(): number { return this.scope.currentAiId }
  get accountRoot(): string { return this.scope.accountRoot }

  private aiRoots(): Array<{ aiId: number; root: string }> {
    if (!this.scope.scoped) return [{ aiId: this.scope.currentAiId, root: this.scope.accountRoot }]
    if (!existsSync(this.scope.accountRoot)) return []
    try {
      return readdirSync(this.scope.accountRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^AI\d+$/i.test(entry.name))
        .map((entry) => ({ aiId: Number(entry.name.slice(2)), root: join(this.scope.accountRoot, entry.name) }))
    } catch {
      return []
    }
  }

  list(): SessionCatalogEntry[] {
    const out: SessionCatalogEntry[] = []
    for (const { aiId, root } of this.aiRoots()) {
      if (!existsSync(root)) continue
      let entries: Dirent<string>[]
      try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const ownerDir = join(root, entry.name)
          const metaPath = join(ownerDir, 'user', 'meta.json')
          if (existsSync(metaPath)) {
            const meta = objectAt(metaPath)
            if (meta) {
              const id = stringOr(meta.id, entry.name)
              const stamp = mtime(metaPath)
              out.push({
                key: `${aiId}:user:${id}`, kind: 'user', id, sessionId: id, ownerSessionId: id, aiId,
                title: stringOr(meta.title, id), summary: stringOr(meta.summary),
                createdAt: numberOr(meta.createdAt, stamp), updatedAt: numberOr(meta.updatedAt, stamp),
                messageCount: numberOr(meta.messageCount, 0), totalChars: stringOr(meta.summary).length,
                filePath: metaPath.replace(/\\/g, '/'), indexFile: join(ownerDir, 'ai', 'index.db').replace(/\\/g, '/')
              })
            }
          }
          this.scanInternal(aiId, entry.name, join(ownerDir, 'ai'), out)
        } else if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.corrupt-') && !entry.name.endsWith('.blocks.json')) {
          const filePath = join(root, entry.name)
          const legacy = objectAt(filePath)
          if (!legacy) continue
          const id = stringOr(legacy.id, entry.name.slice(0, -5))
          const stamp = mtime(filePath)
          const messages = messagesOf(legacy.messages)
          out.push({
            key: `${aiId}:user:${id}`, kind: 'user', id, sessionId: id, ownerSessionId: id, aiId,
            title: stringOr(legacy.title, id), summary: stringOr(legacy.summary),
            createdAt: numberOr(legacy.createdAt, stamp), updatedAt: numberOr(legacy.updatedAt, stamp),
            messageCount: messages.length, totalChars: textLength(messages) + stringOr(legacy.summary).length,
            filePath: filePath.replace(/\\/g, '/'), indexFile: join(root, id, 'ai', 'index.db').replace(/\\/g, '/')
          })
        }
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
  }

  private scanInternal(aiId: number, ownerSessionId: string, aiDir: string, out: SessionCatalogEntry[]): void {
    if (!existsSync(aiDir)) return
    const indexFile = join(aiDir, 'index.db').replace(/\\/g, '/')
    const walk = (dir: string): void => {
      let entries: Dirent<string>[]
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const absolute = join(dir, entry.name)
        if (entry.isDirectory()) walk(absolute)
        else if (entry.isFile() && entry.name.endsWith('.json')) {
          const session = objectAt(absolute)
          if (!session || stringOr(session.ownerSessionId) !== ownerSessionId) continue
          const id = stringOr(session.id, entry.name.slice(0, -5))
          if (!id) continue
          const messages = messagesOf(session.messages)
          const stamp = mtime(absolute)
          out.push({
            key: `${aiId}:internal:${ownerSessionId}:${id}`, kind: 'internal', id, sessionId: id, ownerSessionId, aiId,
            title: stringOr(session.title, id), summary: stringOr(session.summary),
            createdAt: numberOr(session.createdAt, stamp), updatedAt: numberOr(session.updatedAt, stamp),
            messageCount: messages.length,
            totalChars: numberOr(session.totalChars, textLength(messages) + stringOr(session.summary).length),
            filePath: absolute.replace(/\\/g, '/'), indexFile
          })
        }
      }
    }
    walk(aiDir)
  }

  find(ref: { id: string; ownerSessionId?: string; aiId?: number; kind?: 'user' | 'internal' }): SessionCatalogEntry[] {
    return this.list().filter((entry) =>
      entry.id === ref.id &&
      (ref.ownerSessionId === undefined || entry.ownerSessionId === ref.ownerSessionId) &&
      (ref.aiId === undefined || entry.aiId === ref.aiId) &&
      (ref.kind === undefined || entry.kind === ref.kind)
    )
  }

  read(entry: SessionCatalogEntry, offset = 0, limit = 20): SessionCatalogPage | null {
    const safeOffset = Math.max(0, Math.floor(offset))
    const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)))
    const messages: CatalogMessage[] = []
    if (entry.kind === 'internal') {
      const session = objectAt(entry.filePath)
      if (!session) return null
      messages.push(...messagesOf(session.messages))
    } else if (entry.filePath.endsWith(`${join('user', 'meta.json')}`.replace(/\\/g, '/')) || basename(entry.filePath) === 'meta.json') {
      const meta = objectAt(entry.filePath)
      if (!meta) return null
      const count = Math.max(0, Math.floor(numberOr(meta.shardCount, 0)))
      const userDir = dirname(entry.filePath)
      for (let shard = 1; shard <= count; shard++) {
        const value = readJson(join(userDir, `${shard}.json`))
        messages.push(...messagesOf(value))
      }
    } else {
      const legacy = objectAt(entry.filePath)
      if (!legacy) return null
      messages.push(...messagesOf(legacy.messages))
    }
    const nextOffset = safeOffset + safeLimit < messages.length ? safeOffset + safeLimit : null
    return {
      entry,
      messages: messages.slice(safeOffset, safeOffset + safeLimit),
      offset: safeOffset,
      limit: safeLimit,
      total: messages.length,
      nextOffset
    }
  }
}

export function createSessionCatalog(sessionsDir: string): SessionCatalog {
  return new SessionCatalog(sessionsDir)
}

