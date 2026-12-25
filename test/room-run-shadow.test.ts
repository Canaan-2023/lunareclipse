/**
 * ROOM 执行台账 → RuntimeStore 双写投影测试（ADR-48）：
 * 旧功能逐字不变，同时 Run/Event/Outbox 与 JSON 真源一致；崩溃重启后续读不丢事件、已确认不重发；
 * 双写故障显式报错且不影响主台账。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ExecutionRegistryStore } from '../electron/main/room/execution-store'
import { RuntimeStore } from '../electron/main/runtime/runtime-store'
import { RoomRunShadow, plannerEventConsumer } from '../electron/main/runtime/room-run-shadow'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'room-shadow-'))
  dirs.push(d)
  const execFile = join(d, 'exec.json')
  const runtimeFile = join(d, 'runtime.db')
  return { d, execFile, runtimeFile }
}

describe('RoomRunShadow', () => {
  it('全生命周期镜像：queued→running→completed 与投递确认同步到 runtime.db', () => {
    const { execFile, runtimeFile } = setup()
    const exec = new ExecutionRegistryStore(execFile)
    const rt = new RuntimeStore(runtimeFile)
    const shadow = new RoomRunShadow(exec, rt)
    shadow.attach()

    const w = { sessionId: 's_win', plannerSessionId: 'p1', aiId: 1, createdAt: 1 }
    exec.registerWindow(w)
    const a = exec.enqueue({ windowSessionId: w.sessionId, plannerSessionId: 'p1', aiId: 1, instruction: '干活', timeoutMs: 60_000 })
    expect(rt.getRun(a.id)?.status).toBe('queued')
    exec.transition(a.id, 'running')
    expect(rt.getRun(a.id)?.status).toBe('running')
    expect(rt.pendingOutbox(plannerEventConsumer('p1'))).toHaveLength(0)

    exec.transition(a.id, 'completed', { endReason: 'completed', resultPreview: '做完了', resultChars: 3, resultTruncated: false })
    expect(rt.getRun(a.id)).toMatchObject({ status: 'succeeded', endReason: 'completed' })
    expect(rt.pendingOutbox(plannerEventConsumer('p1'))).toHaveLength(1)

    // 迟到完成：两边都不改
    expect(exec.transition(a.id, 'completed')).toBe(false)
    expect(rt.getRun(a.id)!.status).toBe('succeeded')

    exec.markDelivered([a.id])
    expect(rt.pendingOutbox(plannerEventConsumer('p1'))).toHaveLength(0)
    expect(shadow.health()).toMatchObject({ ok: true, errorCount: 0 })
    shadow.detach()
    rt.close()
  })

  it('崩溃恢复后：遗留任务在 JSON 与 runtime.db 两边都转中断并留 pending 通知；已投递不重复补投', async () => {
    const { execFile, runtimeFile } = setup()
    const exec1 = new ExecutionRegistryStore(execFile)
    const rt1 = new RuntimeStore(runtimeFile)
    const sh1 = new RoomRunShadow(exec1, rt1)
    sh1.attach()

    exec1.registerWindow({ sessionId: 'w1', plannerSessionId: 'p1', aiId: 1, createdAt: 1 })
    exec1.registerWindow({ sessionId: 'w2', plannerSessionId: 'p1', aiId: 1, createdAt: 2 })
    const a1 = exec1.enqueue({ windowSessionId: 'w1', plannerSessionId: 'p1', aiId: 1, instruction: '1', timeoutMs: 1000 })
    const a2 = exec1.enqueue({ windowSessionId: 'w2', plannerSessionId: 'p1', aiId: 1, instruction: '2', timeoutMs: 1000 })
    exec1.transition(a1.id, 'running')
    exec1.transition(a2.id, 'running')
    exec1.transition(a2.id, 'completed', { endReason: 'completed' })
    exec1.markDelivered([a2.id])
    sh1.detach()
    rt1.close()

    // 进程重启：新 JSON 实例先把 a1 恢复为 interrupted/pending，新 shadow attach 对账
    const exec2 = new ExecutionRegistryStore(execFile)
    const rt2 = new RuntimeStore(runtimeFile)
    const sh2 = new RoomRunShadow(exec2, rt2)
    sh2.attach()

    expect(exec2.get(a1.id)).toMatchObject({ status: 'interrupted', endReason: 'process-restarted', notification: 'pending' })
    expect(rt2.getRun(a1.id)).toMatchObject({ status: 'cancelled', endReason: 'process-restarted' })

    const pending = rt2.pendingOutbox(plannerEventConsumer('p1'))
    expect(pending.map((x) => x.event.runId)).toEqual([a1.id])

    // 新事件继续追加游标：重启前消费过 a2 的消费者只收到 a1
    exec2.markDelivered([a1.id])
    expect(rt2.pendingOutbox(plannerEventConsumer('p1'))).toHaveLength(0)
    expect(rt2.eventsAfter(0).length).toBeGreaterThan(2)
    sh2.detach()
    rt2.close()
  })

  it('双写失败显式报错（health.errorCount>0 且 console.error），不影响主台账落盘', () => {
    const { execFile } = setup()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fakeRuntime = {
      syncProjectedRun: () => {
        throw new Error('disk full simulated')
      },
      markOutboxDeliveredForRuns: () => 0
    } as unknown as RuntimeStore
    const exec = new ExecutionRegistryStore(execFile)
    const shadow = new RoomRunShadow(exec, fakeRuntime)
    shadow.attach()
    const a = exec.enqueue({ windowSessionId: 'w', plannerSessionId: 'p', aiId: 1, instruction: '任务', timeoutMs: 1000 })
    expect(shadow.health().ok).toBe(false)
    expect(exec.get(a.id)?.status).toBe('queued')
    expect(shadow.health().errorCount).toBeGreaterThan(0)
    expect(errSpy).toHaveBeenCalled()
    shadow.detach()
  })
})
