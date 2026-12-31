/**
 * 缓存镜像退役回归：cache/ 不再产生任何持久化文件。
 *
 * 为什么锁定：NNG 与 cache 曾各存一份同构图，靠同步器保持一致，天然会漂移；
 * 退役后「唯一真源」是硬约束——NNG 的任何事件都不许再写出 `_cache.json` / `index.json`，
 * 旧版本残留必须被清掉（含空目录回收），而 cache_injection/ 投放区不许被误删。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { buildDataPaths, resolveScopePaths, type DataPaths } from '../electron/main/models/paths'
import { CacheSync } from '../electron/main/monitor/cache-sync'
import { IndexSync } from '../electron/main/monitor/index-sync'
import { OrphanCheck } from '../electron/main/monitor/orphan-check'
import { ErrorLog } from '../electron/main/monitor/error-log'

let root: string
let paths: DataPaths
let sync: CacheSync
let indexSync: IndexSync

function normPath(p: string): string {
  return p.replace(/\\/g, '/')
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8')
}

/** 目录下是否还有任何 cache 产物（文件或子目录） */
function hasAnyCacheArtifact(dir: string): boolean {
  if (!existsSync(dir)) return false
  return readdirSync(dir, { withFileTypes: true }).length > 0
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cache-retire-'))
  paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
  mkdirSync(paths.nngLevel1Dir, { recursive: true })
  const marker = new Set<string>()
  const orphan = new OrphanCheck(join(root, 'corrupted'), marker)
  const errorLog = new ErrorLog(join(root, 'error-log.json'))
  sync = new CacheSync(paths.nngRoot, paths.cacheIndex, paths.cacheIndexJson, orphan, errorLog, marker)
  indexSync = new IndexSync(paths.nngRootJson, paths.cacheIndexJson, orphan, errorLog)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('NNG 事件不再产生缓存文件', () => {
  it('新建/修改 NNG → cache 目录里没有任何产物', () => {
    const nngPath = normPath(join(paths.nngLevel1Dir, '1事件_nng.json'))
    writeJson(nngPath, { 自身路径: nngPath, 描述: '事件描述', 关联记忆: [], 上级NNG: [], 下级NNG: [], 归档记录: [] })

    sync.handleNngCreated(nngPath)
    sync.handleNngModified(nngPath)

    expect(hasAnyCacheArtifact(paths.cacheIndex)).toBe(false)
    // NNG 真源当然还在
    expect(existsSync(nngPath)).toBe(true)
  })

  it('旧 _cache.json 残留 + NNG 修改 → 残留被删，不重建', () => {
    const nngPath = normPath(join(paths.nngLevel1Dir, '1事件_nng.json'))
    writeJson(nngPath, { 自身路径: nngPath, 描述: '事件描述', 关联记忆: [], 上级NNG: [], 下级NNG: [], 归档记录: [] })
    const legacyPath = `${normPath(paths.cacheLevel1Dir)}/1事件_cache.json`
    writeJson(legacyPath, { 自身路径: legacyPath, 描述: '旧镜像' })

    sync.handleNngModified(nngPath)

    expect(existsSync(legacyPath)).toBe(false)
  })
})

describe('旧缓存产物清理', () => {
  it('sync 收到旧 _cache.json → 删除文件并回收空目录（含同名文件夹）', () => {
    const dir = `${normPath(paths.cacheLevel1Dir)}/1父`
    mkdirSync(`${dir}/2子`, { recursive: true })
    const legacyPath = `${dir}/2子_cache.json`
    writeJson(legacyPath, { 描述: '旧镜像' })

    sync.sync(legacyPath)

    expect(existsSync(legacyPath)).toBe(false)
    // 空掉的 2子/ 与 1父/ 一路回收，只剩（或被清空）作用域目录
    expect(existsSync(`${dir}/2子`)).toBe(false)
    expect(existsSync(dir)).toBe(false)
  })

  it('sync 收到旧 index.json → 删除该文件', () => {
    writeJson(normPath(paths.cacheIndexJson), { version: '1.0', cache_list: [] })

    sync.sync(normPath(paths.cacheIndexJson))

    expect(existsSync(normPath(paths.cacheIndexJson))).toBe(false)
  })

  it('IndexSync 遇到 cache/index.json → 退役删除，而不是校准条目再写回', () => {
    writeJson(normPath(paths.cacheIndexJson), {
      version: '1.0',
      cache_list: [{ name: '1孤儿', path: `${normPath(paths.cacheLevel1Dir)}/1孤儿_cache.json` }]
    })

    indexSync.sync(normPath(paths.cacheIndexJson))

    expect(existsSync(normPath(paths.cacheIndexJson))).toBe(false)
  })

  it('NNG root.json 仍然由 IndexSync 正常校准（退役只针对 cache）', () => {
    writeJson(normPath(paths.nngRootJson), {
      version: '1.0',
      updated_at: '',
      total_nodes: 1,
      nodes: [{ name: '1已删', path: normPath(join(paths.nngLevel1Dir, '1已删_nng.json')), 描述: '', last_modified: '' }]
    })

    indexSync.sync(normPath(paths.nngRootJson))

    const data = JSON.parse(readFileSync(normPath(paths.nngRootJson), 'utf-8')) as { nodes: unknown[] }
    expect(data.nodes).toHaveLength(0)
  })
})

describe('边界：投放区与无关文件不受影响', () => {
  it('cache_injection/ 里的文件不会被当缓存产物删掉', () => {
    const injPath = `${normPath(paths.cacheInjectionRoot)}/1投放_cache.json`
    writeJson(injPath, { 描述: '投放区' })

    sync.sync(injPath)

    expect(existsSync(injPath)).toBe(true)
  })

  it('非缓存文件（说明.txt）即使落在 cache 目录里也不碰', () => {
    const txt = `${normPath(paths.cacheIndex)}/说明.txt`
    writeJson(txt, { x: 1 })

    sync.sync(txt)

    expect(existsSync(txt)).toBe(true)
  })

  it('handleDeleted：文件已不在，只回收空目录不报错', () => {
    const dir = `${normPath(paths.cacheLevel1Dir)}/1空`
    mkdirSync(dir, { recursive: true })

    expect(() => sync.handleDeleted(`${dir}/2子_cache.json`)).not.toThrow()
    expect(existsSync(dir)).toBe(false)
  })
})
