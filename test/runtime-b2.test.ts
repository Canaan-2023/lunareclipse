/**
 * ADR-50（B2）后端契约与集成测试：
 * - RuntimeStore v1→v2 原地升级、SAVEPOINT 嵌套原子回滚、onCommit 只在 COMMIT 后触发；
 * - RunManager 原生取消/迟到完成幂等/外部真源取消路由/token 用量（未知费用为 null）；
 * - RuntimeScheduler FIFO 与等待中止；AsyncDelegation / MissionStore 统一写路径且旧 JSON 只读；
 * - L8RunProjector 节点映射与重跑替代；ConversationTurnEngine 注入 RunManager 后的 Run/usage/取消；
 * - `/api/runtime` HTTP 路由受全局 Bearer 鉴权保护（独立临时端口 0，绝不占用 62002）。
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { RuntimeStore } from '../electron/main/runtime/runtime-store'
import { RunManager } from '../electron/main/runtime/run-manager'
import { RuntimeScheduler } from '../electron/main/runtime/scheduler'
import { installRuntimeHttpRoutes } from '../electron/main/runtime/runtime-http'
import { installAuthMiddleware } from '../electron/main/api/auth-middleware'
import { L8RunProjector } from '../electron/main/runtime/l8-run-projector'
import { ExecutionRegistryStore } from '../electron/main/room/execution-store'
import { RoomRunShadow } from '../electron/main/runtime/room-run-shadow'
import { AsyncDelegationManager } from '../electron/main/tools/sub-agent-engine/async-delegation'
import { SubAgentRegistry } from '../electron/main/tools/sub-agent-engine/engine'
import { MissionStore } from '../electron/main/tools/sub-agent-engine/mission-store'
import { ConversationTurnEngine } from '../electron/main/api/conversation-turn'
import type { LLMClient } from '../electron/main/api/llm'
import type { DistillCallbacks } from '../electron/main/api/distill-callbacks'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { WorkflowEngineEvent } from '@shared/workflow/types'
import { isTerminalRunStatus } from '@shared/runtime/run'

const dirs: string[] = []
const stores: RuntimeStore[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'runtime-b2-'))
  dirs.push(d)
  return d
}

function makeStore(file?: string): RuntimeStore {
  const f = file ?? join(tmpDir(), 'runtime.db')
  const s = new RuntimeStore(f)
  stores.push(s)
  return s
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5))

describe('ADR-50 RuntimeStore v2/v3 与事务', () => {
  it('v1 schema 原地升级到最新（v3：meta/usage 列与 artifacts 表），旧数据与后续 meta/usage 读写正常', () => {
    const dir = tmpDir()
    const file = join(dir, 'runtime.db')
    // 手工构造 ADR-48 的 v1 表（无 meta_json / usage_json）
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    db.exec(`INSERT INTO meta(key, value) VALUES ('schema_version', '1')`)
    db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_session_id TEXT NOT NULL, title TEXT NOT NULL, goal_ref TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    db.exec(`INSERT INTO tasks VALUES ('t1', 's1', '旧任务', 'session:s1', 'active', 10, 10)`)
    db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, task_id TEXT, session_id TEXT NOT NULL, parent_run_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, input_ref TEXT NOT NULL, model_profile TEXT NOT NULL, waiting_reason TEXT, end_reason TEXT, result_ref TEXT, cleanup_pending INTEGER, created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER, updated_at INTEGER NOT NULL)`)
    db.exec(`INSERT INTO runs (id, session_id, kind, status, attempt, idempotency_key, input_ref, model_profile, created_at, updated_at) VALUES ('r1', 's1', 'chat', 'running', 1, 'ik1', 'session:s1', 'default', 10, 10)`)
    db.close()

    const store = makeStore(file)
    expect(store.getTask('t1')?.title).toBe('旧任务')
    store.updateRunMeta('r1', { model: 'gpt-x' })
    store.recordRunUsage('r1', { inputTokens: 12, outputTokens: 5, costUsd: null })
    expect(store.getRun('r1')?.meta?.model).toBe('gpt-x')
    expect(store.getRun('r1')?.usage?.inputTokens).toBe(12)
    expect(store.getRun('r1')?.usage?.costUsd).toBeNull()

    const check = new DatabaseSync(file)
    try {
      const ver = check.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string }
      expect(ver.value).toBe('4')
      const tbl = check.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='artifacts'`).get()
      expect(tbl).toBeTruthy()
    } finally {
      check.close()
    }
  })

  it('嵌套事务 SAVEPOINT 回滚内层写入与事件缓冲，外层成功提交只触发一次 onCommit；外层异常整体回滚不触发 onCommit', () => {
    const store = makeStore()
    const pushed: number[] = []
    store.onCommit((evs) => pushed.push(evs.length))

    const innerTx = (store as unknown as { tx: <T>(fn: () => T) => T }).tx.bind(store)
    innerTx(() => {
      store.upsertTask({ id: 'outer-t', ownerSessionId: 's', title: '外层', goalRef: 'g', status: 'active' })
      store.createRun({ id: 'outer-r', sessionId: 's', kind: 'chat', idempotencyKey: 'outer', inputRef: 'x' })
      try {
        innerTx(() => {
          store.createRun({ id: 'inner-r', sessionId: 's', kind: 'chat', idempotencyKey: 'inner', inputRef: 'x' })
          throw new Error('inner-fail')
        })
      } catch {
        /* 吞掉内层错误，外层继续 */
      }
    })
    expect(store.getRun('outer-r')).toBeTruthy()
    expect(store.getRun('inner-r')).toBeNull()
    expect(pushed.length).toBe(1)

    expect(() =>
      innerTx(() => {
        store.createRun({ id: 'doomed-r', sessionId: 's', kind: 'chat', idempotencyKey: 'doomed', inputRef: 'x' })
        throw new Error('outer-fail')
      })
    ).toThrow('outer-fail')
    expect(store.getRun('doomed-r')).toBeNull()
    expect(pushed.length).toBe(1)
  })
})

