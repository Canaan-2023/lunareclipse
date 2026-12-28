/**
 * 可并行完整对话底座测试（ADR-47 阶段 B）：
 * - AsyncLocalStorage 会话作用域在多会话并发时不串 sessionId；
 * - 不同会话并行推进、同一会话经 SessionTurnCoordinator 严格串行；
 * - 落盘前重读 latest 不覆盖消息；用户指令可立即持久化；
 * - 完成轮内部会话两写 + RAW；中断轮保留部分输出、无正文时不伪造 assistant；
 * - abortSessionTurns 可在用户点停止时精确中止指定会话的后台轮。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ConversationTurnEngine, abortSessionTurns } from '../electron/main/api/conversation-turn'
import { currentSessionId } from '../electron/main/api/session-scope'
import { SessionStore } from '../electron/main/api/session-store'
import { serviceRefs } from '../electron/main/api/service-refs'
import type { LLMClient } from '../electron/main/api/llm'
import type { DistillCallbacks } from '../electron/main/api/distill-callbacks'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { InternalSessionJob } from '../electron/main/api/internal-session'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  serviceRefs.internalSessionEnqueueRef = null
})
beforeEach(() => {
  serviceRefs.internalSessionEnqueueRef = null
})

interface FakeCallOpts {
  signal?: AbortSignal
  guardrailSessionId?: string
}
type StreamHandler = (messages: Array<{ role: string; content: string }>, cb: {
  onToken: (t: string) => void
  onReasoning: (t: string) => void
  onToolEnd: (...a: unknown[]) => void
  onDone: () => void
  onError: (e: Error) => void
}, opts: FakeCallOpts) => Promise<void>

function makeHarness(handler: StreamHandler, resolveInternalId = 'is_room_1') {
  const root = mkdtempSync(join(tmpdir(), 'conv-turn-'))
  dirs.push(root)
  const sessionStore = new SessionStore(join(root, 'sessions'))
  const rawCalls: Array<{ interrupted: boolean; output: string; reason?: string }> = []
  const jobs: Array<{ sid: string; internalId: string; job: InternalSessionJob }> = []
  serviceRefs.internalSessionEnqueueRef = (sid, internalId, job) => {
    jobs.push({ sid, internalId, job })
  }

  const engine = new ConversationTurnEngine({
    configStore: { getEffective: () => ({ llm: { provider: 'openai', baseURL: 'https://api.test', model: 'm' } }) } as unknown as ConfigStore,
    sessionStore,
    buildInjectedMessages: async (msgs) => msgs,
    toolExecutorsRef: { current: [] },
    makeDistillCallbacks: () => ({}) as unknown as DistillCallbacks,
    rowIdRef: { current: 1 },
    writeRawMemoryForStream: (isInterrupted, fullOutput, _activation, _messages, interruptReason) => {
      rawCalls.push({ interrupted: isInterrupted, output: fullOutput, reason: interruptReason })
    },
    resolveSessionContext: async () => ({ sessionContext: null, internalId: resolveInternalId }),
    createLlmClient: () =>
      ({
        isLocalProvider: () => false,
        streamWithTools: async (messages: Array<{ role: string; content: string }>, _tools: unknown, cb: Parameters<StreamHandler>[1], opts: FakeCallOpts) =>
          handler(messages, cb, opts)
      }) as unknown as LLMClient
  })
  return { sessionStore, engine, rawCalls, jobs }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('ConversationTurnEngine', () => {
  it('不同会话并行：ALS sessionId 各自隔离、互不串号，最终消息不互相覆盖', async () => {
    const seen: Array<{ tag: string; startSid?: string; midSid?: string }> = []
    const h = makeHarness(async (messages, cb, opts) => {
      const tag = messages[messages.length - 1].content
      const startSid = currentSessionId()
      await delay(tag === '任务A' ? 30 : 10)
      const midSid = currentSessionId()
      seen.push({ tag, startSid, midSid })
      cb.onToken(`完成:${tag}:${opts.guardrailSessionId}`)
      cb.onDone()
    })
    const sA = h.sessionStore.create(7)
    const sB = h.sessionStore.create(7)

    const [rA, rB] = await Promise.all([
      h.engine.runTurn({ text: '任务A', sessionId: sA.id, aiId: 7, persistUserImmediately: true }),
      h.engine.runTurn({ text: '任务B', sessionId: sB.id, aiId: 7, persistUserImmediately: true })
    ])
    expect(rA.status).toBe('completed')
    expect(rB.status).toBe('completed')
    for (const row of seen) {
      expect(row.startSid).toBe(row.midSid)
    }
    expect(seen.find((x) => x.tag === '任务A')?.startSid).toBe(sA.id)
    expect(seen.find((x) => x.tag === '任务B')?.startSid).toBe(sB.id)

    const mA = h.sessionStore.get(sA.id)!.messages
    const mB = h.sessionStore.get(sB.id)!.messages
    expect(mA.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(mA[0].content).toBe('任务A')
    expect(mA[1].content).toContain('完成:任务A')
    expect(mB.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(mB[1].content).toContain('完成:任务B')
  })

  it('同一外部会话两并发轮严格串行（不交叉执行、不用旧快照覆盖）', async () => {
    let activeStreams = 0
    let maxConcurrent = 0
    const h = makeHarness(async (messages, cb) => {
      activeStreams += 1
      maxConcurrent = Math.max(maxConcurrent, activeStreams)
      await delay(15)
      cb.onToken(`回复:${messages[messages.length - 1].content}`)
      cb.onDone()
      activeStreams -= 1
    })
    const s = h.sessionStore.create(7)
    await Promise.all([
      h.engine.runTurn({ text: '第一条', sessionId: s.id, persistUserImmediately: true }),
      h.engine.runTurn({ text: '第二条', sessionId: s.id, persistUserImmediately: true })
    ])
    expect(maxConcurrent).toBe(1)
    const msgs = h.sessionStore.get(s.id)!.messages
    expect(msgs.map((m) => m.content)).toEqual(['第一条', '回复:第一条', '第二条', '回复:第二条'])
  })

  it('完成轮：写会话 + RAW + 内部会话两写（真实 userMsg/aiMsg/toolSummaries）', async () => {
    const h = makeHarness(async (_m, cb) => {
      cb.onToken('正常完成汇报')
      cb.onDone()
    })
    const s = h.sessionStore.create(7)
    const r = await h.engine.runTurn({ text: '去做事', sessionId: s.id, aiId: 7 })
    expect(r.status).toBe('completed')
    expect(r.internalId).toBe('is_room_1')
    expect(h.jobs).toHaveLength(1)
    expect(h.jobs[0]).toMatchObject({ sid: s.id, internalId: 'is_room_1' })
    expect(h.jobs[0].job.userMsg?.content).toBe('去做事')
    expect(h.jobs[0].job.aiMsg.content).toBe('正常完成汇报')
    expect(h.rawCalls.some((x) => !x.interrupted && x.output === '正常完成汇报')).toBe(true)
  })

  it('外部中止（用户点停止/超时取消）保留已有部分输出并标中断事实', async () => {
    const h = makeHarness(async (_m, cb, opts) => {
      cb.onToken('已经做完前半部分')
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener('abort', () => {
          cb.onError(new Error('aborted'))
          resolve()
        }, { once: true })
      })
    })
    const s = h.sessionStore.create(7)
    const ac = new AbortController()
    const p = h.engine.runTurn({ text: '长任务', sessionId: s.id, signal: ac.signal, persistUserImmediately: true })
    await delay(20)
    expect(abortSessionTurns(s.id)).toBe(1)
    const r = await p
    expect(r.status).toBe('interrupted')
    expect(r.aborted).toBe(true)
    const msgs = h.sessionStore.get(s.id)!.messages
    expect(msgs).toHaveLength(2)
    expect(msgs[1].content).toContain('已经做完前半部分')
    expect(msgs[1].content).toContain('【')
    expect(h.jobs).toHaveLength(1)
    expect(h.rawCalls.at(-1)?.interrupted).toBe(true)
    void ac
  })

  it('中断且零正文：不伪造 assistant 消息、不塞空内部会话 job，但保留用户指令与 RAW 中断记录', async () => {
    const h = makeHarness(async (_m, cb, opts) => {
      await new Promise<void>((resolve) => {
        opts.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      cb.onError(new Error('aborted'))
    })
    const s = h.sessionStore.create(7)
    const ac = new AbortController()
    const p = h.engine.runTurn({ text: '马上就会停的任务', sessionId: s.id, signal: ac.signal, persistUserImmediately: true })
    await delay(15)
    ac.abort()
    const r = await p
    expect(r.status).toBe('interrupted')
    const msgs = h.sessionStore.get(s.id)!.messages
    expect(msgs.map((m) => m.role)).toEqual(['user'])
    expect(h.jobs).toHaveLength(0)
    expect(h.rawCalls.at(-1)?.interrupted).toBe(true)
    expect((h.rawCalls.at(-1)?.output.length ?? 0)).toBeGreaterThan(0)
  })

  it('模型非中止流报错（如 502）→ status=failed，error 含上游原因', async () => {
    const h = makeHarness(async (_m, cb) => {
      cb.onError(new Error('502 Bad Gateway'))
    })
    const s = h.sessionStore.create(7)
    const r = await h.engine.runTurn({ text: '问一句', sessionId: s.id })
    expect(r.status).toBe('failed')
    expect(r.error).toContain('502')
  })
})
