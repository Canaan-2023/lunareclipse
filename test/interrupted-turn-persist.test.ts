/**
 * 任务 1 回归：续接轮尾部切分 + 停止/出错/取消轮统一写入内部会话与 RAW
 */
import { describe, it, expect, vi } from 'vitest'
import { WebSocket } from 'ws'
import { splitTurnTail } from '@shared/utils/output-discipline'
import { createBuildInjectedMessages } from '../electron/main/api/injected-messages'
import {
  persistTerminalTurn,
  terminalNoteFor,
  type TerminalTurnSnapshot
} from '../electron/main/api/stream/terminal-turn'
import { dispatchStreamError, cancelPendingStreamRetry, type ErrorDispatchDeps, type PendingRetryRef } from '../electron/main/api/stream/error-dispatch'
import type { ChatMessage } from '@shared/types'

const U1: ChatMessage = { id: 'u1', role: 'user', content: '第一问', createdAt: 1 }
const A1: ChatMessage = { id: 'a1', role: 'assistant', content: '第一答', createdAt: 2 }
const U2: ChatMessage = { id: 'u2', role: 'user', content: '本轮问题', createdAt: 3 }
const P1: ChatMessage = { id: 'partial_100', role: 'assistant', content: '半截', createdAt: 4 }
const P2: ChatMessage = { id: 'partial_200', role: 'assistant', content: '又半截', createdAt: 5 }

function makeBuilder() {
  return createBuildInjectedMessages({
    configStore: {
      getEffective: () => ({ contextWindow: { mode: 'off', pairs: 10, chars: 0 }, governance: {} })
    } as never,
    hookManager: { isLoaded: () => false, run: async () => ({ action: 'continue' }) } as never,
    segments: []
  })
}

describe('splitTurnTail：共用尾部切分', () => {
  it('切出尾部连续 partial_ 与紧邻其前的 user', () => {
    const r = splitTurnTail([U1, A1, U2, P1, P2])
    expect(r.history.map((m) => m.id)).toEqual(['u1', 'a1'])
    expect(r.user?.id).toBe('u2')
    expect(r.partials.map((m) => m.id)).toEqual(['partial_100', 'partial_200'])
  })

  it('普通轮（无 partial）切出最后一条 user，历史不含本轮 user', () => {
    const r = splitTurnTail([U1, A1, U2])
    expect(r.history.map((m) => m.id)).toEqual(['u1', 'a1'])
    expect(r.user?.id).toBe('u2')
    expect(r.partials).toEqual([])
  })
})

describe('注入组装：续接轮不丢本轮问题，顺序为 历史 → 动态段 → 本轮 user → partial', () => {
  it('sessionContext 模式', async () => {
    const build = makeBuilder()
    const anchor: ChatMessage = { id: 'anchor', role: 'system', content: '【锚点】', createdAt: 0 }
    const out = await build([U1, A1, U2, P1, P2], 's1', {
      internal: { id: 'i1' },
      anchorMessages: [anchor]
    } as never)
    const ids = out.map((m) => m.id)
    expect(ids).toContain('u2')
    expect(ids.indexOf('anchor')).toBeLessThan(ids.indexOf('u2'))
    expect(ids.indexOf('u2')).toBeLessThan(ids.indexOf('partial_100'))
    expect(ids.indexOf('partial_100')).toBeLessThan(ids.indexOf('partial_200'))
  })

  it('线性模式（contextWindow=off）', async () => {
    const build = makeBuilder()
    const out = await build([U1, A1, U2, P1], undefined, null)
    expect(out.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'partial_100'])
  })

  it('普通轮（无 partial）行为不变', async () => {
    const build = makeBuilder()
    const out = await build([U1, A1, U2], undefined, null)
    expect(out.map((m) => m.id)).toEqual(['u1', 'a1', 'u2'])
  })
})

