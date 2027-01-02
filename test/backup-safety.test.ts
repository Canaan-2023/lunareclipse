/**
 * /6 回归：备份上限淘汰不得误伤刚建/正在复原的备份；recursive:false 不移动非空目录；重复路径去重。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTool } from '../electron/main/tools/execute-tool'
import type { ToolRegistry } from '../electron/main/tools/tool-registry'
import type { ToolContext } from '../electron/main/tools/base-tool'
import { DeleteFileTool } from '../electron/main/tools/delete-file'
import { BackupFileTool, RestoreFileTool } from '../electron/main/tools/backup-tools'
import { backupPath, getBackupManifest, restoreBackup } from '../electron/main/tools/backup-store'
import { setUserDataRoot, clearUserDataRootOverride } from '../electron/main/services/userdata-root'

let root: string
let work: string

function makeRegistry(extraConfig: Record<string, unknown> = {}): ToolRegistry {
  const tools = new Map<string, unknown>()
  tools.set('DeleteFile', new DeleteFileTool())
  tools.set('backup_file', new BackupFileTool())
  tools.set('restore_file', new RestoreFileTool())
  const ctx: ToolContext = {
    sessionId: 'sess-safety',
    config: { ...extraConfig } as ToolContext['config']
  }
  return { tools: tools as ToolRegistry['tools'], ctx, queriedTools: new Set<string>() }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'backup-safety-root-'))
  work = mkdtempSync(join(tmpdir(), 'backup-safety-work-'))
  setUserDataRoot(root)
})

afterEach(() => {
  clearUserDataRootOverride()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
})

describe('超过上限的备份保留且不清空旧备份', () => {
  it('backupPath 单份超过上限：保留新备份与旧备份，并标记 overLimit', () => {
    const small = join(work, 'small.txt')
    writeFileSync(small, 'a'.repeat(50))
    const old = backupPath(small, { tool: 'test', sessionId: 's', maxBytes: 1000 })!
    expect(old).toBeTruthy()

    const big = join(work, 'big.txt')
    writeFileSync(big, 'b'.repeat(500))
    const manifest = backupPath(big, { tool: 'test', sessionId: 's', maxBytes: 100 })!
    expect(manifest).toBeTruthy()
    expect(manifest.overLimit).toBe(true)
    expect(getBackupManifest(manifest.id)).not.toBeNull()
    expect(getBackupManifest(old.id)).not.toBeNull()
  })

  it('backup_file 工具超限时在结果里说明超出上限', async () => {
    const big = join(work, 'big2.txt')
    writeFileSync(big, 'c'.repeat(500))
    const reg = makeRegistry({ backupMaxBytes: 100 })
    const res = await executeTool(reg, 'backup_file', { path: big })
    expect(res.ok).toBe(true)
    const data = res.data as { backupId?: string; overLimit?: boolean }
    expect(data.backupId).toBeTruthy()
    expect(data.overLimit).toBe(true)
    expect(JSON.stringify(res.data)).toContain('上限')
    expect(getBackupManifest(data.backupId!)).not.toBeNull()
  })
})

describe('复原期间保护目标备份，复制成功后再替换目标', () => {
  it('接近上限时复原文件：目标备份不被淘汰，内容正确恢复', () => {
    const file = join(work, 'restore.txt')
    writeFileSync(file, 'v1-' + 'x'.repeat(60))
    const b = backupPath(file, { tool: 'test', sessionId: 's', maxBytes: 10_000 })!

    writeFileSync(file, 'v2-' + 'y'.repeat(60))
    // 上限 100：复原前备份当前版本（~63B）后总量 ~126 > 100，最旧的 b 本应被淘汰
    const res = restoreBackup(b.id, { maxBytes: 100 })
    expect(readFileSync(file, 'utf-8')).toBe('v1-' + 'x'.repeat(60))
    expect(getBackupManifest(b.id)).not.toBeNull()
    expect(res.previousBackupId).toBeTruthy()
    expect(getBackupManifest(res.previousBackupId!)).not.toBeNull()
  })

  it('复原文件夹：内容正确替换，目标旁边不残留临时目录', () => {
    const dir = join(work, 'folder-restore')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.txt'), 'A1')
    writeFileSync(join(dir, 'b.txt'), 'B1')
    const b = backupPath(dir, { tool: 'test', sessionId: 's' })!

    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'extra.txt'), 'EXTRA')

    restoreBackup(b.id)
    expect(readFileSync(join(dir, 'a.txt'), 'utf-8')).toBe('A1')
    expect(readFileSync(join(dir, 'b.txt'), 'utf-8')).toBe('B1')
    expect(existsSync(join(dir, 'extra.txt'))).toBe(false)
    const leftovers = readdirSync(work).filter((n) => n.includes('restore-') || n.endsWith('.tmp'))
    expect(leftovers).toEqual([])
  })
})

describe('DeleteFile recursive:false 与重复路径', () => {
  it('非空目录且 recursive 不为 true：不移动目录，照旧返回错误', async () => {
    const dir = join(work, 'nonempty')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'keep.txt'), 'keep')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'DeleteFile', { file_paths: [dir], recursive: false })
    expect(res.ok).toBe(false)
    expect(existsSync(join(dir, 'keep.txt'))).toBe(true)
    expect(readFileSync(join(dir, 'keep.txt'), 'utf-8')).toBe('keep')
  })

  it('file_paths 同一路径出现两次：去重后只删除一次并成功', async () => {
    const file = join(work, 'dup.txt')
    writeFileSync(file, 'dup')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'DeleteFile', { file_paths: [file, file] })
    expect(res.ok).toBe(true)
    const data = res.data as { results: Array<{ deleted: boolean; error?: string }>; deletedCount: number }
    expect(data.results).toHaveLength(1)
    expect(data.deletedCount).toBe(1)
    expect(existsSync(file)).toBe(false)
  })

  it('省略 recursive 删非空目录：目录先进备份区并带 backupId，可复原', async () => {
    const dir = join(work, 'omit-recursive')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'keep.txt'), 'keep')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'DeleteFile', { file_paths: [dir] })
    expect(res.ok).toBe(true)
    const data = res.data as { results: Array<{ deleted: boolean; backupId?: string; backupWarning?: string }> }
    expect(data.results).toHaveLength(1)
    expect(data.results[0].deleted).toBe(true)
    expect(data.results[0].backupId).toBeTruthy()
    expect(data.results[0].backupWarning).toBeUndefined()
    expect(existsSync(dir)).toBe(false)
    restoreBackup(data.results[0].backupId!)
    expect(readFileSync(join(dir, 'keep.txt'), 'utf-8')).toBe('keep')
  })

  it('同一路径的正反斜杠两种写法：只处理一次且带 backupId', async () => {
    const file = join(work, 'slash-variant.txt')
    writeFileSync(file, 'slash')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'DeleteFile', { file_paths: [file, file.replace(/\\/g, '/')] })
    expect(res.ok).toBe(true)
    const data = res.data as { results: Array<{ deleted: boolean; error?: string; backupId?: string }> }
    expect(data.results).toHaveLength(1)
    expect(data.results[0].deleted).toBe(true)
    expect(data.results[0].error).toBeUndefined()
    expect(data.results[0].backupId).toBeTruthy()
    expect(existsSync(file)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')('同一路径仅大小写不同：只处理一次且带 backupId', async () => {
    const file = join(work, 'case-variant.txt')
    writeFileSync(file, 'case')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'DeleteFile', { file_paths: [file, file.toUpperCase()] })
    expect(res.ok).toBe(true)
    const data = res.data as { results: Array<{ deleted: boolean; error?: string; backupId?: string }> }
    expect(data.results).toHaveLength(1)
    expect(data.results[0].deleted).toBe(true)
    expect(data.results[0].error).toBeUndefined()
    expect(data.results[0].backupId).toBeTruthy()
    expect(existsSync(file)).toBe(false)
  })
})

describe('复原保护键用清单 id', () => {
  it.skipIf(process.platform !== 'win32')('入参大小写与清单 id 不同时，目标备份仍不被上限淘汰', () => {
    const file = join(work, 'protect-key.txt')
    writeFileSync(file, 'v1-' + 'x'.repeat(60))
    const b = backupPath(file, { tool: 'test', sessionId: 's', maxBytes: 10_000 })!

    writeFileSync(file, 'v2-' + 'y'.repeat(60))
    // 上限 100：复原前备份当前版本后总量 ~126 > 100，最旧的 b 只有在保护键匹配时才不会被淘汰
    const res = restoreBackup(b.id.toUpperCase(), { maxBytes: 100 })
    expect(readFileSync(file, 'utf-8')).toBe('v1-' + 'x'.repeat(60))
    expect(getBackupManifest(b.id)).not.toBeNull()
    expect(res.previousBackupId).toBeTruthy()
  })
})
