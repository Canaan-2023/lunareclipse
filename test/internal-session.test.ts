import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createInternalSessionLayer, type InternalSessionLayer, type InternalSessionJob } from '../electron/main/api/internal-session'
import { InternalSessionStore, internalSessionDateFolder } from '../electron/main/services/internal-session-store'
import { indexDbPath } from '../electron/main/services/session-index'
import { DEFAULT_MONITOR_CONFIG } from '../electron/main/monitor/monitor-config'
import { countTokens, countMessagesTokens } from '../shared/utils/token-estimate'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage, InternalMessage, InternalSession } from '@shared/types'

const OWNER = 'sess_owner_1'
const MODEL = 'qwen2.5-72b-instruct'
const TEST_DIR = join(tmpdir(), `internal-session-flat-${process.pid}-${Date.now()}`)
const nine = (label: string, extra: Partial<Record<number, string>> = {}): string => [
  `1. 用户的主要请求与意图：${label}`,
  '2. 关键技术概念：无',
  '3. 文件与代码段：无',
  '4. 错误与修复：无',
  '5. 问题解决：无',
  extra[6] ?? '6. 全部用户消息：无',
  '7. 待办任务：无',
  '8. 已完成工作：无',
  '9. 续接上下文：无'
].join('\n')

type ReplyKind = 'summary' | 'inheritance'
type ReplyValue =
  | string
  | Error
  | { content: string | null; finishReason?: string }
  | (() => string | Promise<string>)
