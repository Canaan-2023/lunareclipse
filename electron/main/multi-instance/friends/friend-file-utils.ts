/**
 * @category 多实例
 * @summary 好友文件传输的本地路径与元数据工具（从 friend-service 拆出）
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { FriendFileMeta } from './friend-types'

/** transferId 白名单（与 TransferStore 同源约定）：uuid 形态，防路径穿越 */
export const TRANSFER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** 重名防覆盖：已存在则追加 (1)/(2)… 直到可用 */
export function uniquePath(target: string): string {
  if (!existsSync(target)) return target
  const dir = dirname(target)
  const name = basename(target)
  const idx = name.lastIndexOf('.')
  const stem = idx > 0 ? name.slice(0, idx) : name
  const ext = idx > 0 ? name.slice(idx) : ''
  for (let i = 1; i < 1000; i++) {
    const candidate = join(dir, `${stem} (${i})${ext}`)
    if (!existsSync(candidate)) return candidate
  }
  return join(dir, `${stem} (${Date.now()})${ext}`)
}

/** 跨卷安全迁移：优先 rename（同卷原子），EXDEV 时复制后删源；校验源存在且非目录 */
export async function movePath(src: string, dest: string): Promise<void> {
  const st = statSync(src, { throwIfNoEntry: false })
  if (!st) throw new Error('源文件缺失')
  try {
    renameSync(src, dest)
    return
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
  }
  if (st.isDirectory()) {
    mkdirSync(dest, { recursive: true })
    for (const name of readdirSync(src)) {
      await movePath(join(src, name), join(dest, name))
    }
  } else {
    copyFileSync(src, dest)
  }
  rmSync(src, { recursive: true, force: true })
}

/** 删除暂存区（含 .part 残留与空目录树）；不存在时静默 */
export function cleanupStaging(staging: string): void {
  if (!existsSync(staging)) return
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch {
    // 清理失败不阻断主线
  }
}

/** 把 invites 暂存区挪进下载文件夹（单文件 / 目录树；跨卷退化为复制+删除） */
export async function moveTransferToDownloads(staging: string, meta: FriendFileMeta, dlDir: string): Promise<string> {
  mkdirSync(dlDir, { recursive: true })
  if (meta.kind === 'dir') {
    const srcDir = join(staging, 'tree')
    if (!existsSync(srcDir)) throw new Error('目录暂存区缺失')
    const destDir = uniquePath(join(dlDir, basename(meta.name)))
    await movePath(srcDir, destDir)
    return destDir
  }
  const entries = readdirSync(staging).filter((n) => n !== '.part')
  if (entries.length !== 1) throw new Error('文件暂存区异常')
  const srcFile = join(staging, entries[0])
  const destFile = uniquePath(join(dlDir, entries[0]))
  await movePath(srcFile, destFile)
  return destFile
}

/** 白名单化信封里的文件元数据；非法返回 null（防路径注入/结构伪造） */
export function normalizeFileMeta(raw: unknown): FriendFileMeta | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o.transferId !== 'string' || !TRANSFER_ID_RE.test(o.transferId)) return null
  if (typeof o.name !== 'string' || !o.name.trim()) return null
  const kind = o.kind === 'file' ? 'file' : o.kind === 'dir' ? 'dir' : null
  if (!kind) return null
  const size = typeof o.size === 'number' && Number.isFinite(o.size) && o.size >= 0 ? o.size : 0
  return {
    transferId: o.transferId,
    name: o.name.slice(0, 240),
    size,
    kind,
    ...(kind === 'dir' && typeof o.files === 'number' ? { files: o.files } : {}),
    ...(kind === 'dir' && typeof o.dirs === 'number' ? { dirs: o.dirs } : {})
  }
}