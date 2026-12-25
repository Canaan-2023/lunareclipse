import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { createInternalSessionLayer, type InternalSessionLayer, type InternalSessionJob } from '../electron/main/api/internal-session'
import { InternalSessionStore, internalSessionDateFolder } from '../electron/main/services/internal-session-store'
import { indexDbPath } from '../electron/main/services/session-index'
import { DEFAULT_MONITOR_CONFIG } from '../electron/main/monitor/monitor-config'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage, InternalSession } from '@shared/types'

const OWNER = 'sess_owner_1'
const MODEL = 'qwen2.5-72b-instruct'
const TEST_DIR = join(tmpdir(), `internal-session-flat-${process.pid}-${Date.now()}`)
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

type ReplyKind = 'summary' | 'inheritance'
type ReplyValue = string | Error | (() => string | Promise<string>)
interface Harness {
  layer: InternalSessionLayer
  store: InternalSessionStore
  calls: Array<{ kind: ReplyKind; system: string; user: string }>
  countOf: (kind: ReplyKind) => number
  setReply: (kind: ReplyKind, value: ReplyValue) => void
  clientFactory: ReturnType<typeof vi.fn>
  writeMonitor: (cfg: unknown) => void
}

function mkMessage(patch: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'm1', role: 'user', content: '内容', createdAt: 1725000000000, ...patch }
}
function mkInternal(patch: Partial<InternalSession> = {}): InternalSession {
  const now = 1725000000000
  return {
    id: 'is_1', ownerSessionId: OWNER, title: '会话一', summary: '', createdAt: now, updatedAt: now,
    messages: [], totalChars: 0, cacheLocations: [], filePath: 'is_1.json', ...patch
  }
}

