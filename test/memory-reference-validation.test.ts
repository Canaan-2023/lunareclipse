/**
 * 引用可以指向不存在的东西 → 写入前校验（数据校验，不是权限限制）
 * - create_memory 的 RAW来源 不存在 → 报错写明路径；若同一天同序号已改名（findRawMemoryFileBySeq）则自动使用新路径
 * - create_nng 的 关联记忆 不存在 → 报错写明路径
 * - create_nng 的目标文件夹（父节点文件夹）不存在 → 报错，不再建到隐藏位置
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CreateMemoryTool } from '../electron/main/tools/create-memory'
import { CreateNngTool } from '../electron/main/tools/create-nng'
import type { DataPaths } from '../electron/main/models/paths'
import type { ToolContext } from '../electron/main/tools/base-tool'

let root: string
let paths: DataPaths
let ctx: ToolContext

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lunar-mem-validate-'))
  const memScope = join(root, 'memory', 'U1', 'AI1')
  const rawDir = join(memScope, 'raw_memory')
  const nngDir = join(root, 'NNG', 'AI1', 'U1')
  mkdirSync(join(memScope, 'normal'), { recursive: true })
  mkdirSync(join(memScope, 'meta'), { recursive: true })
  mkdirSync(join(memScope, 'high'), { recursive: true })
  mkdirSync(rawDir, { recursive: true })
  mkdirSync(join(nngDir, 'root'), { recursive: true })
  paths = {
    root,
    memory: memScope,
    memoryNormal: join(memScope, 'normal'),
    memoryMeta: join(memScope, 'meta'),
    memoryHigh: join(memScope, 'high'),
    memoryCounter: join(memScope, 'counter.json'),
    rawMemory: rawDir,
    rawMemoryCounter: join(rawDir, '序号.json'),
    nng: join(root, 'NNG'),
    nngRoot: nngDir,
    nngRootJson: join(nngDir, 'root.json'),
    nngLevel1Dir: join(nngDir, 'root'),
    usersJson: join(root, 'users.json'),
    aiRegistryJson: join(root, 'ai-registry.json')
  } as unknown as DataPaths
  ctx = {
    paths,
    user: { UID: 1, 用户名: 'Player' }
  } as unknown as ToolContext
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function norm(p: string): string {
  return p.replace(/\\/g, '/')
}

describe('create_memory RAW来源校验', () => {
  it('RAW来源 指向不存在的文件 → 报错并写明路径', async () => {
    const missing = norm(join(paths.rawMemory, '2026/08/09/99_不存在.md'))
    const res = await new CreateMemoryTool().execute(
      {
        type: 'normal',
        用户原话: 'hi',
        AI回复: 'hello',
        RAW来源: [missing],
        描述: 'missing_raw',
        备注: 'test'
      },
      ctx
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain(missing)
    expect(res.error).toContain('不存在')
  })

  it('旧路径不存在但同一天同序号已改名 → 自动使用改名后的新路径写入记忆', async () => {
    const dayDir = join(paths.rawMemory, '2026', '08', '09')
    mkdirSync(dayDir, { recursive: true })
    const renamed = join(dayDir, '3_主题.md')
    writeFileSync(renamed, 'raw content', 'utf-8')
    const oldPath = norm(join(dayDir, '3.md'))
    const res = await new CreateMemoryTool().execute(
      {
        type: 'normal',
        用户原话: 'hi',
        AI回复: 'hello',
        RAW来源: [oldPath],
        描述: 'renamed_raw',
        备注: 'test'
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const memPath = (res.data as { path: string }).path
    const mem = JSON.parse(readFileSync(memPath, 'utf-8')) as { RAW来源: string[] }
    expect(norm(mem.RAW来源[0])).toBe(norm(renamed))
  })
})

describe('create_nng 引用与父节点文件夹校验', () => {
  function makeMemoryFile(name = '1_mem.json'): string {
    const dir = join(paths.memoryNormal, '2026', '08', '09')
    mkdirSync(dir, { recursive: true })
    const p = join(dir, name)
    writeFileSync(p, JSON.stringify({ 描述: 'm', 关联NNG: [] }), 'utf-8')
    return norm(p)
  }

  it('关联记忆 指向不存在的记忆 → 报错并写明路径', async () => {
    const missing = norm(join(paths.memoryNormal, '2026/08/09/404_none.json'))
    const res = await new CreateNngTool().execute(
      {
        type: 'standard',
        name: 'valid_node',
        目标文件夹: norm(paths.nngLevel1Dir),
        描述: '节点描述',
        关联记忆: [{ 记忆路径: missing, 描述: '不存在的记忆' }]
      },
      ctx
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain(missing)
    expect(res.error).toContain('不存在')
  })

  it('目标文件夹（父节点文件夹）不存在 → 报错，不在隐藏位置创建节点', async () => {
    const mem = makeMemoryFile()
    const missingFolder = norm(join(paths.nngLevel1Dir, 'ghost_parent'))
    const res = await new CreateNngTool().execute(
      {
        type: 'standard',
        name: 'orphan_node',
        目标文件夹: missingFolder,
        描述: '节点描述',
        关联记忆: [{ 记忆路径: mem, 描述: '记忆' }]
      },
      ctx
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain('目标文件夹')
    expect(res.error).toContain('不存在')
    expect(existsSync(missingFolder)).toBe(false)
  })

  it('引用与目标文件夹都存在 → 正常创建', async () => {
    const mem = makeMemoryFile()
    const res = await new CreateNngTool().execute(
      {
        type: 'standard',
        name: 'valid_node',
        目标文件夹: norm(paths.nngLevel1Dir),
        描述: '节点描述',
        关联记忆: [{ 记忆路径: mem, 描述: '记忆' }]
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const p = (res.data as { path: string }).path
    expect(existsSync(p)).toBe(true)
  })
})
