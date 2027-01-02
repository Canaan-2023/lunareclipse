/**
 * 启动检查覆盖各作用域 NNG/root.json；记忆/NNG/root.json 写入改原子写
 * （临时文件 → rename，崩溃不留半截文件导致下次启动当损坏丢进 .corrupted/）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { StartupCheck } from '../electron/main/monitor/startup-check'
import { writeNngRoot, readNngRoot } from '../electron/main/models/index-files'
import { atomicWriteFile } from '../electron/main/utils/atomic-write'
import type { ErrorLogEntry } from '../electron/main/monitor/error-log'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lunar-startup-root-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function norm(p: string): string {
  return p.replace(/\\/g, '/')
}

describe('启动检查扫描所有作用域 root.json', () => {
  it('runFullCheck 把 AI1/AI2 各作用域的 root.json 都交给 indexSync.sync', async () => {
    const nngDir = join(root, 'NNG')
    const ai1 = join(nngDir, 'AI1', 'U1')
    const ai2 = join(nngDir, 'AI2', 'U1')
    mkdirSync(join(ai1, 'root'), { recursive: true })
    mkdirSync(join(ai2, 'root'), { recursive: true })
    const r1 = join(ai1, 'root.json')
    const r2 = join(ai2, 'root.json')
    writeFileSync(r1, JSON.stringify({ version: '1.0', updated_at: '', total_nodes: 0, nodes: [] }), 'utf-8')
    writeFileSync(r2, JSON.stringify({ version: '1.0', updated_at: '', total_nodes: 0, nodes: [] }), 'utf-8')
    const cacheDir = join(root, 'cache')
    const memDir = join(root, 'memory')
    mkdirSync(cacheDir, { recursive: true })
    mkdirSync(memDir, { recursive: true })

    const synced: string[] = []
    const tasks: ErrorLogEntry[] = []
    const errorLog = {
      add: (_msg: string, task: { type: string; path: string }) => {
        const entry = { id: tasks.length + 1, message: _msg, task } as unknown as ErrorLogEntry
        tasks.push(entry)
        return entry
      },
      remove: () => {}
    }
    const indexSync = {
      isIndexFile: (p: string) => norm(p).endsWith('/root.json'),
      sync: (p: string) => {
        synced.push(norm(p))
      }
    }
    const noopSync = { sync: () => {}, handleNngModified: () => {} }
    const sc = new StartupCheck(
      nngDir,
      cacheDir,
      memDir,
      join(nngDir, 'AI1', 'U1', 'root.json'),
      join(cacheDir, 'index.json'),
      errorLog as never,
      noopSync as never,
      noopSync as never,
      noopSync as never,
      indexSync as never
    )
    await sc.runFullCheck()
    expect(synced).toContain(norm(r1))
    expect(synced).toContain(norm(r2))
    // 同一路径只调度一次
    expect(synced.filter((p) => p === norm(r1))).toHaveLength(1)
  })
})

describe('root.json 与记忆/NNG 写回改原子写', () => {
  it('atomicWriteFile 覆盖写入并清理临时文件', () => {
    const target = join(root, 'atomic.json')
    writeFileSync(target, '{"old":1}', 'utf-8')
    atomicWriteFile(target, '{"new":2}', 'utf-8')
    expect(readFileSync(target, 'utf-8')).toBe('{"new":2}')
    expect(readdirSync(root).filter((f) => f.includes('.tmp'))).toHaveLength(0)
  })

  it('writeNngRoot 写入内容正确且不留临时文件', () => {
    const p = join(root, 'U1', 'root.json')
    writeNngRoot(p, {
      version: '1.0',
      updated_at: '',
      total_nodes: 0,
      nodes: [{ name: 'n1', path: '/n1', 描述: 'd', last_modified: '' }]
    })
    const data = readNngRoot(p)
    expect(data.total_nodes).toBe(1)
    expect(data.nodes[0].name).toBe('n1')
    expect(readdirSync(join(root, 'U1')).filter((f) => f.includes('.tmp'))).toHaveLength(0)
  })

  it('index-files / nng-sync / memory-sync 的覆盖写入不再用裸 writeFileSync', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url))
    const indexFiles = readFileSync(join(repoRoot, 'electron/main/models/index-files.ts'), 'utf-8')
    expect(indexFiles).not.toContain('writeFileSync(')
    expect(indexFiles).toContain('atomicWriteFile(')
    const nngSync = readFileSync(join(repoRoot, 'electron/main/monitor/nng-sync.ts'), 'utf-8')
    expect(nngSync).not.toMatch(/writeFileSync\(\s*path,\s*JSON\.stringify\(obj/)
    expect(nngSync).toContain('atomicWriteFile(')
    const memSync = readFileSync(join(repoRoot, 'electron/main/monitor/memory-sync.ts'), 'utf-8')
    expect(memSync).not.toMatch(/writeFileSync\(\s*path,\s*JSON\.stringify\(mem/)
    expect(memSync).toContain('atomicWriteFile(')
  })
})
