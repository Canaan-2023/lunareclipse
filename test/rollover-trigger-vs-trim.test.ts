/**
 * 续档快满时：换档先接管，注入不许每轮裁头。
 *
 * 为什么存在：注入内容是「固定部分（继承摘要 + 父档尾巴）+ 本档正文」。换档若只看本档正文，
 * 固定部分大时总量会先撞上裁剪线，于是每轮都从开头裁掉几条，第二条（锚点）随之变化，
 * 前缀缓存从这里整段失效，被裁掉的开头又还没进任何摘要。
 * 作用：钉住两条口径——①换档按实际注入总量触发，但正文不足预算 30% 不换（避免连续换档）；
 * ②注入裁剪只在总量超过 1.5 倍预算时发生，换档在此之前就该把档切走。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { createInternalSessionLayer, type InternalSessionLayer } from '../electron/main/api/internal-session'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { countTokens } from '../shared/utils/token-estimate'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage } from '@shared/types'

const OWNER = 'sess_owner_trim'
const MODEL = 'qwen2.5-72b-instruct'
const BUDGET = 20000
const TEST_DIR = join(tmpdir(), `internal-session-trim-${process.pid}-${Date.now()}`)

interface Harness {
  layer: InternalSessionLayer
  store: InternalSessionStore
  releaseInheritance: () => void
}

function createHarness(): Harness {
  const root = join(TEST_DIR, 'root')
  const dataDir = join(TEST_DIR, 'sessions')
  mkdirSync(join(root, '.memory_workflow'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const store = new InternalSessionStore(() => dataDir)
  let release!: () => void
  const gate = new Promise<string>((r) => {
    release = () => r('{"summary":"续档摘要"}')
  })
  const chatWithTools = async (messages: Array<{ role: string; content: string }>) => {
    if ((messages[0]?.content ?? '').includes('上下文压缩器')) return { content: await gate }
    return { content: '{"summary":"常态摘要"}' }
  }
  const clientFactory = vi.fn(() => ({ isReady: () => true, chatWithTools }))
  const layer = createInternalSessionLayer({
    configStore: { get: () => ({ llm: { model: MODEL }, contextBudgetTokens: BUDGET }) } as unknown as ConfigStore,
    sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
    sharedInternalSessionStore: store,
    toolCtx: { paths: { root } } as unknown as ToolContext,
    makeLlmClient: clientFactory as unknown as never,
    sealRawMemory: () => {}
  })
  return { layer, store, releaseInheritance: release }
}

const text = (chars: number): string => 'x'.repeat(chars)
const msg = (id: string, content: string, createdAt = 1): ChatMessage => ({
  id,
  role: 'user',
  content,
  createdAt
})

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

describe('注入裁剪阈值', () => {
  it('总量没到 1.5 倍预算 → 一条都不裁（锚点里没有上下文边界）', async () => {
    const h = createHarness()
    const internal = h.store.create(OWNER, { title: '档' })
    const first = text(48000)
    const second = text(48000) // 合计 ≈ 1.2 × 预算：已过预算，但没到裁剪线
    await h.store.appendMessages(OWNER, internal.id, [
      { id: 'm1', role: 'user', content: first, createdAt: 1 },
      { id: 'm2', role: 'user', content: second, createdAt: 2 }
    ])
    expect(countTokens(first) + countTokens(second)).toBeGreaterThan(BUDGET)
    const context = h.layer.buildSessionContext(h.store.get(OWNER, internal.id)!)
    expect(context.anchorMessages.some((m) => m.content.includes('【上下文边界】'))).toBe(false)
    expect(context.anchorMessages.some((m) => m.id === 'm1')).toBe(true)
    expect(context.anchorMessages.some((m) => m.id === 'm2')).toBe(true)
  })

  it('总量超过 1.5 倍预算 → 才从最旧处裁，并给出边界说明', async () => {
    const h = createHarness()
    const internal = h.store.create(OWNER, { title: '档' })
    const old = text(96000)
    const fresh = text(32000) // 合计 ≈ 1.6 × 预算
    await h.store.appendMessages(OWNER, internal.id, [
      { id: 'm_old', role: 'user', content: old, createdAt: 1 },
      { id: 'm_fresh', role: 'user', content: fresh, createdAt: 2 }
    ])
    expect(countTokens(old) + countTokens(fresh)).toBeGreaterThan(BUDGET * 1.5)
    const context = h.layer.buildSessionContext(h.store.get(OWNER, internal.id)!)
    expect(context.anchorMessages.some((m) => m.content.includes('【上下文边界】'))).toBe(true)
    expect(context.anchorMessages.some((m) => m.id === 'm_fresh')).toBe(true)
  })
})

describe('换档触发口径', () => {
  it('固定部分把注入总量顶过预算、正文也过 30% → 触发换档（不等正文单独超预算）', async () => {
    const h = createHarness()
    const internal = h.store.create(OWNER, { title: '档', inheritedSummary: text(64000) })
    h.store.setActive(OWNER, internal.id, 'auto')
    const body = text(28000) // ≈ 7500 tokens ≥ 30% 预算
    expect(countTokens(body)).toBeGreaterThanOrEqual(BUDGET * 0.3)
    h.layer.enqueueInternalSessionJob(OWNER, internal.id, {
      userMsg: msg('u1', body),
      aiMsg: { ...msg('a1', body, 2), role: 'assistant' },
      toolSummaries: []
    })
    await h.layer.flushPendingInternalSessionJobsFor(OWNER)
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(true)
    h.releaseInheritance()
    await h.layer.waitForRollover(OWNER)
  })

  it('注入总量过了预算但正文不到 30% → 不换档（避免连续换档）', async () => {
    const h = createHarness()
    const internal = h.store.create(OWNER, { title: '档', inheritedSummary: text(64000) })
    h.store.setActive(OWNER, internal.id, 'auto')
    const tiny = text(3000) // ≈ 940 tokens < 30% 预算
    expect(countTokens(tiny)).toBeLessThan(BUDGET * 0.3)
    h.layer.enqueueInternalSessionJob(OWNER, internal.id, {
      userMsg: msg('u1', tiny),
      aiMsg: { ...msg('a1', tiny, 2), role: 'assistant' },
      toolSummaries: []
    })
    await h.layer.flushPendingInternalSessionJobsFor(OWNER)
    expect(h.layer.isRolloverInProgress(OWNER)).toBe(false)
    h.releaseInheritance()
  })
})