function createHarness(opts: { isReady?: () => boolean; rawMaxChars?: number } = {}): Harness {
  const root = join(TEST_DIR, 'root')
  const dataDir = join(TEST_DIR, 'sessions')
  mkdirSync(join(root, '.memory_workflow'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const store = new InternalSessionStore(() => dataDir)
  const replies: Record<ReplyKind, ReplyValue> = {
    summary: JSON.stringify({ summary: nine('常态摘要') }),
    inheritance: JSON.stringify({ summary: nine('续档摘要'), title: '续档会话' })
  }
  const calls: Harness['calls'] = []
  const chatWithTools = async (messages: Array<{ role: string; content: string }>): Promise<{ content: string }> => {
    const system = messages[0]?.content ?? ''
    const kind: ReplyKind = system.includes('平铺续档') ? 'inheritance' : 'summary'
    calls.push({ kind, system, user: messages[1]?.content ?? '' })
    const reply = replies[kind]
    if (reply instanceof Error) throw reply
    return { content: typeof reply === 'function' ? await reply() : reply }
  }
  const clientFactory = vi.fn(() => ({ isReady: opts.isReady ?? (() => true), chatWithTools })) as unknown as ReturnType<typeof vi.fn>
  const layer = createInternalSessionLayer({
    configStore: { get: () => ({ llm: { model: MODEL }, rawMaxChars: opts.rawMaxChars }) } as unknown as ConfigStore,
    sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
    sharedInternalSessionStore: store,
    toolCtx: { paths: { root } } as unknown as ToolContext,
    makeLlmClient: clientFactory as unknown as never
  })
  return {
    layer, store, calls,
    countOf: (kind) => calls.filter((c) => c.kind === kind).length,
    setReply: (kind, value) => { replies[kind] = value },
    clientFactory,
    writeMonitor: (cfg) => writeFileSync(join(root, '.memory_workflow', 'config.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg), 'utf8')
  }
}

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe('摘要配置与平铺上下文装配', () => {
  it('上下文上限与 RAW 统一取 rawMaxChars（忽略旧 summaryBudgetChars 与模型窗口推导）', () => {
    const h = createHarness({ rawMaxChars: 12345 })
    expect(h.layer.getSessionSummaryCfg().summaryBudgetChars).toBe(12345)
    // 落盘里的旧 summaryBudgetChars 非法值不再干扰上限；其余字段仍各自校验回落
    h.writeMonitor({ sessionSummary: { summaryBudgetChars: 999999, summaryMaxChars: 'bad' } })
    const cfg = h.layer.getSessionSummaryCfg()
    expect(cfg.summaryBudgetChars).toBe(12345)
    expect(cfg.summaryMaxChars).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.summaryMaxChars)
    // 缺省 / 非法 rawMaxChars 回落 RAW_MAX_CHARS(20000)
    expect(createHarness().layer.getSessionSummaryCfg().summaryBudgetChars).toBe(20000)
    expect(createHarness({ rawMaxChars: 0 }).layer.getSessionSummaryCfg().summaryBudgetChars).toBe(20000)
  })

  it('锚点不含代际/时间线/新话题，保留当前完整九段摘要', () => {
    const h = createHarness()
    const internal = mkInternal({
      summary: nine('完整摘要'), parentId: 'is_parent', gen: 8, timeBranchId: 'is_next', isNewTopic: true,
      messages: [{ id: 'm1', role: 'user', content: '原文', createdAt: 1 }]
    })
    const context = h.layer.buildSessionContext(internal)
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).toContain(internal.summary)
    expect(anchor.content).not.toContain('第 8 代')
    expect(anchor.content).not.toContain('时间线')
    expect(anchor.content).not.toContain('新话题')
    expect(context.anchorMessages.some((m) => m.id === 'm1' && m.content === '原文')).toBe(true)
  })

  it('压缩边界必须写在锚点里：摘要覆盖更早历史，被裁掉的消息给出原文位置', () => {
    const h = createHarness({ rawMaxChars: 10 })
    const internal = mkInternal({
      summary: nine('完整摘要'),
      messages: [
        { id: 'm1', role: 'user', content: 'aaaaa', createdAt: 1 },
        { id: 'm2', role: 'assistant', content: 'bbbbb', createdAt: 2 },
        { id: 'm3', role: 'user', content: 'ccccc', createdAt: 3 }
      ]
    })
    const context = h.layer.buildSessionContext(internal)
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).toContain('【会话摘要｜已覆盖此前全部历史】')
    // m1 被预算挡在上下文外 → 边界行必须点名「更早 1 条」与原文位置，不能静默丢
    expect(anchor.content).toContain('更早 1 条未进上下文')
    expect(anchor.content).toContain('messages[0..0]')
    expect(context.anchorMessages.some((m) => m.id === 'm1')).toBe(false)
    expect(context.anchorMessages.some((m) => m.id === 'm2' && m.content === 'bbbbb')).toBe(true)
  })

  it('未触发压缩时锚点明说「全部原文在内」，不留模糊印象', () => {
    const h = createHarness()
    const context = h.layer.buildSessionContext(mkInternal({
      messages: [{ id: 'm1', role: 'user', content: '原文', createdAt: 1 }]
    }))
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).toContain('全部 1 条历史原文都在本轮上下文内')
  })

  it('每轮只注入当前档案与 INDEX 路径；不要求选择会话、不灌输其他会话摘要', () => {
    const h = createHarness()
    const other = h.store.create(OWNER, { title: '其他会话', summary: nine('不应注入的其他摘要') })
    const current = h.store.create(OWNER, { title: '当前', summary: nine('当前摘要') })
    h.store.setActive(OWNER, current.id)
    const context = h.layer.buildSessionContext(h.store.get(OWNER, current.id)!)
    const pointer = context.anchorMessages[0]
    expect(pointer.id).toBe(`internal_index_${OWNER}`)
    expect(pointer.content).toContain(indexDbPath(h.store, OWNER))
    expect(pointer.content).toContain(current.id)
    expect(pointer.content).not.toContain(other.summary)
    expect(pointer.content).not.toContain(other.id)
    expect(pointer.content.length).toBeLessThan(1000)
    // 文件语义（ADR-43）：注入只给路径与当前档案，不再要求 AI 选择/切换会话
    expect(pointer.content).not.toContain('session_select')
    expect(pointer.content).toContain('无需选择')
    expect(pointer.content).toContain('自动写入')
    expect(context.anchorMessages.some((m) => m.content.includes('当前摘要'))).toBe(true)
  })
})

