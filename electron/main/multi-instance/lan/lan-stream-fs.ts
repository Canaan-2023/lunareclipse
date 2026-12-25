/**
 * @category 多实例
 * @summary 局域网二进制流文件系统辅助（分块器 / 哈希 / 安全目录遍历）
 */
import { createHash } from 'crypto'
import { open, readdir, stat } from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import { join } from 'path'
import type { LanDirectoryEntry, SendStreamSpec } from './lan-stream'

/** 流式文件读取分块器：对文件句柄顺序随机读，内存友好（整文件不驻留内存，不限制文件大小） */
export async function createFileChunker(filePath: string): Promise<{ readChunk: SendStreamSpec['readChunk']; size: number; close: () => Promise<void> }> {
  const fh: FileHandle = await open(filePath, 'r')
  const stat = await fh.stat()
  const close = async (): Promise<void> => {
    try {
      await fh.close()
    } catch {
      // 已关闭忽略
    }
  }
  const readChunk = async (offset: number, length: number): Promise<Buffer> => {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await fh.read(buf, 0, length, offset)
    if (bytesRead !== length) {
      await close()
      throw new Error(`文件读取不完整（offset=${offset}，期望 ${length} 实得 ${bytesRead}）`)
    }
    return buf
  }
  return { readChunk, size: stat.size, close }
}

/** 便捷工具：同步整体哈希（测试/小载荷用） */
export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * 递归遍历目录（文件 + 目录 + 空目录），返回按 relPath 排序的条目。
 * 安全：跳过符号链接（防循环/越出根目录）；带 maxEntries 上限防止失控目录引爆内存。
 */
export async function walkDirectorySafe(
  root: string,
  ignore?: (relPath: string) => boolean,
  maxEntries = 100_000
): Promise<LanDirectoryEntry[] | null> {
  const entries: LanDirectoryEntry[] = []
  const walk = async (dir: string, relDir: string): Promise<boolean> => {
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue
      const relPath = relDir ? `${relDir}/${d.name}` : d.name
      if (ignore?.(relPath)) continue
      if (entries.length >= maxEntries) return false
      if (d.isDirectory()) {
        entries.push({ relPath, kind: 'dir', size: 0 })
        if (!(await walk(join(dir, d.name), relPath))) return false
      } else if (d.isFile()) {
        const filePath = join(dir, d.name)
        let size = 0
        try {
          size = (await stat(filePath)).size
        } catch {
          size = 0
        }
        entries.push({ relPath, kind: 'file', filePath, size })
      }
    }
    return true
  }
  const ok = await walk(root, '')
  return ok ? entries : null
}