/**
 * 为什么存在：索引是 AI 读取记忆的目录，若与实际文件失步会查错/漏查，须按实际文件状态校准索引。
 * 作用：对变更路径执行 NNG root.json 的 upsert/remove，并联动孤儿检查；
 * cache/index.json 已退役——它曾是与 NNG 同构的第二套图索引，现在缓存只在读取时由
 * services/cache-projection.ts 从 NNG 现算，磁盘上遇到这个文件即视为旧残留并将其删除。
 */

import { existsSync, statSync, unlinkSync, rmdirSync } from 'fs'
import { dirname } from 'path'
import { normalizePath } from '../models/paths'
import { OrphanCheck } from './orphan-check'
import { ErrorLog } from './error-log'

export class IndexSync {
  private nngRootJson: string
  private cacheIndexJson: string
  private orphan: OrphanCheck
  private errorLog: ErrorLog

  constructor(
    nngRootJson: string,
    cacheIndexJson: string,
    orphan: OrphanCheck,
    errorLog: ErrorLog
  ) {
    this.nngRootJson = normalizePath(nngRootJson)
    this.cacheIndexJson = normalizePath(cacheIndexJson)
    this.orphan = orphan
    this.errorLog = errorLog
  }

  sync(path: string): void {
    const p = normalizePath(path)
    // 分层：任意作用域的 root.json 都是索引文件
    if (p.endsWith('/root.json') || p === this.nngRootJson) {
      this.orphan.checkNngRoot(p)
      return
    }
    if (this.isCacheIndexPath(p)) {
      // cache/index.json 已退役：缓存不再是独立持久化图，索引在读取时由 NNG 现算。
      // 启动扫描/事件里再见到它就是旧版本残留，就地删除，不再"校准条目"（那等于复活副本）。
      // 注意：只有缓存根目录之下的 index.json 属于退役产物，日记索引等其他 index.json 一律不动。
      this.retireCacheIndex(p)
      return
    }
  }

  /** 路径是否属于已退役的 cache 索引（cacheIndexJson 本身或缓存根目录下的 index.json） */
  private isCacheIndexPath(p: string): boolean {
    if (p === this.cacheIndexJson) return true
    const cacheRoot = normalizePath(dirname(this.cacheIndexJson))
    return p.startsWith(cacheRoot + '/') && p.endsWith('/index.json')
  }

  /** 删除遗留的 cache/index.json，并回收变空的目录 */
  private retireCacheIndex(p: string): void {
    if (!existsSync(p)) return
    try {
      unlinkSync(p)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.errorLog.add(`cache 索引删除失败: ${p}（${(err as Error).message}）`, {
          type: 'cache_sync',
          path: p
        })
      }
      return
    }
    try {
      rmdirSync(dirname(p))
    } catch {
      // 目录非空：保留（里面可能还有待清理的旧镜像文件）
    }
  }

  handleModified(path: string): void {
    this.sync(path)
  }

  handleDeleted(path: string): void {
    const p = normalizePath(path)
    if (!this.isIndexFile(p)) return
    // cache/index.json 退役后不再重建（删除即完成）；只有 NNG root.json 需要全量校准补回。
    if (!(p.endsWith('/root.json') || p === this.nngRootJson)) return
    // 为什么存在：root.json 被外部删除后若放任不管，
    // 条目只会被"下一次恰好变更的文件"通过 upsert 零星补回，其余节点条目长期缺失，
    // AI 按索引导航时会漏查大量已存在的记忆，索引修订从此永久偏离。
    // 作用：把删除事件注册为 startup_check 重试任务，由重试链路触发
    // runFullCheck 全量校准——逐文件 sync 后，root.json 从磁盘
    // 一级节点重新生成完整条目。
    // 不删掉的理由：索引删除是失步根因，必有收敛路径；全量校准在其后 5 分钟
    // 重试周期内完成，可接受且不影响正常事件流（入队非同步扫描）。
    this.errorLog.add(`index removed, full rebuild scheduled: ${p}`, {
      type: 'startup_check',
      path: p
    })
  }

  isIndexFile(path: string): boolean {
    const p = normalizePath(path)
    // 分层：索引文件按特征判断（各作用域 root.json / 退役缓存 index.json 在其根下）
    if (p.endsWith('/root.json') || p === this.nngRootJson) return true
    if (this.isCacheIndexPath(p)) return true
    return false
  }

  fileMtime(path: string): number | null {
    const p = normalizePath(path)
    if (!existsSync(p)) return null
    try {
      return statSync(p).mtimeMs
    } catch {
      return null
    }
  }
}
