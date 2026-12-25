/**
 * RuntimeStore（ADR-48）契约测试：状态机、幂等创建、事务内 Run+Event+Outbox、
 * 崩溃重开后续读、至少一次投递 + 幂等确认、非终态重启恢复。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RuntimeStore } from '../electron/main/runtime/runtime-store'

const dirs: string[] = []
const stores: RuntimeStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function makeStore(file?: string): { store: RuntimeStore; file: string } {
  const d = file ? '' : mkdtempSync(join(tmpdir(), 'runtime-store-'))
  if (d) dirs.push(d)
  const path = file ?? join(d, 'runtime.db')
  const store = new RuntimeStore(path)
  stores.push(store)
  return { store, file: path }
}

describe('RuntimeStore', () => {
  it('createRun 幂等：同一 idempotencyKey 返回同一 Run，不重复写 run.created 事件', () => {
    const { store } = makeStore()
    const a = store.createRun({ sessionId: 's1', kind: 'executor', idempotencyKey: 'k1', inputRef: 'session:s1' })
    const b = store.createRun({ sessionId: 's1', kind: 'executor', idempotencyKey: 'k1', inputRef: 'changed' })
    expect(a.created).toBe(true)
    expect(b.created).toBe(false)
    expect(b.run.id).toBe(a.run.id)
    expect(b.run.inputRef).toBe('session:s1')
    expect(store.eventsAfter(0)).toHaveLength(1)
  })

  it('状态机：非法跳转抛错，终态不可再迁移；进终态同事务写 Event + Outbox', () => {
    const { store } = makeStore()
    const { run } = store.createRun({ sessionId: 's_exec', kind: 'executor', idempotencyKey: 'k2', inputRef: 'i' })
    expect(() => store.transitionRun(run.id, 'succeeded')).toThrow(/非法 Run 状态迁移/)
    store.transitionRun(run.id, 'running')
    store.transitionRun(run.id, 'waiting', { waitingReason: 'event' })
    expect(store.getRun(run.id)?.waitingReason).toBe('event')
    store.transitionRun(run.id, 'cancelling')
    const done = store.transitionRun(run.id, 'cancelled', { endReason: 'user-stopped' }, ['planner:p1'])
    expect(done.changed).toBe(true)
    expect(store.getRun(run.id)).toMatchObject({ status: 'cancelled', endReason: 'user-stopped' })
    expect(store.getRun(run.id)?.waitingReason).toBeUndefined()

    const again = store.transitionRun(run.id, 'succeeded', { endReason: 'completed' }, ['planner:p1'])
    expect(again.changed).toBe(false)
    expect(store.getRun(run.id)?.status).toBe('cancelled')

    const pending = store.pendingOutbox('planner:p1')
    expect(pending).toHaveLength(1)
    expect(pending[0].event.type).toBe('run.cancelled')
    expect(pending[0].event.payload.endReason).toBe('user-stopped')
  })

  it('重启后 pending Outbox 原样保留；markOutboxDelivered 幂等且不重复通知；eventsAfter 按游标续读', () => {
    const { store, file } = makeStore()
    const { run } = store.createRun({ sessionId: 's1', kind: 'chat', idempotencyKey: 'k3', inputRef: 'i' })
    store.transitionRun(run.id, 'running')
    store.transitionRun(run.id, 'failed', { endReason: 'llm-error' }, ['c1'])
    store.transitionRun(run.id, 'failed', { endReason: 'again' }, ['c1']) // 忽略
    expect(store.pendingOutbox('c1')).toHaveLength(1)
    store.close()

    const s2 = new RuntimeStore(file)
    stores.push(s2)
    const batch = s2.pendingOutbox('c1')
    expect(batch).toHaveLength(1)
    const seq = batch[0].event.seq
    expect(s2.eventsAfter(seq)).toHaveLength(0)
    expect(s2.markOutboxDelivered('c1', [seq])).toBe(1)
    expect(s2.markOutboxDelivered('c1', [seq])).toBe(0)
    expect(s2.pendingOutbox('c1')).toHaveLength(0)
  })

  it('事务原子性：事件写入失败时 Run 状态回滚，不留半截提交', () => {
    const { store } = makeStore()
    const { run } = store.createRun({ sessionId: 's1', kind: 'chat', idempotencyKey: 'tx1', inputRef: 'i' })
    store.transitionRun(run.id, 'running')
    const evBefore = store.eventsAfter(0).length
    const broken = store as unknown as { insertEvent: (e: unknown) => number }
    const orig = broken.insertEvent.bind(store)
    broken.insertEvent = () => {
      throw new Error('event disk failure')
    }
    try {
      expect(() => store.transitionRun(run.id, 'succeeded')).toThrow('event disk failure')
    } finally {
      broken.insertEvent = orig
    }
    expect(store.getRun(run.id)?.status).toBe('running')
    expect(store.eventsAfter(0)).toHaveLength(evBefore)
  })

  it('recoverNonTerminalRuns：非终态改 cancelled/process-restarted 并写 pending Outbox，终态不受影响', () => {
    const { store } = makeStore()
    const r1 = store.createRun({ sessionId: 's1', kind: 'chat', idempotencyKey: 'a', inputRef: 'i' }).run
    store.transitionRun(r1.id, 'running')
    const r2 = store.createRun({ sessionId: 's1', kind: 'chat', idempotencyKey: 'b', inputRef: 'i' }).run
    store.transitionRun(r2.id, 'running')
    store.transitionRun(r2.id, 'succeeded')

    const n = store.recoverNonTerminalRuns({ consumerForRun: (r) => `sess:${r.sessionId}` })
    expect(n).toBe(1)
    expect(store.getRun(r1.id)).toMatchObject({ status: 'cancelled', endReason: 'process-restarted' })
    expect(store.getRun(r2.id)!.status).toBe('succeeded')
    expect(store.pendingOutbox('sess:s1')).toHaveLength(1)
  })
})
