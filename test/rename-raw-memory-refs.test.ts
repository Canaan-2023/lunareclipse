/**
 * RAW 改名后记忆找不到原文
 * - rename_raw_memory 改名时同步更新引用旧路径的记忆（RAW来源 / 关联文件，兼容 string 与 string[]）
 * - memory-dispatcher 提示词不再自相矛盾（RAW来源 用重命名后的新路径），输出示例去掉多余的 }
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { RenameRawMemoryTool } from '../electron/main/tools/rename-raw-memory'
import type { DataPaths } from '../electron/main/models/paths'
import type { ToolContext } from '../electron/main/tools/base-tool'

let tmpDir: string
let paths: DataPaths
let ctx: ToolContext
let dayDir: string
let oldRaw: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rename-raw-refs-'))
  const memScope = join(tmpDir, 'memory')
  const rawDir = join(memScope, 'raw_memory')
  dayDir = join(rawDir, '2026', '08', '06')
  mkdirSync(dayDir, { recursive: true })
  mkdirSync(join(memScope, 'normal', '2026', '08', '06'), { recursive: true })
  mkdirSync(join(memScope, 'meta', '2026', '08', '06'), { recursive: true })
  mkdirSync(join(memScope, 'high', '2026', '08', '06'), { recursive: true })
  oldRaw = join(dayDir, '20.md').replace(/\\/g, '/')
  writeFileSync(join(dayDir, '20.md'), '# RAW 20', 'utf-8')
  paths = {
    rawMemory: rawDir,
    rawMemoryCounter: join(rawDir, '序号.json'),
    rawMemoryProgress: join(memScope, 'raw_memory进度.json'),
    memory: memScope,
    memoryNormal: join(memScope, 'normal'),
    memoryMeta: join(memScope, 'meta'),
    memoryHigh: join(memScope, 'high')
  } as unknown as DataPaths
  ctx = { paths, resolvePath: (p: string) => p } as unknown as ToolContext
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

describe('rename_raw_memory 同步更新记忆引用', () => {
  it('改名后引用旧路径的记忆（数组/字符串/反斜杠写法）全部改为新路径', async () => {
    const memNormal = join(paths.memoryNormal, '2026', '08', '06', '20_a.json')
    const memHigh = join(paths.memoryHigh, '2026', '08', '06', '20_b.json')
    const memUnrelated = join(paths.memoryMeta, '2026', '08', '06', '21_c.json')
    writeFileSync(
      memNormal,
      JSON.stringify({ 描述: 'a', RAW来源: [oldRaw], 关联文件: [oldRaw, 'C:/other.txt'] }),
      'utf-8'
    )
    writeFileSync(
      memHigh,
      JSON.stringify({ 描述: 'b', RAW来源: oldRaw.replace(/\//g, '\\') }),
      'utf-8'
    )
    const otherRaw = join(paths.rawMemory, '2026', '08', '06', '21.md').replace(/\\/g, '/')
    writeFileSync(memUnrelated, JSON.stringify({ 描述: 'c', RAW来源: [otherRaw] }), 'utf-8')

    const tool = new RenameRawMemoryTool()
    const res = await tool.execute({ 路径: oldRaw, 关键词: '主题' }, ctx)
    expect(res.ok).toBe(true)
    const data = res.data as { 新路径: string; 更新记忆数?: number }
    expect(data.新路径.replace(/\\/g, '/')).toContain('20_主题.md')

    const a = JSON.parse(readFileSync(memNormal, 'utf-8')) as {
      RAW来源: string[]
      关联文件: string[]
    }
    expect(a.RAW来源[0].replace(/\\/g, '/')).toBe(data.新路径.replace(/\\/g, '/'))
    expect(a.关联文件[0].replace(/\\/g, '/')).toBe(data.新路径.replace(/\\/g, '/'))
    expect(a.关联文件[1]).toBe('C:/other.txt')

    const b = JSON.parse(readFileSync(memHigh, 'utf-8')) as { RAW来源: string }
    expect(b.RAW来源.replace(/\\/g, '/')).toBe(data.新路径.replace(/\\/g, '/'))

    const c = JSON.parse(readFileSync(memUnrelated, 'utf-8')) as { RAW来源: string[] }
    expect(c.RAW来源[0].replace(/\\/g, '/')).toBe(otherRaw)
    expect(data.更新记忆数).toBe(2)
  })

  it('再改名（20_主题.md → 20_新主题.md）仍能同步更新已指向 20_主题.md 的记忆', async () => {
    const mem = join(paths.memoryNormal, '2026', '08', '06', '20_a.json')
    const tool = new RenameRawMemoryTool()
    const first = await tool.execute({ 路径: oldRaw, 关键词: '主题' }, ctx)
    const newPath = (first.data as { 新路径: string }).新路径
    writeFileSync(mem, JSON.stringify({ 描述: 'a', RAW来源: [newPath.replace(/\\/g, '/')] }), 'utf-8')
    const second = await tool.execute({ 路径: newPath, 关键词: '新主题' }, ctx)
    expect(second.ok).toBe(true)
    const finalPath = (second.data as { 新路径: string }).新路径
    const a = JSON.parse(readFileSync(mem, 'utf-8')) as { RAW来源: string[] }
    expect(a.RAW来源[0].replace(/\\/g, '/')).toBe(finalPath.replace(/\\/g, '/'))
  })
})

describe('memory-dispatcher 提示词自洽', () => {
  it('RAW来源 统一要求重命名后的新路径，输出示例无多余 }', () => {
    const src = readFileSync(
      join(
        fileURLToPath(new URL('..', import.meta.url)),
        'electron/main/workflow/templates/memory-dispatcher.ts'
      ),
      'utf-8'
    )
    expect(src).not.toContain('RAW来源：该 RAW 文件的绝对路径（input 的 raw_path）')
    expect(src).toContain('重命名后的新路径')
    expect(src).not.toContain('序号_关键词}.md')
    expect(src).toContain('序号_关键词.md')
  })
})
