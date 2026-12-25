import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { InternalSessionStore, internalSessionDateFolder } from '../electron/main/services/internal-session-store'
import { indexDbPath, querySessionIndex } from '../electron/main/services/session-index'
import { SessionSelectTool } from '../electron/main/tools/session-select'
import type { ToolContext } from '../electron/main/tools/base-tool'

interface SelectData {
  sessions?: Array<{ id: string; fileName?: string; filePath?: string; active?: boolean; summary?: string }>
  activeInternalId?: string | null
  internalId?: string
  action?: string
  summary?: string
  message?: string
  indexFile?: string
  title?: string
  messageCount?: number
  returnedMessages?: number
  omittedMessages?: number
  offset?: number
  nextOffset?: number | null
  messages?: Array<{ role: string; createdAt: number; content: string; truncated?: boolean }>
}
interface SelectRes { ok: boolean; error?: string; data: SelectData }

const exec = (tool: SessionSelectTool, params: Record<string, unknown>, ctx: ToolContext): Promise<SelectRes> =>
  tool.execute(params, ctx) as unknown as Promise<SelectRes>
const OWNER = 'sess_tool_owner'
const TEST_DIR = join(tmpdir(), `session-select-flat-${process.pid}-${Date.now()}`)
const makeStore = (): InternalSessionStore => new InternalSessionStore(() => join(TEST_DIR, 'sessions'))
const makeCtx = (store: InternalSessionStore, sessionId = OWNER): ToolContext =>
  ({ sessionId, getInternalSessionStore: () => store }) as unknown as ToolContext
const nine = (label: string): string => [
  `1. 用户的主要请求与意图：${label}`,
  '2. 关键技术概念：无',
  '3. 文件与代码段：无',
  '4. 错误与修复：无',
  '5. 问题解决：无',
  '6. 全部用户消息：无',
  '7. 待办任务：无',
  '8. 已完成工作：无',
  '9. 续接上下文：无'
].join('\n')

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

describe('平铺内部会话存储与承接指针', () => {
  it('新文件按创建日期分目录、日期内平铺；列表按创建时间倒序，不被后续更新改排', async () => {
    const store = makeStore()
    const parent = store.create(OWNER, { title: '旧会话' })
    await new Promise((r) => setTimeout(r, 5))
    const child = store.create(OWNER, { title: '新会话', parentId: parent.id, gen: 2, isTimeFork: true, timeSourceId: parent.id })
    expect(parent.filePath).toBe(`${internalSessionDateFolder(parent.createdAt)}/${parent.id}.json`)
    expect(child.filePath).toBe(`${internalSessionDateFolder(child.createdAt)}/${child.id}.json`)
    expect(existsSync(join(TEST_DIR, 'sessions', OWNER, 'ai', child.filePath))).toBe(true)
    await store.update(OWNER, parent.id, { summary: nine('后来更新') })
    expect(store.list(OWNER).map((s) => s.id)).toEqual([child.id, parent.id])
  })

  it('旧 NNG 嵌套文件不迁移、不删除，仍可 list/get/select', async () => {
    const store = makeStore()
    const nestedDir = join(TEST_DIR, 'sessions', OWNER, 'ai', 'legacy-root')
    mkdirSync(nestedDir, { recursive: true })
    const legacy = {
      id: 'is_legacy_nested', ownerSessionId: OWNER, title: '旧嵌套会话', summary: nine('旧会话'),
      createdAt: 1, updatedAt: 2, messages: [{ id: 'm1', role: 'user', content: '原文', createdAt: 1 }],
      totalChars: 2, cacheLocations: [], parentId: 'is_old_parent', timeBranchId: 'is_old_time'
    }
    const file = join(nestedDir, 'is_legacy_nested.json')
    writeFileSync(file, JSON.stringify(legacy), 'utf8')
    expect(store.list(OWNER)[0]?.filePath).toBe('legacy-root/is_legacy_nested.json')
    expect(store.get(OWNER, legacy.id)?.messages[0].content).toBe('原文')
    expect(store.setActive(OWNER, legacy.id)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('原文')
  })

  it('active 跨实例持久化，delete/deleteByOwner 同步清理', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A' })
    const b = store.create(OWNER, { title: 'B' })
    expect(store.setActive(OWNER, a.id)).toBe(true)
    expect(makeStore().getActive(OWNER)).toBe(a.id)
    await store.delete(OWNER, b.id)
    expect(store.getActive(OWNER)).toBe(a.id)
    await store.delete(OWNER, a.id)
    expect(store.getActive(OWNER)).toBeNull()
    store.setActive(OWNER, store.create(OWNER, { title: 'C' }).id)
    store.deleteByOwner(OWNER)
    expect(store.getActive(OWNER)).toBeNull()
  })
})

