/**
 * 缓存镜像退役器（原 CacheSync）。
 *
 * 为什么存在：cache/ 曾经把同构的 NNG 再落一份 `_cache.json` + `index.json`，等于同一张图
 * 有了第二套持久化数据：每次 NNG 变更都要同步派生、维护索引、清理孤儿、参与多实例复制与
 * 备份，任何一环漏掉就与真源漂移，AI 可能读到过期副本。现在缓存改为读取时由
 * services/cache-projection.ts 从 NNG 现算（虚拟 `index.json` / `*_cache.json` 路径照旧可用），
 * 磁盘上不再需要镜像。
 *
 * 作用：保留原调用面（handler / path-sync-monitor / startup-check 无需改动），行为改为
 * 「只清理、不生成」——见到遗留 `_cache.json`、`cache/**\/index.json` 就删掉，并回收随之变空的
 * 目录；NNG 的任何变更都不再产生缓存写入。`cache_injection/`（会话投放缓存）不属本体系，
 * 一律不碰。
 *
 * 不删掉的理由：旧版本落下的镜像文件必须有人收尾，否则「真源 + 副本」并存，读取方仍需判断
 * 谁是权威，退役等于没做。
 */

import { existsSync, rmdirSync, unlinkSync } from 'fs'
import { basename, dirname } from 'path'
import { normalizePath } from '../models/paths'
import { OrphanCheck } from './orphan-check'
import { ErrorLog } from './error-log'
import { nngToCachePath, uidOfScopePath, scopeCacheRootFor } from './cache-sync-paths'

export { isCacheFile, uidOfScopePath, buildCachePathFromNng } from './cache-sync-paths'

/** 解析 cache 文件所属作用域根（cache/AI{aiId}/U{uid}），用于回收空目录时确定上界 */
function scopeRootOf(cachePath: string): string {
  return scopeCacheRootFor(cachePath, cachePath)
}

export class CacheSync {
  private nngRoot: string
  private cacheIndexRoot: string
  private cacheIndexJson: string
  private errorLog: ErrorLog
  private readonly isUidExcluded?: (uid: number) => boolean

  /**
   * 参数位保持与旧 CacheSync 一致，调用方（path-sync-monitor / handler / startup-check）无需改动。
   * `_orphan` / `_selfWriteMarker` / `_retryCount` / `_retryIntervalMs` 退役后不再需要，仅占位。
   */
  constructor(
    nngRoot: string,
    cacheIndexRoot: string,
    cacheIndexJson: string,
    _orphan: OrphanCheck,
    errorLog: ErrorLog,
    _selfWriteMarker: Set<string>,
    _retryCount = 3,
    _retryIntervalMs = 100,
    isUidExcluded?: (uid: number) => boolean
  ) {
    this.nngRoot = normalizePath(nngRoot)
    this.cacheIndexRoot = normalizePath(cacheIndexRoot)
    this.cacheIndexJson = normalizePath(cacheIndexJson)
    this.errorLog = errorLog
    this.isUidExcluded = isUidExcluded
  }

  /** NNG 新建：旧镜像若存在（老版本留下的），删除；不再派生新镜像 */
  handleNngCreated(nngPath: string): void {
    this.retireMirrorOfNng(nngPath)
  }

  /** NNG 修改：同上——镜像退役后 NNG 变更不产生任何缓存文件 */
  handleNngModified(nngPath: string): void {
    this.retireMirrorOfNng(nngPath)
  }

  /** 收到 cache 路径事件（watch 到旧文件被创建/改动，或启动扫描发现残留）：就地删除 */
  sync(path: string): void {
    const p = normalizePath(path)
    if (!this.isRetirableCachePath(p)) return
    this.removeArtifact(p)
  }

  /**
   * 删除事件：文件已经不在磁盘上，只需回收空目录。
   * 保留方法是为了不改变 handler 的调用链（删除 NNG 时仍会通知 cache 侧）。
   */
  handleDeleted(path: string): void {
    const p = normalizePath(path)
    if (!this.isRetirableCachePath(p)) return
    this.pruneEmptyDirs(dirname(p))
  }

  /**
   * 记忆文件变更：镜像退役后没有「重写关联缓存」这件事。
   * 保留为空实现，避免 handler 为迁就退役而分出特例分支。
   */
  triggerRewriteForMemory(_memoryPath: string): void {
    // 无镜像可重写：关联记忆在读取投影时按需展开（services/cache-projection.ts）
  }

  /** 是否值得清理的 cache 产物：`_cache.json` 或 cache 作用域内的 `index.json`，且不属于投放区 */
  private isRetirableCachePath(p: string): boolean {
    if (p.includes('/cache_injection/')) return false
    if (p.includes('/injection/')) return false
    if (p === this.cacheIndexJson) return true
    if (p.endsWith('_cache.json')) return true
    return p.endsWith('/index.json') && p.startsWith(this.cacheIndexRoot + '/')
  }

  /** NNG 节点对应的旧镜像路径（换算规则与投影互逆），存在则删 */
  private retireMirrorOfNng(nngPath: string): void {
    const p = normalizePath(nngPath)
    if (!p.endsWith('_nng.json')) return
    if (this.isExcludedUid(p)) return
    const cachePath = nngToCachePath(p, this.nngRoot, this.cacheIndexRoot)
    if (!cachePath) return
    if (!existsSync(cachePath)) return
    this.removeArtifact(cachePath)
  }

  /** 主系统分账号排除：该 uid 的旧镜像由分系统清理，本机不碰 */
  private isExcludedUid(path: string): boolean {
    if (!this.isUidExcluded) return false
    const uid = uidOfScopePath(path)
    return uid !== null && this.isUidExcluded(uid)
  }

  /**
   * 删除单个缓存产物并回收空目录。
   * 删除失败（占用/权限）记一条错误日志后继续——退役是尽力而为，不阻塞其它事件。
   */
  private removeArtifact(p: string): void {
    const sibling = basename(p).endsWith('_cache.json')
      ? dirname(p).replace(/\\/g, '/') + '/' + basename(p).replace(/_cache\.json$/, '')
      : null
    try {
      unlinkSync(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.errorLog.add(`cache 镜像删除失败: ${p}（${(err as Error).message}）`, {
          type: 'cache_sync',
          path: p
        })
        return
      }
    }
    this.pruneEmptyDirs(dirname(p))
    if (sibling) this.pruneEmptyDirs(sibling)
  }

  /** 自底向上回收空目录：只收 cache 作用域内的空目录，最多收到 cache/AI{aiId}/U{uid} 为止 */
  private pruneEmptyDirs(start: string): void {
    let dir = normalizePath(start)
    const stopAt = scopeRootOf(dir)
    while (dir.startsWith(this.cacheIndexRoot + '/') && dir !== stopAt) {
      try {
        rmdirSync(dir)
      } catch {
        return // 非空或不存在：停止上溯
      }
      const parent = normalizePath(dirname(dir))
      if (parent === dir) return
      dir = parent
    }
  }
}
