/**
 * 任务 5「叫停」验收测试：后台任务记发起会话、按会话全部停止（含真实子进程）；
 * 子 AI 受“全部停止”影响（按会话 abort）；输入区计数靠事件推送（不再轮询）。
 */
import { describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'
import {
  getRunningManagedCount,
  listRunningManagedRuns,
  onRunningManagedChanged,
  registerManagedRun,
  stopManagedRunsBySession
} from '../electron/main/services/tool-run-registry'
import { SubAgentManager, type SubAgentConcurrencyPool } from '../electron/main/sub-agent/manager'
import type { NamedTool } from '../electron/main/sub-agent/types'
import { runWithSessionScope } from '../electron/main/api/session-scope'
import { createBgStatusHub } from '../electron/main/api/ws-protocol'
import { RunCommandTool } from '../electron/main/tools/run-command'
import type { ToolContext } from '../electron/main/tools/base-tool'

/** 放开全部预算：本文件关心的是“按会话叫停”，不该受机器当前负载（并发预算可能只剩 1 个）左右 */
class OpenPool implements SubAgentConcurrencyPool {
  active = 0
  acquire(): Promise<boolean> {
    this.active++
    return Promise.resolve(true)
  }
  release(): void {
    this.active = Math.max(0, this.active - 1)
  }
}

/** 只发一个槽位：用来复现“机器忙时子 agent 在排队”，验证排队中的也能被叫停 */
class SingleSlotPool implements SubAgentConcurrencyPool {
  active = 0
  private waiters: Array<{ resolve: (v: boolean) => void; signal?: AbortSignal; onAbort?: () => void }> = []
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    if (this.active < 1) {
      this.active++
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      const waiter: { resolve: (v: boolean) => void; signal?: AbortSignal; onAbort?: () => void } = { resolve, signal }
      if (signal) {
        waiter.onAbort = () => {
          const i = this.waiters.indexOf(waiter)
          if (i === -1) return
          this.waiters.splice(i, 1)
          resolve(false)
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }
  release(): void {
    this.active = Math.max(0, this.active - 1)
    const waiter = this.waiters.shift()
    if (!waiter) return
    if (waiter.signal?.aborted) {
      waiter.resolve(false)
      this.release()
      return
    }
    this.active++
    waiter.resolve(true)
  }
}

/** 轮询等待条件成立（不用固定 sleep：机器忙时 50ms 可能不够，断言会假失败） */
async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('后台任务：按会话登记与全部停止', () => {
  it('registerManagedRun 记下发起会话；stopManagedRunsBySession 只停本会话且 abort 信号', async () => {
    const ctrlA = new AbortController()
    const dA = deferred<string>()
    const ctrlB = new AbortController()
    const dB = deferred<string>()
    const idA = registerManagedRun('run_command', { command: 'build A' }, Date.now(), ctrlA, dA.promise, 'sess-A')
    registerManagedRun('run_command', { command: 'build B' }, Date.now(), ctrlB, dB.promise, 'sess-B')
    expect(getRunningManagedCount('sess-A')).toBe(1)
    expect(getRunningManagedCount('sess-B')).toBe(1)
    expect(listRunningManagedRuns('sess-A').map((r) => r.taskId)).toEqual([idA])

    const stopped = stopManagedRunsBySession('sess-A', '测试全部停止')
    expect(stopped).toBe(1)
    expect(ctrlA.signal.aborted).toBe(true)
    expect(ctrlB.signal.aborted).toBe(false)
    expect(getRunningManagedCount('sess-A')).toBe(0)
    expect(getRunningManagedCount('sess-B')).toBe(1)

    dA.resolve('done-a')
    dB.resolve('done-b')
    await Promise.resolve()
    // 清理 B（避免污染其他用例）
    stopManagedRunsBySession('sess-B', '清理')
  })

  it('真实长命令转后台后点“全部停止”：取消信号到达并通过 killTree 终止，结果返回取消', async () => {
    const tool = new RunCommandTool()
    const ctrl = new AbortController()
    const startedAt = Date.now()
    const execPromise = tool.execute(
      { command: 'ping -n 30 127.0.0.1', timeoutMs: 60000 },
      { signal: ctrl.signal } as unknown as ToolContext
    )
    const taskId = registerManagedRun('run_command', { command: 'ping -n 30 127.0.0.1' }, startedAt, ctrl, execPromise, 'sess-real')
    expect(getRunningManagedCount('sess-real')).toBe(1)
    // 等子进程真正起来
    await new Promise((r) => setTimeout(r, 400))
    const stopped = stopManagedRunsBySession('sess-real', '用户点击全部停止')
    expect(stopped).toBe(1)
    const res = await Promise.race([
      execPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('stop timeout')), 8000))
    ])
    expect(res.ok).toBe(false)
    expect(res.error ?? '').toContain('取消')
    expect(getRunningManagedCount('sess-real')).toBe(0)
    expect(listRunningManagedRuns('sess-real').some((r) => r.taskId === taskId)).toBe(false)
  }, 15000)
})

