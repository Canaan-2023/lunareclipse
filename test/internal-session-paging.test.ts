import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import type { InternalMessage } from '@shared/types'

const OWNER = 'sess_paging_owner'
const roots: string[] = []
function newStore(): InternalSessionStore {
  const root = mkdtempSync(join(tmpdir(), 'internal-session-page-'))
  roots.push(root)
  return new InternalSessionStore(() => root)
}
function messages(count: number): InternalMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
    content: `消息 ${i}`,
    createdAt: i + 1,
  }))
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('InternalSessionStore 分页与删除承接一致性', () => {
  it('getPage 从最新消息向更早方向分页，offset/nextOffset/hasMore 正确', () => {
    const store = newStore()
    const created = store.create(OWNER, { title: '长会话', messages: messages(120) })

    const p1 = store.getPage(OWNER, created.id, { offset: 0, limit: 50 })!
    expect(p1.totalMessages).toBe(120)
    expect(p1.messages.map((m) => m.id)).toEqual(messages(120).slice(70, 120).map((m) => m.id))
    expect(p1.nextOffset).toBe(50)
    expect(p1.hasMore).toBe(true)

    const p2 = store.getPage(OWNER, created.id, { offset: p1.nextOffset, limit: 50 })!
    expect(p2.messages.map((m) => m.id)).toEqual(messages(120).slice(20, 70).map((m) => m.id))
    expect(p2.nextOffset).toBe(100)
    expect(p2.hasMore).toBe(true)

    const p3 = store.getPage(OWNER, created.id, { offset: p2.nextOffset, limit: 50 })!
    expect(p3.messages.map((m) => m.id)).toEqual(messages(120).slice(0, 20).map((m) => m.id))
    expect(p3.nextOffset).toBe(120)
    expect(p3.hasMore).toBe(false)

    // limit 上限 200、offset 超出自动收敛
    const p4 = store.getPage(OWNER, created.id, { offset: 999, limit: 999 })!
    expect(p4.messages).toHaveLength(0)
    expect(p4.hasMore).toBe(false)
    expect(store.getPage(OWNER, 'not_exist', {})).toBeNull()
  })

  it('删除当前承接会话会清空 active 指针；删除非承接会话不影响指针', async () => {
    const store = newStore()
    const active = store.create(OWNER, { title: '当前承接' })
    const other = store.create(OWNER, { title: '其他会话' })

    expect(store.setActive(OWNER, active.id)).toBe(true)
    expect(store.getActive(OWNER)).toBe(active.id)

    await store.delete(OWNER, other.id)
    expect(store.getActive(OWNER)).toBe(active.id)

    await store.delete(OWNER, active.id)
    expect(store.getActive(OWNER)).toBeNull()
    expect(store.list(OWNER).map((s) => s.id)).not.toContain(active.id)
  })
})