describe('persistTerminalTurn：终态统一落盘', () => {
  const snapshot = (patch: Partial<TerminalTurnSnapshot> = {}): TerminalTurnSnapshot => ({
    sessionId: 's1',
    messageId: 'a_new',
    activation: false,
    messages: [U1, A1, U2],
    fullOutput: '已经输出的部分',
    activeInternalContext: { sessionId: 's1', internalId: 'i1' },
    ...patch
  })

  it('用户停止且有正文：内部会话写 user + assistant(剥离思考) + note；RAW 带中断说明', () => {
    const enqueue = vi.fn()
    const raw = vi.fn()
    persistTerminalTurn(
      snapshot({ fullOutput: '<thinking>过程</thinking>已产出正文' }),
      'user-stop',
      { enqueueInternalSessionJob: enqueue, writeRawMemoryForStream: raw }
    )
    expect(raw).toHaveBeenCalledTimes(1)
    expect(raw.mock.calls[0][0]).toBe(true)
    expect(raw.mock.calls[0][1]).toContain('已产出正文')
    expect(raw.mock.calls[0][4]).toBe('本轮被用户停止')
    expect(enqueue).toHaveBeenCalledTimes(1)
    const job = enqueue.mock.calls[0][2]
    expect(job.userMsg?.id).toBe('u2')
    expect(job.aiMsg.content).toBe('已产出正文')
    expect(job.note).toBe('【本轮被用户停止】')
  })

  it('无正文：内部会话不写，只写 RAW 占位', () => {
    const enqueue = vi.fn()
    const raw = vi.fn()
    persistTerminalTurn(snapshot({ fullOutput: '' }), 'error', { enqueueInternalSessionJob: enqueue, writeRawMemoryForStream: raw }, { reason: '连接超时' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(raw).toHaveBeenCalledTimes(1)
    expect(raw.mock.calls[0][1]).toBe('（本轮未产出正文）')
    expect(raw.mock.calls[0][4]).toContain('连接超时')
  })

  it('自激活轮无正文：两边都不写', () => {
    const enqueue = vi.fn()
    const raw = vi.fn()
    persistTerminalTurn(snapshot({ activation: true, fullOutput: '' }), 'error', { enqueueInternalSessionJob: enqueue, writeRawMemoryForStream: raw }, { reason: 'x' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(raw).not.toHaveBeenCalled()
  })

  it('同一轮多个出口幂等：共用 guard 只写一次', () => {
    const enqueue = vi.fn()
    const raw = vi.fn()
    const guard = { persisted: false }
    persistTerminalTurn(snapshot(), 'user-stop', { enqueueInternalSessionJob: enqueue, writeRawMemoryForStream: raw }, { guard })
    persistTerminalTurn(snapshot(), 'error', { enqueueInternalSessionJob: enqueue, writeRawMemoryForStream: raw }, { guard, reason: '二次' })
    expect(raw).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('note 文案语义', () => {
    expect(terminalNoteFor('user-stop')).toContain('本轮被用户停止')
    expect(terminalNoteFor('superseded')).toContain('被新消息取代')
    expect(terminalNoteFor('error', '超时')).toContain('本轮出错中断：超时')
  })
})

describe('dispatchStreamError：停止/永久错误/取消续接出口写入', () => {
  function harness(err: Error, extra: Record<string, unknown> = {}) {
    const enqueueInternalSessionJob = vi.fn()
    const writeRawMemoryForStream = vi.fn()
    const retryTimerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null }
    const pendingRetryRef: PendingRetryRef = { current: null }
    const deps = {
      err,
      ws: { readyState: WebSocket.OPEN } as unknown as WebSocket,
      messageId: 'm_term',
      sessionId: 's1',
      activation: false,
      retryCount: 0,
      maxStreamRetries: Number.POSITIVE_INFINITY,
      maxRetryDelayMs: 30_000,
      continuationTimerRef: { current: null },
      retryTimerRef,
      pendingRetryRef,
      streamSession: { isOpen: () => true, push: () => true },
      activationManager: { setStreamActive: vi.fn(), requestInterruptRecovery: vi.fn(), resetInterruptRecovery: vi.fn() },
      messages: [U1, U2],
      fullOutput: '部分回答',
      fullReasoning: '',
      writeRawMemoryForStream,
      resume: vi.fn(),
      activeInternalContext: { sessionId: 's1', internalId: 'i1' },
      enqueueInternalSessionJob,
      terminalGuard: { persisted: false },
      ...extra
    } as unknown as ErrorDispatchDeps
    return { deps, enqueueInternalSessionJob, writeRawMemoryForStream, retryTimerRef, pendingRetryRef }
  }

  it('user-abort：有正文写内部会话 + note，同时写 RAW（原因为人话）', () => {
    const err = new Error('aborted')
    err.name = 'AbortError'
    const h = harness(err)
    dispatchStreamError(h.deps)
    expect(h.enqueueInternalSessionJob).toHaveBeenCalledTimes(1)
    expect(h.enqueueInternalSessionJob.mock.calls[0][2].note).toBe('【本轮被用户停止】')
    expect(h.writeRawMemoryForStream).toHaveBeenCalledTimes(1)
    expect(h.writeRawMemoryForStream.mock.calls[0][4]).toBe('本轮被用户停止')
  })

  it('permanent-error：写内部会话 + note【本轮出错中断：原因】与 RAW', () => {
    const err = Object.assign(new Error('401 invalid api key'), { status: 401 })
    const h = harness(err)
    dispatchStreamError(h.deps)
    expect(h.enqueueInternalSessionJob).toHaveBeenCalledTimes(1)
    expect(h.enqueueInternalSessionJob.mock.calls[0][2].note).toContain('本轮出错中断')
    expect(h.writeRawMemoryForStream).toHaveBeenCalledTimes(1)
  })

  it('退避期间取消续接：挂起快照可供 superseded 补写，且到点不再 resume', async () => {
    vi.useFakeTimers()
    try {
      const h = harness(new Error('fetch failed'))
      dispatchStreamError(h.deps)
      expect(h.pendingRetryRef.current).not.toBeNull()
      expect(cancelPendingStreamRetry(h.retryTimerRef)).toBe(true)
      const pending = h.pendingRetryRef.current!
      h.pendingRetryRef.current = null
      persistTerminalTurn(pending.snapshot, 'superseded', pending.deps, { guard: pending.guard })
      expect(h.enqueueInternalSessionJob).toHaveBeenCalledTimes(1)
      expect(h.enqueueInternalSessionJob.mock.calls[0][2].note).toContain('被新消息取代')
      await vi.advanceTimersByTimeAsync(60000)
      expect(h.deps.resume).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})