/**
 * create_nng 同文件夹同名节点默认不再报错，而是把新内容（关联记忆/上下级）追加到已有节点；
 * 默认 update_existing=true，显式 false 才按旧行为报错。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CreateNngTool } from '../electron/main/tools/create-nng'
import type { DataPaths } from '../electron/main/models/paths'
import type { ToolContext } from '../electron/main/tools/base-tool'

let root: string
let paths: DataPaths
let ctx: ToolContext
let memDir: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lunar-create-nng-append-'))
  const nngDir = join(root, 'NNG', 'AI1', 'U1')
  const scope = join(root, 'memory', 'U1', 'AI1')
  memDir = join(scope, 'normal', '2026', '08', '09')
  mkdirSync(join(nngDir, 'root'), { recursive: true })
  mkdirSync(memDir, { recursive: true })
  paths = {
    nngRoot: nngDir,
    nngRootJson: join(nngDir, 'root.json'),
    nngLevel1Dir: join(nngDir, 'root'),
    memory: scope,
    memoryNormal: join(scope, 'normal'),
    memoryMeta: join(scope, 'meta'),
    memoryHigh: join(scope, 'high')
  } as unknown as DataPaths
  ctx = { paths } as unknown as ToolContext
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeMem(name: string): string {
  const p = join(memDir, name).replace(/\\/g, '/')
  writeFileSync(p, JSON.stringify({ 描述: name, 关联NNG: [] }), 'utf-8')
  return p
}

describe('create_nng 同名节点追加关联', () => {
  it('同文件夹同名节点再次创建：不报错，把新关联记忆追加进已有节点', async () => {
    const m1 = makeMem('1_a.json')
    const m2 = makeMem('2_b.json')
    const tool = new CreateNngTool()
    const first = await tool.execute(
      {
        type: 'standard',
        name: '工程开发',
        目标文件夹: paths.nngLevel1Dir.replace(/\\/g, '/'),
        描述: '工程开发节点',
        关联记忆: [{ 记忆路径: m1, 描述: '记忆1' }]
      },
      ctx
    )
    expect(first.ok).toBe(true)
    const nngPath = (first.data as { path: string }).path

    const second = await tool.execute(
      {
        type: 'standard',
        name: '工程开发',
        目标文件夹: paths.nngLevel1Dir.replace(/\\/g, '/'),
        描述: '工程开发节点',
        关联记忆: [
          { 记忆路径: m1, 描述: '记忆1-更新描述' },
          { 记忆路径: m2, 描述: '记忆2' }
        ]
      },
      ctx
    )
    expect(second.ok).toBe(true)
    expect((second.data as { path: string }).path).toBe(nngPath)
    expect((second.data as { updated?: boolean } | undefined)?.updated).toBe(true)
    const nng = JSON.parse(readFileSync(nngPath, 'utf-8')) as {
      关联记忆: Array<{ 记忆路径: string; 描述: string }>
    }
    expect(nng.关联记忆).toHaveLength(2)
    const byPath = new Map(nng.关联记忆.map((r) => [r.记忆路径.replace(/\\/g, '/'), r.描述]))
    expect(byPath.get(m1)).toBe('记忆1-更新描述')
    expect(byPath.get(m2)).toBe('记忆2')
    // 记忆反向关联同步到同一节点
    const m2Data = JSON.parse(readFileSync(m2, 'utf-8')) as { 关联NNG: string[] }
    expect(m2Data.关联NNG).toContain(nngPath)
  })

  it('meta 类型同前缀同名节点也走追加（默认 update_existing=true）', async () => {
    const m1 = makeMem('1_a.json')
    const tool = new CreateNngTool()
    const base = {
      type: 'meta' as const,
      name: '反思',
      目标文件夹: paths.nngLevel1Dir.replace(/\\/g, '/'),
      描述: '元认知节点'
    }
    const first = await tool.execute({ ...base, 关联记忆: [{ 记忆路径: m1, 描述: 'a' }] }, ctx)
    expect(first.ok).toBe(true)
    const second = await tool.execute({ ...base, 关联记忆: [{ 记忆路径: m1, 描述: 'b' }] }, ctx)
    expect(second.ok).toBe(true)
    expect((second.data as { path: string }).path).toBe((first.data as { path: string }).path)
    expect((second.data as { path: string }).path).toContain('meta_反思_nng.json')
  })

  it('显式 update_existing=false 时仍返回同名冲突报错', async () => {
    const m1 = makeMem('1_a.json')
    const tool = new CreateNngTool()
    const base = {
      type: 'standard' as const,
      name: '工程开发',
      目标文件夹: paths.nngLevel1Dir.replace(/\\/g, '/'),
      描述: '工程开发节点',
      关联记忆: [{ 记忆路径: m1, 描述: '记忆1' }]
    }
    const first = await tool.execute(base, ctx)
    expect(first.ok).toBe(true)
    const second = await tool.execute({ ...base, update_existing: false }, ctx)
    expect(second.ok).toBe(false)
    expect(second.error).toContain('同名节点')
  })
})
