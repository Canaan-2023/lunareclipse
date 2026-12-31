/**
 * 任务 2 回归：编辑重发 / 重新生成同步内部会话
 * - supersedeFromOwner：从最早命中删到档末（含附注），删除后续续档，承接指针指回命中档，刷新索引库
 * - 被删 id 不进 rewindDeletedIds；appendMessages 同 id 覆盖旧消息
 * - 层入口 resolveStreamSessionContext 装载前执行清理
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { createInternalSessionLayer } from '../electron/main/api/internal-session'
import { indexDbPath } from '../electron/main/services/session-index'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { InternalMessage } from '@shared/types'
import { existsSync } from 'fs'

const OWNER = 'sess_supersede_1'
const TEST_DIR = join(tmpdir(), `internal-session-supersede-${process.pid}-${Date.now()}`)

const msg = (id: string, role: 'user' | 'assistant' | 'note', content: string): InternalMessage => ({
  id,
  role,
  content,
  createdAt: 1
})

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function makeStore(): InternalSessionStore {
  return new InternalSessionStore(() => join(TEST_DIR, 'sessions'))
}

describe('InternalSessionStore.supersedeFromOwner', () => {
  it('从最早命中删到档末（含附注），删除后续续档，指针指回命中档并刷新索引库', async () => {
    const store = makeStore()
    const a = store.create(OWNER, {
      title: 'A',
      messages: [msg('u1', 'user', '问1'), msg('a1', 'assistant', '答1'), msg('u2', 'user', '旧问2'), msg('a2', 'assistant', '旧答2'), msg('note1', 'note', '【附注】')]
    })
    const b = store.create(OWNER, {
      title: 'B',
      sourceId: a.id,
      messages: [msg('u3', 'user', '问3'), msg('a3', 'assistant', '答3')]
    })
    store.setActive(OWNER, b.id, 'auto')

    const res = await store.supersedeFromOwner(OWNER, ['u2'])
    expect(res).toEqual({ hitSessionId: a.id, removedMessages: 3, deletedSessions: 1 })

    const afterA = store.get(OWNER, a.id)!
    expect(afterA.messages.map((m) => m.id)).toEqual(['u1', 'a1'])
    expect(store.get(OWNER, b.id)).toBeNull()
    expect(store.getActive(OWNER)).toBe(a.id)
    // 索引库已刷新：archives 里不再有 B
    const db = indexDbPath(store, OWNER)
    expect(existsSync(db)).toBe(true)
  })

  it('多处命中时从最早（祖先链更浅/更早）那档开始删', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A', messages: [msg('u1', 'user', 'q1'), msg('a1', 'assistant', 'r1')] })
    const b = store.create(OWNER, {
      title: 'B',
      sourceId: a.id,
      messages: [msg('u2', 'user', 'q2'), msg('a2', 'assistant', 'r2')]
    })
    store.setActive(OWNER, b.id, 'auto')
    const res = await store.supersedeFromOwner(OWNER, ['a2', 'u1'])
    // u1 在 A（祖先）更早：A 从 u1 起全部删掉，B 作为后续续档整体删除
    expect(res.hitSessionId).toBe(a.id)
    expect(store.get(OWNER, a.id)!.messages).toEqual([])
    expect(store.get(OWNER, b.id)).toBeNull()
    expect(store.getActive(OWNER)).toBe(a.id)
  })

  it('未命中任何消息：不做任何改动', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A', messages: [msg('u1', 'user', 'q1')] })
    store.setActive(OWNER, a.id, 'auto')
    const res = await store.supersedeFromOwner(OWNER, ['nope'])
    expect(res).toEqual({ hitSessionId: null, removedMessages: 0, deletedSessions: 0 })
    expect(store.get(OWNER, a.id)!.messages.map((m) => m.id)).toEqual(['u1'])
  })
})

describe('appendMessages：同 id 覆盖 + 被替换 id 不被 rewind 黑名单拦截', () => {
  it('同一 id 再次写入覆盖旧消息而不是出现两条', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A', messages: [msg('u1', 'user', '旧内容'), msg('a1', 'assistant', '旧答')] })
    await store.appendMessages(OWNER, a.id, [msg('u1', 'user', '新内容'), msg('a2', 'assistant', '新答')])
    const list = store.get(OWNER, a.id)!.messages
    expect(list.map((m) => m.id)).toEqual(['u1', 'a1', 'a2'])
    expect(list[0].content).toBe('新内容')
  })

  it('supersede 删除的 id 不进 rewindDeletedIds：随后同 id 新消息正常写入', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A', messages: [msg('u1', 'user', '旧内容'), msg('a1', 'assistant', '旧答')] })
    store.setActive(OWNER, a.id, 'auto')
    await store.supersedeFromOwner(OWNER, ['u1'])
    await store.appendMessages(OWNER, a.id, [msg('u1', 'user', '编辑后的新内容'), msg('a1', 'assistant', '新答')])
    const list = store.get(OWNER, a.id)!.messages
    expect(list.map((m) => m.id)).toEqual(['u1', 'a1'])
    expect(list[0].content).toBe('编辑后的新内容')
    expect(list[1].content).toBe('新答')
  })
})

describe('resolveStreamSessionContext：装载前同步清理并返回清理后的档案上下文', () => {
  it('supersededIds 命中后，装载的是截断后的原档（无后续续档）', async () => {
    const root = join(TEST_DIR, 'root')
    mkdirSync(root, { recursive: true })
    const store = makeStore()
    const a = store.create(OWNER, {
      title: 'A',
      messages: [msg('u1', 'user', '保留的问题'), msg('a1', 'assistant', '保留的回答'), msg('u2', 'user', '旧问题'), msg('a2', 'assistant', '旧回答')]
    })
    const b = store.create(OWNER, {
      title: 'B',
      sourceId: a.id,
      messages: [msg('u3', 'user', '后续问题'), msg('a3', 'assistant', '后续回答')]
    })
    store.setActive(OWNER, b.id, 'auto')
    const layer = createInternalSessionLayer({
      configStore: { get: () => ({ llm: { model: 'gpt-test' } }) } as unknown as ConfigStore,
      sessionStore: { getDir: () => join(TEST_DIR, 'sessions') } as unknown as SessionStore,
      sharedInternalSessionStore: store,
      toolCtx: { paths: { root } } as unknown as ToolContext,
      makeLlmClient: (() => ({ isReady: () => false })) as never
    })
    const r = await layer.resolveStreamSessionContext({
      opts: undefined,
      sessionId: OWNER,
      messages: [{ id: 'u2', role: 'user', content: '编辑后的新问题', createdAt: 9 }],
      activeInternalContext: null,
      supersededIds: ['u2']
    })
    expect(r.activeInternalContext?.internalId).toBe(a.id)
    expect(store.get(OWNER, b.id)).toBeNull()
    const ids = r.sessionContext!.anchorMessages.map((m) => m.id)
    expect(ids).toContain('u1')
    expect(ids).not.toContain('u2')
    expect(ids).not.toContain('u3')
  })
})