describe('resolveStreamSessionContext：最后承接，不再自动路由', () => {
  const userMsg = (content: string, patch: Partial<ChatMessage> = {}): ChatMessage => mkMessage({ id: 'u_turn', role: 'user', content, ...patch })
  const resolve = (h: Harness, activeInternalContext: { sessionId: string; internalId: string } | null = null) =>
    h.layer.resolveStreamSessionContext({ opts: undefined, sessionId: OWNER, messages: [userMsg('继续')], activeInternalContext })

  it('仅空域新建：默认标题、平铺路径、建即承接且零 LLM', async () => {
    const h = createHarness()
    const res = await resolve(h)
    const created = h.store.list(OWNER)
    expect(created).toHaveLength(1)
    expect(created[0].title).toBe('新内部会话')
    expect(created[0].filePath).toBe(`${internalSessionDateFolder(created[0].createdAt)}/${created[0].id}.json`)
    expect(res.activeInternalContext?.internalId).toBe(created[0].id)
    expect(res.sessionContext?.internal.id).toBe(created[0].id)
    expect(h.calls).toHaveLength(0)
  })

  it('无 active 但已有会话 → 承接最近更新会话，不新建、不路由', async () => {
    const h = createHarness()
    h.store.create(OWNER, { title: '较早' })
    const latest = h.store.create(OWNER, { title: '最近' })
    await new Promise((r) => setTimeout(r, 5))
    await h.store.appendMessage(OWNER, latest.id, { id: 'latest', role: 'user', content: '最近更新', createdAt: 2 })
    const res = await resolve(h)
    expect(res.sessionContext?.internal.id).toBe(latest.id)
    expect(h.store.getActive(OWNER)).toBe(latest.id)
    expect(h.store.list(OWNER)).toHaveLength(2)
    expect(h.calls).toHaveLength(0)
  })

  it('active 跨轮固定；旧树字段不影响装载，指针不被旧树元数据改变', async () => {
    const h = createHarness()
    const selected = h.store.create(OWNER, { title: '已选', parentId: 'is_old', gen: 9 })
    await h.store.update(OWNER, selected.id, { timeBranchId: 'is_old_next' })
    h.store.setActive(OWNER, selected.id)
    h.store.create(OWNER, { title: '更新但不应抢承接', content: '新' })
    const first = await resolve(h)
    const second = await resolve(h, first.activeInternalContext)
    expect(first.sessionContext?.internal.id).toBe(selected.id)
    expect(second.sessionContext?.internal.id).toBe(selected.id)
    expect(h.store.list(OWNER)).toHaveLength(2)
    expect(h.calls).toHaveLength(0)
  })

  it('active 失效 → 清理并回退最近更新会话；完全不存在的域才新建', async () => {
    const h = createHarness()
    const removed = h.store.create(OWNER, { title: '将被外部删除' })
    const existing = h.store.create(OWNER, { title: '仍在' })
    h.store.setActive(OWNER, removed.id)
    rmSync(h.store.absFilePath(OWNER, removed.filePath))
    const res = await resolve(h)
    expect(res.sessionContext?.internal.id).toBe(existing.id)
    expect(h.store.list(OWNER).map((s) => s.id)).toEqual([existing.id])
    expect(h.calls).toHaveLength(0)
  })

  it('审查轮沿用主轮 active，不新建、不调用 LLM', async () => {
    const h = createHarness()
    const selected = h.store.create(OWNER, { title: '已选' })
    const res = await h.layer.resolveStreamSessionContext({
      opts: { systemOverride: '审查' }, sessionId: OWNER, messages: [userMsg('检查')],
      activeInternalContext: { sessionId: OWNER, internalId: selected.id }
    })
    expect(res.sessionContext?.internal.id).toBe(selected.id)
    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.calls).toHaveLength(0)
  })

  it('总开关关闭/无 sessionId → 线性管线且零 LLM', async () => {
    const h = createHarness()
    h.writeMonitor({ sessionSummary: { enabled: false } })
    const off = await resolve(h)
    expect(off.sessionContext).toBeNull()
    const noSid = await h.layer.resolveStreamSessionContext({ opts: undefined, sessionId: undefined, messages: [], activeInternalContext: null })
    expect(noSid).toEqual({ sessionContext: null, activeInternalContext: null })
    expect(h.calls).toHaveLength(0)
  })
})

