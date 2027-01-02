/**
 * 缓存投影回归：cache 不再是第二套持久化图，而是读取时从 NNG 现算的只读视图。
 *
 * 为什么锁定：这是「NNG 唯一真源」的核心契约——磁盘上只有 NNG 与记忆，`index.json` /
 * `*_cache.json` 这些旧路径仍必须可读（AI 的检索线、提示词、cacheLocations 指针都靠它），
 * 一旦投影算错，AI 要么读不到记忆要么读到错的关系；容量截断也必须继续生效，
 * 否则大记忆会把上下文打爆。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { buildDataPaths, resolveScopePaths, type DataPaths } from '../electron/main/models/paths'
import { CacheGraphTool } from '../electron/main/tools/cache-graph'
import { ReadTool } from '../electron/main/tools/read'
import { ReadMdTool } from '../electron/main/tools/read-md'
import { readCacheProjection } from '../electron/main/services/cache-projection'
import { CACHE_TRUNCATE_NOTE } from '../electron/main/models/cache'
import type { ToolContext } from '../electron/main/tools/base-tool'

let root: string
let paths: DataPaths
let ctx: ToolContext

function normPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8')
}

/** 一级 NNG 节点（可选上级/下级/关联记忆），并把条目登记进 root.json */
function makeNng(
  name: string,
  opts: { 描述?: string; 关联记忆?: Array<{ 记忆路径: string }>; 下级NNG?: string[]; 上级NNG?: string[] } = {}
): string {
  const nngPath = normPath(join(paths.nngLevel1Dir, `${name}_nng.json`))
  writeJson(nngPath, {
    自身路径: nngPath,
    描述: opts.描述 ?? '',
    关联记忆: opts.关联记忆 ?? [],
    上级NNG: opts.上级NNG ?? [],
    下级NNG: opts.下级NNG ?? [],
    归档记录: []
  })
  return nngPath
}

