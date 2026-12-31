/**
 * 每个外部会话（或 ROOM 区）一份「会话索引库」——SQLite 派生索引。
 *
 * 为什么存在（用户 2026-12-25）：INDEX.md 那种整份 markdown 目录，AI 只能整篇读，
 * 想找「上周那个聊部署的档案」还得自己扫完全文。会话本来就是「一条条记录」，
 * 那就该用库：一个外部会话一个 `index.db`，AI 按需查（只读 SQL / list / get），
 * 不必整份搬进上下文。
 *
 * 事实源仍是会话 JSON 文件（`archives.abs_path`）；本库是派生视图，可随时删库重建，
 * 与 `session-store` 的「文件即真相」一致。所有 mutation 后由 `writeSessionIndex` 全量同步。
 *
 * 为什么用 node:sqlite：Electron 44 内置 Node 24 自带 SQLite（无需原生模块/编译），
 * `DatabaseSync` 同步 API 正好匹配现有同步写链；FTS5 + trigram 分词能吃中文子串检索。
 */
import { existsSync, mkdirSync, rmSync } from 'fs'
import { dirname } from 'path'
import { DatabaseSync } from 'node:sqlite'
import type { InternalSessionSummary } from '@shared/types'
import type { InternalSessionStore } from './internal-session-store'

/** 索引库文件名（与 ai/ 目录同级，与会话 JSON 同目录；`.db` 不会被会话扫描当成会话） */
export const SESSION_INDEX_DB_FILENAME = 'index.db'
/** 旧 markdown 目录文件名：仅用于清理遗留文件 */
export const LEGACY_SESSION_INDEX_FILENAME = 'INDEX.md'
/** 兼容旧导入名（多处仍按「索引文件名」引用） */
export const SESSION_INDEX_FILENAME = SESSION_INDEX_DB_FILENAME