describe('两写、九段增量摘要与超限平铺续档', () => {
  const job = (id: string, user: string, ai: string, tools: string[] = []): InternalSessionJob => ({
    userMsg: mkMessage({ id: `u_${id}`, role: 'user', content: user }),
    aiMsg: mkMessage({ id: `a_${id}`, role: 'assistant', content: ai, createdAt: 1725000000002 }),
    toolSummaries: tools
  })

  it('500ms 合并窗口可 flush；多轮一次追加与一次九段摘要', async () => {
    const h = createHarness()
    const s = h.store.create(OWNER, { title: '会话' })
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('1', '第一问', '第一答', ['read: 读文件']))
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('2', '第二问', '第二答'))
    await h.layer.flushPendingInternalSessionJobs()
    const after = h.store.get(OWNER, s.id)!
    expect(after.messages.map((m) => m.id)).toEqual(['u_1', 'a_1', 'u_2', 'a_2'])
    expect(after.summary).toBe(nine('常态摘要'))
    expect(h.countOf('summary')).toBe(1)
    const input = h.calls.find((c) => c.kind === 'summary')!
    expect(input.system).toContain('1. 用户的主要请求与意图')
    expect(input.system).toContain('9. 续接上下文')
    expect(input.user).toContain('第一问')
    expect(input.user).toContain('第二问')
    expect(input.user).toContain('read: 读文件')
  })

  it('摘要调用或九段校验失败 → 旧摘要与原文均保留', async () => {
    const h = createHarness()
    const oldSummary = nine('旧摘要')
    const s = h.store.create(OWNER, { title: '会话', summary: oldSummary })
    h.setReply('summary', JSON.stringify({ summary: '只有一句话，不是九段' }))
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('1', '新问', '新答'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.store.get(OWNER, s.id)?.summary).toBe(oldSummary)
    expect(h.store.get(OWNER, s.id)?.messages).toHaveLength(2)
    h.setReply('summary', new Error('down'))
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('2', '再问', '再答'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.store.get(OWNER, s.id)?.summary).toBe(oldSummary)
    expect(h.store.get(OWNER, s.id)?.messages).toHaveLength(4)
  })

  it('超限保留原文，新建平铺续档并立即切换 active；只留 sourceId 来源引用', async () => {
    const h = createHarness({ rawMaxChars: 10 })
    const original = h.store.create(OWNER, { title: '原会话', cacheLocations: ['mem/old'] })
    h.store.setActive(OWNER, original.id)
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '很长的用户输入', 'AI 回复'))
    await h.layer.flushPendingInternalSessionJobs()
    const all = h.store.list(OWNER)
    expect(all).toHaveLength(2)
    const continued = all.find((s) => s.id !== original.id)!
    const old = h.store.get(OWNER, original.id)!
    expect(old.messages.map((m) => m.content)).toEqual(['很长的用户输入', 'AI 回复'])
    expect(old.summary).toBe(nine('常态摘要'))
    expect(continued.filePath).toBe(`${internalSessionDateFolder(continued.createdAt)}/${continued.id}.json`)
    expect(continued.parentId).toBeUndefined()
    expect(continued.gen).toBeUndefined()
    expect(continued.sourceId).toBe(original.id)
    expect(continued.summary).toBe(nine('续档摘要'))
    expect(continued.cacheLocations).toEqual(['mem/old'])
    expect(h.store.getActive(OWNER)).toBe(continued.id)
    expect(existsSync(h.store.absFilePath(OWNER, original.filePath))).toBe(true)
    const next = await h.layer.resolveStreamSessionContext({
      opts: undefined, sessionId: OWNER, messages: [mkMessage({ content: '下轮' })], activeInternalContext: null
    })
    expect(next.sessionContext?.internal.id).toBe(continued.id)
  })

  it('换档判定只看正文字符数（summary 很长但正文未超限 → 不换档）', async () => {
    const h = createHarness({ rawMaxChars: 100 })
    const original = h.store.create(OWNER, { title: '原会话', summary: 's'.repeat(500) })
    h.store.setActive(OWNER, original.id)
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '短', '短'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.countOf('inheritance')).toBe(0)
    expect(h.store.list(OWNER)).toHaveLength(1)
  })

  it('续档摘要失败 → 不建续档、不改 active，原文仍在', async () => {
    const h = createHarness({ rawMaxChars: 10 })
    const original = h.store.create(OWNER, { title: '原会话' })
    h.store.setActive(OWNER, original.id)
    h.setReply('inheritance', '不是 JSON')
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '很长输入', '回复'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.store.getActive(OWNER)).toBe(original.id)
    expect(h.store.get(OWNER, original.id)?.messages).toHaveLength(2)
  })

  it('未超预算不续档；轻量客户端未就绪时按配置重建', async () => {
    const h = createHarness({ isReady: () => false })
    const s = h.store.create(OWNER, { title: '会话' })
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('1', '短', '短'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.countOf('inheritance')).toBe(0)
    await h.layer.internalLlmChat([{ role: 'system', content: '常态摘要' }, { role: 'user', content: 'x' }])
    expect(h.clientFactory).toHaveBeenCalledTimes(2)
  })
})
