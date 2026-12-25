/**
 * @category 业务装配
 * @summary 发布板策略运行时：主系统读本地权威配置，分系统拉取主系统策略并缓存最后已知版本
 *
 * 为什么存在：限制规则的权威来源在主系统（master/standalone 的主系统配置）。
 * 分系统不得使用自己 config.json 里的策略（否则各实例各立一套），只能遵循主系统下发值；
 * 主系统不可达时用最后缓存，首次启动无缓存时用同一份出厂默认策略降级（不产生第二套规则）。
 *
 * 不删理由：主/分系统的策略来源差异必须在一个地方收口，散落到 service/UI 会造成
 * “主系统改了上限、分系统仍按旧值拒绝”的口径分裂。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import {
  DEFAULT_PUBLISH_BOARD_POLICY,
  normalizePublishBoardPolicy,
  publishBoardPolicyRevision,
  type PublishBoardPolicy,
} from '@shared/publish-board/policy'
import type { AppConfig } from '@shared/types'
import { renameFileWithRetry } from '../../utils/atomic-write'
import { InstanceConfigStore } from '../instance-config'
import { SatelliteTokenCache } from '../auth/satellite-token'
import { SatelliteClient } from '../satellite/satellite-client'

export type PublishBoardPolicySource = 'master' | 'cache' | 'default'

export interface PublishBoardPolicyStatus {
  policy: PublishBoardPolicy
  source: PublishBoardPolicySource
  revision: string
}

interface PolicyCacheFile {
  revision: string
  fetchedAt: string
  policy: PublishBoardPolicy
}

/**
 * 策略运行时。
 * - master/standalone：每次读取主系统配置（config.json 的 publishBoardPolicy），配置热更新即时生效；
 * - satellite：构造时加载本地缓存 → 后台拉取主系统 /api/v1/publish-board/policy → 成功则覆盖并落盘。
 */
export class PublishBoardPolicyRuntime {
  private readonly role: ReturnType<InstanceConfigStore['getRole']>
  private cached: PolicyCacheFile | null = null
  private refreshing: Promise<void> | null = null
  private lastError: string | null = null

  constructor(
    private readonly root: string,
    private readonly getAppConfig?: () => AppConfig
  ) {
    this.role = new InstanceConfigStore(root).getRole()
    if (this.role === 'satellite') {
      // 0.56 去主从：旧 satellite 只读加载历史缓存供兜底；策略权威已归本机，见 get()
      this.cached = this.loadCache()
    }
  }

  private cachePath(): string {
    return join(this.root, 'publish-board-policy.json')
  }

  private loadCache(): PolicyCacheFile | null {
    try {
      const p = this.cachePath()
      if (!existsSync(p)) return null
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as Partial<PolicyCacheFile>
      if (!raw || typeof raw !== 'object') return null
      return {
        revision: typeof raw.revision === 'string' ? raw.revision : '',
        fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : '',
        policy: normalizePublishBoardPolicy(raw.policy),
      }
    } catch {
      return null
    }
  }

  private saveCache(policy: PublishBoardPolicy, revision: string): void {
    const p = this.cachePath()
    const doc: PolicyCacheFile = { revision, fetchedAt: new Date().toISOString(), policy }
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(`${p}.tmp`, JSON.stringify(doc, null, 2), 'utf-8')
    renameFileWithRetry(`${p}.tmp`, p)
  }

  /** 当前应执行的策略（同步；网络刷新在后台完成） */
  get(): PublishBoardPolicy {
    /**
     * 0.56 去主从：策略各机自管——本机 config 是唯一权威来源。
     * 旧 satellite 的远端缓存只在"本机未配置策略"时兜底，绝不覆盖本机设置。
     */
    try {
      const local = this.getAppConfig?.().publishBoardPolicy
      if (local) return normalizePublishBoardPolicy(local)
    } catch {
      // 配置读取失败：走兜底
    }
    if (this.role === 'satellite') return this.cached?.policy ?? DEFAULT_PUBLISH_BOARD_POLICY
    return DEFAULT_PUBLISH_BOARD_POLICY
  }

  getStatus(): PublishBoardPolicyStatus & { error?: string } {
    const policy = this.get()
    const revision = publishBoardPolicyRevision(policy)
    const source: PublishBoardPolicySource =
      this.role === 'satellite' ? (this.cached ? 'cache' : 'default') : 'master'
    return { policy, source, revision, ...(this.lastError ? { error: this.lastError } : {}) }
  }

  /** 立即刷新（分系统专用；主系统策略来自本地配置，无需网络） */
  async refresh(): Promise<void> {
    if (this.role !== 'satellite') return
    if (this.refreshing) return this.refreshing
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private async doRefresh(): Promise<void> {
    const instance = new InstanceConfigStore(this.root).get()
    const baseUrl = instance.master?.baseUrl
    const token = new SatelliteTokenCache(join(this.root, 'satellite-token.json')).load()
    if (!baseUrl || !token?.accessToken) {
      this.lastError = '未取得主系统接入信息'
      return
    }
    try {
      const res = await new SatelliteClient(baseUrl).getPublishBoardPolicy(token.accessToken)
      if (!res.ok || !res.policy) {
        this.lastError = res.error ?? '主系统未返回评论策略'
        return
      }
      const policy = normalizePublishBoardPolicy(res.policy)
      const revision = res.revision || publishBoardPolicyRevision(policy)
      this.cached = { policy, revision, fetchedAt: new Date().toISOString() }
      this.saveCache(policy, revision)
      this.lastError = null
    } catch (err) {
      // 主系统短暂不可达不降级、不清缓存：继续执行最后已知策略
      this.lastError = `拉取主系统策略失败：${(err as Error).message}`
    }
  }
}