describe('子 AI：按会话计数并受“全部停止”影响', () => {
  it('stopSession 只 abort 本会话的子 agent，另一个会话不受影响', async () => {
    const signals: Record<string, AbortSignal> = {}
    const executeFn = async (messages: Array<{ content: string }>, _tools: unknown, opts: { signal?: AbortSignal }) => {
      const signal = opts.signal!
      signals[messages[1].content.includes('B') ? 'B' : 'A'] = signal
      return await new Promise<string>((_resolve, reject) => {
        if (signal.aborted) reject(new Error('aborted'))
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    const manager = new SubAgentManager(executeFn as never, [] as NamedTool[], {} as ToolContext, { maxConcurrent: 5, maxSpawnDepth: 1 }, undefined, new OpenPool())

    const runA = runWithSessionScope({ sessionId: 'sub-sess-A' }, () =>
      manager.launchOne({ systemPrompt: 'sys', userMessage: 'task A' })
    )
    const runB = runWithSessionScope({ sessionId: 'sub-sess-B' }, () =>
      manager.launchOne({ systemPrompt: 'sys', userMessage: 'task B' })
    )
    // 等两个子 agent 都真正开跑再断言（不用固定 sleep，机器忙时容易假失败）
    await waitFor(() => Boolean(signals.A && signals.B))
    expect(signals.A).toBeTruthy()
    expect(signals.B).toBeTruthy()
    expect(manager.getActiveCountForSession('sub-sess-A')).toBe(1)
    expect(manager.getActiveCountForSession('sub-sess-B')).toBe(1)
    const capturedB = signals.B

    const stopped = manager.stopSession('sub-sess-A')
    expect(stopped).toBe(1)
    const resA = await runA
    expect(resA.error ?? '').toContain('aborted')
    // B 会话仍在运行，未被误杀
    expect(manager.getActiveCountForSession('sub-sess-B')).toBe(1)
    expect(capturedB.aborted).toBe(false)
    expect(manager.stopSession('sub-sess-B')).toBe(1)
    const resB = await runB
    expect(resB.error ?? '').toContain('aborted')
    expect(manager.getActiveCountForSession()).toBe(0)
  }, 15000)

  // 机器忙时并发预算可能只剩 1 个槽位：后到的子 agent 在排队。旧实现要等拿到槽位才登记，
  // 排队中的子 AI 点“全部停止”停不掉，槽位一空它照样开跑——这条用例钉住这个行为。
  it('排队中等槽位的子 agent 也能被“全部停止”取消，且不会在槽位空出后开跑', async () => {
    let startedB = 0
    const executeFn = async (messages: Array<{ content: string }>, _tools: unknown, opts: { signal?: AbortSignal }) => {
      const signal = opts.signal!
      if (messages[1].content.includes('B')) startedB++
      return await new Promise<string>((_resolve, reject) => {
        if (signal.aborted) reject(new Error('aborted'))
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    const pool = new SingleSlotPool()
    const manager = new SubAgentManager(executeFn as never, [] as NamedTool[], {} as ToolContext, { maxConcurrent: 5, maxSpawnDepth: 1 }, undefined, pool)

    const runA = runWithSessionScope({ sessionId: 'q-A' }, () =>
      manager.launchOne({ systemPrompt: 'sys', userMessage: 'task A' })
    )
    await waitFor(() => manager.getActiveCountForSession('q-A') === 1)
    const runB = runWithSessionScope({ sessionId: 'q-B' }, () =>
      manager.launchOne({ systemPrompt: 'sys', userMessage: 'task B' })
    )
    // 排队中也要出现在会话活动表里，否则“全部停止”根本看不到它
    await waitFor(() => manager.getActiveCountForSession('q-B') === 1)
    expect(pool.active).toBe(1)

    expect(manager.stopSession('q-B')).toBe(1)
    const resB = await runB
    expect(resB.error ?? '').toContain('排队')
    expect(startedB).toBe(0)

    // A 释放槽位后 B 也不许补跑
    manager.stopSession('q-A')
    await runA
    await new Promise((r) => setTimeout(r, 50))
    expect(startedB).toBe(0)
    expect(manager.getActiveCountForSession()).toBe(0)
  }, 15000)
})

describe('计数靠事件推送（不再定时轮询）', () => {
  it('bg_status 订阅中心：订阅回快照；后台任务变化才推；未订阅/已退订的连接收不到', async () => {
    const sent: Array<{ ws: object; msg: Record<string, unknown> }> = []
    const hub = createBgStatusHub({
      safeWsSend: (ws, data) => {
        sent.push({ ws: ws as object, msg: JSON.parse(data) as Record<string, unknown> })
        return true
      },
      getSubAgentManager: () => null
    })
    const wsA = {} as unknown as WebSocket
    const wsB = {} as unknown as WebSocket
    const wsC = {} as unknown as WebSocket // 从未订阅的连接（例如断线前残留的）
    hub.subscribe(wsA, 'hub-A')
    hub.subscribe(wsB, 'hub-B')
    expect(sent.filter((s) => s.ws === wsA).at(-1)!.msg).toMatchObject({ type: 'bg_status', sessionId: 'hub-A', managed: 0, total: 0 })
    expect(sent.filter((s) => s.ws === wsB).at(-1)!.msg).toMatchObject({ type: 'bg_status', sessionId: 'hub-B', managed: 0, total: 0 })

    // 注册 hub-A 的后台任务 → 只推给订阅者，且各连接只看自己会话的数
    sent.length = 0
    const d1 = deferred<string>()
    registerManagedRun('run_command', { command: 'hub-1' }, Date.now(), new AbortController(), d1.promise, 'hub-A')
    expect(sent.filter((s) => s.ws === wsA).at(-1)!.msg).toMatchObject({ sessionId: 'hub-A', managed: 1, total: 1 })
    expect(sent.filter((s) => s.ws === wsB).at(-1)!.msg).toMatchObject({ sessionId: 'hub-B', managed: 0, total: 0 })
    expect(sent.some((s) => s.ws === wsC)).toBe(false)

    // 落定 → 回推为 0
    sent.length = 0
    d1.resolve('ok')
    await d1.promise
    expect(sent.filter((s) => s.ws === wsA).at(-1)!.msg).toMatchObject({ sessionId: 'hub-A', managed: 0, total: 0 })

    // A 退订后不再收；B 还在订阅所以监听仍挂着
    sent.length = 0
    hub.unsubscribe(wsA)
    const d2 = deferred<string>()
    registerManagedRun('run_command', { command: 'hub-2' }, Date.now(), new AbortController(), d2.promise, 'hub-A')
    expect(sent.some((s) => s.ws === wsA)).toBe(false)
    expect(sent.some((s) => s.ws === wsB)).toBe(true)

    // 最后一个订阅者退订 → 变更监听全部退掉，此后后台任务变化零推送
    hub.unsubscribe(wsB)
    sent.length = 0
    d2.resolve('ok')
    await d2.promise
    expect(sent).toHaveLength(0)
  })

  it('后台任务注册 / 落定 / 停止 都通知订阅者（推送触发源）', async () => {
    let n = 0
    const off = onRunningManagedChanged(() => {
      n++
    })
    const d1 = deferred<string>()
    registerManagedRun('run_command', { command: 'ev-1' }, Date.now(), new AbortController(), d1.promise, 'ev-settle')
    expect(n).toBe(1) // 注册
    d1.resolve('ok')
    await d1.promise
    expect(n).toBe(2) // 落定

    const d2 = deferred<string>()
    registerManagedRun('run_command', { command: 'ev-2' }, Date.now(), new AbortController(), d2.promise, 'ev-stop')
    expect(n).toBe(3) // 注册
    stopManagedRunsBySession('ev-stop', '测试')
    expect(n).toBe(4) // 停止
    d2.resolve('ok')
    await d2.promise
    expect(n).toBe(4) // 已 stopped 的不重复通知
    off()
  })

  it('子 AI 起落 都通知订阅者（子AI 数量推送源）', async () => {
    let n = 0
    const executeFn = async (_m: unknown, _t: unknown, opts: { signal?: AbortSignal }) => {
      const signal = opts.signal!
      return await new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    const manager = new SubAgentManager(
      executeFn as never,
      [] as NamedTool[],
      {} as ToolContext,
      { maxConcurrent: 5, maxSpawnDepth: 1 },
      undefined,
      new OpenPool()
    )
    const off = manager.onActiveRunsChanged(() => {
      n++
    })
    const run = runWithSessionScope({ sessionId: 'ev-sub' }, () =>
      manager.launchOne({ systemPrompt: 'sys', userMessage: 'task ev' })
    )
    await waitFor(() => manager.getActiveCountForSession('ev-sub') === 1)
    expect(n).toBeGreaterThanOrEqual(1)
    const afterStart = n
    manager.stopSession('ev-sub')
    await run
    await waitFor(() => manager.getActiveCountForSession('ev-sub') === 0)
    expect(n).toBeGreaterThan(afterStart)
    off()
  })
})
