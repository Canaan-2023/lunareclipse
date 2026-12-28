/**
 * @category 测试
 * @summary 设置侧本地模型同步：切到本地端点即拉起、同端点不重复拉起、切出即回收
 *
 * 为什么存在：这条链路此前只在应用启动那一刻生效，用户在设置里启用本地模型必须重启应用
 * 才有服务（第一句话是 Connection error）。本用例锁住 syncLocalModelWithConfig 的三个分支，
 * 防止后续改动把它退回「只有启动时拉起」。
 * 实现约束：进程与探测全部 mock——真的 spawn 会加载 20GB 权重，测试只需验证调用决策。
 */
import { describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../shared/types'

const spawnMock = vi.fn()
const spawnSyncMock = vi.fn()

vi.mock('electron', () => ({
  app: { getPath: () => process.cwd() },
  crashReporter: { start: () => {} },
  BrowserWindow: class {}
}))

vi.mock('child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args)
}))

// 探测恒失败：模拟「服务没起来」，否则走不到拉起分支
vi.mock('http', () => ({
  default: {
    get: () => {
      throw new Error('probe-disabled')
    }
  }
}))

const { syncLocalModelWithConfig } = await import('../electron/main/services/local-model-supervisor')

function makeConfig(over: Record<string, unknown> = {}): AppConfig {
  return {
    llm: { provider: 'local', baseURL: 'http://127.0.0.1:8099/v1', apiKey: 'k', model: 'm' },
    localModel: { autoStart: true, command: 'dummy.exe', readyTimeoutMs: 60 },
    ...over
  } as unknown as AppConfig
}

const CLOUD = makeConfig({
  llm: { provider: 'openai', baseURL: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt' }
})

describe('syncLocalModelWithConfig', () => {
  it('切到本地即拉起；同端点重复保存不重复拉起；切出即回收', async () => {
    spawnMock.mockReset().mockReturnValue({ pid: 4242, on: () => {} })
    spawnSyncMock.mockReset()

    const local = makeConfig()
    // 1) 从云端切到本地端点：必须当场拉起
    syncLocalModelWithConfig(local, CLOUD)
    await new Promise((r) => setTimeout(r, 200))
    expect(spawnMock).toHaveBeenCalledTimes(1)

    // 2) 同一端点再保存一次：复用已拉起实例，不再 spawn
    syncLocalModelWithConfig({ ...local }, { ...local })
    await new Promise((r) => setTimeout(r, 200))
    expect(spawnMock).toHaveBeenCalledTimes(1)

    // 3) 切到云端：回收本进程拉起的进程树（/T 整树）
    syncLocalModelWithConfig(CLOUD, local)
    expect(spawnSyncMock).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock.mock.calls[0][1]).toContain('/T')
  })
})
