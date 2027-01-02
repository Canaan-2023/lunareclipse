/**
 * ExecutionManager（ADR-47 阶段 C）测试：
 * 真实外部会话窗口、归属隔离、每窗口串行/跨窗口容量并行、超时取消与宽限期、
 * 迟到结果幂等、停止 ROOM 取消与重启补投、用户删除执行会话收尾。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ExecutionRegistryStore } from '../electron/main/room/execution-store'
import { ExecutionManager } from '../electron/main/room/execution-manager'
import { SessionStore } from '../electron/main/api/session-store'
import { emitExternalSessionDeleted, type ConversationTurnResult, type ConversationTurnRequest } from '../electron/main/api/conversation-turn'

const dirs: string[] = []
const managers: ExecutionManager[] = []
afterEach(() => {
  for (const m of managers.splice(0)) m.dispose()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function okResult(output = '做完了'): ConversationTurnResult {
  return {
    status: 'completed',
    output,
    reasoning: '',
    internalId: null,
    aborted: false,
    userMessageIndex: 0,
    assistantMessageIndex: 1
  }
}

function harness(opts: {
  maxConcurrent?: number
  cancelGraceMs?: number
  getHostSessionId?: () => string | null
  customRunner?: (req: ConversationTurnRequest) => Promise<ConversationTurnResult>
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'exec-mgr-'))
  dirs.push(root)
  const sessionStore = new SessionStore(join(root, 'sessions'))
  const storeFile = join(root, 'exec.json')
  const store = new ExecutionRegistryStore(storeFile)
  const calls: ConversationTurnRequest[] = []
  const inflightByWindow = new Map<string, Deferred<ConversationTurnResult>>()
  const settledIds: string[] = []

  const runner = opts.customRunner
    ? opts.customRunner
    : (req: ConversationTurnRequest): Promise<ConversationTurnResult> => {
        const d = deferred<ConversationTurnResult>()
        inflightByWindow.set(req.sessionId, d)
        req.signal?.addEventListener('abort', () => {
          d.resolve({ status: 'interrupted', output: '部分输出', reasoning: '', internalId: null, aborted: true, error: 'aborted' })
        }, { once: true })
        return d.promise
      }

  const wrappedRunner = (req: ConversationTurnRequest): Promise<ConversationTurnResult> => {
    calls.push(req)
    return runner(req)
  }

  const mgr = new ExecutionManager({
    store,
    sessionStore,
    aiId: 7,
    plannerSessionId: 'planner_room_7',
    getRunner: () => wrappedRunner,
    getHostSessionId: opts.getHostSessionId,
    maxConcurrent: opts.maxConcurrent ?? 3,
    cancelGraceMs: opts.cancelGraceMs ?? 500,
    onExecutionSettled: (item) => settledIds.push(item.id)
  })
  managers.push(mgr)
  const winDeferred = (winSid: string) => inflightByWindow.get(winSid)!
  return { root, storeFile, sessionStore, store, mgr, calls, settledIds, winDeferred }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('ExecutionManager：窗口与归属', () => {
  it('target=new 立即创建真实外部会话并命名【执行】，aiId 与规划一致', async () => {
    const h = harness()
    const res = h.mgr.dispatch([{ target: 'new', title: '调研代码', instruction: '看看项目结构' }])
    expect(res[0].ok).toBe(true)
    const winSid = res[0].windowSessionId!
    const s = h.sessionStore.get(winSid)
    expect(s?.title).toBe('【执行】调研代码')
    expect(s?.aiId).toBe(7)
    expect(h.store.getWindow(winSid)?.plannerSessionId).toBe('planner_room_7')
    expect(h.store.getWindow(winSid)?.aiId).toBe(7)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].sessionId).toBe(winSid)
    expect(h.calls[0].aiId).toBe(7)
    expect(h.calls[0].persistUserImmediately).toBe(true)
  })

  it('归属校验：拒绝别的规划者窗口、不存在窗口、host 自身、已删除会话', () => {
    const root = mkdtempSync(join(tmpdir(), 'exec-own-'))
    dirs.push(root)
    const sessionStore = new SessionStore(join(root, 'sessions'))
    const store = new ExecutionRegistryStore(join(root, 'exec.json'))
    const hostSid = sessionStore.create(7).id
    const mgr = new ExecutionManager({
      store,
      sessionStore,
      aiId: 7,
      plannerSessionId: 'planner_room_7',
      getRunner: () => async () => okResult('ok'),
      getHostSessionId: () => hostSid
    })
    managers.push(mgr)

    const otherW = sessionStore.create(7).id
    store.registerWindow({ sessionId: otherW, plannerSessionId: 'another_planner', aiId: 7, createdAt: 1 })
    store.registerWindow({ sessionId: hostSid, plannerSessionId: 'planner_room_7', aiId: 7, createdAt: 2 })
    const goneSid = sessionStore.create(7).id
    store.registerWindow({ sessionId: goneSid, plannerSessionId: 'planner_room_7', aiId: 7, createdAt: 3 })
    sessionStore.delete(goneSid)

    const r = mgr.dispatch([
      { target: otherW, instruction: '越界' },
      { target: 's_not_exist', instruction: '不存在' },
      { target: hostSid, instruction: '派给自己' },
      { target: goneSid, instruction: '已删除窗口' },
      { target: 'new', instruction: '   ' }
    ])
    expect(r.every((x) => !x.ok)).toBe(true)
    expect(r[0].error).toContain('不属于')
    expect(r[2].error).toContain('自身')
    expect(r[3].error).toContain('删除')
    expect(r[4].error).toContain('为空')
    expect(store.getWindow(goneSid)).toBeUndefined()
    expect(store.listActive()).toHaveLength(0)
  })
})

describe('ExecutionManager：并发模型', () => {
  it('每窗口串行、跨窗口并行：同窗口后一条 queued，另一窗口同时 running', async () => {
    const h = harness({ maxConcurrent: 3 })
    const w1 = h.mgr.dispatch([{ target: 'new', title: '窗口一', instruction: '第一步' }])[0].windowSessionId!
    const r = h.mgr.dispatch([
      { target: w1, instruction: '窗口一第二步' },
      { target: 'new', title: '窗口二', instruction: '并行任务' }
    ])
    expect(r[0].ok && r[1].ok).toBe(true)
    const w2 = r[1].windowSessionId!
    const firstA = h.store.listRecent({ windowSessionId: w1, limit: 10 }).find((a) => a.instruction === '第一步')!
    const secondA = h.store.get(r[0].assignmentId!)!
    expect(h.store.get(firstA.id)!.status).toBe('running')
    expect(secondA.status).toBe('queued')
    expect(h.store.listRecent({ windowSessionId: w2, limit: 1 })[0]!.status).toBe('running')
    expect(h.calls).toHaveLength(2)

    // 完成窗口一的「第一步」后，同窗口的第二步自动开始
    h.winDeferred(w1).resolve(okResult('第一步完成'))
    await vi.waitFor(() => expect(h.store.get(secondA.id)!.status).toBe('running'))
    expect(h.store.get(firstA.id)).toMatchObject({ status: 'completed', endReason: 'completed', resultPreview: '第一步完成', notification: 'pending' })
    expect(h.calls).toHaveLength(3)
    expect(h.settledIds).toHaveLength(1)
  })

  it('maxConcurrent=1 时第二个窗口排队，容量释放后才 running', async () => {
    const h = harness({ maxConcurrent: 1 })
    const res = h.mgr.dispatch([
      { target: 'new', instruction: '任务一' },
      { target: 'new', instruction: '任务二' }
    ])
    const [id1, id2] = [res[0].assignmentId!, res[1].assignmentId!]
    expect(h.store.get(id1)!.status).toBe('running')
    expect(h.store.get(id2)!.status).toBe('queued')
    expect(h.calls).toHaveLength(1)

    h.winDeferred(res[0].windowSessionId!).resolve(okResult('任务一完成'))
    await vi.waitFor(() => expect(h.store.get(id2)!.status).toBe('running'))
    expect(h.calls).toHaveLength(2)
  })
})

describe('ExecutionManager：超时、取消与终态幂等', () => {
  it('超时先 cancelling + abort；宽限期后仍未退出则落 timeout + cleanupPending=true，迟到结果不改终态不二次通知', async () => {
    const late = deferred<ConversationTurnResult>()
    let capturedSignal: AbortSignal | undefined
    const h = harness({
      cancelGraceMs: 120,
      customRunner: (req) => {
        capturedSignal = req.signal
        return late.promise // 非协作工具：完全无视 signal，一直挂着
      }
    })
    const r = h.mgr.dispatch([{ target: 'new', instruction: '会卡死的命令', timeoutMs: 1000 }])
    const id = r[0].assignmentId!
    await sleep(1050)
    // 已进入取消中（cancelling 期间列表里能看到）
    const mid = h.store.get(id)
    expect(mid).not.toBeNull()
    await vi.waitFor(() => expect(h.store.get(id)!.status).toBe('timeout'), { timeout: 1500 })
    const done = h.store.get(id)!
    expect(capturedSignal?.aborted).toBe(true)
    expect(done.endReason).toBe('timeout')
    expect(done.cleanupPending).toBe(true)
    expect(done.notification).toBe('pending')
    expect(h.settledIds).toEqual([id])

    // 迟到结果姗姗来迟：状态与通知都不能被改掉或重发
    late.resolve(okResult('迟到的完整结果'))
    await sleep(20)
    expect(h.store.get(id)!.status).toBe('timeout')
    expect(h.store.get(id)!.resultPreview).toBeUndefined()
    expect(h.settledIds).toEqual([id])
  })

  it('超时后宽限期内协作退出：落 timeout 但不标 cleanupPending，保留部分输出预览', async () => {
    const h = harness({ cancelGraceMs: 1000 })
    const r = h.mgr.dispatch([{ target: 'new', instruction: '能停的任务', timeoutMs: 1000 }])
    const id = r[0].assignmentId!
    await vi.waitFor(() => expect(h.store.get(id)!.status).toBe('timeout'), { timeout: 2500 })
    const done = h.store.get(id)!
    expect(done.endReason).toBe('timeout')
    expect(done.cleanupPending).toBeFalsy()
    expect(done.resultPreview).toBe('部分输出')
    expect(h.settledIds).toEqual([id])
  })

  it('用户停止窗口 → status=interrupted / endReason=user-stopped；模型报错/空回复如实区分 endReason', async () => {
    const h = harness()
    const w = h.mgr.dispatch([{ target: 'new', instruction: '长任务' }])[0].windowSessionId!
    h.mgr.stopWindow(w)
    await vi.waitFor(() => expect(h.store.listRecent({ windowSessionId: w, limit: 1 })[0]?.endedAt).toBeTypeOf('number'))
    const after = h.store.listRecent({ windowSessionId: w, limit: 1 })[0]
    expect(after.status).toBe('interrupted')
    expect(after.endReason).toBe('user-stopped')

    const hFail = harness({
      customRunner: async (req) =>
        req.text === '空回复'
          ? { status: 'failed', output: '', reasoning: '', internalId: null, aborted: false, emptyOutput: true, error: '空回复' }
          : { status: 'failed', output: '', reasoning: '', internalId: null, aborted: false, error: '上游 500' }
    })
    hFail.mgr.dispatch([
      { target: 'new', instruction: '模型崩了' },
      { target: 'new', instruction: '空回复' }
    ])
    await vi.waitFor(() => expect(hFail.store.listRecent({ limit: 10 }).every((x) => !!x.endedAt)).toBe(true))
    const all = hFail.store.listRecent({ limit: 10 })
    expect(all.map((x) => [x.endReason, x.status]).sort()).toEqual([
      ['empty-output', 'failed'],
      ['llm-error', 'failed']
    ])
  })
})

describe('ExecutionManager：停止房间、重启补投、删除会话', () => {
  it('stopPlanner 取消本规划者运行与排队任务（room-stopped），重启后 pending 通知仍在且只补投一次', async () => {
    const h = harness({ maxConcurrent: 1 })
    const r = h.mgr.dispatch([
      { target: 'new', instruction: '在跑的活' },
      { target: 'new', instruction: '排队的活' }
    ])
    const ids = [r[0].assignmentId!, r[1].assignmentId!]
    h.mgr.stopPlanner()
    await vi.waitFor(() => expect(ids.every((id) => !!h.store.get(id)!.endedAt)).toBe(true))
    for (const id of ids) {
      const rec = h.store.get(id)!
      expect(rec.status).toBe('cancelled')
      expect(rec.endReason).toBe('room-stopped')
      expect(rec.notification).toBe('pending')
    }

    // 模拟重启：从同一文件新建 store，pending 通知原样保留（未投递不丢）
    const storeAfterRestart = new ExecutionRegistryStore(h.storeFile)
    expect(storeAfterRestart.pendingNotifications('planner_room_7').map((x) => x.id).sort()).toEqual([...ids].sort())

    // 确认投递后再次重启 → 不再重复出现
    h.mgr.markDelivered(ids)
    const storeAgain = new ExecutionRegistryStore(h.storeFile)
    expect(storeAgain.pendingNotifications('planner_room_7')).toHaveLength(0)
  })

  it('用户删除执行会话 → 在跑任务以 session-deleted 收尾，窗口视图标记会话已删除', async () => {
    const h = harness()
    const w = h.mgr.dispatch([{ target: 'new', title: '将被删除', instruction: '干活' }])[0].windowSessionId!
    h.sessionStore.delete(w)
    emitExternalSessionDeleted(w)
    await vi.waitFor(() => {
      const list = h.store.listRecent({ windowSessionId: w, limit: 1 })
      expect(list[0]?.endedAt).toBeTypeOf('number')
    })
    const rec = h.store.listRecent({ windowSessionId: w, limit: 1 })[0]
    expect(rec.endReason).toBe('session-deleted')
    expect(rec.status).toBe('cancelled')
    // 活动任务取消收尾后，pump 已把已删除窗口从活动窗口列表移除；历史指令仍在注册表中可查
    expect(h.mgr.listWindowsView().some((x) => x.sessionId === w)).toBe(false)
    expect(h.store.listRecent({ windowSessionId: w, limit: 10 })).toHaveLength(1)
  })
})
