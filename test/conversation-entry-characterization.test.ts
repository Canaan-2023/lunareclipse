/**
 * 对话入口特征/等价基线（ADR-48 B0 锁定 → ADR-49 收核后持续验证）：
 * 锁住普通轮、room 轮、room-preplan 轮、messaging 轮的落笔与上下文路由契约，
 * 防止把多入口收拢到同一引擎时悄悄改变记忆归属或会话历史。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from '../electron/main/api/session-store'
import { ConversationTurnEngine, type ConversationTurnDeps } from '../electron/main/api/conversation-turn'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { LLMClient } from '../electron/main/api/llm'
import type { ChatMessage } from '@shared/types'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeHarness(over?: { output?: string; fail?: Error }) {
  const dir = mkdtempSync(join(tmpdir(), 'conv-char-'))
  dirs.push(dir)
  const sessionStore = new SessionStore(join(dir, 'sessions'))
  const output = over?.output ?? '完成回复'
  const client = {
    isLocalProvider: () => false,
    isReady: () => true,
    streamWithTools: vi.fn(async (_msgs: ChatMessage[], _exec: unknown, cb: {
      onToken: (t: string) => void
      onDone: () => void
    }) => {
      if (over?.fail) {
        cb.onToken('半句')
        // 模拟 onError 触发
        ;(cb as unknown as { onError?: (e: Error) => void }).onError?.(over.fail)
        return
      }
      cb.onToken(output)
      cb.onDone()
    })
  } as unknown as LLMClient

  const buildInjectedMessages = vi.fn(async (msgs: ChatMessage[], _sessionId?: string, _ctx?: unknown, _purpose?: string) => msgs)
  const writeRawMemoryForStream = vi.fn()
  const resolveSessionContext = vi.fn(async () => ({ sessionContext: null, internalId: 'int_1' }))
  const configStore = { getEffective: () => ({ llm: { provider: 'openai', model: 'test-m' } }) } as unknown as ConfigStore
  const deps: ConversationTurnDeps = {
    configStore,
    sessionStore,
    buildInjectedMessages,
    toolExecutorsRef: { current: [] },
    makeDistillCallbacks: () => ({}),
    rowIdRef: { current: 0 },
    writeRawMemoryForStream,
    resolveSessionContext,
    createLlmClient: () => client
  }
  return { engine: new ConversationTurnEngine(deps), sessionStore, buildInjectedMessages, writeRawMemoryForStream, resolveSessionContext }
}

describe('对话入口特征契约（ConversationTurnEngine）', () => {
  it('普通轮（含 messaging）：落 user+assistant（带 rows 时间线）、写 RAW、路由内部会话', async () => {
    const h = makeHarness()
    const r = await h.engine.runTurn({ text: '你好', sessionId: 'msg_sess_1', purpose: 'messaging', aiId: 2 })
    expect(r.status).toBe('completed')
    expect(r.output).toBe('完成回复')
    const msgs = h.sessionStore.get('msg_sess_1')?.messages ?? []
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(h.sessionStore.get('msg_sess_1')?.aiId).toBe(2)
    expect((msgs[1] as { rows?: unknown[] }).rows?.length).toBe(1)
    expect(h.writeRawMemoryForStream).toHaveBeenCalledTimes(1)
    expect(h.resolveSessionContext).toHaveBeenCalledTimes(1)
    expect(h.buildInjectedMessages.mock.calls[0][3]).toBe('messaging')
  })

  it('room 规划轮：不写 sessionStore（由宿主 appendHostTurn 落笔），照常写 RAW 与上下文路由', async () => {
    const h = makeHarness({ output: '{"assignments":[]}' })
    const r = await h.engine.runTurn({ text: '规划', sessionId: 'room-U1-AI1', purpose: 'room', aiId: 1 })
    expect(r.status).toBe('completed')
    expect(h.sessionStore.get('room-U1-AI1')).toBeNull()
    expect(h.writeRawMemoryForStream).toHaveBeenCalledTimes(1)
    expect(h.resolveSessionContext).toHaveBeenCalledTimes(1)
  })

  it('room-preplan 前置规划轮：影子轮不落会话、不写 RAW、不走路由', async () => {
    const h = makeHarness()
    const r = await h.engine.runTurn({ text: '前置查证', sessionId: 'room-preplan-U1-AI1', purpose: 'room-preplan' })
    expect(r.status).toBe('completed')
    expect(h.sessionStore.get('room-preplan-U1-AI1')).toBeNull()
    expect(h.writeRawMemoryForStream).not.toHaveBeenCalled()
    expect(h.resolveSessionContext).not.toHaveBeenCalled()
  })
})
