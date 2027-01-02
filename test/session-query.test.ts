/**
 * session_query（会话查询）测试：会话是按普通文件查的只读数据。
 * 覆盖（用户 2026-12-25 定稿语义）：
 * 1. list ≈ 列目录：含 id/标题/绝对路径/规模，且不改变当前档案指针；
 * 2. get ≈ 分页 Read：offset/limit/nextOffset 正确，跨页可取全文；
 * 3. 写入动作（select/create/release/rename/update-summary）一律被拒，指针不变；
 * 4. 参数白名单：只透传查询参数。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { SessionQueryTool } from '../electron/main/tools/session-query'
import type { ToolContext } from '../electron/main/tools/base-tool'

interface QueryData {
  sessions?: Array<{ id: string; title: string; fileName?: string; filePath?: string; messageCount?: number }>
  activeInternalId?: string | null
  internalId?: string
  action?: string
  messages?: Array<{ role: string; content: string }>
  offset?: number
  limit?: number
  nextOffset?: number | null
  returnedMessages?: number
  messageCount?: number
}
interface QueryRes { ok: boolean; error?: string; data: QueryData }

const OWNER = 'sess_query_owner'
const TEST_DIR = join(tmpdir(), `session-query-${process.pid}-${Date.now()}`)
const makeStore = (): InternalSessionStore => new InternalSessionStore(() => join(TEST_DIR, 'sessions'))
const makeCtx = (store: InternalSessionStore): ToolContext =>
  ({ sessionId: OWNER, getInternalSessionStore: () => store }) as unknown as ToolContext

const run = (params: Record<string, unknown>, ctx: ToolContext): Promise<QueryRes> =>
  new SessionQueryTool().execute(params, ctx) as unknown as Promise<QueryRes>

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

/** 建一条带 n 条消息的档案，返回其 id */
async function seed(store: InternalSessionStore, title: string, n: number): Promise<string> {
  const s = store.create(OWNER, { title })
  await store.appendMessages(
    OWNER,
    s.id,
    Array.from({ length: n }, (_, i) => ({
      id: `m_${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `${title}-第${i}条`,
      createdAt: Date.now() + i
    }))
  )
  return s.id
}

describe('session_query：会话当普通文件查（只读）', () => {
  it('list 列目录：返回全部档案的标题/路径/规模，且不改当前档案', async () => {
    const store = makeStore()
    const a = await seed(store, '档案A', 2)
    await seed(store, '档案B', 1)
    store.setActive(OWNER, a)

    const res = await run({ action: 'list' }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(res.data.sessions?.length).toBe(2)
    const titles = res.data.sessions?.map((s) => s.title).sort()
    expect(titles).toEqual(['档案A', '档案B'])
    // 绝对路径 + 文件名（= 目录项），供 AI 直接 Read
    for (const item of res.data.sessions ?? []) {
      expect(item.filePath).toMatch(/\.json$/)
      expect(item.fileName).toMatch(/\.json$/)
    }
    // 只读：当前档案不受查询影响
    expect(store.getActive(OWNER)).toBe(a)
  })

  it('get 分页读原文：offset/limit 生效，nextOffset 可续读到全文', async () => {
    const store = makeStore()
    const id = await seed(store, '长档案', 5)

    const first = await run({ action: 'get', internalId: id, limit: 2 }, makeCtx(store))
    expect(first.ok).toBe(true)
    expect(first.data.returnedMessages).toBe(2)
    expect(first.data.nextOffset).toBe(2)
    expect(first.data.messages?.map((m) => m.content)).toEqual(['长档案-第0条', '长档案-第1条'])

    const second = await run({ action: 'get', internalId: id, offset: first.data.nextOffset!, limit: 10 }, makeCtx(store))
    expect(second.data.returnedMessages).toBe(3)
    expect(second.data.nextOffset).toBeNull()
    expect(second.data.messages?.[0].content).toBe('长档案-第2条')
  })

  it('写入动作全部被拒：select/create/release/rename/update-summary 都不改变指针', async () => {
    const store = makeStore()
    const a = await seed(store, '档案A', 1)
    const b = await seed(store, '档案B', 1)
    store.setActive(OWNER, a)

    for (const action of ['select', 'create', 'release', 'rename', 'update-summary']) {
      const res = await run({ action, internalId: b, title: 'x', summary: 'y' }, makeCtx(store))
      expect(res.ok).toBe(false)
      expect(res.error).toContain('只读')
    }
    expect(store.getActive(OWNER)).toBe(a)
  })

  it('参数白名单：混入的父会话/树形字段不透传（查询仍成功且无副作用）', async () => {
    const store = makeStore()
    const id = await seed(store, '档案A', 1)
    const res = await run({ action: 'get', internalId: id, parentId: 'is_hack', newTopic: true, sourceId: 'x' }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(res.data.messages?.length).toBe(1)
    expect(store.list(OWNER).length).toBe(1)
  })

  it('sql：只读查询索引库，行数受限，中文全文可命中', async () => {
    const store = makeStore()
    const a = await seed(store, '部署档案', 2)
    await seed(store, '闲聊档案', 1)
    store.setActive(OWNER, a)

    const all = await run({ action: 'sql', sql: 'select id,title,message_count from archives order by title' }, makeCtx(store))
    expect(all.ok).toBe(true)
    const rows = (all.data as unknown as { rows: Array<{ title: string; message_count: number }> }).rows
    expect(rows.map((r) => r.title).sort()).toEqual(['闲聊档案', '部署档案'].sort())
    expect(rows.find((r) => r.title === '部署档案')?.message_count).toBe(2)

    const fts = await run({ action: 'sql', sql: "select id from archives_fts where archives_fts match '部署档'" }, makeCtx(store))
    expect(fts.ok).toBe(true)
    expect((fts.data as unknown as { rows: Array<{ id: string }> }).rows).toEqual([{ id: a }])

    // trigram 不足 3 字不命中 → 用 LIKE 兜底（提示词同口径）
    const like = await run({ action: 'sql', sql: "select id from archives where title like '%部署%'" }, makeCtx(store))
    expect((like.data as unknown as { rows: Array<{ id: string }> }).rows).toEqual([{ id: a }])

    // limit 收口：最多返回请求行数
    const capped = await run({ action: 'sql', sql: 'select id from archives', limit: 1 }, makeCtx(store))
    expect((capped.data as unknown as { rows: unknown[]; truncated: boolean }).rows.length).toBe(1)
    expect((capped.data as unknown as { truncated: boolean }).truncated).toBe(true)
  })

  it('sql：写入/管理语句与多语句一律拒绝，库不变', async () => {
    const store = makeStore()
    await seed(store, '档案A', 1)
    for (const sql of [
      'delete from archives',
      'insert into archives (id) values (1)',
      'update archives set title = 1',
      'pragma table_info(archives)',
      'attach database \'x.db\' as x',
      'select 1; drop table archives'
    ]) {
      const res = await run({ action: 'sql', sql }, makeCtx(store))
      expect(res.ok).toBe(false)
    }
    const still = await run({ action: 'sql', sql: 'select count(*) as n from archives' }, makeCtx(store))
    expect((still.data as unknown as { rows: Array<{ n: number }> }).rows[0].n).toBe(1)
  })

  it('get 支持 sessionId 别名（与 internalId 等价，缺省 owner 为当前会话）', async () => {
    const store = makeStore()
    const id = await seed(store, '别名档案', 3)
    const res = await run({ action: 'get', sessionId: id, limit: 2 }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(res.data.internalId).toBe(id)
    expect(res.data.returnedMessages).toBe(2)
  })

  it('sql 支持显式 ownerSessionId：规划 AI 可跨窗口查指定执行会话的内部摘要库（默认仍回落当前会话）', async () => {
    const store = makeStore()
    await seed(store, '当前会话档案', 1)
    const execOwner = 's_exec_window_99'
    const execId = await (async () => {
      const s = store.create(execOwner, { title: '执行窗口摘要档' })
      await store.appendMessages(execOwner, s.id, [{ id: 'm0', role: 'user', content: '执行汇报', createdAt: 1 }])
      return s.id
    })()

    const mine = await run({ action: 'sql', sql: 'select title from archives' }, makeCtx(store))
    expect((mine.data as unknown as { rows: Array<{ title: string }> }).rows.map((r) => r.title)).toEqual(['当前会话档案'])

    const other = await run(
      { action: 'sql', ownerSessionId: execOwner, sql: 'select id,title from archives' },
      makeCtx(store)
    )
    expect(other.ok).toBe(true)
    const rows = (other.data as unknown as { rows: Array<{ id: string; title: string }> }).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: execId, title: '执行窗口摘要档' })
  })
})