describe('SessionSelectTool 平铺选择与调查', () => {
  it('list/create/select 走通；create 永远新建空白平铺会话并切换承接', async () => {
    const store = makeStore()
    const old = store.create(OWNER, { title: '旧', content: '旧内容' })
    const tool = new SessionSelectTool()
    const created = await exec(tool, { action: 'create', title: '新主题', parentId: old.id, newTopic: false, summary: nine('新主题') }, makeCtx(store))
    expect(created.ok).toBe(true)
    const id = created.data.internalId!
    const session = store.get(OWNER, id)!
    expect(session.filePath).toBe(`${internalSessionDateFolder(session.createdAt)}/${id}.json`)
    expect(session.messages).toEqual([])
    expect(session.parentId).toBeUndefined()
    expect(session.gen).toBeUndefined()
    expect(store.getActive(OWNER)).toBe(id)

    const selected = await exec(tool, { action: 'select', internalId: old.id }, makeCtx(store))
    expect(selected.ok).toBe(true)
    expect(store.getActive(OWNER)).toBe(old.id)
    const listed = await exec(tool, { action: 'list' }, makeCtx(store))
    expect(listed.data.sessions).toHaveLength(2)
    expect(listed.data.sessions?.every((s) => s.fileName === `${s.id}.json`)).toBe(true)
    expect(listed.data.sessions?.find((s) => s.id === old.id)?.active).toBe(true)
  })

  it('旧 timeBranchId/parentId 只是历史元数据，不再拒绝 select/update/rename', async () => {
    const store = makeStore()
    const old = store.create(OWNER, { title: '旧树节点', parentId: 'is_old', gen: 4, timeSourceId: 'is_time', isTimeFork: true })
    await store.update(OWNER, old.id, { timeBranchId: 'is_next' })
    const tool = new SessionSelectTool()
    expect((await exec(tool, { action: 'select', internalId: old.id }, makeCtx(store))).ok).toBe(true)
    expect((await exec(tool, { action: 'update-summary', internalId: old.id, summary: nine('改后') }, makeCtx(store))).ok).toBe(true)
    expect((await exec(tool, { action: 'rename', internalId: old.id, title: '平铺节点' }, makeCtx(store))).ok).toBe(true)
    expect(store.getActive(OWNER)).toBe(old.id)
  })

  it('get 按 offset/limit 分页并返回消息全文，不隐式修改承接', async () => {
    const store = makeStore()
    const selected = store.create(OWNER, { title: '承接' })
    store.setActive(OWNER, selected.id)
    const target = store.create(OWNER, { title: '调查目标', summary: nine('调查') })
    const long = '原文'.repeat(5000)
    await store.appendMessages(OWNER, target.id, [
      { id: 'm1', role: 'user', content: '第一条', createdAt: 1 },
      { id: 'm2', role: 'assistant', content: long, createdAt: 2 },
      { id: 'm3', role: 'user', content: '第三条', createdAt: 3 }
    ])
    const tool = new SessionSelectTool()
    const page = await exec(tool, { action: 'get', internalId: target.id, offset: 1, limit: 1 }, makeCtx(store))
    expect(page.ok).toBe(true)
    expect(page.data.messageCount).toBe(3)
    expect(page.data.returnedMessages).toBe(1)
    expect(page.data.offset).toBe(1)
    expect(page.data.nextOffset).toBe(2)
    expect(page.data.messages?.[0].content).toBe(long)
    expect(page.data.messages?.[0].truncated).toBeUndefined()
    expect(store.getActive(OWNER)).toBe(selected.id)
  })

  it('list/get 可调查当前账号其他 AI 的用户与内部会话，跨 AI 只读且不改当前承接', async () => {
    const currentRoot = join(TEST_DIR, 'account', 'sessions', 'U1', 'AI1')
    const otherRoot = join(TEST_DIR, 'account', 'sessions', 'U1', 'AI2')
    const store = new InternalSessionStore(() => currentRoot)
    const active = store.create(OWNER, { title: '当前承接' })
    store.setActive(OWNER, active.id)
    mkdirSync(join(otherRoot, 'other_owner', 'user'), { recursive: true })
    writeFileSync(join(otherRoot, 'other_owner', 'user', 'meta.json'), JSON.stringify({ id: 'other_owner', title: 'AI2 用户', shardCount: 1 }), 'utf8')
    writeFileSync(join(otherRoot, 'other_owner', 'user', '1.json'), JSON.stringify([{ role: 'user', content: 'AI2 用户原文' }]), 'utf8')
    mkdirSync(join(otherRoot, 'other_owner', 'ai'), { recursive: true })
    writeFileSync(join(otherRoot, 'other_owner', 'ai', 'is_other.json'), JSON.stringify({
      id: 'is_other', ownerSessionId: 'other_owner', title: 'AI2 内部', summary: nine('其他 AI'),
      createdAt: 1, updatedAt: 2, messages: [{ id: 'm', role: 'user', content: '跨 AI 完整原文', createdAt: 1 }],
      totalChars: 8, cacheLocations: [], filePath: 'is_other.json'
    }), 'utf8')
    const ctx = { sessionId: OWNER, getInternalSessionStore: () => store, paths: { sessions: currentRoot } } as unknown as ToolContext
    const tool = new SessionSelectTool()
    const listed = await exec(tool, { action: 'list' }, ctx)
    expect(listed.ok).toBe(true)
    expect(listed.data.sessions?.some((s) => s.id === 'other_owner')).toBe(true)
    expect(listed.data.sessions?.some((s) => s.id === 'is_other')).toBe(true)
    const page = await exec(tool, { action: 'get', internalId: 'is_other', ownerSessionId: 'other_owner', aiId: 2, kind: 'internal' }, ctx)
    expect(page.ok).toBe(true)
    expect(page.data.messages?.[0].content).toBe('跨 AI 完整原文')
    expect(store.getActive(OWNER)).toBe(active.id)
    const crossSelect = await exec(tool, { action: 'select', internalId: 'is_other', ownerSessionId: 'other_owner', aiId: 2 }, ctx)
    expect(crossSelect.ok).toBe(false)
    expect(store.getActive(OWNER)).toBe(active.id)
  })

  it('tree/merge/reparent 入口全部停用', async () => {
    const store = makeStore()
    const a = store.create(OWNER, { title: 'A' })
    const b = store.create(OWNER, { title: 'B' })
    const tool = new SessionSelectTool()
    for (const action of ['tree', 'merge', 'reparent']) {
      const res = await exec(tool, { action, internalId: a.id, sourceId: b.id, parentId: b.id }, makeCtx(store))
      expect(res.ok).toBe(false)
      expect(res.error).toContain('停用')
    }
  })

  it('release 只清指针；系统下轮按最近承接回退，不在工具内新建', async () => {
    const store = makeStore()
    const session = store.create(OWNER, { title: 'A' })
    store.setActive(OWNER, session.id)
    const tool = new SessionSelectTool()
    const res = await exec(tool, { action: 'release' }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(store.getActive(OWNER)).toBeNull()
    expect(store.list(OWNER)).toHaveLength(1)
  })
})

describe('index.db 会话索引库（SQLite 派生视图）', () => {
  const rows = (db: string, sql: string): Array<Record<string, unknown>> => {
    const r = querySessionIndex(db, sql)
    if (!r.ok) throw new Error(r.error)
    return r.rows as Array<Record<string, unknown>>
  }

  it('mutation 后同步：完整摘要、文件名、绝对路径、时间与规模都在库里', async () => {
    const store = makeStore()
    const fullSummary = `${nine('完整索引')}\n${'保留'.repeat(3000)}`
    const session = store.create(OWNER, { title: '索引会话', summary: fullSummary, content: '消息原文' })
    store.setActive(OWNER, session.id)
    const db = indexDbPath(store, OWNER)
    expect(existsSync(db)).toBe(true)

    const [row] = rows(db, 'select * from archives')
    expect(row.summary).toBe(fullSummary)
    expect(String(row.file_path)).toContain(`${session.id}.json`)
    expect(row.abs_path).toBe(store.absFilePath(OWNER, session.filePath))
    expect(row.message_count).toBe(1)
    expect(row.total_chars).toBe(session.totalChars)
    expect(row.created_at).toBe(session.createdAt)
    expect(row.updated_at).toBe(session.updatedAt)
    expect(row.is_active).toBe(1)
    // 旧 markdown 目录不再生成
    expect(existsSync(join(TEST_DIR, 'sessions', OWNER, 'ai', 'INDEX.md'))).toBe(false)

    await store.update(OWNER, session.id, { title: '改名后' })
    expect(rows(db, 'select title from archives')[0].title).toBe('改名后')
    // 中文子串全文检索（trigram）
    expect(rows(db, "select id from archives_fts where archives_fts match '完整索引'").length).toBe(1)

    await store.delete(OWNER, session.id)
    expect(rows(db, 'select id from archives').length).toBe(0)
  })
})
