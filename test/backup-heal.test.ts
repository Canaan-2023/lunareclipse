/**
 * 任务 1「愈合」验收测试：主聊天链路覆盖/删除/移动覆盖（含二进制与文件夹）后可逐字节复原。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTool } from '../electron/main/tools/execute-tool'
import type { ToolRegistry } from '../electron/main/tools/tool-registry'
import type { ToolContext } from '../electron/main/tools/base-tool'
import { WriteTool } from '../electron/main/tools/write'
import { EditTool } from '../electron/main/tools/edit'
import { DeleteFileTool } from '../electron/main/tools/delete-file'
import { MoveFileTool } from '../electron/main/tools/move-file'
import { CopyFileTool } from '../electron/main/tools/copy-file'
import { BackupFileTool, RestoreFileTool } from '../electron/main/tools/backup-tools'
import { getBackupManifest, listBackups } from '../electron/main/tools/backup-store'
import { setUserDataRoot, clearUserDataRootOverride } from '../electron/main/services/userdata-root'

let root: string
let work: string

function makeRegistry(extraConfig: Record<string, unknown> = {}): ToolRegistry {
  const tools = new Map<string, unknown>()
  tools.set('Write', new WriteTool())
  tools.set('Edit', new EditTool())
  tools.set('DeleteFile', new DeleteFileTool())
  tools.set('MoveFile', new MoveFileTool())
  tools.set('CopyFile', new CopyFileTool())
  tools.set('backup_file', new BackupFileTool())
  tools.set('restore_file', new RestoreFileTool())
  const ctx: ToolContext = {
    sessionId: 'sess-heal',
    config: { ...extraConfig } as ToolContext['config']
  }
  return { tools: tools as ToolRegistry['tools'], ctx, queriedTools: new Set<string>() }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'heal-root-'))
  work = mkdtempSync(join(tmpdir(), 'heal-work-'))
  setUserDataRoot(root)
})

afterEach(() => {
  clearUserDataRootOverride()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
})

describe('愈合：写前自动备份与复原', () => {
  it('Write 覆盖已有文件：返回 backupId，旧内容可逐字节复原', async () => {
    const file = join(work, 'note.txt')
    const oldContent = '旧内容\r\n第二行\n'
    writeFileSync(file, oldContent, 'utf-8')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'Write', { file_path: file, content: '新内容' })
    expect(res.ok).toBe(true)
    const data = res.data as { backupId?: string }
    expect(data.backupId).toBeTruthy()
    expect(readFileSync(file, 'utf-8')).toBe('新内容')

    const res2 = await executeTool(reg, 'restore_file', { backupId: data.backupId })
    expect(res2.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe(oldContent)
  })

  it('Edit 修改文件：备份旧内容并可复原；同一文件改两次存两份', async () => {
    const file = join(work, 'a.txt')
    writeFileSync(file, 'v0', 'utf-8')
    const reg = makeRegistry()
    const r1 = await executeTool(reg, 'Edit', { file_path: file, old_string: 'v0', new_string: 'v1' })
    expect(r1.ok).toBe(true)
    const id1 = (r1.data as { backupId?: string }).backupId
    expect(id1).toBeTruthy()
    const r2 = await executeTool(reg, 'Edit', { file_path: file, old_string: 'v1', new_string: 'v2' })
    expect(r2.ok).toBe(true)
    const id2 = (r2.data as { backupId?: string }).backupId
    expect(id2).toBeTruthy()
    expect(id2).not.toBe(id1)
    expect(getBackupManifest(id1!)?.sha256).toBeTruthy()
    expect(listBackups({ sessionId: 'sess-heal' }).length).toBeGreaterThanOrEqual(2)

    await executeTool(reg, 'restore_file', { backupId: id1 })
    expect(readFileSync(file, 'utf-8')).toBe('v0')
    await executeTool(reg, 'restore_file', { backupId: id2 })
    expect(readFileSync(file, 'utf-8')).toBe('v1')
  })

  it('DeleteFile 删除文件与整个文件夹：移入备份区，可逐字节复原（含二进制）', async () => {
    const reg = makeRegistry()
    // 单文件（二进制）
    const bin = join(work, 'blob.bin')
    const binBuf = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0, 128, 64])
    writeFileSync(bin, binBuf)
    const del = await executeTool(reg, 'DeleteFile', { file_paths: [bin] })
    expect(del.ok).toBe(true)
    const item = (del.data as { results: Array<{ deleted: boolean; backupId?: string }> }).results[0]
    expect(item.deleted).toBe(true)
    expect(item.backupId).toBeTruthy()
    expect(existsSync(bin)).toBe(false)
    const restored = await executeTool(reg, 'restore_file', { backupId: item.backupId })
    expect(restored.ok).toBe(true)
    expect(readFileSync(bin).equals(binBuf)).toBe(true)

    // 文件夹（含子目录与二进制）
    const dir = join(work, 'folder')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    const f1 = Buffer.from('text file\n')
    const f2 = Buffer.from([0, 9, 8, 7, 255])
    writeFileSync(join(dir, 'one.txt'), f1)
    writeFileSync(join(dir, 'sub', 'two.bin'), f2)
    const delDir = await executeTool(reg, 'DeleteFile', { file_paths: [dir], recursive: true })
    expect(delDir.ok).toBe(true)
    const dirItem = (delDir.data as { results: Array<{ deleted: boolean; backupId?: string }> }).results[0]
    expect(dirItem.deleted).toBe(true)
    expect(dirItem.backupId).toBeTruthy()
    expect(existsSync(dir)).toBe(false)
    const restoredDir = await executeTool(reg, 'restore_file', { backupId: dirItem.backupId })
    expect(restoredDir.ok).toBe(true)
    expect(readFileSync(join(dir, 'one.txt')).equals(f1)).toBe(true)
    expect(readFileSync(join(dir, 'sub', 'two.bin')).equals(f2)).toBe(true)
  })

  it('MoveFile 移到已有文件上：结果说明覆盖与备份编号，旧目标可复原', async () => {
    const src = join(work, 'src.bin')
    const dst = join(work, 'dst.bin')
    const srcBuf = Buffer.from([1, 2, 3])
    const dstBuf = Buffer.from([9, 8, 7, 6])
    writeFileSync(src, srcBuf)
    writeFileSync(dst, dstBuf)
    const reg = makeRegistry()
    const res = await executeTool(reg, 'MoveFile', { source_path: src, target_path: dst })
    expect(res.ok).toBe(true)
    const data = res.data as { overwrittenTarget?: boolean; backupId?: string; note?: string }
    expect(data.overwrittenTarget).toBe(true)
    expect(data.backupId).toBeTruthy()
    expect(data.note).toContain(data.backupId)
    expect(readFileSync(dst).equals(srcBuf)).toBe(true)
    await executeTool(reg, 'restore_file', { backupId: data.backupId })
    expect(readFileSync(dst).equals(dstBuf)).toBe(true)
  })

  it('CopyFile 覆盖已有目标：旧目标先备份', async () => {
    const src = join(work, 'csrc.txt')
    const dst = join(work, 'cdst.txt')
    writeFileSync(src, 'NEW')
    writeFileSync(dst, 'OLD-CONTENT')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'CopyFile', { source_path: src, target_path: dst })
    expect(res.ok).toBe(true)
    const data = res.data as { overwrittenTarget?: boolean; backupId?: string }
    expect(data.overwrittenTarget).toBe(true)
    expect(data.backupId).toBeTruthy()
    await executeTool(reg, 'restore_file', { backupId: data.backupId })
    expect(readFileSync(dst, 'utf-8')).toBe('OLD-CONTENT')
  })

  it('backup_file 手动备份 + restore_file 复原前先备份当前版本', async () => {
    const file = join(work, 'manual.txt')
    writeFileSync(file, 'first')
    const reg = makeRegistry()
    const b = await executeTool(reg, 'backup_file', { path: file })
    expect(b.ok).toBe(true)
    const id = (b.data as { backupId: string }).backupId
    writeFileSync(file, 'second')
    const r = await executeTool(reg, 'restore_file', { backupId: id })
    expect(r.ok).toBe(true)
    const rd = r.data as { previousBackupId?: string }
    expect(rd.previousBackupId).toBeTruthy()
    expect(readFileSync(file, 'utf-8')).toBe('first')
    const prev = getBackupManifest(rd.previousBackupId!)
    expect(prev?.tool).toBe('restore_file')
    // 复原前备份的 current 版本也可再复原回来
    await executeTool(reg, 'restore_file', { backupId: rd.previousBackupId })
    expect(readFileSync(file, 'utf-8')).toBe('second')
  })

  it('备份失败时工具照常执行，结果写明“这次没有备份”及原因', async () => {
    const file = join(work, 'warn.txt')
    writeFileSync(file, 'old')
    // 用同名文件堵住 backups 目录，迫使备份失败
    writeFileSync(join(root, 'backups'), 'blocker')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'Write', { file_path: file, content: 'new' })
    expect(res.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('new')
    const data = res.data as { backupWarning?: string; backupId?: string }
    expect(data.backupId).toBeUndefined()
    expect(data.backupWarning).toContain('这次没有备份')
  })

  it('总大小超上限时从最旧的备份删起', async () => {
    const file = join(work, 'cap.txt')
    writeFileSync(file, 'x'.repeat(2000))
    // 上限 2500 字节：第二次备份后总量超限，最旧的一份应被删掉
    const reg = makeRegistry({ backupMaxBytes: 2500 })
    const r1 = await executeTool(reg, 'Write', { file_path: file, content: 'y'.repeat(2000) })
    const id1 = (r1.data as { backupId?: string }).backupId!
    await new Promise((r) => setTimeout(r, 15))
    const r2 = await executeTool(reg, 'Write', { file_path: file, content: 'z'.repeat(2000) })
    const id2 = (r2.data as { backupId?: string }).backupId!
    expect(id1).toBeTruthy()
    expect(id2).toBeTruthy()
    expect(getBackupManifest(id1)).toBeNull()
    expect(getBackupManifest(id2)).not.toBeNull()
  })
})