describe('ADR-50 RunManager 与 RuntimeScheduler', () => {
  it('原生 Run：cancel 先 abort 信号并落 cancelled 终态；迟到 complete 返回 false 不覆盖终态', () => {
    const store = makeStore()
    const rm = new RunManager(store)
    const h = rm.beginRun({ sessionId: 's1', kind: 'planner', inputRef: 'session:s1', idempotencyKey: 'p1' })
    expect(store.getRun(h.runId)?.status).toBe('running')
    const out = rm.cancelRun(h.runId, 'user-stopped')
    expect(out.requested).toBe(true)
    expect(out.run?.status).toBe('cancelled')
    expect(h.signal.aborted).toBe(true)

    const late = h.complete({ status: 'succeeded', endReason: 'completed' })
    expect(late).toBe(false)
    expect(store.getRun(h.runId)?.status).toBe('cancelled')
  })

  it('外部真源 Run：meta.externalTruth=true 时 cancelRun 只调外部取消器；token 未知费用保持 null', () => {
    const store = makeStore()
    const rm = new RunManager(store)
    store.syncProjectedRun({ id: 'ext1', idempotencyKey: 'ext1', sessionId: 'w1', kind: 'executor', inputRef: 'x', status: 'running', meta: { externalTruth: true, assignmentId: 'ext1' } })
    let called = 0
    rm.registerExternalCanceller((run, reason) => {
      called += 1
      expect(run.id).toBe('ext1')
      store.syncProjectedRun({ id: 'ext1', idempotencyKey: 'ext1', sessionId: 'w1', kind: 'executor', inputRef: 'x', status: 'cancelled', endReason: reason })
      return true
    })
    const res = rm.cancelRun('ext1', 'user-stopped')
    expect(called).toBe(1)
    expect(res.run?.status).toBe('cancelled')
    expect(res.run?.endReason).toBe('user-stopped')

    store.recordRunUsage('ext1', { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 })
    store.recordRunUsage('ext1', { inputTokens: 50, outputTokens: 10 })
    expect(store.getRun('ext1')?.usage).toMatchObject({ inputTokens: 150, outputTokens: 30, cacheReadTokens: 30, costUsd: null })
  })

  it('RuntimeScheduler：同资源按上限 FIFO，排队项 abort 返回 false 不占槽', async () => {
    const sch = new RuntimeScheduler()
    const a = await sch.acquire('local-llm', 2)
    const b = await sch.acquire('local-llm', 2)
    expect(a && b).toBe(true)
    const ctrl = new AbortController()
    const waitingAbort = sch.acquire('local-llm', 2, ctrl.signal)
    const waitingFifo = sch.acquire('local-llm', 2)
    ctrl.abort()
    expect(await waitingAbort).toBe(false)
    expect(sch.stats().find((p) => p.resource === 'local-llm')).toMatchObject({ active: 2, waiting: 1 })

    sch.release('local-llm')
    expect(await waitingFifo).toBe(true)
    sch.release('local-llm')
    sch.release('local-llm')
    expect(sch.stats().find((p) => p.resource === 'local-llm')).toMatchObject({ active: 0, waiting: 0 })
  })
})

