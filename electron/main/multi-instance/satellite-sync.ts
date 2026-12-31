/**
 * 分系统单向同步装配：oplog 采集 → outbox → 推送主系统。
 *
 * 为什么存在：这段装配只依赖「主系统地址 + 令牌缓存 + LAN 通道」三样东西，与实例生命周期无关；
 * 留在 `multi-instance/index.ts` 里只会把本已超限的文件继续推高（体量棘轮 800 行）。
 * 不删理由：投递口径（流名前缀、摘要长度、按设备 UUID 投递）只有这一处实现，
 * 拆散回调用方会重新长出两份不一致的同步链路。
 */
import { join } from 'path'
import type { SatelliteTokenCache } from './auth/satellite-token'
import type { LanPeer } from './lan/lan-types'
import type { SendStreamResult } from './lan/lan-stream'
import { SatelliteClient } from './satellite/satellite-client'
import { SyncEngine } from './satellite/sync-engine'
import { OplogCapture } from './satellite/oplog-capture'
import { SYNC_STREAM_PREFIX } from './master/sync-stream-sink'

export interface SatelliteSyncDeps {
  root: string
  master: { baseUrl: string; instanceId: string }
  tokenCache: SatelliteTokenCache
  listPeers: () => LanPeer[]
  sendLanFile: (
    uid: number,
    filePath: string,
    options: { name?: string; totalSha256?: string; deviceId?: string }
  ) => Promise<SendStreamResult>
}

export async function startSatelliteSync(deps: SatelliteSyncDeps): Promise<{ engine: SyncEngine; capture: OplogCapture }> {
  const { root, master, tokenCache, listPeers, sendLanFile } = deps
  const client = new SatelliteClient(master.baseUrl)
  const engine = new SyncEngine(root, client, {
    instanceId: master.instanceId,
    getToken: () => tokenCache.load()?.accessToken ?? null,
    /**
     * 实体字节推送（同步分块面）：把本地 {root}/{entry.key} 经 lan-stream 分块推送到主系统
     * sync_staging（块 sha256 + 整体 sha256 终校验），push 元数据后由 applyPush 校验落镜像。
     * master uid 从 LAN peers 动态取（startSync 先于 startLan：首推时 LAN 未就绪返回 false，
     * sync-engine 的 30s 退避重试兜底，LAN 起来后下一轮 flush 送达）。
     */
    sendStagedEntity: async (entry) => {
      const masterPeer = listPeers().find((p) => p.role === 'master')
      // 主系统可能同 uid 多设备：必须按设备 UUID 投递；缺 UUID 视为不兼容
      if (!masterPeer?.deviceId) return false
      try {
        const abs = join(root, entry.key)
        const res = await sendLanFile(masterPeer.uid, abs, {
          // 流名承载 instanceId 与 key：收端 SyncStreamSink 按 'sync:' 前缀路由、实例白名单校验
          // 后落 {root}/sync_staging/U{uid}/{instanceId}/{key}（key 经 isValidKey 禁冒号，可安全切分）
          name: `${SYNC_STREAM_PREFIX}${master.instanceId}:${entry.key}`,
          // entry.hash = 'sha256:'+hex；lan-stream 终校验期望 hex 摘要（与发送循环 digest('hex') 对齐）
          totalSha256: entry.hash ? entry.hash.slice(7) : undefined,
          deviceId: masterPeer.deviceId
        })
        return res.ok
      } catch {
        return false
      }
    },
    // 运行期令牌过期（7 天 TTL）恢复：主动调 /auth/refresh 换新令牌并落盘，
    // 避免长跑分系统在令牌过期后同步永久 401（原来只能靠重启 restoreSatellite 恢复）
    refreshToken: async () => {
      const cached = tokenCache.load()
      if (!cached?.accessToken) return null
      try {
        const refreshed = await client.refresh(cached.accessToken)
        if (refreshed.ok && refreshed.token) {
          tokenCache.save({
            ...cached,
            accessToken: refreshed.token,
            exp: refreshed.tokenExp ?? cached.exp
          })
          return refreshed.token
        }
      } catch {
        // 主系统不可达：保持旧令牌交由退避重试
      }
      return null
    }
  })
  const capture = new OplogCapture(root, (op) => engine.enqueue(op))
  await capture.start()
  engine.start()
  return { engine, capture }
}
