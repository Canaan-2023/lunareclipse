/**
 * ConversationTurnEngine 的内部会话锚点与上下文路由契约（ADR-49 迁移自原 headless 锚点测试）：
 * 1. `resolveSessionContext` 的锚点作为第 3 参传给 `buildInjectedMessages`，purpose 一并透传；
 * 2. 未注入路由时传 null（线性管线，不伪造锚点）；
 * 3. 路由真故障（抛错）**上浮不吞**，且不拿裸历史去调 `buildInjectedMessages`、不写假会话内容；
 * 4. 不同会话并发轮各自经 ALS 隔离 sessionId（不靠全局可变 serverCtx 串行队列）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ConversationTurnEngine, type ConversationTurnDeps } from '../electron/main/api/conversation-turn'
import { currentSessionId } from '../electron/main/api/session-scope'
import { SessionStore } from '../electron/main/api/session-store'
import { serviceRefs } from '../electron/main/api/service-refs'
import type { LLMClient } from '../electron/main/api/llm'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { ChatMessage, SessionContext } from '@shared/types'

const ANCHOR = { internalId: 'int-1', anchorMessages: [] } as unknown as SessionContext
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  serviceRefs.internalSessionEnqueueRef = null
})
beforeEach(() => {
  serviceRefs.internalSessionEnqueueRef = null
})

function makeHarness(over: Partial<ConversationTurnDeps> = {}, handler?: (cb: { onToken: (t: string) => void; onDone: () => void }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'conv-anchor-'))
  dirs.push(dir)
  const sessionStore = new SessionStore(join(dir, 'sessions'))
  const injectedCalls: Array<{ sessionContext: unknown; purpose?: string; alsSessionId?: string }> = []
  const saves: ChatMessage[][] = []
  const raws: string[] = []
  let llmCalls = 0

  const origSave = sessionStore.saveMessages.bind(sessionStore)
  sessionStore.saveMessages = (id, messages) => {
    saves.push(messages)
    origSave(id, messages)
  }

  const llm = {
    isLocalProvider: () => false,
    streamWithTools: async (_m: unknown, _e: unknown, cb?: { onToken?: (t: string) => void; onDone?: () => void }) => {
      llmCalls += 1
      if (handler) await handler(cb as { onToken: (t: string) => void; onDone: () => void })
      else {
        cb?.onToken?.('ok')
        cb?.onDone?.()
      }
      return ''
    }
  }

  const deps: ConversationTurnDeps = {
    configStore: { getEffective: () => ({ llm: { provider: 'openai', model: 'test' } }) } as unknown as ConfigStore,
    sessionStore,
    buildInjectedMessages: async (_m, sid, sessionContext, purpose) => {
      injectedCalls.push({ sessionContext, purpose, alsSessionId: sid })
      return []
    },
    toolExecutorsRef: { current: [] },
    makeDistillCallbacks: () => ({}),
    rowIdRef: { current: 0 },
    writeRawMemoryForStream: () => {
      raws.push('x')
    },
    createLlmClient: () => llm as unknown as LLMClient,
    ...over
  }
  return { engine: new ConversationTurnEngine(deps), injectedCalls, saves, raws, llmCount: () => llmCalls }
}

describe('ConversationTurnEngine 内部会话锚点', () => {
  it('注入了 resolveSessionContext → 锚点作为第 3 参传入（且 purpose 一并透传）', async () => {
    const { engine, injectedCalls } = makeHarness({
      resolveSessionContext: async () => ({ sessionContext: ANCHOR, internalId: 'int-1' })
    })
    await engine.runTurn({ text: '你好', sessionId: 'sess-1', aiId: 1, purpose: 'room' })
    expect(injectedCalls).toHaveLength(1)
    expect(injectedCalls[0].sessionContext).toBe(ANCHOR)
    expect(injectedCalls[0].purpose).toBe('room')
  })

  it('钩子拿到本轮落定的内部会话 id；未注入路由时拿到 null', async () => {
    const seen: Array<string | null> = []
    const h1 = makeHarness({
      resolveSessionContext: async () => ({ sessionContext: ANCHOR, internalId: 'int-9' })
    })
    await h1.engine.runTurn({ text: '你好', sessionId: 'sess-1', purpose: 'room', onInternalSessionResolved: (id) => seen.push(id) })

    const h2 = makeHarness()
    await h2.engine.runTurn({ text: '你好', sessionId: 'sess-1', purpose: 'room', onInternalSessionResolved: (id) => seen.push(id) })
    expect(seen).toEqual(['int-9', null])
  })

  it('未注入路由 → sessionContext 传 null（线性管线）', async () => {
    const { engine, injectedCalls } = makeHarness()
    await engine.runTurn({ text: '你好', sessionId: 'sess-1' })
    expect(injectedCalls[0].sessionContext).toBeNull()
  })

  it('路由抛错 → 上浮不吞，不调用 buildInjectedMessages、不写入 assistant', async () => {
    const { engine, injectedCalls } = makeHarness({
      resolveSessionContext: async () => {
        throw new Error('router boom')
      }
    })
    await expect(engine.runTurn({ text: '你好', sessionId: 'sess-boom' })).rejects.toThrow('router boom')
    expect(injectedCalls).toHaveLength(0)
    const msgs = (engine as unknown as { deps: ConversationTurnDeps }).deps.sessionStore.get('sess-boom')?.messages ?? []
    expect(msgs.some((m) => m.role === 'assistant')).toBe(false)
  })

  it('不同会话并发轮：ALS sessionId 各自正确，互不覆盖', async () => {
    const seen: string[] = []
    const { engine, injectedCalls } = makeHarness({}, async (cb) => {
      await new Promise((r) => setTimeout(r, 20))
      seen.push(currentSessionId() ?? '')
      cb.onToken('done')
      cb.onDone()
    })
    const [rA, rB] = await Promise.all([
      engine.runTurn({ text: 'A', sessionId: 'sess-A' }),
      engine.runTurn({ text: 'B', sessionId: 'sess-B' })
    ])
    expect(rA.status).toBe('completed')
    expect(rB.status).toBe('completed')
    expect(injectedCalls.map((c) => c.alsSessionId).sort()).toEqual(['sess-A', 'sess-B'])
    expect(seen.sort()).toEqual(['sess-A', 'sess-B'])
  })

  it('purpose=room：不写会话消息但写 RAW；普通轮：会话与 RAW 都写；每轮恰好一次 LLM 调用', async () => {
    const roomH = makeHarness({ resolveSessionContext: async () => ({ sessionContext: ANCHOR, internalId: null }) })
    await roomH.engine.runTurn({ text: '规划提示词', sessionId: 'room-plan-sess', aiId: 1, purpose: 'room' })
    expect(roomH.saves).toHaveLength(0)
    expect(roomH.raws).toHaveLength(1)
    expect(roomH.llmCount()).toBe(1)

    const normH = makeHarness()
    await normH.engine.runTurn({ text: '你好', sessionId: 'norm-sess' })
    expect(normH.saves).toHaveLength(1)
    expect(normH.raws).toHaveLength(1)
    expect(normH.llmCount()).toBe(1)
  })
})
