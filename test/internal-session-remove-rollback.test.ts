/**
 * 任务 6 回归：撤回 / 删除 / 回退
 * - 删除先等维护队列落定，排队任务不会把已删消息写回
 * - 被删内容已进入后代续档摘要 → 沿续档链重算；完成前用父档继承摘要 + 父档尾巴兜底，重算请求不带旧摘要
 * - 重算失败保留兜底；进行中的换档等待重算完成
 * - 回退保留 inheritedSummary、删除刚换出的后代续档并把指针指回目标档案
 * - 回退作废进行中的换档且不切档；完成后索引库已刷新
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { createInternalSessionLayer, type InternalSessionLayer, type InternalSessionJob } from '../electron/main/api/internal-session'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { indexDbPath } from '../electron/main/services/session-index'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage, InternalMessage } from '@shared/types'

const OWNER = 'sess_task6_owner'
const MODEL = 'qwen2.5-72b-instruct'
const TEST_DIR = join(tmpdir(), `internal-session-task6-${process.pid}-${Date.now()}`)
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

type ReplyValue = string | Error | (() => string | Promise<string>)

function createHarness(): {
  layer: InternalSessionLayer
  store: InternalSessionStore
  calls: Array<{ system: string; user: string }>
  setReply: (v: ReplyValue) => void
} {
  const root = join(TEST_DIR, 'root')
  const dataDir = join(TEST_DIR, 'sessions')
  mkdirSync(join(root, '.memory_workflow'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const store = new InternalSessionStore(() => dataDir)
  let reply: ReplyValue = JSON.stringify({ summary: nine('续档摘要'), title: '续档会话' })
  const calls: Array<{ system: string; user: string }> = []
  const chatWithTools = async (messages: Array<{ role: string; content: string }>) => {
    const system = messages[0]?.content ?? ''
    const user = messages[1]?.content ?? ''
    calls.push({ system, user })
    if (reply instanceof Error) throw reply
    if (typeof reply === 'function') return { content: await reply() }
    return { content: reply }
  }
  const layer = createInternalSessionLayer({
    configStore: { get: () => ({ llm: { model: MODEL }, contextBudgetTokens: 1024 }) } as unknown as ConfigStore,
    sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
    sharedInternalSessionStore: store,
    toolCtx: { paths: { root } } as unknown as ToolContext,
    makeLlmClient: vi.fn(() => ({ isReady: () => true, chatWithTools })) as unknown as never,
    sealRawMemory: vi.fn()
  })
  return { layer, store, calls, setReply: (v) => { reply = v } }
}

const msg = (id: string, role: 'user' | 'assistant', content: string): InternalMessage => ({
  id, role, content, createdAt: 1
})

const waitUntil = async (cond: () => boolean, timeoutMs = 3000): Promise<void> => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

describe('任务 6：撤回/删除/回退', () => {
  const buildChain = async (h: ReturnType<typeof createHarness>) => {
    const parent = h.store.create(OWNER, {
      title: '父档',
      inheritedSummary: '父档继承摘要（无秘密）',
      summary: '父档摘要'
    })
    await h.store.appendMessages(OWNER, parent.id, [
      msg('secret_u', 'user', '这是已撤回的秘密内容'),
      msg('keep_a', 'assistant', '保留的公开回答'),
      msg('tail_u', 'user', '覆盖点之后的追问')
    ])
    const child = h.store.create(OWNER, {
      title: '续档',
      sourceId: parent.id,
      summary: nine('旧摘要含秘密'),
      inheritedSummary: nine('旧摘要含秘密'),
      coveredUpTo: 'secret_u'
    })
    h.store.setActive(OWNER, child.id, 'auto')
    writeFileSync(join(TEST_DIR, 'root', '.memory_workflow', 'config.json'), JSON.stringify({}), 'utf8')
    return { parent, child }
  }

  it('删除前先等维护队列；排队任务不会把已删消息写回', async () => {
    const h = createHarness()
    const s = h.store.create(OWNER, { title: '会话' })
    h.store.setActive(OWNER, s.id, 'auto')
    const queued: InternalSessionJob = {
      userMsg: { id: 'q_u', role: 'user', content: '会被撤回的问题', createdAt: 1 } as ChatMessage,
      aiMsg: { id: 'q_a', role: 'assistant', content: '回答', createdAt: 2 } as ChatMessage,
      toolSummaries: []
    }
    // 仍在 500ms 合并窗口内，未 flush
    h.layer.enqueueInternalSessionJob(OWNER, s.id, queued)
    const removed = await h.layer.handleRemoveInternalMessages(OWNER, ['q_u'])
    expect(removed).toBe(1)
    const after = h.store.get(OWNER, s.id)!
    expect(after.messages.map((m) => m.id)).toEqual(['q_a'])
    expect(after.messages.some((m) => m.content.includes('会被撤回的问题'))).toBe(false)
  })

  it('删除已进后代摘要的内容：重算完成前用父档继承摘要+父档尾巴兜底，完成后摘要更新且无已删内容', async () => {
    const h = createHarness()
    const { parent, child } = await buildChain(h)
    let resolveRegen!: (v: string) => void
    h.setReply(() => new Promise<string>((r) => { resolveRegen = r }))

    const removed = await h.layer.handleRemoveInternalMessages(OWNER, ['secret_u'])
    expect(removed).toBe(1)
    // 索引已刷新
    expect(existsSync(indexDbPath(h.store, OWNER))).toBe(true)

    const pendingCtx = h.layer.buildSessionContext(h.store.get(OWNER, child.id)!)
    const pendingText = pendingCtx.anchorMessages.map((m) => m.content).join('\n')
    expect(pendingText).not.toContain('已撤回的秘密内容')
    expect(pendingText).not.toContain('旧摘要含秘密')
    expect(pendingText).toContain('父档继承摘要（无秘密）')
    expect(pendingText).toContain('正在重算')
    expect(pendingText).toContain('保留的公开回答')
    expect(pendingText).toContain('覆盖点之后的追问')
    // 重算请求：不含已删内容，也不带旧摘要
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].system).toContain('上下文压缩器')
    expect(h.calls[0].user).not.toContain('已撤回的秘密内容')
    expect(h.calls[0].user).not.toContain('旧摘要含秘密')

    resolveRegen(JSON.stringify({ summary: nine('重算后摘要'), title: '重算续档' }))
    await waitUntil(() => (h.store.get(OWNER, child.id)?.inheritedSummary ?? '').includes('重算后摘要'))
    expect(h.store.get(OWNER, parent.id)!.summary).toBe(nine('重算后摘要'))
    expect(h.store.get(OWNER, child.id)!.inheritedSummary).toBe(nine('重算后摘要'))
    const doneCtx = h.layer.buildSessionContext(h.store.get(OWNER, child.id)!)
    const doneText = doneCtx.anchorMessages.map((m) => m.content).join('\n')
    expect(doneText).not.toContain('正在重算')
    expect(doneText).not.toContain('已撤回的秘密内容')
    expect(doneText).not.toContain('旧摘要含秘密')
    expect(doneText).toContain('重算后摘要')
  })

  it('重算失败保留兜底，不把旧摘要注入', async () => {
    const h = createHarness()
    const { child } = await buildChain(h)
    h.setReply(new Error('llm down'))
    await h.layer.handleRemoveInternalMessages(OWNER, ['secret_u'])
    await waitUntil(() => h.calls.length >= 2)
    await new Promise((r) => setTimeout(r, 20))
    expect(h.calls).toHaveLength(2)
    const ctx = h.layer.buildSessionContext(h.store.get(OWNER, child.id)!)
    const text = ctx.anchorMessages.map((m) => m.content).join('\n')
    expect(text).toContain('正在重算')
    expect(text).toContain('父档继承摘要（无秘密）')
    expect(text).not.toContain('已撤回的秘密内容')
    expect(text).not.toContain('旧摘要含秘密')
  })

  it('摘要重算挂起时，新换档会等待重算完成后再生成续档', async () => {
    const h = createHarness()
    const { child } = await buildChain(h)
    let resolveRegen!: (v: string) => void
    const deferred = new Promise<string>((r) => { resolveRegen = r })
    h.setReply(() => deferred)
    await h.layer.handleRemoveInternalMessages(OWNER, ['secret_u'])
    expect(h.calls).toHaveLength(1)
    // 触发换档（正文超 1024 Token）
    h.layer.enqueueInternalSessionJob(OWNER, child.id, {
      userMsg: { id: 'big_u', role: 'user', content: '长'.repeat(3000), createdAt: 3 } as ChatMessage,
      aiMsg: { id: 'big_a', role: 'assistant', content: '答', createdAt: 4 } as ChatMessage,
      toolSummaries: []
    })
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
    // 重算未完成，换档没有调用摘要 LLM、没有切档
    await new Promise((r) => setTimeout(r, 30))
    expect(h.calls).toHaveLength(1)
    expect(h.store.getActive(OWNER)).toBe(child.id)
    // 放行重算 → 换档随后完成并创建新续档
    resolveRegen(JSON.stringify({ summary: nine('重算后摘要'), title: '重算续档' }))
    await h.layer.waitForRollover(OWNER)
    await waitUntil(() => h.store.getActive(OWNER) !== child.id)
    const newId = h.store.getActive(OWNER)!
    expect(h.store.list(OWNER)).toHaveLength(3)
    const newChild = h.store.get(OWNER, newId)!
    expect(newChild.sourceId).toBe(child.id)
    expect(newChild.inheritedSummary).toContain('重算后摘要')
    expect(newChild.summary).not.toContain('已撤回的秘密内容')
  })

  it('回退保留 inheritedSummary，删除刚换出的空续档并指回目标档案', async () => {
    const h = createHarness()
    const parent = h.store.create(OWNER, {
      title: '父档',
      inheritedSummary: '更早继承的摘要',
      summary: '会被清掉的摘要'
    })
    await h.store.appendMessages(OWNER, parent.id, [
      msg('p1', 'user', '第一问'),
      msg('p2', 'assistant', '第一答'),
      msg('p3', 'user', '要撤掉的追问')
    ])
    const child = h.store.create(OWNER, {
      title: '刚换出的空续档',
      sourceId: parent.id,
      summary: nine('含被删内容'),
      inheritedSummary: nine('含被删内容'),
      coveredUpTo: 'p3'
    })
    h.store.setActive(OWNER, child.id, 'auto')

    const res = await h.layer.handleRewindInternalSession(OWNER, 'p1', ['p2', 'p3'])
    expect(res).toEqual({ truncated: 2, deletedSessions: 1 })
    expect(h.store.get(OWNER, child.id)).toBeNull()
    expect(h.store.getActive(OWNER)).toBe(parent.id)
    const after = h.store.get(OWNER, parent.id)!
    expect(after.messages.map((m) => m.id)).toEqual(['p1'])
    expect(after.inheritedSummary).toBe('更早继承的摘要')
    expect(after.summary).toBe('')
    expect(existsSync(indexDbPath(h.store, OWNER))).toBe(true)
  })

  it('回退作废进行中的换档：等待 LLM 返回后也不建续档、不切档', async () => {
    const h = createHarness()
    const s = h.store.create(OWNER, { title: '会话' })
    await h.store.appendMessages(OWNER, s.id, [msg('m1', 'user', '第一问')])
    h.store.setActive(OWNER, s.id, 'auto')
    let resolveRollover!: (v: string) => void
    h.setReply(() => new Promise<string>((r) => { resolveRollover = r }))

    h.layer.enqueueInternalSessionJob(OWNER, s.id, {
      userMsg: { id: 'm2', role: 'user', content: '长'.repeat(3000), createdAt: 2 } as ChatMessage,
      aiMsg: { id: 'm3', role: 'assistant', content: '回答', createdAt: 3 } as ChatMessage,
      toolSummaries: []
    })
    await h.layer.flushPendingInternalSessionJobs()
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)

    const res = await h.layer.handleRewindInternalSession(OWNER, 'm1', ['m2', 'm3'])
    expect(res).toEqual({ truncated: 2, deletedSessions: 0 })
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(false)
    expect(h.store.getActive(OWNER)).toBe(s.id)
    expect(h.store.get(OWNER, s.id)!.messages.map((m) => m.id)).toEqual(['m1'])

    // 旧换档的摘要 LLM 此时才返回：已作废，不再建续档
    resolveRollover(JSON.stringify({ summary: nine('陈旧摘要'), title: '不应出现' }))
    await new Promise((r) => setTimeout(r, 30))
    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.store.getActive(OWNER)).toBe(s.id)
    expect(h.store.get(OWNER, s.id)!.inheritedSummary ?? '').not.toContain('陈旧摘要')
  })
})