function makeMemory(name: string, 用户原话: string, 关联NNG: string[] = []): string {
  const memPath = normPath(join(root, 'memory', 'U1', 'AI1', 'normal', `${name}.json`))
  writeJson(memPath, {
    自身路径: memPath,
    备注: '',
    内容: { 用户原话, AI回复: '收到' },
    关联文件: [],
    关联NNG
  })
  return memPath
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cache-projection-'))
  paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
  mkdirSync(paths.nngLevel1Dir, { recursive: true })
  ctx = { paths } as unknown as ToolContext
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('readCacheProjection：虚拟缓存路径 → NNG 真源现算', () => {
  it('一级节点：描述、关联记忆快照、上级 index 与下级同名文件夹都被算出来', () => {
    const memPath = makeMemory('1记忆', '用户说过的话')
    const childNng = normPath(join(paths.nngLevel1Dir, '1认证', '2子_nng.json'))
    writeJson(childNng, { 自身路径: childNng, 描述: '子节点', 关联记忆: [], 上级NNG: [], 下级NNG: [], 归档记录: [] })
    const nngPath = makeNng('1认证', { 描述: '认证节点', 关联记忆: [{ 记忆路径: memPath }] })
    writeJson(paths.nngRootJson, {
      version: '1.0',
      updated_at: '',
      total_nodes: 1,
      nodes: [{ name: '1认证', path: nngPath, 描述: '认证节点', last_modified: '' }]
    })

    const virtualPath = `${normPath(paths.cacheLevel1Dir)}/1认证_cache.json`
    expect(existsSync(virtualPath)).toBe(false) // 虚拟路径：磁盘上并不存在

    const res = readCacheProjection(virtualPath)
    expect(res).not.toBeNull()
    expect(res!.sourcePath).toBe(nngPath)
    const cache = res!.data as { 描述: string; 关联记忆: Array<{ 用户原话: string }>; 上级缓存: string[]; 下级缓存: string[] }
    expect(cache.描述).toBe('认证节点')
    expect(cache.关联记忆).toHaveLength(1)
    expect(cache.关联记忆[0].用户原话).toBe('用户说过的话')
    // 一级节点的上级是虚拟 index.json，下级来自同名文件夹里的 _nng.json
    expect(cache.上级缓存).toContain(`${normPath(paths.cacheIndex)}/index.json`)
    expect(cache.下级缓存).toContain(`${normPath(paths.cacheLevel1Dir)}/1认证/2子_cache.json`)
  })

  it('index.json：从 root.json 现算 cache_list，条目路径是虚拟 _cache.json', () => {
    const nngPath = makeNng('1认证', { 描述: '认证节点' })
    writeJson(paths.nngRootJson, {
      version: '1.0',
      updated_at: '',
      total_nodes: 1,
      nodes: [{ name: '1认证', path: nngPath, 描述: '认证节点', last_modified: 'x' }]
    })

    const res = readCacheProjection(normPath(paths.cacheIndexJson))
    expect(res).not.toBeNull()
    expect(res!.sourcePath).toBe(normPath(paths.nngRootJson))
    const data = res!.data as { cache_list: Array<{ name: string; path: string }> }
    expect(data.cache_list).toHaveLength(1)
    expect(data.cache_list[0]).toMatchObject({
      name: '1认证',
      path: `${normPath(paths.cacheLevel1Dir)}/1认证_cache.json`
    })
  })

  it('容量上限：超大记忆在投影里被截断，并标注去记忆原文查看', () => {
    const long = '很长的原话'.repeat(5000) // 25000 字符
    const memPath = makeMemory('2长记忆', long)
    makeNng('1长', { 描述: '大节点', 关联记忆: [{ 记忆路径: memPath }] })

    const res = readCacheProjection(`${normPath(paths.cacheLevel1Dir)}/1长_cache.json`)
    expect(res).not.toBeNull()
    const cache = res!.data as { 关联记忆: Array<{ 用户原话: string }> }
    const 用户原话 = cache.关联记忆[0].用户原话
    expect(用户原话.length).toBeLessThan(long.length)
    expect(用户原话.endsWith(CACHE_TRUNCATE_NOTE)).toBe(true)
  })

  it('非缓存路径 / 找不到 NNG → null（不报假数据）', () => {
    expect(readCacheProjection(normPath(join(root, 'nothing.json')))).toBeNull()
    expect(readCacheProjection(`${normPath(paths.cacheLevel1Dir)}/不存在_cache.json`)).toBeNull()
  })
})

describe('Read / read_md：旧缓存路径照旧可读，读的是投影', () => {
  it('Read 读虚拟 _cache.json：返回投影内容并标注真源', async () => {
    makeNng('1认证', { 描述: '认证节点' })
    const virtualPath = `${normPath(paths.cacheLevel1Dir)}/1认证_cache.json`
    const res = await new ReadTool().execute({ file_path: virtualPath }, ctx)
    expect(res.ok).toBe(true)
    const data = (res as { ok: true; data: { type: string; sourcePath: string; content: string } }).data
    expect(data.type).toBe('cache_projection')
    expect(data.sourcePath).toBe(normPath(join(paths.nngLevel1Dir, '1认证_nng.json')))
    expect(data.content).toContain('认证节点')
  })

  it('Read 读不存在的普通路径：仍然报文件不存在（投影不掩盖真错）', async () => {
    const res = await new ReadTool().execute({ file_path: normPath(join(root, 'no-such.md')) }, ctx)
    expect(res.ok).toBe(false)
    expect((res as { ok: false; error: string }).error).toContain('文件不存在')
  })

  it('read_md 读虚拟 _cache.json：转成 md 视图', async () => {
    makeNng('1认证', { 描述: '认证节点' })
    const res = await new ReadMdTool().execute(
      { file_path: `${normPath(paths.cacheLevel1Dir)}/1认证_cache.json` },
      ctx
    )
    expect(res.ok).toBe(true)
    const data = (res as { ok: true; data: { view: string; content: string; sourcePath?: string } }).data
    expect(data.view).toBe('md')
    expect(data.sourcePath).toBeDefined()
    expect(data.content).toContain('认证节点')
  })
})

describe('cache_graph：结构树来自 NNG，磁盘上没有缓存文件', () => {
  it('默认起点 index.json → 一级节点为 *_cache.json 命名的投影节点', async () => {
    const childNng = normPath(join(paths.nngLevel1Dir, '1认证', '2子_nng.json'))
    writeJson(childNng, { 自身路径: childNng, 描述: '子节点', 关联记忆: [], 上级NNG: [], 下级NNG: [], 归档记录: [] })
    makeNng('1认证', { 描述: '认证节点' })

    const res = await new CacheGraphTool().execute({}, ctx)
    expect(res.ok).toBe(true)
    const tree = (res as { ok: true; data: { tree: { name: string; children: Array<{ name: string; path: string; children: Array<{ name: string }> }> } } }).data.tree
    expect(tree.name).toBe('index.json')
    expect(tree.children.map((c) => c.name)).toEqual(['1认证_cache.json'])
    expect(tree.children[0].children.map((c) => c.name)).toEqual(['2子_cache.json'])
    // 输出的是虚拟缓存路径（读取时由投影命中）
    expect(existsSync(tree.children[0].path)).toBe(false)
  })

  it('起点是虚拟 _cache.json 文件 → 以该节点为根下钻', async () => {
    const childNng = normPath(join(paths.nngLevel1Dir, '1认证', '2子_nng.json'))
    writeJson(childNng, { 自身路径: childNng, 描述: '子节点', 关联记忆: [], 上级NNG: [], 下级NNG: [], 归档记录: [] })
    makeNng('1认证', { 描述: '认证节点' })

    const res = await new CacheGraphTool().execute(
      { start_path: `${normPath(paths.cacheLevel1Dir)}/1认证_cache.json` },
      ctx
    )
    expect(res.ok).toBe(true)
    const tree = (res as { ok: true; data: { tree: { name: string; children: Array<{ name: string }> } } }).data.tree
    expect(tree.name).toBe('1认证_cache.json')
    expect(tree.children.map((c) => c.name)).toEqual(['2子_cache.json'])
  })
})
