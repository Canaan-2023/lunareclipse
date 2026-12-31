/**
 * NNG → cache 按需投影：cache 只是读取时的精简视图，不再是第二套持久化图数据。
 *
 * 为什么存在：旧实现把同构 NNG 再写一份到 cache/，需要同步、索引、孤儿清理和多实例复制，
 * 既重复又会漂移。这里只保留原检索契约（虚拟 index.json / *_cache.json 路径、精简记忆快照、
 * 容量截断），每次读取直接从唯一真源 NNG 与记忆文件计算，不写任何缓存文件。
 */
import { existsSync, readFileSync, readdirSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { NNG } from '../models/nng'
import {
  buildCacheMemoryEntry,
  readMemory,
  shouldTruncate,
  truncateContent,
  type Cache
} from '../models/cache'
import { readNngRoot, type CacheIndexJson } from '../models/index-files'
import { normalizePath } from '../models/paths'
import { cacheToNngPath, nngToCachePath, scopeNngRootFor } from '../monitor/cache-sync-paths'

export interface CacheProjectionResult {
  /** 兼容旧调用方的虚拟缓存路径（不要求在磁盘存在） */
  cachePath: string
  /** 实际读取的真源：NNG 节点或 root.json */
  sourcePath: string
  data: Cache | CacheIndexJson
  raw: string
}

/** NNG 节点 → 虚拟 cache 节点路径；路径换算复用原互逆契约，不自行发明另一套布局。 */
export function nngPathToCacheProjection(nngPath: string): string | null {
  const p = normalizePath(nngPath)
  if (!p.endsWith('_nng.json')) return null
  return nngToCachePath(p, p, p)
}

/** 虚拟 cache 节点 → NNG 真源路径。 */
export function cachePathToNngSource(cachePath: string): string | null {
  const p = normalizePath(cachePath)
  if (!p.endsWith('_cache.json')) return null
  return cacheToNngPath(p, p, p)
}

/** cache/.../index.json → NNG/.../root.json（含旧全局根兼容）。 */
export function cacheIndexToNngRoot(indexPath: string): string | null {
  const p = normalizePath(indexPath)
  const scoped = /^(.+\/cache\/AI\d+\/U\d+)\/index\.json$/.exec(p)
  if (scoped) return `${scoped[1].replace(/\/cache(\/AI\d+\/U\d+)$/, '/NNG$1')}/root.json`
  const global = /^(.+)\/cache\/index\.json$/.exec(p)
  if (global) return `${global[1]}/NNG/root.json`
  return null
}

/** NNG/.../root.json → cache/.../index.json。 */
export function nngRootToCacheIndex(rootPath: string): string | null {
  const p = normalizePath(rootPath)
  const scoped = /^(.+\/NNG\/AI\d+\/U\d+)\/root\.json$/.exec(p)
  if (scoped) return `${scoped[1].replace(/\/NNG(\/AI\d+\/U\d+)$/, '/cache$1')}/index.json`
  const global = /^(.+)\/NNG\/root\.json$/.exec(p)
  if (global) return `${global[1]}/cache/index.json`
  return null
}

/** 是否旧缓存检索入口支持的虚拟路径；cache_injection 不属于此体系。 */
export function isCacheProjectionPath(path: string): boolean {
  const p = normalizePath(path)
  if (cacheIndexToNngRoot(p)) return true
  if (!p.endsWith('_cache.json')) return false
  return /\/cache\/AI\d+\/U\d+\/index\//.test(p) || /\/cache\/index\//.test(p)
}

/** cache 文件夹（作用域根或含 index/）→ NNG 对应文件夹，供 cache_graph 从任意层级下钻。 */
export function cacheFolderToNngFolder(folderPath: string): string | null {
  const p = normalizePath(folderPath).replace(/\/$/, '')
  const scoped = /^(.+\/cache\/AI\d+\/U\d+\/index)(\/.*)?$/.exec(p)
  if (scoped) return `${scoped[1].replace(/\/cache(\/AI\d+\/U\d+)\/index$/, '/NNG$1/root')}${scoped[2] ?? ''}`
  // 作用域根（cache/AI{aiId}/U{uid}）本身就是一级目录的父级，等价于 NNG 的 root/
  const scopeOnly = /^(.+\/cache\/AI\d+\/U\d+)$/.exec(p)
  if (scopeOnly) return `${scopeOnly[1].replace(/\/cache(\/AI\d+\/U\d+)$/, '/NNG$1')}/root`
  const global = /^(.+\/cache\/index)(\/.*)?$/.exec(p)
  if (global) return `${global[1]}/NNG/root${global[2] ?? ''}`
  return null
}

function mapNngReference(ref: string): string | null {
  if (ref.endsWith('/root.json')) return nngRootToCacheIndex(ref)
  return nngPathToCacheProjection(ref)
}

function addMappedRefs(target: Set<string>, refs: unknown): void {
  if (!Array.isArray(refs)) return
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref.length === 0) continue
    const mapped = mapNngReference(normalizePath(ref))
    if (mapped) target.add(mapped)
  }
}