interface Harness {
  layer: InternalSessionLayer
  store: InternalSessionStore
  calls: Array<{ kind: ReplyKind; system: string; user: string; options?: Record<string, unknown> }>
  countOf: (kind: ReplyKind) => number
  setReply: (kind: ReplyKind, value: ReplyValue) => void
  clientFactory: ReturnType<typeof vi.fn>
  writeMonitor: (cfg: unknown) => void
  sealRawMemory: ReturnType<typeof vi.fn>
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

function createHarness(opts: { isReady?: () => boolean; contextBudgetTokens?: number } = {}): Harness {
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
  const chatWithTools = async (
    messages: Array<{ role: string; content: string }>,
    _tools?: unknown,
    _model?: string,
    options?: Record<string, unknown>
  ): Promise<{ content: string | null; finishReason?: string }> => {
    const system = messages[0]?.content ?? ''
    const kind: ReplyKind = system.includes('上下文压缩器') ? 'inheritance' : 'summary'
    calls.push({ kind, system, user: messages[1]?.content ?? '', options })
    const reply = replies[kind]
    if (reply instanceof Error) throw reply
    if (typeof reply === 'function') return { content: await reply() }
    if (typeof reply === 'string') return { content: reply }
    return reply
  }
  const clientFactory = vi.fn(() => ({ isReady: opts.isReady ?? (() => true), chatWithTools })) as unknown as ReturnType<typeof vi.fn>
  const sealRawMemory = vi.fn()
  const layer = createInternalSessionLayer({
    configStore: { get: () => ({ llm: { model: MODEL }, contextBudgetTokens: opts.contextBudgetTokens }) } as unknown as ConfigStore,
    sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
    sharedInternalSessionStore: store,
    toolCtx: { paths: { root } } as unknown as ToolContext,
    makeLlmClient: clientFactory as unknown as never,
    sealRawMemory
  })
  return {
    layer, store, calls,
    countOf: (kind) => calls.filter((c) => c.kind === kind).length,
    setReply: (kind, value) => { replies[kind] = value },
    clientFactory,
    writeMonitor: (cfg) => writeFileSync(join(root, '.memory_workflow', 'config.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg), 'utf8'),
    sealRawMemory
  }
}

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe('摘要配置与平铺上下文装配', () => {
  it('上下文预算统一为 Token：取 contextBudgetTokens（忽略旧 summaryBudgetChars），默认 256000 受模型窗口约束', () => {
    const h = createHarness({ contextBudgetTokens: 12345 })
    expect(h.layer.getSessionSummaryCfg().contextBudgetTokens).toBe(12345)
    // 落盘里的旧 summaryBudgetChars 非法值不再干扰上限；其余字段仍各自校验回落
    h.writeMonitor({ sessionSummary: { summaryBudgetChars: 999999, summaryMaxChars: 'bad' } })
    const cfg = h.layer.getSessionSummaryCfg()
    expect(cfg.contextBudgetTokens).toBe(12345)
    expect(cfg.summaryMaxChars).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.summaryMaxChars)
    // 缺省 / 非法值回落默认 256000 Token，再受 qwen2.5-72b 窗口 131072 与预留 106496 约束 → 24576
    expect(createHarness().layer.getSessionSummaryCfg().contextBudgetTokens).toBe(24576)
    expect(createHarness({ contextBudgetTokens: 0 }).layer.getSessionSummaryCfg().contextBudgetTokens).toBe(24576)
  })

  it('任务4：锚点不含代际/时间线/新话题/更新于；只注入 inheritedSummary，不注入会变的 summary', () => {
    const h = createHarness()
    const internal = mkInternal({
      summary: nine('本轮变动的索引摘要'),
      inheritedSummary: nine('继承摘要'),
      parentId: 'is_parent', gen: 8, timeBranchId: 'is_next', isNewTopic: true,
      messages: [{ id: 'm1', role: 'user', content: '原文', createdAt: 1 }]
    })
    const context = h.layer.buildSessionContext(internal)
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).toContain('【本档之前的历史摘要】')
    expect(anchor.content).toContain(nine('继承摘要'))
    expect(anchor.content).not.toContain('本轮变动的索引摘要')
    expect(anchor.content).not.toContain('更新于')
    expect(anchor.content).not.toContain('第 8 代')
    expect(anchor.content).not.toContain('时间线')
    expect(anchor.content).not.toContain('新话题')
    expect(context.anchorMessages.some((m) => m.id === 'm1' && m.content === '原文')).toBe(true)
  })

  it('任务4：裁剪边界只在真裁剪时出现，给出原文位置，不声称摘要已覆盖', () => {
    const h = createHarness({ contextBudgetTokens: 10 })
    const internal = mkInternal({
      inheritedSummary: nine('继承摘要'),
      messages: [
        { id: 'm1', role: 'user', content: 'a'.repeat(3000), createdAt: 1 },
        { id: 'm2', role: 'assistant', content: 'b'.repeat(2000), createdAt: 2 },
        { id: 'm3', role: 'user', content: 'c'.repeat(2000), createdAt: 3 }
      ]
    })
    const context = h.layer.buildSessionContext(internal)
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).toContain('【本档之前的历史摘要】')
    expect(anchor.content).toContain('【上下文边界】')
    expect(anchor.content).toContain('更早 2 条未进上下文')
    expect(anchor.content).toContain('messages[0..1]')
    expect(anchor.content).not.toContain('摘要已覆盖')
    expect(context.anchorMessages.some((m) => m.id === 'm1')).toBe(false)
    expect(context.anchorMessages.some((m) => m.id === 'm2')).toBe(false)
    expect(context.anchorMessages.some((m) => m.id === 'm3' && m.content.startsWith('cccc'))).toBe(true)
  })

  it('任务4：未触发裁剪时锚点不出现【上下文边界】', () => {
    const h = createHarness()
    const context = h.layer.buildSessionContext(mkInternal({
      messages: [{ id: 'm1', role: 'user', content: '原文', createdAt: 1 }]
    }))
    const anchor = context.anchorMessages.find((m) => m.id === 'internal_anchor_is_1')!
    expect(anchor.content).not.toContain('【上下文边界】')
    // 第一份档案继承摘要为空
    expect(anchor.content).toContain('【本档之前的历史摘要】（无）')
  })

  it('每轮只注入当前档案与 INDEX 路径；不要求选择会话、不灌输其他会话摘要', () => {
    const h = createHarness()
    const other = h.store.create(OWNER, { title: '其他会话', summary: nine('不应注入的其他摘要') })
    const current = h.store.create(OWNER, { title: '当前', summary: nine('当前摘要'), inheritedSummary: nine('当前摘要') })
    h.store.setActive(OWNER, current.id)
    const context = h.layer.buildSessionContext(h.store.get(OWNER, current.id)!)
    const pointer = context.anchorMessages[0]
    expect(pointer.id).toBe(`internal_index_${OWNER}`)
    expect(pointer.content).toContain(indexDbPath(h.store, OWNER))
    expect(pointer.content).toContain(current.id)
    expect(pointer.content).not.toContain(other.summary)
    expect(pointer.content).not.toContain(other.id)
    expect(pointer.content.length).toBeLessThan(1000)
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

describe('注入总预算：锚点、继承摘要、父档尾巴与缓存索引同账', () => {
  it('大摘要/缓存索引会挤占正文额度，完整注入消息不超过预算', () => {
    const h = createHarness({ contextBudgetTokens: 1800 })
    const internal = mkInternal({
      inheritedSummary: '历史'.repeat(300),
      cacheLocations: [`memory/cache/${'x'.repeat(1000)}.md`],
      messages: Array.from({ length: 12 }, (_, i) => ({
        id: `m${i}`, role: 'user' as const, content: `第${i}轮${'正文'.repeat(40)}`, createdAt: i + 1
      }))
    })
    const ctx = h.layer.buildSessionContext(internal)
    expect(countMessagesTokens(ctx.anchorMessages)).toBeLessThanOrEqual(1800)
    expect(ctx.anchorMessages.some((m) => m.content.includes('【上下文边界】'))).toBe(true)
    expect(ctx.anchorMessages.some((m) => m.content.includes('【记忆缓存位置】'))).toBe(true)
    expect(ctx.anchorMessages.at(-2)?.content).toContain('第11轮')
  })

  it('极端长父档尾巴从最旧处裁剪并明说，不把请求顶出总预算', async () => {
    const h = createHarness({ contextBudgetTokens: 1800 })
    const parent = h.store.create(OWNER, { title: '父档' })
    await h.store.update(OWNER, parent.id, {
      messages: Array.from({ length: 17 }, (_, i) => ({
        id: `p${i}`, role: 'user' as const, content: `父档${i} ${'长消息'.repeat(70)}`, createdAt: i + 1
      }))
    })
    const continued = mkInternal({
      sourceId: parent.id,
      coveredUpTo: 'p0',
      messages: [{ id: 'current', role: 'user', content: '本档最新消息', createdAt: 99 }]
    })
    const ctx = h.layer.buildSessionContext(continued)
    expect(countMessagesTokens(ctx.anchorMessages)).toBeLessThanOrEqual(1800)
    expect(ctx.anchorMessages.some((m) => m.content.includes('【尾巴裁剪】'))).toBe(true)
    expect(ctx.anchorMessages.some((m) => m.content.includes('本档最新消息'))).toBe(true)
  })
})

describe('任务4/5：换档摘要、后台单飞、原文尾巴', () => {
  const job = (id: string, user: string, ai: string, tools: string[] = []): InternalSessionJob => ({
    userMsg: mkMessage({ id: `u_${id}`, role: 'user', content: user }),
    aiMsg: mkMessage({ id: `a_${id}`, role: 'assistant', content: ai, createdAt: 1725000000002 }),
    toolSummaries: tools
  })

  it('每轮只写档不生成摘要；同档连续两轮 system 前缀/索引/锚点/已有历史逐字节相同', async () => {
    const h = createHarness()
    const s = h.store.create(OWNER, { title: '会话' })
    h.store.setActive(OWNER, s.id)
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('1', '第一问', '第一答', ['read: 读文件']))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.countOf('summary') + h.countOf('inheritance')).toBe(0)
    expect(h.store.get(OWNER, s.id)!.summary).toBe('')
    const ctx1 = h.layer.resolveStreamSessionContext({ opts: undefined, sessionId: OWNER, messages: [mkMessage()], activeInternalContext: null })
    const first = (await ctx1).sessionContext!.anchorMessages
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('2', '第二问', '第二答'))
    await h.layer.flushPendingInternalSessionJobs()
    const second = (await h.layer.resolveStreamSessionContext({ opts: undefined, sessionId: OWNER, messages: [mkMessage()], activeInternalContext: null })).sessionContext!.anchorMessages
    // 第二轮在尾部追加了新消息，但第一轮的整段注入内容仍是第二轮的逐字节前缀
    expect(second.length).toBeGreaterThan(first.length)
    expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first))
    expect(second.map((m) => m.id)).toEqual(['internal_index_' + OWNER, `internal_anchor_${s.id}`, 'u_1', 'a_1', 'u_2', 'a_2'])
    expect(h.countOf('summary') + h.countOf('inheritance')).toBe(0)
  })

