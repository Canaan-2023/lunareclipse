/**
 * 备份区（愈合）：改/删/覆盖前的按字节备份与复原。
 *
 * 为什么存在：主聊天链路此前覆盖、删除文件不留副本（Evidence 备份只覆盖有运行记录的调用，
 * 且只存 512KB 以内文本）。本模块不依赖运行记录，按字节保存文本/二进制/整个目录，
 * 提供备份编号、清单、总大小上限淘汰与复原。
 *
 * 目录约定：{userData}/backups/<会话>/<时间-序号>/manifest.json + payload
 * 备份编号：<会话>/<目录名>（restore_file / 撤销按钮 / my_actions 都用它定位）。
 * 删除走 movePathToBackup：把文件或整个文件夹移进备份区，跨盘先复制、核对哈希无误再删源。
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { getUserDataRoot } from '../services/userdata-root'

/** 备份区总大小默认上限：5GB（设置里可改 config.backupMaxBytes） */
export const DEFAULT_BACKUP_MAX_BYTES = 5 * 1024 * 1024 * 1024

export interface BackupManifest {
  /** 备份编号：<会话>/<目录名> */
  id: string
  session: string
  tool: string
  /** 备份时间（epoch ms） */
  createdAt: number
  /** 原路径（绝对路径） */
  originalPath: string
  kind: 'file' | 'dir'
  /** 备份内容总字节数 */
  size: number
  /** 文件备份：原内容 sha256（目录也有整体哈希文件表） */
  sha256?: string
  /** 目录备份：文件数 */
  fileCount?: number
}

export interface BackupOptions {
  tool: string
  sessionId?: string | null
  /** 总大小上限（字节）；不传用默认 5GB */
  maxBytes?: number
}

export interface RestoreResult {
  manifest: BackupManifest
  restoredPath: string
  /** 复原前对当前版本做的备份编号（当前路径不存在则无） */
  previousBackupId?: string
}

let seq = 0

function sanitizeSession(sessionId?: string | null): string {
  const raw = (sessionId ?? '').trim() || 'global'
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return safe || 'global'
}

function backupRoot(): string {
  return join(getUserDataRoot(), 'backups')
}