function applyCharLimit(cache: Cache): void {
  if (!shouldTruncate(cache)) return
  for (const entry of cache.关联记忆) {
    if (typeof entry.用户原话 === 'string') entry.用户原话 = truncateContent(entry.用户原话)
    else if (Array.isArray(entry.用户原话)) entry.用户原话 = entry.用户原话.map((s) => truncateContent(String(s)))
    if (typeof entry.AI回复 === 'string') entry.AI回复 = truncateContent(entry.AI回复)
    if (typeof entry.精炼内容 === 'string') entry.精炼内容 = truncateContent(entry.精炼内容)
  }
}

/**
 * 从单个 NNG 节点构造 cache 精简视图。上下级关系以 NNG 字段为主，并补同名文件夹中的
 * 实际父子关系，保证监控尚未校准时读取也能得到正确结构。全程只读。
 */
export function projectCacheFromNng(nngPath: string): Cache | null {
  const p = normalizePath(nngPath)
  if (!p.endsWith('_nng.json') || !existsSync(p)) return null
  let nng: NNG
  try {
    nng = JSON.parse(readFileSync(p, 'utf-8')) as NNG
  } catch {
    return null
  }
  const cachePath = nngPathToCacheProjection(p)
  if (!cachePath) return null
  const cache: Cache = {
    自身路径: cachePath,
    描述: typeof nng.描述 === 'string' ? nng.描述 : '',
    关联记忆: [],
    上级缓存: [],
    下级缓存: [],
    归档记录: Array.isArray(nng.归档记录) ? nng.归档记录 : []
  }
  for (const ref of Array.isArray(nng.关联记忆) ? nng.关联记忆 : []) {
    if (!ref || typeof ref.记忆路径 !== 'string' || ref.记忆路径.trim() === '') continue
    const mem = readMemory(normalizePath(ref.记忆路径))
    if (mem) cache.关联记忆.push(buildCacheMemoryEntry(mem))
  }

  const upper = new Set<string>()
  const lower = new Set<string>()
  addMappedRefs(upper, nng.上级NNG)
  addMappedRefs(lower, nng.下级NNG)

  const scopeNng = scopeNngRootFor(p, p)
  const level1 = `${scopeNng}/root`
  const dir = dirname(p).replace(/\\/g, '/')
  if (dir === level1) {
    const rootIndex = nngRootToCacheIndex(`${scopeNng}/root.json`)
    if (rootIndex && existsSync(`${scopeNng}/root.json`)) upper.add(rootIndex)
  } else if (dir.startsWith(`${level1}/`)) {
    const parentNng = `${dirname(dir)}/${basename(dir)}_nng.json`
    const parentCache = nngPathToCacheProjection(parentNng)
    if (parentCache && existsSync(parentNng)) upper.add(parentCache)
  }

  const siblingFolder = join(dir, basename(p).replace(/_nng\.json$/, ''))
  if (existsSync(siblingFolder)) {
    try {
      for (const entry of readdirSync(siblingFolder)) {
        if (!entry.endsWith('_nng.json')) continue
        const childCache = nngPathToCacheProjection(join(siblingFolder, entry))
        if (childCache) lower.add(childCache)
      }
    } catch {
      // 目录不可读时保留 NNG 字段中已有的下级关系，不让整个节点读取失败
    }
  }
  cache.上级缓存 = [...upper]
  cache.下级缓存 = [...lower]
  applyCharLimit(cache)
  return cache
}

/** 从 NNG root.json 生成原 cache/index.json 的兼容视图，不落盘。 */
export function projectCacheIndex(indexJsonPath: string): CacheIndexJson | null {
  const rootPath = cacheIndexToNngRoot(indexJsonPath)
  if (!rootPath || !existsSync(rootPath)) return null
  const root = readNngRoot(rootPath)
  const list = root.nodes.flatMap((node) => {
    const sourcePath = normalizePath(node.path)
    if (!sourcePath.endsWith('_nng.json') || !existsSync(sourcePath)) return []
    const path = nngPathToCacheProjection(sourcePath)
    return path ? [{ name: node.name, path, 描述: node.描述 ?? '', last_modified: node.last_modified }] : []
  })
  return {
    version: root.version,
    updated_at: root.updated_at,
    total_entries: list.length,
    cache_list: list
  }
}

/**
 * 读取虚拟 cache JSON。无论旧缓存文件是否残留，都只从 NNG 计算，避免旧副本被误当真源。
 * 非缓存路径或找不到对应 NNG 时返回 null。
 */
export function readCacheProjection(path: string): CacheProjectionResult | null {
  const p = normalizePath(path)
  const rootPath = cacheIndexToNngRoot(p)
  if (rootPath) {
    const data = projectCacheIndex(p)
    return data ? { cachePath: p, sourcePath: rootPath, data, raw: JSON.stringify(data, null, 2) } : null
  }
  const sourcePath = cachePathToNngSource(p)
  if (!sourcePath) return null
  const data = projectCacheFromNng(sourcePath)
  return data ? { cachePath: p, sourcePath, data, raw: JSON.stringify(data, null, 2) } : null
}
