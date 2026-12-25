/**
 * 执行窗口/派活指令注册表（ExecutionRegistryStore）测试：
 * 状态机合法迁移、终态幂等、原子落盘与进程重启崩溃恢复、通知 pending/确认不丢不重。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ExecutionRegistryStore } from '../electron/main/room/execution-store'

const dirs: string[] = []
function makeFile(): string {
  const d = mkdtempSync(join(tmpdir(), 'exec-store-'))
  dirs.push(d)
  return join(d, 'exec.json')
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function seed(store: ExecutionRegistryStore, planner = 'planner_1') {
  store.registerWindow({ sessionId: 's_win_1', plannerSessionId: planner, aiId: 1, createdAt: 100 })
  const w = store.getWindow('s_win_1')!
  const a = store.enqueue({ windowSessionId: w.sessionId, plannerSessionId: planner, aiId: 1, instruction: '干活', timeoutMs: 60_000 })
  return { w, a }
}

describe('ExecutionRegistryStore', () => {
  it('状态机：合法迁移推进，非法跳转与终态再迁移被拒绝且不改状态', () => {
    const f = makeFile()
    const store = new ExecutionRegistryStore(f)
    const { a } = seed(store)
    expect(a.status).toBe('queued')
    expect(a.notification).toBe('not-applicable')

    expect(store.transition(a.id, 'completed', { endReason: 'completed' })).toBe(false)
    expect(store.transition(a.id, 'running', { startedAt: 200 })).toBe(true)
    expect(store.transition(a.id, 'cancelling')).toBe(true)
    expect(store.transition(a.id, 'timeout', { endReason: 'timeout', resultPreview: '半截', resultChars: 2, resultTruncated: false })).toBe(true)

    const done = store.get(a.id)!
    expect(done.status).toBe('timeout')
    expect(done.endedAt).toBeTypeOf('number')
    expect(done.notification).toBe('pending')

    // 迟到结果不能把 timeout 改成 completed，也不应把已确认的投递重置
    store.markDelivered([a.id])
    expect(store.transition(a.id, 'completed', { endReason: 'completed' })).toBe(false)
    expect(store.transition(a.id, 'running')).toBe(false)
    const after = store.get(a.id)!
    expect(after.status).toBe('timeout')
    expect(after.notification).toBe('delivered')
  })

  it('终态落盘自动置 notification=pending；只有 markDelivered 后才变为 delivered', () => {
    const f = makeFile()
    const store = new ExecutionRegistryStore(f)
    const { a } = seed(store)
    expect(store.pendingNotifications('planner_1')).toHaveLength(0)
    store.transition(a.id, 'running')
    store.transition(a.id, 'completed', { endReason: 'completed' })
    expect(store.pendingNotifications('planner_1').map((x) => x.id)).toEqual([a.id])
    expect(store.pendingNotifications('other_planner')).toHaveLength(0)

    store.markDelivered([a.id])
    expect(store.pendingNotifications('planner_1')).toHaveLength(0)
    expect(store.get(a.id)!.deliveredAt).toBeTypeOf('number')
  })

  it('崩溃恢复：落盘的非终态重启后变为 interrupted/process-restarted 且 notification=pending，不自动重跑', () => {
    const f = makeFile()
    const s1 = new ExecutionRegistryStore(f)
    seed(s1, 'planner_A')
    s1.transition(s1.listActive('planner_A')[0].id, 'running')
    expect(existsSync(f)).toBe(true)

    const s2 = new ExecutionRegistryStore(f)
    const active = s2.listActive('planner_A')
    expect(active).toHaveLength(0)
    const recent = s2.listRecent({ limit: 10 })
    expect(recent).toHaveLength(1)
    expect(recent[0].status).toBe('interrupted')
    expect(recent[0].endReason).toBe('process-restarted')
    expect(recent[0].notification).toBe('pending')
    expect(s2.pendingNotifications('planner_A')).toHaveLength(1)
  })

  it('原子写不残留 .tmp；removeWindow 只清窗口不删历史指令', () => {
    const f = makeFile()
    const store = new ExecutionRegistryStore(f)
    seed(store)
    expect(existsSync(`${f}.tmp`)).toBe(false)
    store.removeWindow('s_win_1')
    expect(store.getWindow('s_win_1')).toBeUndefined()
    expect(store.listRecent({ limit: 10 })).toHaveLength(1)
  })

  it('nextQueued 只返回本窗口最早的 queued；listActive 过滤终态', () => {
    const f = makeFile()
    const store = new ExecutionRegistryStore(f)
    store.registerWindow({ sessionId: 'w1', plannerSessionId: 'p', aiId: 1, createdAt: 1 })
    const a1 = store.enqueue({ windowSessionId: 'w1', plannerSessionId: 'p', aiId: 1, instruction: '1', timeoutMs: 1000 })
    store.enqueue({ windowSessionId: 'w1', plannerSessionId: 'p', aiId: 1, instruction: '2', timeoutMs: 1000 })
    expect(store.nextQueued('w1')!.id).toBe(a1.id)
    store.transition(a1.id, 'running')
    expect(store.nextQueued('w1')!.instruction).toBe('2')
    store.transition(a1.id, 'cancelled', { endReason: 'user-stopped' })
    expect(store.listActive('p')).toHaveLength(1)
  })
})