/** 索引库内 archives 表的一行（列名与 SQL 一致，方便 AI 直接按列查） */
export interface SessionIndexRow {
  id: string
  title: string
  file_path: string
  abs_path: string
  created_at: number
  updated_at: number
  message_count: number
  total_chars: number
  summary: string
  source_id: string | null
  is_active: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS archives (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  file_path TEXT NOT NULL,
  abs_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  total_chars INTEGER NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  source_id TEXT,
  is_active INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_archives_updated ON archives(updated_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS archives_fts USING fts5(
  id UNINDEXED, title, summary, tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`

/** 索引库绝对路径（正斜杠分隔，可直接交给 Read/工具使用） */
export function indexDbPath(store: InternalSessionStore, ownerSessionId: string): string {
  return store.absFilePath(ownerSessionId, SESSION_INDEX_DB_FILENAME).replace(/\\/g, '/')
}

function withDb<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA journal_mode=WAL")
    db.exec(SCHEMA)
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * 全量同步某外部会话的索引库：会话 JSON 是真相，库是它的镜像。
 * 语义：新增/更新按 id upsert，磁盘上已不存在的 id 从库中删除，active 位按 .active 指针标。
 * 失败只记日志（索引是派生数据，不能阻断对话主流程）；删掉库文件即可下次重建。
 */
export function writeSessionIndex(store: InternalSessionStore, ownerSessionId: string): boolean {
  let all: InternalSessionSummary[]
  try {
    all = store.list(ownerSessionId)
  } catch (err) {
    console.error('[session] 读取会话清单失败（索引未更新）:', err)
    return false
  }
  const activeId = store.getActive(ownerSessionId)
  const file = indexDbPath(store, ownerSessionId)
  try {
    mkdirSync(dirname(file), { recursive: true })
    withDb(file, (db) => {
      const upsert = db.prepare(`
        INSERT INTO archives (id,title,file_path,abs_path,created_at,updated_at,message_count,total_chars,summary,source_id,is_active)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          title=excluded.title, file_path=excluded.file_path, abs_path=excluded.abs_path,
          created_at=excluded.created_at, updated_at=excluded.updated_at,
          message_count=excluded.message_count, total_chars=excluded.total_chars,
          summary=excluded.summary, source_id=excluded.source_id, is_active=excluded.is_active
      `)
      const ftsDel = db.prepare('DELETE FROM archives_fts WHERE id = ?')
      const ftsIns = db.prepare('INSERT INTO archives_fts (id,title,summary) VALUES (?,?,?)')
      db.exec('BEGIN')
      try {
        const keep = new Set<string>()
        for (const s of all) {
          keep.add(s.id)
          const abs = store.absFilePath(ownerSessionId, s.filePath)
          upsert.run(
            s.id,
            s.title,
            s.filePath,
            abs,
            s.createdAt,
            s.updatedAt,
            s.messageCount,
            s.totalChars,
            s.summary ?? '',
            s.sourceId ?? null,
            s.id === activeId ? 1 : 0
          )
          // 摘要变了 → 重建该行的检索词条（trigram 不吃增量更新，重建一行最省心）
          ftsDel.run(s.id)
          ftsIns.run(s.id, s.title, s.summary ?? '')
        }
        const stale = db.prepare('SELECT id FROM archives').all() as Array<{ id: string }>
        for (const row of stale) {
          if (keep.has(row.id)) continue
          db.prepare('DELETE FROM archives WHERE id = ?').run(row.id)
          ftsDel.run(row.id)
        }
        const meta = db.prepare(
          'INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
        )
        meta.run('owner_session_id', ownerSessionId)
        meta.run('schema_version', '1')
        meta.run('updated_at', String(Date.now()))
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    })
    // 旧 markdown 目录是同一份派生数据的上一代形态，留着只会让 AI 读到过期目录
    const legacy = store.absFilePath(ownerSessionId, LEGACY_SESSION_INDEX_FILENAME)
    if (existsSync(legacy)) {
      try {
        rmSync(legacy, { force: true })
      } catch {
        /* 被占用就留到下次 */
      }
    }
    return true
  } catch (err) {
    console.error('[session] 同步会话索引库失败:', err)
    return false
  }
}

/** 旧名兼容：早期调用方按 writeSessionIndex 引用，语义未变 */
export const syncSessionIndex = writeSessionIndex

/**
 * 只读查询索引库（AI 按需查会话用）。
 * 为什么在这里做守卫：工具层只是入口，真正的「只能读」由 readOnly 连接兜底；
 * 上层再叠一层语句白名单，避免 AI 用 PRAGMA/ATTACH 碰这台机器上的别的东西。
 */
export function querySessionIndex(
  dbFile: string,
  sql: string,
  params: readonly unknown[] = [],
  maxRows = 200
): { ok: true; rows: unknown[]; truncated: boolean } | { ok: false; error: string } {
  const text = sql.trim()
  if (!text) return { ok: false, error: 'sql 为空' }
  if (!/^(select|with)\b/i.test(text)) {
    return { ok: false, error: '只允许 SELECT / WITH 查询（索引库对 AI 只读）' }
  }
  if (/;\s*\S/.test(text)) return { ok: false, error: '一次只能执行一条语句' }
  if (/\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|trigger)\b/i.test(text)) {
    return { ok: false, error: '查询里不能出现写入/管理类关键字（索引库只读）' }
  }
  if (!existsSync(dbFile)) return { ok: false, error: `索引库还不存在：${dbFile}（本轮对话后自动建立）` }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbFile, { readOnly: true })
    const stmt = db.prepare(text)
    const rows = stmt.all(...(params as never[])) as unknown[]
    return {
      ok: true,
      rows: rows.slice(0, maxRows),
      truncated: rows.length > maxRows
    }
  } catch (err) {
    return { ok: false, error: `查询失败：${(err as Error).message}` }
  } finally {
    try {
      db?.close()
    } catch {
      /* 忽略关闭异常 */
    }
  }
}

/** 供工具/提示词描述用的表结构说明（单源，避免文案与 schema 漂移） */
export const SESSION_INDEX_SCHEMA_HINT =
  'archives(id, title, file_path, abs_path, created_at, updated_at, message_count, total_chars, summary, source_id, is_active)；' +
  'archives_fts 是 title/summary 的全文表（trigram：中文 ≥3 字可 match，1~2 字请用 summary like \'%词%\'）；meta 存 schema 版本。'
