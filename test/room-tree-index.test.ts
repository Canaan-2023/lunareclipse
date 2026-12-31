/**
 * 承载会话树索引进提示词 + describeTreeIndex + 未绑定不规划回归（ADR-53 清理旧 landing 后保留现行测试）。
 *
 * 锁三条硬约束：
 * 1. 旧 landing 字段只记 dropped，不产生任何应用副作用或状态落点；
 * 2. 树索引只取「开启自主的那个承载会话」一棵，不回落到房间自持会话；
 * 3. 未绑定承载会话 = 不规划（不调模型，状态留痕）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createRoomRuntime,
  type RoomTimers,
  type TreeIndex
} from '../electron/main/room/runtime'
import { describeTreeIndex } from '../electron/main/bootstrap/room-runtime'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { indexDbPath } from '../electron/main/services/session-index'

function makeFakeTimers(): RoomTimers {
  return { setTimeout: () => 't0', clearTimeout: () => undefined }
}

/** 造一棵树索引（供注入断言用）；0.53.18 起只有承载会话这一棵 */
function tree(sessionId: string): TreeIndex {
  return {
    sessionId,
    activeId: null,
    indexFile: `/${sessionId}/ai/index.db`,
    sessions: [{ id: `is_${sessionId}`, title: '一条线', updatedAt: 1 }]
  }
}

function makeRt(
  reply: string,
  opts: { bindHost?: boolean } = {}
) {
  const prompts: string[] = []
  const askedTrees: string[] = []
  const rt = createRoomRuntime({
    collect: async () => ({ ok: true, text: '平台 win32' }),
    plan: async (prompt) => {
      prompts.push(prompt)
      return reply
    },
    allowedTools: () => ['read'],
    timers: makeFakeTimers(),
    listTreeSessions: (sid) => {
      askedTrees.push(sid)
      return tree(sid)
    }
  })
  if (opts.bindHost !== false) rt.setHostSession('chat-1')
  return { rt, prompts, askedTrees }
}

describe('现行规划契约：旧 landing 字段只记丢弃、不执行', () => {
  it('带 landing → 状态无 landing，note 明示已忽略', async () => {
    const { rt } = makeRt(JSON.stringify({ assignments: [], landing: { action: 'continue', internalId: 'is_a' } }))
    await rt.tick()
    expect((rt.getState() as unknown as Record<string, unknown>).landing).toBeUndefined()
    expect(rt.getState().lastPlan?.note).toContain('landing')
  })

  it('assignments 正常下发到执行窗口（plan 只派活不落地节点）', async () => {
    const dispatched: unknown[] = []
    const rt = createRoomRuntime({
      collect: async () => ({ ok: true, text: '平台 win32' }),
      plan: async () => JSON.stringify({ assignments: [{ target: 'new', title: '查资料', instruction: '查一下资料' }], control: 'wait' }),
      dispatchAssignments: (specs) => {
        dispatched.push(...specs)
        return specs.map((s) => ({ ok: true, target: s.target, windowSessionId: 's_exec_1' }))
      },
      allowedTools: () => [],
      timers: makeFakeTimers()
    })
    rt.setHostSession('chat-1')
    await rt.tick()
    expect(dispatched).toHaveLength(1)
    expect(rt.getState().lastPlan?.assignments).toHaveLength(1)
  })

  it('未绑定承载会话 → **不调模型**，状态留痕（不回落房间树）', async () => {
    const { rt, prompts, askedTrees } = makeRt(JSON.stringify({ assignments: [] }), { bindHost: false })
    await rt.tick()
    expect(prompts).toEqual([])
    expect(askedTrees).toEqual([])
    expect(rt.getState().lastPlan?.note).toContain('未绑定会话')
    expect(rt.getState().hostSessionId).toBeUndefined()
  })
})

describe('承载会话的树索引进提示词（只有一棵）', () => {
  it('绑定承载会话 → 只问承载会话，提示词只渲染一棵树', async () => {
    const { rt, prompts, askedTrees } = makeRt('{"assignments":[]}')
    await rt.tick()
    expect(askedTrees).toEqual(['chat-1'])
    expect(prompts[0]).toContain('【会话索引库】')
    expect(prompts[0]).toContain('/chat-1/ai/index.db')
    expect(prompts[0]).not.toContain('逆生树')
  })

  it('树为空 → 索引段显式说明「空」，不提示 landing', async () => {
    const rt = createRoomRuntime({
      collect: async () => ({ ok: true, text: '平台 win32' }),
      plan: async (prompt) => {
        expect(prompt).toContain('库是空的——后续对话会自动建立第一份档案')
        expect(prompt).not.toContain('landing create')
        return '{"assignments":[]}'
      },
      allowedTools: () => ['read'],
      timers: makeFakeTimers(),
      listTreeSessions: () => ({ sessionId: 'chat-1', activeId: null, indexFile: '/chat-1/ai/index.db', sessions: [] })
    })
    rt.setHostSession('chat-1')
    await rt.tick()
  })

  it('运行中不接受重新绑定（避免同一轮上下文突然换树）', async () => {
    const { rt } = makeRt('{"assignments":[]}')
    rt.start()
    expect(rt.isRunning()).toBe(true)
    rt.setHostSession('chat-2')
    expect(rt.getState().hostSessionId).toBe('chat-1')
    rt.stop()
  })
})

describe('describeTreeIndex：平铺目录只给索引库路径与当前档案', () => {
  let root = ''
  let store: InternalSessionStore
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'le-flat-index-'))
    store = new InternalSessionStore(() => root)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('空域：无会话、无落点，但仍有索引库路径', () => {
    expect(describeTreeIndex(store, 'room-base')).toEqual({
      sessionId: 'room-base', activeId: null,
      indexFile: indexDbPath(store, 'room-base'), sessions: []
    })
  })

  it('旧 parentId/gen/timeBranchId 不进入目录行，也不派生只读状态', async () => {
    const parent = store.create('room-base', { title: '父', summary: '不应注入' })
    const child = store.create('room-base', { title: '子', parentId: parent.id, gen: 2, summary: '也不注入' })
    await store.update('room-base', parent.id, { timeBranchId: child.id })
    store.setActive('room-base', child.id)
    const idx = describeTreeIndex(store, 'room-base')!
    expect(idx.activeId).toBe(child.id)
    expect(idx.sessions).toHaveLength(2)
    expect(Object.keys(idx.sessions[0]).sort()).toEqual(['id', 'title', 'updatedAt'])
    expect(idx.indexFile.endsWith('/index.db')).toBe(true)
  })
})

