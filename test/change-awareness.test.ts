/**
 * 任务 7「改动感知」验收测试：Read 记大小/哈希；外部改过再写/改/删/移时照常执行并在结果提醒 + 备份编号；
 * Write 覆盖未读过的已有文件也提醒；AI 自己的写入更新基准。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTool } from '../electron/main/tools/execute-tool'
import type { ToolRegistry } from '../electron/main/tools/tool-registry'
import type { ToolContext } from '../electron/main/tools/base-tool'
import { ReadTool } from '../electron/main/tools/read'
import { WriteTool } from '../electron/main/tools/write'
import { EditTool } from '../electron/main/tools/edit'
import { DeleteFileTool } from '../electron/main/tools/delete-file'
import { MoveFileTool } from '../electron/main/tools/move-file'
import { RestoreFileTool } from '../electron/main/tools/backup-tools'
import { clearReadTracking } from '../electron/main/tools/read-tracker'
import { setUserDataRoot, clearUserDataRootOverride } from '../electron/main/services/userdata-root'

let root: string
let work: string

function makeRegistry(sessionId = 'sess-aware'): ToolRegistry {
  const tools = new Map<string, unknown>()
  tools.set('Read', new ReadTool())
  tools.set('Write', new WriteTool())
  tools.set('Edit', new EditTool())
  tools.set('DeleteFile', new DeleteFileTool())
  tools.set('MoveFile', new MoveFileTool())
  tools.set('restore_file', new RestoreFileTool())
  const ctx: ToolContext = { sessionId }
  return { tools: tools as ToolRegistry['tools'], ctx, queriedTools: new Set<string>() }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aware-root-'))
  work = mkdtempSync(join(tmpdir(), 'aware-work-'))
  setUserDataRoot(root)
  clearReadTracking()
})

afterEach(() => {
  clearReadTracking()
  clearUserDataRootOverride()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
})

describe('改动感知：读过之后被外部修改', () => {
  it('Read → 手动改文件 → Write 同文件：结果有提醒和备份编号，手动版本可复原', async () => {
    const file = join(work, 'code.ts')
    writeFileSync(file, 'export const v = 1\n')
    const reg = makeRegistry()
    const read = await executeTool(reg, 'Read', { file_path: file })
    expect(read.ok).toBe(true)

    // 用户手动改文件（外部改动）
    writeFileSync(file, 'export const v = 2 // manual edit\n')
    const write = await executeTool(reg, 'Write', { file_path: file, content: 'export const v = 99 // ai\n' })
    expect(write.ok).toBe(true)
    const data = write.data as { changeWarnings?: string[]; backupId?: string }
    expect(data.changeWarnings?.length).toBeGreaterThan(0)
    expect(data.changeWarnings!.join('\n')).toContain('读取之后被外部修改过')
    expect(data.changeWarnings!.join('\n')).toContain(data.backupId!)
    expect(readFileSync(file, 'utf-8')).toContain('v = 99')

    // 手动改的版本已被备份，可复原
    const restored = await executeTool(reg, 'restore_file', { backupId: data.backupId })
    expect(restored.ok).toBe(true)
    expect(readFileSync(file, 'utf-8')).toBe('export const v = 2 // manual edit\n')
  })

  it('Write 整个覆盖未读过的已有文件：照常执行并提醒 + 备份编号', async () => {
    const file = join(work, 'unread.txt')
    writeFileSync(file, 'origin-content')
    const reg = makeRegistry()
    const write = await executeTool(reg, 'Write', { file_path: file, content: 'new' })
    expect(write.ok).toBe(true)
    const data = write.data as { changeWarnings?: string[]; backupId?: string }
    expect(data.changeWarnings?.join('\n')).toContain('未读取过的已有文件')
    expect(data.changeWarnings?.join('\n')).toContain(data.backupId!)
    await executeTool(reg, 'restore_file', { backupId: data.backupId })
    expect(readFileSync(file, 'utf-8')).toBe('origin-content')
  })

  it('AI 自己的写入更新基准：自己改完再改不再误报，外部再改才提醒（Edit）', async () => {
    const file = join(work, 'own.txt')
    writeFileSync(file, 'one two three')
    const reg = makeRegistry()
    await executeTool(reg, 'Read', { file_path: file })
    const w = await executeTool(reg, 'Write', { file_path: file, content: 'one 2 three' })
    expect((w.data as { changeWarnings?: string[] }).changeWarnings).toBeUndefined()

    // 紧跟着 Edit（中间无外部改动）→ 不应提醒
    const e1 = await executeTool(reg, 'Edit', { file_path: file, old_string: 'one 2', new_string: 'one 3' })
    expect(e1.ok).toBe(true)
    expect((e1.data as { changeWarnings?: string[] }).changeWarnings).toBeUndefined()

    // 外部手动改 → Edit 时提醒并备份外部版本
    writeFileSync(file, 'one 3 three // external')
    const e2 = await executeTool(reg, 'Edit', { file_path: file, old_string: 'one 3', new_string: 'one 4' })
    expect(e2.ok).toBe(true)
    const d2 = e2.data as { changeWarnings?: string[]; backupId?: string }
    expect(d2.changeWarnings?.join('\n')).toContain('读取之后被外部修改过')
    expect(d2.changeWarnings?.join('\n')).toContain(d2.backupId!)
    await executeTool(reg, 'restore_file', { backupId: d2.backupId })
    expect(readFileSync(file, 'utf-8')).toBe('one 3 three // external')
  })

  it('DeleteFile / MoveFile 动到读过之后被外部改过的文件：提醒并附备份编号', async () => {
    const f1 = join(work, 'del.txt')
    const f2 = join(work, 'mv-src.txt')
    const f3 = join(work, 'mv-dst.txt')
    writeFileSync(f1, 'v1')
    writeFileSync(f2, 'src-v1')
    writeFileSync(f3, 'dst-origin')
    const reg = makeRegistry()
    await executeTool(reg, 'Read', { file_path: f1 })
    await executeTool(reg, 'Read', { file_path: f2 })
    await executeTool(reg, 'Read', { file_path: f3 })
    // 外部改动
    writeFileSync(f1, 'v2-external')
    writeFileSync(f2, 'src-v2-external')

    const del = await executeTool(reg, 'DeleteFile', { file_paths: [f1] })
    expect(del.ok).toBe(true)
    const dData = del.data as { changeWarnings?: string[]; results: Array<{ backupId?: string }> }
    expect(dData.changeWarnings?.join('\n')).toContain('读取之后被外部修改过')
    expect(dData.changeWarnings?.join('\n')).toContain(dData.results[0].backupId!)
    expect(existsSync(f1)).toBe(false)
    await executeTool(reg, 'restore_file', { backupId: dData.results[0].backupId })
    expect(readFileSync(f1, 'utf-8')).toBe('v2-external')

    const mv = await executeTool(reg, 'MoveFile', { source_path: f2, target_path: f3 })
    expect(mv.ok).toBe(true)
    const mData = mv.data as { changeWarnings?: string[]; backups?: Array<{ path: string; backupId?: string }> }
    expect(mData.changeWarnings?.join('\n')).toContain('读取之后被外部修改过')
    const srcBackupId = mData.backups?.find((b) => b.path === f2)?.backupId
    expect(srcBackupId).toBeTruthy()
    expect(mData.changeWarnings?.join('\n')).toContain(srcBackupId!)
    expect(readFileSync(f3, 'utf-8')).toBe('src-v2-external')
    // 源文件移走前的备份也能复原（外部改动版本保留在 f2）
    await executeTool(reg, 'restore_file', { backupId: srcBackupId })
    expect(readFileSync(f2, 'utf-8')).toBe('src-v2-external')
  })

  it('新建文件 Write 不提醒', async () => {
    const file = join(work, 'brand-new.txt')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'Write', { file_path: file, content: 'hello' })
    expect(res.ok).toBe(true)
    expect((res.data as { changeWarnings?: string[] }).changeWarnings).toBeUndefined()
  })
})