describe('ADR-50 委托 / Mission / ROOM / L8 投影一致性', () => {
  it('AsyncDelegation 投影分段 Run（同 id 重开新段不改旧终态 Run），不再写 delegations.json，Task Center 取消路由回 interrupt', async () => {
    const dir = tmpDir()
    const runtime = makeStore(join(dir, 'room', 'runtime.db'))
    const rm = new RunManager(runtime)
    const jsonPath = join(dir, 'mission', 'delegations.json')
    let shouldBlock = false
    const as = new AsyncDelegationManager(new SubAgentRegistry(), {
      runtime,
      persistencePath: jsonPath,
      runner: async (rec, signal) => {
        if (shouldBlock) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return '被中断'
        }
        return `结果:${rec.id}`
      }
    })
    rm.registerExternalCanceller((run, reason) => {
      const did = typeof run.meta?.delegationId === 'string' ? run.meta.delegationId : ''
      return did ? as.interrupt(did, reason) : false
    })

    const id1 = as.dispatch('任务甲')
    await new Promise((r) => setTimeout(r, 40))
    const firstRun = runtime.listRuns({ kind: 'subagent' }).find((r) => r.meta?.delegationId === id1)
    expect(firstRun?.status).toBe('succeeded')

    // 用 explicitId 重开同一段委托：新 Run id 递增，旧终态不被覆盖
    as.dispatch('任务乙（续接）', null, undefined, id1)
    await new Promise((r) => setTimeout(r, 40))
    const runsForId = runtime.listRuns({ kind: 'subagent' }).filter((r) => r.meta?.delegationId === id1)
    expect(runsForId.length).toBe(2)
    expect(runtime.getRun(firstRun!.id)?.status).toBe('succeeded')

    // 第三段挂起 → 从 Task Center（RunManager）取消 → interrupt 真实中断并投影 cancelled
    shouldBlock = true
    as.dispatch('任务丙（长任务）', null, undefined, id1)
    await new Promise((r) => setTimeout(r, 20))
    const thirdRun = runtime.listRuns({ kind: 'subagent' }).find((r) => r.meta?.delegationId === id1 && r.status === 'running')
    expect(thirdRun).toBeTruthy()
    const cancelOut = rm.cancelRun(thirdRun!.id, 'user-stopped')
    expect(cancelOut.requested).toBe(true)
    expect(cancelOut.run?.status).toBe('cancelled')
    expect(as.get(id1)?.status).toBe('interrupted')

    as.dispose()
    expect(existsSync(jsonPath)).toBe(false)
    expect(runtime.getTask(`deleg_${id1}`)).toBeTruthy()
  })

  it('子代理后台长任务取消：RunManager.cancelRun 对 externalTruth 子代理 Run 调 interrupt 并落 cancelled', async () => {
    const runtime = makeStore()
    const rm = new RunManager(runtime)
    const as = new AsyncDelegationManager(new SubAgentRegistry(), {
      runtime,
      runner: async (_rec, signal) =>
        new Promise<string>((resolve) => {
          if (signal.aborted) resolve('aborted')
          else signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        })
    })
    rm.registerExternalCanceller((run, reason) => {
      const did = typeof run.meta?.delegationId === 'string' ? run.meta.delegationId : null
      return did ? as.interrupt(did, reason) : false
    })
    const did = as.dispatch('一直跑')
    await new Promise((r) => setTimeout(r, 20))
    const run = runtime.listRuns({ kind: 'subagent' }).find((r) => r.meta?.delegationId === did)
    expect(run?.status).toBe('running')
    const res = rm.cancelRun(run!.id, 'user-stopped')
    expect(res.requested).toBe(true)
    expect(res.run?.status).toBe('cancelled')
    expect(as.get(did)?.status).toBe('interrupted')
    as.dispose()
  })

  it('MissionStore 写入共享 RuntimeStore tasks 表（meta.source=mission），旧 mission/*.json 只读导入不改原文件', () => {
    const dir = tmpDir()
    const runtime = makeStore(join(dir, 'room', 'runtime.db'))
    const mDir = join(dir, 'mission')
    mkdirSync(mDir, { recursive: true })
    const legacyPath = join(mDir, 'legacy-m.json')
    const legacyContent = JSON.stringify({ id: 'legacy-m', goal: '历史目标', status: 'active', createdAt: 5, updatedAt: 5, iterationsUsed: 3, maxIterations: 10, segments: 1, attemptCount: 0, failureLimit: 2 })
    writeFileSync(legacyPath, legacyContent, 'utf-8')

    const ms = new MissionStore(dir, { runtime })
    ms.create('new-m', '新目标', { maxIterations: 15, failureLimit: 3 })
    ms.completeSegment('new-m', { usedThisSegment: 4, ok: false, error: '网络抖动', blockKind: 'transient' })
    expect(ms.get('legacy-m')?.goal).toBe('历史目标')
    expect(readFileSync(legacyPath, 'utf-8')).toBe(legacyContent)
    expect(ms.get('new-m')?.attemptCount).toBe(1)

    const row = runtime.getTask('new-m')
    expect(row?.meta?.source).toBe('mission')
    expect(row?.meta?.iterationsUsed).toBe(4)
    expect(row?.meta?.maxIterations).toBe(15)
    ms.close() // 外部共享 runtime 不因 MissionStore.close 被关闭
    expect(runtime.getTask('legacy-m')?.title).toBe('历史目标')
  })

  it('ROOM RoomRunShadow 投影带 externalTruth=true 与 planner Task 行，RunManager 取消路由到 stopAssignment 后两侧状态一致', async () => {
    const dir = tmpDir()
    const runtime = makeStore(join(dir, 'room', 'runtime.db'))
    const rm = new RunManager(runtime)
    const registry = new ExecutionRegistryStore(join(dir, 'room', 'execution', 'p.json'))
    const item = registry.enqueue({ windowSessionId: 'win-sess-1', plannerSessionId: 'planner-1', aiId: 1, instruction: '做件事', timeoutMs: 60000 })
    registry.transition(item.id, 'running')
    const shadow = new RoomRunShadow(registry, runtime)
    shadow.attach()
    await tick()

    const projected = runtime.getRun(item.id)
    expect(projected?.status).toBe('running')
    expect(projected?.meta?.externalTruth).toBe(true)
    expect(runtime.getTask('task_planner-1')).toBeTruthy()

    let stoppedBy: string | null = null
    rm.registerExternalCanceller((run) => {
      const aid = String(run.meta?.assignmentId ?? '')
      if (aid !== item.id) return false
      stoppedBy = aid
      // 外部真源停止：先把台账转终态，再由 shadow 同步投影
      registry.transition(aid, 'cancelled', { endReason: 'user-stopped' })
      return true
    })
    const out = rm.cancelRun(item.id, 'user-stopped')
    expect(stoppedBy).toBe(item.id)
    expect(out.run?.status).toBe('cancelled')
    expect(registry.get(item.id)?.status).toBe('cancelled')
    shadow.detach()
  })

  it('L8RunProjector：保留模板标题，llm/tool 节点映射 workflow-node，重跑取代未完结旧节点 Run，wf:completed 落 done', () => {
    const store = makeStore()
    const proj = new L8RunProjector(store)
    const listeners = new Set<(e: WorkflowEngineEvent) => void>()
    proj.attach({
      onEvent: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
    })
    const emit = (e: WorkflowEngineEvent): void => listeners.forEach((fn) => fn(e))

    emit({ type: 'wf:started', instanceId: 'i1', templateName: '研报流水线', mode: 'workflow' })
    emit({ type: 'wf:node_start', instanceId: 'i1', nodeId: 'n1', nodeName: '检索', nodeType: 'tool' })
    emit({ type: 'wf:node_start', instanceId: 'i1', nodeId: 'n1', nodeName: '检索重试', nodeType: 'tool' })
    emit({ type: 'wf:node_start', instanceId: 'i1', nodeId: 'n2', nodeName: '总结', nodeType: 'llm' })
    emit({ type: 'wf:node_done', instanceId: 'i1', nodeId: 'n2', output: 'ok' })
    emit({ type: 'wf:completed', instanceId: 'i1' })

    const task = store.getTask('wf_i1')!
    expect(task.title).toBe('L8 · 研报流水线')
    expect(task.status).toBe('done')
    const n1Runs = store.listRuns({ taskId: 'wf_i1' }).filter((r) => r.meta?.nodeId === 'n1')
    expect(n1Runs).toHaveLength(2)
    expect(n1Runs.every((r) => r.kind === 'workflow-node' && isTerminalRunStatus(r.status))).toBe(true)
    const n2Run = store.listRuns({ taskId: 'wf_i1' }).find((r) => r.meta?.nodeId === 'n2')!
    expect(n2Run.kind).toBe('workflow-node')
    expect(n2Run.status).toBe('succeeded')
    proj.detach()
  })
})