  it('多轮 500ms 合并窗口 flush 后消息顺序正确（user→assistant→附注）', async () => {
    const h = createHarness()
    const s = h.store.create(OWNER, { title: '会话' })
    h.layer.enqueueInternalSessionJob(OWNER, s.id, { ...job('1', '第一问', '第一答', ['read: 读文件']), toolNote: '【工具记录】read 成功', note: '【本轮被用户停止】' })
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('2', '第二问', '第二答'))
    await h.layer.flushPendingInternalSessionJobs()
    const after = h.store.get(OWNER, s.id)!
    expect(after.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'note', 'note', 'user', 'assistant'])
    expect(after.messages.map((m) => m.id).slice(0, 2)).toEqual(['u_1', 'a_1'])
    expect(after.messages[2].content).toBe('【工具记录】read 成功')
    expect(after.messages[3].content).toBe('【本轮被用户停止】')
  })

  it('超限保留原文，新建平铺续档并立即切换 active；继承摘要/coveredUpTo/封口回调齐全', async () => {
    const h = createHarness({ contextBudgetTokens: 10 })
    const original = h.store.create(OWNER, { title: '原会话', cacheLocations: ['mem/old'] })
    h.store.setActive(OWNER, original.id)
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '很长的用户输入'.repeat(150), 'AI 回复'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
    await h.layer.waitForRollover(OWNER)
    const all = h.store.list(OWNER)
    expect(all).toHaveLength(2)
    const continued = all.find((s) => s.id !== original.id)!
    const old = h.store.get(OWNER, original.id)!
    expect(old.messages.map((m) => m.content)).toEqual(['很长的用户输入'.repeat(150), 'AI 回复'])
    // 任务 4：原档 summary 在换档时更新为换档摘要（不再每轮生成）
    expect(old.summary).toBe(nine('续档摘要'))
    expect(continued.filePath).toBe(`${internalSessionDateFolder(continued.createdAt)}/${continued.id}.json`)
    expect(continued.parentId).toBeUndefined()
    expect(continued.gen).toBeUndefined()
    expect(continued.sourceId).toBe(original.id)
    expect(continued.summary).toBe(nine('续档摘要'))
    expect(continued.inheritedSummary).toBe(nine('续档摘要'))
    expect(continued.coveredUpTo).toBe('a_1')
    expect(continued.cacheLocations).toEqual(['mem/old'])
    expect(h.store.getActive(OWNER)).toBe(continued.id)
    expect(existsSync(h.store.absFilePath(OWNER, original.filePath))).toBe(true)
    // 任务 5：换档调用带独立超时（≥180s）与足够 max_tokens
    const call = h.calls.find((c) => c.kind === 'inheritance')!
    expect(Number(call.options?.timeoutMs)).toBeGreaterThanOrEqual(180000)
    expect(Number(call.options?.maxTokens)).toBeGreaterThan(2048)
    // 任务 5/8：切换续档时触发 RAW 封口回调
    expect(h.sealRawMemory).toHaveBeenCalledWith(OWNER)
    const next = await h.layer.resolveStreamSessionContext({
      opts: undefined, sessionId: OWNER, messages: [mkMessage({ content: '下轮' })], activeInternalContext: null
    })
    expect(next.sessionContext?.internal.id).toBe(continued.id)
  })

  it('换档摘要一直失败 → 重试一次后仍用机械摘要完成换档，不阻塞会话', async () => {
    const h = createHarness({ contextBudgetTokens: 10 })
    const original = h.store.create(OWNER, { title: '原会话' })
    h.store.setActive(OWNER, original.id)
    h.setReply('inheritance', '不是 JSON')
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '很长的用户问题'.repeat(150), '回复'))
    await h.layer.flushPendingInternalSessionJobs()
    await h.layer.waitForRollover(OWNER)
    expect(h.countOf('inheritance')).toBe(2)
    const all = h.store.list(OWNER)
    expect(all).toHaveLength(2)
    const continued = all.find((s) => s.id !== original.id)!
    expect(h.store.getActive(OWNER)).toBe(continued.id)
    expect(continued.inheritedSummary).toContain('机械摘要')
    expect(continued.inheritedSummary).toContain('很长的用户问题')
    expect(continued.inheritedSummary).toContain(original.id)
    expect(h.store.get(OWNER, original.id)!.messages).toHaveLength(2)
  })

  it('finishReason=length 视为失败（同样重试一次 → 机械摘要）', async () => {
    const h = createHarness({ contextBudgetTokens: 10 })
    const original = h.store.create(OWNER, { title: '原会话' })
    h.store.setActive(OWNER, original.id)
    h.setReply('inheritance', { content: JSON.stringify({ summary: nine('被截断') }), finishReason: 'length' })
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', 'x'.repeat(5000), '回复'))
    await h.layer.flushPendingInternalSessionJobs()
    await h.layer.waitForRollover(OWNER)
    expect(h.countOf('inheritance')).toBe(2)
    const continued = h.store.list(OWNER).find((s) => s.id !== original.id)!
    expect(continued.summary).not.toBe(nine('被截断'))
    expect(continued.inheritedSummary).toContain('机械摘要')
  })

  it('摘要挂起时下一轮不阻塞、照常写父档；换档完成后续档见父档 coveredUpTo 之后原文', async () => {
    const h = createHarness({ contextBudgetTokens: 10 })
    const original = h.store.create(OWNER, { title: '原会话' })
    h.store.setActive(OWNER, original.id)
    let resolveReply!: (v: string) => void
    h.setReply('inheritance', () => new Promise<string>((r) => { resolveReply = r }))
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '第一轮问题'.repeat(300), '第一轮回答'))
    // flush 只等写档，不等挂起的换档摘要
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
    expect(h.store.get(OWNER, original.id)!.messages).toHaveLength(2)
    // 换档挂起期间下一轮照常 resolve 到父档、维护写入父档
    const during = await h.layer.resolveStreamSessionContext({
      opts: undefined, sessionId: OWNER, messages: [mkMessage({ content: '第二轮' })], activeInternalContext: null
    })
    expect(during.activeInternalContext?.internalId).toBe(original.id)
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('2', '第二轮问题：挂起期间的新轮次', '第二轮回答'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.store.get(OWNER, original.id)!.messages).toHaveLength(4)
    // 摘要返回，换档完成
    resolveReply(JSON.stringify({ summary: nine('换档摘要') }))
    await h.layer.waitForRollover(OWNER)
    const childId = h.store.getActive(OWNER)!
    expect(childId).not.toBe(original.id)
    const child = h.store.get(OWNER, childId)!
    expect(child.coveredUpTo).toBe('a_1')
    const ctx = h.layer.buildSessionContext(child)
    const joined = ctx.anchorMessages.map((m) => m.content).join('\n')
    expect(joined).toContain('【本档之前的历史摘要】')
    expect(joined).toContain(nine('换档摘要'))
    expect(joined).toContain('第二轮问题：挂起期间的新轮次')
    expect(joined).toContain('第二轮回答')
  })

  it('续档上下文注入上一档原文尾巴：coveredUpTo 之后全部 + 之前最近约 3 轮（≤预算 20%）', async () => {
    const h = createHarness({ contextBudgetTokens: 1000 })
    const parent = h.store.create(OWNER, { title: '父档' })
    const msgs: InternalMessage[] = []
    for (let i = 1; i <= 8; i++) {
      msgs.push({
        id: `pm${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        // 前 5 条各 200 Token 左右（x 为 ASCII：4 字符=1 Token → 800 字符≈200 Token），第 6 条很小
        content: i <= 5 ? `p${i}:` + 'x'.repeat(800) : i === 6 ? '边界前最近一轮' : `边界后第${i}条内容`,
        createdAt: i
      })
    }
    await h.store.appendMessages(OWNER, parent.id, msgs)
    const child = h.store.create(OWNER, {
      title: '续档', sourceId: parent.id, summary: nine('继承'), inheritedSummary: nine('继承'), coveredUpTo: 'pm6'
    })
    const ctx = h.layer.buildSessionContext(h.store.get(OWNER, child.id)!)
    const tailIds = ctx.anchorMessages.filter((m) => m.id.startsWith('parent_tail_')).map((m) => m.id)
    // 之前最近约 3 轮：预算 20% = 200 Token，前 5 条大消息被挤掉，保留 pm6；之后全部 pm7/pm8
    expect(tailIds).toEqual(['parent_tail_pm6', 'parent_tail_pm7', 'parent_tail_pm8'])
    const html = ctx.anchorMessages.map((m) => m.content).join('\n')
    expect(html).toContain('边界前最近一轮')
    expect(html).toContain('边界后第7条内容')
    expect(html).toContain('边界后第8条内容')
    expect(html).not.toContain('p1:')
    // 尾巴不计入换档触发：续档自身 messages 为空 → 不触发换档
    expect(h.countOf('inheritance')).toBe(0)
  })

  it('换档进行中不从头部裁剪历史；超过预算 1.5 倍才兜底裁剪', async () => {
    const h = createHarness({ contextBudgetTokens: 1800 })
    const parent = h.store.create(OWNER, { title: '原会话' })
    const m1 = 'a'.repeat(3600) // 约 900 Token
    const m2 = 'b'.repeat(3600) // 约 900 Token
    await h.store.appendMessages(OWNER, parent.id, [
      { id: 'big1', role: 'user', content: m1, createdAt: 1 },
      { id: 'big2', role: 'assistant', content: m2, createdAt: 2 }
    ])
    // 未换档时：正文 + 锚点 > 1800 → 从头部裁剪
    const before = h.layer.buildSessionContext(h.store.get(OWNER, parent.id)!)
    expect(before.anchorMessages.some((m) => m.id === 'big1')).toBe(false)
    expect(before.anchorMessages.find((m) => m.id === `internal_anchor_${parent.id}`)!.content).toContain('【上下文边界】')
    // 启动挂起的换档
    let resolveReply!: (v: string) => void
    h.setReply('inheritance', () => new Promise<string>((r) => { resolveReply = r }))
    h.layer.enqueueInternalSessionJob(OWNER, parent.id, job('1', 'hi', 'ok'))
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
    // 换档进行中：完整注入 < 2700（1.5 倍） → 不裁剪
    const during = h.layer.buildSessionContext(h.store.get(OWNER, parent.id)!)
    expect(during.anchorMessages.some((m) => m.id === 'big1')).toBe(true)
    expect(during.anchorMessages.find((m) => m.id === `internal_anchor_${parent.id}`)!.content).not.toContain('【上下文边界】')
    resolveReply(JSON.stringify({ summary: nine('换档') }))
    await h.layer.waitForRollover(OWNER)
  })

  it('换档判定只看本档正文 Token（摘要/继承摘要很长但正文未超限 → 不换档）', async () => {
    const h = createHarness({ contextBudgetTokens: 100 })
    const original = h.store.create(OWNER, { title: '原会话', summary: 's'.repeat(500), inheritedSummary: 'i'.repeat(500) })
    h.store.setActive(OWNER, original.id)
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '短', '短'))
    await h.layer.flushPendingInternalSessionJobs()
    await h.layer.waitForRollover(OWNER)
    expect(h.countOf('inheritance')).toBe(0)
    expect(h.store.list(OWNER)).toHaveLength(1)
  })

  it('未超预算不换档；轻量客户端未就绪时按配置重建', async () => {
    const h = createHarness({ isReady: () => false })
    const s = h.store.create(OWNER, { title: '会话' })
    h.layer.enqueueInternalSessionJob(OWNER, s.id, job('1', '短', '短'))
    await h.layer.flushPendingInternalSessionJobs()
    await h.layer.waitForRollover(OWNER)
    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.countOf('inheritance')).toBe(0)
    await h.layer.internalLlmChat([{ role: 'system', content: '常态摘要' }, { role: 'user', content: 'x' }])
    await h.layer.internalLlmChat([{ role: 'system', content: '常态摘要' }, { role: 'user', content: 'x' }])
    expect(h.clientFactory).toHaveBeenCalledTimes(2)
  })

  it('旧数据没有 inheritedSummary：读取时回填一次并落盘（有 sourceId 取父档 summary，首档取自身 summary）', async () => {
    const h = createHarness()
    const root = h.store.create(OWNER, { title: '根', summary: nine('根摘要') })
    const child = h.store.create(OWNER, { title: '子', summary: nine('子摘要'), sourceId: root.id })
    // 模拟旧版本文件：删掉 inheritedSummary 字段
    for (const s of [root, child]) {
      const abs = h.store.absFilePath(OWNER, s.filePath)
      const raw = JSON.parse(readFileSync(abs, 'utf-8')) as Partial<InternalSession>
      delete raw.inheritedSummary
      writeFileSync(abs, JSON.stringify(raw), 'utf8')
    }
    const loadedRoot = h.store.get(OWNER, root.id)!
    expect(loadedRoot.inheritedSummary).toBe(nine('根摘要'))
    const loadedChild = h.store.get(OWNER, child.id)!
    expect(loadedChild.inheritedSummary).toBe(nine('根摘要'))
    // 落盘后再读仍是该值（幂等）
    const persisted = JSON.parse(readFileSync(h.store.absFilePath(OWNER, child.filePath), 'utf-8')) as InternalSession
    expect(persisted.inheritedSummary).toBe(nine('根摘要'))
    expect(h.store.get(OWNER, child.id)!.inheritedSummary).toBe(nine('根摘要'))
  })

  it('摘要上限严格按 Token：min(有效预算×30%, 8000) 注入提示词', async () => {
    const h = createHarness({ contextBudgetTokens: 1000 })
    const original = h.store.create(OWNER, { title: '原会话' })
    h.store.setActive(OWNER, original.id)
    // 超过 1000*30%=300 Token 的摘要输入 → 提示词给出 300 Token 上限
    h.layer.enqueueInternalSessionJob(OWNER, original.id, job('1', '问题'.repeat(600), '回答'))
    await h.layer.flushPendingInternalSessionJobs()
    await h.layer.waitForRollover(OWNER)
    const call = h.calls.find((c) => c.kind === 'inheritance')!
    // 生效预算下限 1024 → 1024*30% = 307 Token
    expect(call.user).toContain('307 Token')
    // 输出摘要被压到 307 Token 以内
    const child = h.store.list(OWNER).find((s) => s.id !== original.id)!
    expect(countTokens(child.summary)).toBeLessThanOrEqual(307)
  })
})