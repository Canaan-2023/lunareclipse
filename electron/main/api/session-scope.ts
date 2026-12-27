/**
 * 会话作用域（AsyncLocalStorage）与按会话串行的回合协调器（ADR-47 阶段 B）。
 *
 * 为什么存在：
 * - 此前 `serverCtx.sessionId` 是可变全局单例，ROOM 只能把所有轮次塞进 `streamSession.enqueue`
 *   全局串行队列，导致「执行 AI 干活时规划 AI 不能继续规划」。
 * - 现在把 sessionId/aiId 放进 AsyncLocalStorage 贯穿「组装 → 工具 → 持久化」异步链：
 *   不同 sessionId 并行时工具 paths、内部会话、RAW 归属各自隔离；
 *   同一 sessionId 则由 SessionTurnCoordinator 严格串行，且可重入（同一会话内重试不会自锁）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export interface SessionScope {
  sessionId?: string
  aiId?: number
  purpose?: string
}

const scopeStorage = new AsyncLocalStorage<SessionScope>()
const activeTurnSession = new AsyncLocalStorage<string>()

export function runWithSessionScope<T>(scope: SessionScope, fn: () => Promise<T>): Promise<T> {
  return scopeStorage.run(scope, fn)
}

export function currentSessionScope(): SessionScope | undefined {
  return scopeStorage.getStore()
}

export function currentSessionId(fallback?: string): string | undefined {
  return scopeStorage.getStore()?.sessionId ?? fallback
}

export function currentSessionAiId(fallback?: number): number | undefined {
  return scopeStorage.getStore()?.aiId ?? fallback
}

export class SessionTurnCoordinator {
  private chains = new Map<string, Promise<unknown>>()

  run<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    if (!sessionId || activeTurnSession.getStore() === sessionId) {
      return activeTurnSession.run(sessionId, fn)
    }
    const prev = this.chains.get(sessionId) ?? Promise.resolve()
    const run = prev.then(() => activeTurnSession.run(sessionId, fn))
    // 队列链永不断裂；返回给调用方的 promise 仍带真实结果/异常
    const tail = run.catch(() => undefined)
    this.chains.set(sessionId, tail)
    void tail.finally(() => {
      if (this.chains.get(sessionId) === tail) this.chains.delete(sessionId)
    })
    return run
  }

  isBusy(sessionId: string): boolean {
    return this.chains.has(sessionId)
  }
}

/** 进程级共享：WS 主对话、后台执行窗口都经它协调同一 sessionId。 */
export const sessionTurnCoordinator = new SessionTurnCoordinator()