describe('ADR-50 ConversationTurnEngine 与 RunManager 集成', () => {
  it('注入 runManager 后每轮记录原生 Run、累加 token 用量；外部取消 Run 会中断流且终态不被覆盖', async () => {
    const dir = tmpDir()
    const store = makeStore(join(dir, 'room', 'runtime.db'))
    const rm = new RunManager(store)
    const { SessionStore } = await import('../electron/main/api/session-store')
    const sessionStore = new SessionStore(join(dir, 'sessions'))

    let cancelSelf = false
    const engine = new ConversationTurnEngine({
      configStore: { getEffective: () => ({ llm: { provider: 'openai', baseURL: 'https://api.test', model: 'm' } }) } as unknown as ConfigStore,
      sessionStore,
      buildInjectedMessages: async (msgs) => msgs,
      toolExecutorsRef: { current: [] },
      makeDistillCallbacks: () => ({}) as unknown as DistillCallbacks,
      rowIdRef: { current: 1 },
      writeRawMemoryForStream: () => {},
      runManager: rm,
      createLlmClient: () =>
        ({
          isLocalProvider: () => false,
          streamWithTools: async (
            _m: unknown,
            _t: unknown,
            cb: { onToken: (t: string) => void; onUsage?: (u: { inputTokens: number; outputTokens: number }) => void; onError?: (e: Error) => void },
            opts: { signal?: AbortSignal }
          ) => {
            cb.onUsage?.({ inputTokens: 40, outputTokens: 10 })
            if (cancelSelf) {
              const active = store.listNonTerminalRuns('chat')[0]
              if (active) rm.cancelRun(active.id, 'user-stopped')
              if (!opts.signal?.aborted) throw new Error('expected run signal aborted')
              return
            }
            cb.onToken('完成回复')
          }
        }) as unknown as LLMClient
    })

    const ok = await engine.runTurn({ text: '你好', sessionId: 's-ok', purpose: 'messaging' })
    expect(ok.status).toBe('completed')
    const chatRuns = store.listRuns({ kind: 'chat' })
    const okRun = chatRuns.find((r) => r.sessionId === 's-ok')!
    expect(okRun.status).toBe('succeeded')
    expect(okRun.usage?.inputTokens).toBe(40)
    expect(okRun.usage?.costUsd ?? null).toBeNull()

    cancelSelf = true
    const cancelled = await engine.runTurn({ text: '再跑一次然后取消', sessionId: 's-cancel', purpose: 'messaging' })
    expect(cancelled.status).toBe('interrupted')
    const cancelledRun = store.listRuns({ kind: 'chat' }).find((r) => r.sessionId === 's-cancel')!
    expect(cancelledRun.status).toBe('cancelled')
  })
})