function stamp(now: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${p(now.getMilliseconds(), 3)}`
}

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function dirStats(root: string): { size: number; fileCount: number } {
  let size = 0
  let fileCount = 0
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.isFile()) {
        fileCount++
        try {
          size += statSync(p).size
        } catch {
          /* 统计失败不影响备份 */
        }
      }
    }
  }
  walk(root)
  return { size, fileCount }
}

/** 目录内容指纹：相对路径 → sha256（跨盘复制核对用） */
function hashTree(root: string): Map<string, string> {
  const map = new Map<string, string>()
  const walk = (dir: string, rel: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(p, r)
      else if (ent.isFile()) map.set(r, sha256File(p))
    }
  }
  walk(root, '')
  return map
}

function safeBackupId(backupId: string): { session: string; dirName: string } | null {
  const parts = backupId.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length !== 2) return null
  for (const part of parts) {
    if (part === '.' || part === '..' || /[\\/]/.test(part)) return null
  }
  return { session: parts[0], dirName: parts[1] }
}

function writeManifest(manifest: BackupManifest): void {
  const safe = safeBackupId(manifest.id)
  if (!safe) throw new Error(`非法备份编号: ${manifest.id}`)
  const dir = join(backupRoot(), safe.session, safe.dirName)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8')
}

export function getBackupManifest(backupId: string): BackupManifest | null {
  const safe = safeBackupId(backupId)
  if (!safe) return null
  try {
    const p = join(backupRoot(), safe.session, safe.dirName, 'manifest.json')
    if (!existsSync(p)) return null
    const m = JSON.parse(readFileSync(p, 'utf-8')) as BackupManifest
    if (!m || typeof m.originalPath !== 'string') return null
    return m
  } catch {
    return null
  }
}

function createBackupDir(session: string): { session: string; dirName: string; dir: string; id: string } {
  const now = new Date()
  const st = stamp(now)
  const root = backupRoot()
  let dirName = `${st}-${String(++seq).padStart(3, '0')}`
  let dir = join(root, session, dirName)
  while (existsSync(dir)) {
    dirName = `${st}-${String(++seq).padStart(3, '0')}`
    dir = join(root, session, dirName)
  }
  mkdirSync(dir, { recursive: true })
  return { session, dirName, dir, id: `${session}/${dirName}` }
}

/** 列出备份（默认全部，按时间倒序） */
export function listBackups(opts: { sessionId?: string | null; limit?: number } = {}): BackupManifest[] {
  const root = backupRoot()
  const out: BackupManifest[] = []
  if (!existsSync(root)) return out
  let sessions: string[]
  try {
    sessions = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return out
  }
  const wanted = opts.sessionId ? sanitizeSession(opts.sessionId) : null
  for (const s of sessions) {
    if (wanted && s !== wanted) continue
    let dirs: string[] = []
    try {
      dirs = readdirSync(join(root, s), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    } catch {
      continue
    }
    for (const d of dirs) {
      const m = getBackupManifest(`${s}/${d}`)
      if (m) out.push(m)
    }
  }
  out.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 200
  return out.slice(0, limit)
}

/** 超上限时从最旧的备份开始删（按清单 size 累加计算总量） */
export function enforceBackupLimit(maxBytes: number = DEFAULT_BACKUP_MAX_BYTES): void {
  const cap = typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_BACKUP_MAX_BYTES
  const all = listBackups({ limit: Number.MAX_SAFE_INTEGER })
  let total = all.reduce((sum, m) => sum + (m.size || 0), 0)
  if (total <= cap) return
  // 最旧优先（listBackups 已是时间倒序，逆序即最旧在前）
  const oldestFirst = [...all].reverse()
  for (const m of oldestFirst) {
    if (total <= cap) break
    const safe = safeBackupId(m.id)
    if (!safe) continue
    try {
      rmSync(join(backupRoot(), safe.session, safe.dirName), { recursive: true, force: true })
      total -= m.size || 0
    } catch {
      /* 单个清理失败不影响其余 */
    }
  }
}

/**
 * 备份一个已存在的文件或目录（复制到备份区，按字节原样保存）。
 * 目标不存在返回 null（新建文件没有旧内容可备）。
 */
export function backupPath(absPath: string, opts: BackupOptions): BackupManifest | null {
  if (!existsSync(absPath)) return null
  const st = statSync(absPath)
  const isDir = st.isDirectory()
  const session = sanitizeSession(opts.sessionId)
  const { dir, id } = createBackupDir(session)
  const payload = join(dir, 'payload')
  let size = 0
  let sha256: string | undefined
  let fileCount: number | undefined
  try {
    if (isDir) {
      cpSync(absPath, payload, { recursive: true })
      const stats = dirStats(payload)
      size = stats.size
      fileCount = stats.fileCount
    } else {
      copyFileSync(absPath, payload)
      size = statSync(payload).size
      sha256 = sha256File(payload)
    }
    const manifest: BackupManifest = {
      id,
      session,
      tool: opts.tool,
      createdAt: Date.now(),
      originalPath: absPath,
      kind: isDir ? 'dir' : 'file',
      size,
      ...(sha256 ? { sha256 } : {}),
      ...(fileCount !== undefined ? { fileCount } : {})
    }
    writeManifest(manifest)
    enforceBackupLimit(opts.maxBytes)
    return manifest
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理半成品失败不掩盖原始错误 */
    }
    throw err
  }
}

/**
 * 删除前备份：把文件或整个文件夹移进备份区。
 * 同盘优先 rename（原子、零拷贝）；跨盘（EXDEV 等 rename 失败）先复制并逐文件核对哈希，
 * 核对无误再删除源路径；核对失败保留源、清掉半成品并抛错（由调用方记录“这次没有备份”）。
 */
export function movePathToBackup(absPath: string, opts: BackupOptions): BackupManifest {
  if (!existsSync(absPath)) throw new Error(`路径不存在: ${absPath}`)
  const st = statSync(absPath)
  const isDir = st.isDirectory()
  const session = sanitizeSession(opts.sessionId)
  const { dir, id } = createBackupDir(session)
  const payload = join(dir, 'payload')
  let moved = false
  try {
    try {
      renameSync(absPath, payload)
      moved = true
    } catch {
      // 跨盘或 rename 被拒：复制 → 核对 → 删源
      if (isDir) cpSync(absPath, payload, { recursive: true })
      else copyFileSync(absPath, payload)
      // 核对：目录逐文件哈希一致；文件哈希一致
      if (isDir) {
        const srcMap = hashTree(absPath)
        const dstMap = hashTree(payload)
        if (srcMap.size !== dstMap.size) throw new Error('副本文件数与源不一致')
        for (const [rel, hash] of srcMap) {
          if (dstMap.get(rel) !== hash) throw new Error(`副本校对不一致: ${rel}`)
        }
      } else {
        if (sha256File(absPath) !== sha256File(payload)) throw new Error('副本校对不一致')
      }
      rmSync(absPath, { recursive: true, force: true })
      moved = true
    }
    const stats = isDir ? dirStats(payload) : { size: statSync(payload).size, fileCount: 1 }
    const manifest: BackupManifest = {
      id,
      session,
      tool: opts.tool,
      createdAt: Date.now(),
      originalPath: absPath,
      kind: isDir ? 'dir' : 'file',
      size: stats.size,
      ...(isDir ? { fileCount: stats.fileCount } : { sha256: sha256File(payload) })
    }
    writeManifest(manifest)
    enforceBackupLimit(opts.maxBytes)
    return manifest
  } catch (err) {
    if (!moved) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* 清理半成品失败不掩盖原始错误 */
      }
    }
    throw err
  }
}

/**
 * 按备份编号复原：复原前先把当前版本备份一份（同一文件多次修改各存各的）。
 */
export function restoreBackup(backupId: string, opts: { sessionId?: string | null; maxBytes?: number } = {}): RestoreResult {
  const manifest = getBackupManifest(backupId)
  if (!manifest) throw new Error(`备份不存在: ${backupId}`)
  const safe = safeBackupId(backupId)
  if (!safe) throw new Error(`非法备份编号: ${backupId}`)
  const payload = join(backupRoot(), safe.session, safe.dirName, 'payload')
  if (!existsSync(payload)) throw new Error(`备份内容缺失: ${backupId}`)
  const target = manifest.originalPath
  let previousBackupId: string | undefined
  if (existsSync(target)) {
    const prev = backupPath(target, {
      tool: 'restore_file',
      sessionId: opts.sessionId ?? manifest.session,
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {})
    })
    previousBackupId = prev?.id
  }
  mkdirSync(dirname(target), { recursive: true })
  if (manifest.kind === 'dir') {
    rmSync(target, { recursive: true, force: true })
    cpSync(payload, target, { recursive: true })
  } else {
    if (existsSync(target) && statSync(target).isDirectory()) rmSync(target, { recursive: true, force: true })
    copyFileSync(payload, target)
  }
  return { manifest, restoredPath: target, ...(previousBackupId ? { previousBackupId } : {}) }
}
