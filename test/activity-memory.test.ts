/**
 * 任务 3「记性」验收测试：动作记录持久化（重启后可查）、my_actions 查询、file-history 读同一份记录。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTool } from '../electron/main/tools/execute-tool'
import type { ToolRegistry } from '../electron/main/tools/tool-registry'
import type { ToolContext } from '../electron/main/tools/base-tool'
import { WriteTool } from '../electron/main/tools/write'
import { MyActionsTool } from '../electron/main/tools/my-actions'
import { RunCommandTool, type ProcessSpawner } from '../electron/main/tools/run-command'
import { readActivity } from '../electron/main/tools/activity-log'
import { getFileHistory } from '../electron/main/tools/file-history'
import { setUserDataRoot, clearUserDataRootOverride } from '../electron/main/services/userdata-root'
import { EventEmitter } from 'events'

let root: string
let work: string

function fakeExitSpawn(exitCode: number, stderr: string): ProcessSpawner {
  return () => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter
      stderr: EventEmitter
      pid: number
      kill: () => boolean
    }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.pid = 5001
    child.kill = () => true
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from(stderr, 'utf-8'))
      child.emit('close', exitCode, null)
    })
    return child as unknown as ReturnType<ProcessSpawner>
  }
}

function makeRegistry(sessionId = 'sess-act'): ToolRegistry {
  const tools = new Map<string, unknown>()
  tools.set('Write', new WriteTool())
  tools.set('run_command', new RunCommandTool(fakeExitSpawn(1, 'boom')))
  tools.set('my_actions', new MyActionsTool())
  const ctx: ToolContext = {
    sessionId,
    requestPermission: vi.fn(async () => ({ allowed: true, scope: 'once' as const }))
  }
  return { tools: tools as ToolRegistry['tools'], ctx, queriedTools: new Set<string>() }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'activity-root-'))
  work = mkdtempSync(join(tmpdir(), 'activity-work-'))
  setUserDataRoot(root)
})

afterEach(() => {
  clearUserDataRootOverride()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
})

describe('记性：动作记录与查询', () => {
  it('Write 追加一行到 activity/<日期>.jsonl（含会话/工具/路径/备份编号/编辑明细）', async () => {
    const file = join(work, 'memo.txt')
    writeFileSync(file, 'old')
    const reg = makeRegistry()
    const res = await executeTool(reg, 'Write', { file_path: file, content: 'new-content' })
    expect(res.ok).toBe(true)
    const backupId = (res.data as { backupId?: string }).backupId
    expect(backupId).toBeTruthy()

    const all = readActivity()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      sessionId: 'sess-act',
      tool: 'Write',
      ok: true,
      filePath: file,
      backupId
    })
    expect(all[0].params).toMatchObject({ file_path: file })
    expect(all[0].edit?.addedLines).toBeGreaterThanOrEqual(1)
    expect(all[0].edit?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('重启后（新实例）my_actions 能列出改过的文件与备份编号，并按会话/路径/时间/工具筛选', async () => {
    const file = join(work, 'a.txt')
    writeFileSync(file, 'x')
    const reg = makeRegistry('sess-mem')
    await executeTool(reg, 'Write', { file_path: file, content: 'y' })
    await executeTool(reg, 'run_command', { command: 'echo fail-case' })
    const other = makeRegistry('sess-other')
    await executeTool(other, 'Write', { file_path: join(work, 'b.txt'), content: 'z' })

    // 模拟重启：直接 new 一个新工具实例 + 新 registry，query 读磁盘
    const fresh = new MyActionsTool()
    const res = await fresh.execute({}, { sessionId: 'sess-mem' } as ToolContext)
    expect(res.ok).toBe(true)
    const data = res.data as { count: number; actions: Array<{ tool: string; filePath?: string; backupId?: string; exitCode?: number; ok: boolean }> }
    expect(data.count).toBe(2)
    expect(data.actions.map((a) => a.tool)).toEqual(['Write', 'run_command'])
    const writeAction = data.actions[0]
    expect(writeAction.filePath).toBe(file)
    expect(writeAction.backupId).toBeTruthy()
    const cmdAction = data.actions[1]
    expect(cmdAction.ok).toBe(true)
    expect(cmdAction.exitCode).toBe(1)

    const byFile = await fresh.execute({ filePath: 'a.txt' }, { sessionId: 'sess-mem' } as ToolContext)
    expect((byFile.data as { count: number }).count).toBe(1)
    const byTool = await fresh.execute({ tool: 'run_command' }, { sessionId: 'sess-mem' } as ToolContext)
    expect((byTool.data as { count: number }).count).toBe(1)
    const today = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const dateStr = `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`
    const byTime = await fresh.execute({ since: dateStr, until: dateStr }, { sessionId: 'sess-mem' } as ToolContext)
    expect((byTime.data as { count: number }).count).toBe(2)
    const none = await fresh.execute({ since: '2000-01-01', until: '2000-01-02' }, { sessionId: 'sess-mem' } as ToolContext)
    expect((none.data as { count: number }).count).toBe(0)
  })

  it('file-history 读同一份动作记录（跨重启可读）且不重复记行', async () => {
    const file = join(work, 'hist.txt')
    writeFileSync(file, 'one')
    const reg = makeRegistry('sess-hist')
    await executeTool(reg, 'Write', { file_path: file, content: 'two' })
    // 动作记录只有一行（不是 recordFileEdit 与 executeTool 各记一行）
    const rows = readActivity({ sessionId: 'sess-hist' })
    expect(rows).toHaveLength(1)
    const hist = getFileHistory('sess-hist')
    expect(hist).toHaveLength(1)
    expect(hist[0]).toMatchObject({ sessionId: 'sess-hist', op: 'Write', filePath: file })
    expect(hist[0].sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('动作记录写失败时工具照常执行，结果写明“这次没记上”及原因', async () => {
    const file = join(work, 'warn.txt')
    writeFileSync(file, 'old')
    // 用同名文件堵住 activity 目录
    writeFileSync(join(root, 'activity'), 'blocker')
    const reg = makeRegistry('sess-warn')
    const res = await executeTool(reg, 'Write', { file_path: file, content: 'new' })
    expect(res.ok).toBe(true)
    const data = res.data as { activityWarning?: string }
    expect(data.activityWarning).toContain('这次没有记上')
  })
})
