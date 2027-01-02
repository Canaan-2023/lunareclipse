/**
 * 换档进行中编辑/重新生成：被删内容不许回弹。
 *
 * 为什么存在：换档是后台跑摘要 LLM 的异步任务，启动时抓的是当时的原文。用户在这个窗口里
 * 编辑重发或重新生成，会把这个窗口之前的内容删掉；若换档不当作废继续写，它会把含已删内容的
 * 继承摘要写进父档、再建一个续档并抢走承接指针，用户看到的就是「删了又回来」。
 * 作用：钉住 resolveStreamSessionContext 的 supersededIds 分支——在飞换档先作废，
 * 再 truncate，父档 summary 清空，不新建续档，承接指针指回被截断的那一档。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { createInternalSessionLayer, type InternalSessionLayer } from '../electron/main/api/internal-session'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage } from '@shared/types'

const OWNER = 'sess_owner_rollover'
const MODEL = 'qwen2.5-72b-instruct'
const TEST_DIR = join(tmpdir(), `internal-session-rollover-supersede-${process.pid}-${Date.now()}`)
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

interface Harness {
  layer: InternalSessionLayer
  store: InternalSessionStore
  releaseInheritance: () => void
  inheritanceCalls: () => number
}

function createHarness(): Harness {
  const root = join(TEST_DIR, 'root')
  const dataDir = join(TEST_DIR, 'sessions')
  mkdirSync(join(root, '.memory_workflow'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const store = new InternalSessionStore(() => dataDir)
  let release!: () => void
  const gate = new Promise<string>((r) => {
    release = () => r(JSON.stringify({ summary: nine('含被删内容的换档摘要'), title: '续档会话' }))
  })
  let inheritanceCalls = 0
  const chatWithTools = async (
    messages: Array<{ role: string; content: string }>
  ): Promise<{ content: string | null; finishReason?: string }> => {
    const system = messages[0]?.content ?? ''
    if (system.includes('上下文压缩器')) {
      inheritanceCalls += 1
      return { content: await gate }
    }
    return { content: JSON.stringify({ summary: nine('常态摘要') }) }
  }
  const clientFactory = vi.fn(() => ({ isReady: () => true, chatWithTools }))
  const layer = createInternalSessionLayer({
    configStore: { get: () => ({ llm: { model: MODEL }, contextBudgetTokens: 1024 }) } as unknown as ConfigStore,
    sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
    sharedInternalSessionStore: store,
    toolCtx: { paths: { root } } as unknown as ToolContext,
    makeLlmClient: clientFactory as unknown as never,
    sealRawMemory: () => {}
  })
  return { layer, store, releaseInheritance: release, inheritanceCalls: () => inheritanceCalls }
}

const msg = (id: string, role: 'user' | 'assistant', content: string, createdAt: number): ChatMessage => ({
  id, role, content, createdAt
})

/** 让内部会话里先有一轮问答，再让第二轮把正文顶过预算、把换档顶起来（换档摘要卡在 gate 上）。 */
async function startRolloverMidFlight(h: Harness): Promise<{ internalId: string }> {
  const internal = h.store.create(OWNER, { title: '测试档' })
  const internalId = internal.id
  h.store.setActive(OWNER, internalId, 'auto')
  h.layer.enqueueInternalSessionJob(OWNER, internalId, {
    userMsg: msg('u1', 'user', '第一问'.repeat(300), 1),
    aiMsg: msg('a1', 'assistant', '第一答'.repeat(300), 2),
    toolSummaries: []
  })
  await h.layer.flushPendingInternalSessionJobsFor(OWNER)
  expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
  return { internalId }
}

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

describe('换档进行中编辑/重新生成', () => {
  it('在飞换档作废：不新建续档，承接指针留在被截断的那一档', async () => {
    const h = createHarness()
    const { internalId } = await startRolloverMidFlight(h)
    const resolved = await h.layer.resolveStreamSessionContext({
      opts: undefined,
      sessionId: OWNER,
      messages: [msg('u1', 'user', '第一问'.repeat(300), 1)],
      activeInternalContext: { sessionId: OWNER, internalId },
      supersededIds: ['a1']
    })
    // 放行那个本应被作废的换档：它不许再写档
    h.releaseInheritance()
    await new Promise((r) => setTimeout(r, 50))

    expect(h.store.list(OWNER)).toHaveLength(1)
    expect(h.store.getActive(OWNER)).toBe(internalId)
    const parent = h.store.get(OWNER, internalId)!
    expect(parent.messages.some((m) => m.id === 'a1')).toBe(false)
    // 被删内容不许经由锚点（继承摘要 / 原文）回到上下文
    const anchorText = (resolved.sessionContext?.anchorMessages ?? []).map((m) => m.content).join('\n')
    expect(anchorText).not.toContain('含被删内容的换档摘要')
    expect(anchorText).not.toContain('第一答')
  })

  it('被截断档案的 summary 清空：摘要里不再留着已删内容', async () => {
    const h = createHarness()
    const { internalId } = await startRolloverMidFlight(h)
    // 先给父档一个「上一版摘要」，模拟上一轮换档已写过摘要
    await h.store.update(OWNER, internalId, { summary: nine('旧摘要') })
    await h.layer.resolveStreamSessionContext({
      opts: undefined,
      sessionId: OWNER,
      messages: [msg('u1', 'user', '第一问'.repeat(300), 1)],
      activeInternalContext: { sessionId: OWNER, internalId },
      supersededIds: ['a1']
    })
    h.releaseInheritance()
    await new Promise((r) => setTimeout(r, 50))
    expect(h.store.get(OWNER, internalId)!.summary).toBe('')
  })
})