describe('ADR-50 /api/runtime HTTP API（全局 Bearer 保护）', () => {
  it('无 token 401，带 Bearer token 可查询 tasks/runs/events 并取消运行中的 Run（独立随机端口）', async () => {
    const dir = tmpDir()
    const runtime = makeStore(join(dir, 'room', 'runtime.db'))
    const rm = new RunManager(runtime)
    runtime.upsertTask({ id: 'ht1', ownerSessionId: 's1', title: 'HTTP 任务', goalRef: 'g', status: 'active' })
    const h = rm.beginRun({ sessionId: 's1', taskId: 'ht1', kind: 'chat', inputRef: 'session:s1', idempotencyKey: 'h1' })

    const app = express()
    const secret = 'b2-test-secret-token'
    installAuthMiddleware(app, { getApiTokenSecret: () => secret })
    app.use(express.json())
    const hub = { store: runtime, runManager: rm } as unknown as import('../electron/main/runtime/runtime-hub').RuntimeHub
    installRuntimeHttpRoutes(app, { getDataRoot: () => dir, resolveHub: () => hub })

    const server = app.listen(0)
    cleanups.push(() => new Promise<void>((res) => server.close(() => res())))
    await new Promise<void>((res) => server.once('listening', () => res()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const base = `http://127.0.0.1:${port}`
    expect(port).not.toBe(62002)

    const noAuth = await fetch(`${base}/api/runtime/runs`)
    expect(noAuth.status).toBe(401)
    const badAuth = await fetch(`${base}/api/runtime/runs`, { headers: { Authorization: 'Bearer wrong' } })
    expect(badAuth.status).toBe(401)

    const auth = { Authorization: `Bearer ${secret}` }
    const runsRes = await fetch(`${base}/api/runtime/runs`, { headers: auth })
    expect(runsRes.status).toBe(200)
    const runsBody = (await runsRes.json()) as { runs: Array<{ id: string }> }
    expect(runsBody.runs.some((r) => r.id === h.runId)).toBe(true)

    const tasksBody = (await (await fetch(`${base}/api/runtime/tasks`, { headers: auth })).json()) as { tasks: Array<{ id: string }> }
    expect(tasksBody.tasks.some((t) => t.id === 'ht1')).toBe(true)

    const cancelRes = await fetch(`${base}/api/runtime/runs/${h.runId}/cancel`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'http-test-stop' })
    })
    expect(cancelRes.status).toBe(200)
    const cancelBody = (await cancelRes.json()) as { run: { status: string; endReason?: string } }
    expect(cancelBody.run.status).toBe('cancelled')
    expect(cancelBody.run.endReason).toBe('http-test-stop')
    expect(h.signal.aborted).toBe(true)

    const missing = await fetch(`${base}/api/runtime/runs/nonexistent`, { headers: auth })
    expect(missing.status).toBe(404)
  })
})
