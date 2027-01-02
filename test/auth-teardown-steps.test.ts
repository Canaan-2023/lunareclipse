/**
 * auth:logout / auth:switchUser 的收尾兜底（「点退出退不出去」回归）
 *
 * 现场：登出与切换账号的 IPC 直接把三步串成一条链（清登录态 → 停房间循环 → 切会话目录）。
 * 任一步抛错都会让整个 invoke reject，渲染层 await 到的就是异常，于是状态清理一行都没执行，
 * 界面停在已登录状态不动——用户看到的就是「点退出退不出去」。
 *
 * 约定（本测试锁定）：
 * 1. 三步各自 try/catch，handler **永不 reject**；某步失败只进错误摘要，后面步骤照常执行。
 * 2. 「清登录态」排第一：即使它为后面的步骤留了烂摊子，也不能反过来被它们拖住。
 * 3. 全部成功才 ok:true；有失败返回 ok:false + 具体原因，界面据此提示但不阻止登出。
 *
 * 环境：直接构造假 ipcMain 收集 handler，不启动 Electron。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

/** handler 收集表：key = 通道名 */
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()

const ipc = {
  handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
    handlers.set(channel, fn)
  }
} as unknown as Parameters<typeof import('../electron/main/ipc/handlers/auth').registerAuthHandlers>[0]

const mockState = vi.hoisted(() => ({
  stopAll: undefined as undefined | (() => void),
  auth: null as null | { logout: () => void; switchUser: () => void }
}))

vi.mock('../electron/main/multi-instance/auth/registry', () => ({
  getAuthService: () => mockState.auth
}))

vi.mock('../electron/main/room/loop-supervisor', () => ({
  getRoomLoopSupervisor: () => ({
    stopAll: () => {
      mockState.stopAll?.()
    }
  })
}))

const { registerAuthHandlers } = await import('../electron/main/ipc/handlers/auth')

const currentUser = { UID: 7, 用户名: 'u7' }

/** 最小 UserStore 面：只保留登出/置空/读当前用户 */
function makeUserStore(overrides: Record<string, unknown> = {}) {
  return {
    logout: vi.fn(),
    setCurrentUser: vi.fn(),
    getCurrentUser: vi.fn(() => currentUser),
    ...overrides
  }
}

interface Harness {
  userStore: ReturnType<typeof makeUserStore>
  sessionStore: { switchUser: (dir: string) => Promise<void> }
  call: (channel: string) => Promise<unknown>
}

/** 装配一次 handler 注册：返回可调用的通道与可观测依赖 */
function setup(opts: { userStore?: ReturnType<typeof makeUserStore>; switchUser?: (dir: string) => Promise<void> } = {}): Harness {
  handlers.clear()
  const userStore = opts.userStore ?? makeUserStore()
  const sessionStore = {
    switchUser: vi.fn(opts.switchUser ?? (async () => undefined))
  }
  registerAuthHandlers(
    ipc,
    () => userStore as never,
    () => sessionStore as never,
    () => ({ sessions: 'GLOBAL_SESSIONS' } as never),
    undefined
  )
  const call = async (channel: string): Promise<unknown> => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`未注册通道 ${channel}`)
    return handler({})
  }
  return { userStore, sessionStore, call }
}

describe('auth:logout / auth:switchUser 收尾兜底', () => {
  beforeEach(() => {
    mockState.stopAll = undefined
    mockState.auth = null
  })

  it('全部正常：返回 ok:true，且按「清登录态 → 停循环 → 切目录」顺序执行', async () => {
    const order: string[] = []
    const userStore = makeUserStore({ logout: vi.fn(() => order.push('logout')) })
    const { call } = setup({
      userStore,
      switchUser: async (dir) => {
        order.push(`switch:${dir}`)
      }
    })
    mockState.stopAll = () => order.push('stopAll')

    await expect(call('auth:logout')).resolves.toEqual({ ok: true })
    expect(order).toEqual(['logout', 'stopAll', 'switch:GLOBAL_SESSIONS'])
  })

  it('停循环与切目录都抛错：不 reject，登录态已清，错误摘要覆盖两步', async () => {
    const userStore = makeUserStore()
    const { call } = setup({
      userStore,
      switchUser: async () => {
        throw new Error('会话目录被占用')
      }
    })
    mockState.stopAll = () => {
      throw new Error('房间循环停不下来')
    }

    const res = (await call('auth:logout')) as { ok: boolean; error?: string }

    expect(res.ok).toBe(false)
    expect(res.error).toContain('房间循环停不下来')
    expect(res.error).toContain('会话目录被占用')
    // 关键：登录态必须先被清掉（否则重启又回旧账号）
    expect(userStore.logout).toHaveBeenCalledTimes(1)
  })

  it('清登录态本身抛错：后续步骤仍执行，IPC 仍然不 reject', async () => {
    const userStore = makeUserStore({
      logout: vi.fn(() => {
        throw new Error('users.json 写入失败')
      })
    })
    const { call, sessionStore } = setup({ userStore })

    const res = (await call('auth:logout')) as { ok: boolean; error?: string }

    expect(res.ok).toBe(false)
    expect(res.error).toContain('users.json 写入失败')
    expect(sessionStore.switchUser).toHaveBeenCalledWith('GLOBAL_SESSIONS')
  })

  it('switchUser 通道同口径：收尾失败不 reject，且不会误清 last_login_uid（不调 logout）', async () => {
    const userStore = makeUserStore()
    const { call, sessionStore } = setup({
      userStore,
      switchUser: async () => {
        throw new Error('会话目录被占用')
      }
    })
    mockState.auth = {
      logout: vi.fn(() => {
        throw new Error('不该调用')
      }),
      switchUser: vi.fn()
    }
    mockState.stopAll = () => {
      throw new Error('房间循环停不下来')
    }

    const res = (await call('auth:switchUser')) as { ok: boolean; error?: string }

    expect(res.ok).toBe(false)
    expect(mockState.auth.switchUser).toHaveBeenCalledTimes(1)
    expect(mockState.auth.logout).not.toHaveBeenCalled()
    expect(userStore.logout).not.toHaveBeenCalled()
    expect(sessionStore.switchUser).toHaveBeenCalledWith('GLOBAL_SESSIONS')
  })
})
