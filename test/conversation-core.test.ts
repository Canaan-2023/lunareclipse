/**
 * ADR-49 对话共享内核与双入口等价测试：
 * - 工具面合并与收窄（与 WS 普通对话共用解析器）；
 * - 可重入本地模型闸门：跨会话本地请求不重叠，但闸门内嵌套子调用（如 Agent 子代理）直接放行不死锁；
 * - `ConversationTurnEngine` 与 `createStreamRunner` 在普通对话输入下调同样的工具集与 streamWithTools 参数、落盘同样的 user/assistant 正文。
 */
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket } from 'ws'
import { resolveTurnToolExecutors, withLocalModelGate } from '../electron/main/api/conversation-core'
import { ConversationTurnEngine, type ConversationTurnDeps } from '../electron/main/api/conversation-turn'
import { createStreamRunner, type StreamRunnerDeps } from '../electron/main/api/stream-runner'
import { StreamSession } from '../electron/main/api/stream-session'
import { SessionStore } from '../electron/main/api/session-store'
import type { LLMClient } from '../electron/main/api/llm'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { ChatMessage } from '@shared/types'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('conversation-core：工具面解析与可重入本地模型闸门', () => {
  it('resolveTurnToolExecutors：追加与收窄都正确，未指定 purpose 时保留全部基础工具', () => {
    const base = [{ name: 'Read' }, { name: 'Bash' }] as never[]
    expect(resolveTurnToolExecutors(base).map((t) => t.name)).toEqual(['Read', 'Bash'])
    const out = resolveTurnToolExecutors(
      base,
      'room-preplan',
      1,
      () => [{ name: 'room_note' }] as never,
      () => ['Read']
    )
    expect(out.map((t) => t.name)).toEqual(['Read'])
  })

  it('本地模型跨会话串行（maxConcurrent=1），闸门内嵌套子调用直接复用不互相死等', async () => {
    let running = 0
    let maxRunning = 0
    const localClient = { isLocalProvider: () => true }
    const events: string[] = []

    const p1 = withLocalModelGate(localClient, async () => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      events.push('p1-start')
      await sleep(15)
      // 嵌套模拟子代理调用：若不可重入会在这里永久死锁
      await withLocalModelGate(localClient, async () => {
        events.push('nested-child')
        await sleep(5)
      })
      events.push('p1-end')
      running -= 1
    })
    const p2 = withLocalModelGate(localClient, async () => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      events.push('p2-start')
      await sleep(5)
      events.push('p2-end')
      running -= 1
    })
    await Promise.race([Promise.all([p1, p2]), sleep(2000).then(() => { throw new Error('本地闸门死锁超时') })])
    expect(maxRunning).toBe(1)
    expect(events).toEqual(['p1-start', 'nested-child', 'p1-end', 'p2-start', 'p2-end'])
  })
})

describe('ADR-49 双入口核心一致性（ConversationTurnEngine vs WS stream-runner）', () => {
  it('同一普通输入下两者装配相同工具面、调用 streamWithTools 并落盘相同 user/assistant 正文', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conv-parity-'))
    try {
      const sessionStore = new SessionStore(join(dir, 'sessions'))
      const toolExecutors = [{ name: 'Read' }, { name: 'Grep' }] as never[]
      const buildInjectedMessages = vi.fn(async (msgs: ChatMessage[]) => msgs)
      const writeRawMemoryForStream = vi.fn()
      const seenTools: string[][] = []
      const seenGuardrail: Array<string | undefined> = []

      const mkClient = () => ({
        isLocalProvider: () => false,
        isReady: () => true,
        streamWithTools: async (_m: unknown, tools: Array<{ name: string }>, cb: { onToken: (t: string) => void; onDone: () => void }, opts?: { guardrailSessionId?: string }) => {
          seenTools.push(tools.map((t) => t.name))
          seenGuardrail.push(opts?.guardrailSessionId)
          cb.onToken('统一回复正文')
          cb.onDone()
        }
      })

      // 1) 非 WS 引擎入口
      const engineDeps: ConversationTurnDeps = {
        configStore: { get: () => ({ llm: { model: 'm' } }), getEffective: () => ({ llm: { provider: 'openai', model: 'm' } }) } as unknown as ConfigStore,
        sessionStore,
        buildInjectedMessages,
        toolExecutorsRef: { current: toolExecutors },
        makeDistillCallbacks: () => ({}),
        rowIdRef: { current: 0 },
        writeRawMemoryForStream,
        createLlmClient: () => mkClient() as unknown as LLMClient
      }
      const engine = new ConversationTurnEngine(engineDeps)
      const er = await engine.runTurn({ text: '查一下文件', sessionId: 'parity_sess' })
      expect(er.status).toBe('completed')

      // 2) WS stream-runner 入口（复用同一份已落盘会话历史，只校验本轮新增 assistant 正文）
      const wsSent: Array<Record<string, unknown>> = []
      const ws = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: (d: string) => wsSent.push(JSON.parse(d))
      } as unknown as WebSocket
      const cfg = { llm: { provider: 'openai', model: 'm', temperature: 0.7 }, aiMode: 'chat', codeReview: false }
      const wsDeps: StreamRunnerDeps = {
        ws,
        maxRetryDelayMs: 1000,
        maxStreamRetries: 1,
        continuationTimerRef: { current: null },
        retryTimerRef: { current: null },
        configStore: { get: () => cfg, getEffective: () => cfg } as unknown as ConfigStore,
        streamSession: new StreamSession(),
        serverCtx: {} as never,
        activationManager: { setStreamActive: vi.fn(), parseAIOutput: () => ({}), resetInterruptRecovery: vi.fn(), requestInterruptRecovery: vi.fn() } as never,
        sessionStore,
        lastModelBySession: new Map(),
        setLastModel: vi.fn(),
        llmClientRef: { current: mkClient() as unknown as LLMClient },
        toolExecutorsRef: { current: toolExecutors },
        rowIdRef: { current: 100 },
        activationContentRef: { current: null },
        lastInjectedEstimateRef: { current: null },
        makeLlmClient: () => mkClient() as unknown as LLMClient,
        makeDistillCallbacks: () => ({}),
        buildInjectedMessages: buildInjectedMessages as never,
        writeRawMemoryForStream,
        resolveSoftBudget: () => 1_000_000,
        isInternalSessionEnabled: () => false,
        broadcastStreamStatus: vi.fn(),
        resolveStreamSessionContext: async () => ({ sessionContext: null, activeInternalContext: null }),
        enqueueInternalSessionJob: vi.fn()
      }
      const { runStream } = createStreamRunner(wsDeps)
      const history = sessionStore.get('parity_sess')!.messages
      await runStream([...history, { id: 'u2', role: 'user', content: '查一下文件', createdAt: Date.now() }], false, 'm_parity', 'parity_sess', 'm', 0, '')
      // 等 onDone 同步链完成（persistTurn 同步执行）
      await sleep(50)

      expect(seenTools).toEqual([
        ['Read', 'Grep'],
        ['Read', 'Grep']
      ])
      expect(seenGuardrail).toEqual(['parity_sess', 'parity_sess'])
      const msgs = sessionStore.get('parity_sess')!.messages
      const assistants = msgs.filter((m) => m.role === 'assistant')
      expect(assistants).toHaveLength(2)
      expect(assistants[0].content).toBe('统一回复正文')
      expect(assistants[1].content).toContain('统一回复正文')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
