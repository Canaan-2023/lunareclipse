/**
 * @category 核心
 * @summary 运行时机械并发调度器（ADR-50）：按命名资源池限流、FIFO 排队、支持 signal 取消与动态调上限
 *
 * 为什么存在：子代理、ROOM 执行、后台任务此前各自维护并发上限与队列，「还能并发多少」没有统一账本。
 * 本模块只做纯机械的槽位分配（不判断任务内容、不决定谁先谁后——只按进入先后顺序排队）。
 * 不删理由：RunManager、Task Center 和后台批量任务共用它做显式机械约束；用户或规划 AI 决定提交什么。
 */

interface SlotWaiter {
  resolve: (ok: boolean) => void
  signal?: AbortSignal
  onAbort?: () => void
}

interface PoolState {
  limit: number
  active: number
  waiters: SlotWaiter[]
}

export class RuntimeScheduler {
  private pools = new Map<string, PoolState>()

  private pool(resource: string, defaultLimit: number): PoolState {
    let p = this.pools.get(resource)
    if (!p) {
      p = { limit: Math.max(1, Math.floor(defaultLimit)), active: 0, waiters: [] }
      this.pools.set(resource, p)
    }
    return p
  }

  setLimit(resource: string, limit: number, defaultLimit = 3): void {
    if (!Number.isFinite(limit) || limit < 1) return
    const p = this.pool(resource, defaultLimit)
    p.limit = Math.floor(limit)
    this.drain(resource, p)
  }

  stats(): Array<{ resource: string; limit: number; active: number; waiting: number }> {
    return [...this.pools.entries()].map(([resource, p]) => ({
      resource,
      limit: p.limit,
      active: p.active,
      waiting: p.waiters.length
    }))
  }

  acquire(resource: string, defaultLimit = 3, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    const p = this.pool(resource, defaultLimit)
    if (p.active < p.limit) {
      p.active += 1
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      const w: SlotWaiter = { resolve, signal }
      if (signal) {
        w.onAbort = () => {
          const i = p.waiters.indexOf(w)
          if (i >= 0) p.waiters.splice(i, 1)
          resolve(false)
        }
        signal.addEventListener('abort', w.onAbort, { once: true })
      }
      p.waiters.push(w)
    })
  }

  release(resource: string, defaultLimit = 3): void {
    const p = this.pool(resource, defaultLimit)
    if (p.active > 0) p.active -= 1
    this.drain(resource, p)
  }

  private drain(resource: string, p: PoolState): void {
    void resource
    while (p.active < p.limit && p.waiters.length > 0) {
      const w = p.waiters.shift()!
      if (w.onAbort) w.signal?.removeEventListener('abort', w.onAbort)
      if (w.signal?.aborted) {
        w.resolve(false)
        continue
      }
      p.active += 1
      w.resolve(true)
    }
  }
}
