/**
 * ADR-51（B3）契约与集成测试：
 * - ArtifactStore 不可变原文落盘、sha256 校验、offset/tail 分页读回与错误如实上报；
 * - 工具结果统一视图管线（原文落盘保底 → 摘要附索引 / 有界预览回退；未落盘绝不裁切）；
 * - `streamWithTools` 真接线：大工具结果落 Artifact，第二轮模型只见预览/摘要索引且能经 artifact_read 读回原文；
 * - 蒸馏额外 LLM 开销真实记录（缓存命中不算 LLM 调用、provider 不报 usage 记 usageReported=false）与成本账本；
 * - AUTO 模型路由默认不按字数/轮次暗中切档；`artifact_read` 工具与统一查询 façade；HTTP 端点 Bearer 保护。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'

const mockCreate = vi.fn()
vi.mock('openai', () => ({
  default: class MockOpenAI {
    chat = { completions: { create: mockCreate } }
  }
}))

import OpenAI from 'openai'
import { LLMClient } from '../electron/main/api/llm'
import { setOpenAIConstructorForTest } from '../electron/main/api/llm/llm-client'
import { RuntimeStore } from '../electron/main/runtime/runtime-store'
import { ArtifactStore, setDefaultArtifactStore } from '../electron/main/runtime/artifact-store'
import { installRuntimeHttpRoutes } from '../electron/main/runtime/runtime-http'
import { installAuthMiddleware } from '../electron/main/api/auth-middleware'
import { aggregateRuntimeUsage } from '../electron/main/runtime/usage-ledger'
import { ContextQueryFacade } from '../electron/main/runtime/query-facade'
import { createDistillBookkeeper, distillResultText } from '../electron/main/api/llm/tool-loop-distill'
import type { WireMessage } from '../electron/main/api/llm-types'
import { ToolResultDistiller, DEFAULT_DISTILL_CONFIG, type DistillLLM } from '../electron/main/services/tool-result-distiller'
import { createDistillStatWriter, buildDistillCallbacks } from '../electron/main/api/distill-callbacks'
import { ArtifactReadTool } from '../electron/main/tools/artifact-read'
import { resolveRoundModel } from '../electron/main/api/llm/model-switch'
import { TOOL_REGISTRY } from '@shared/tools/catalog'
import type { LLMConfig, ChatMessage } from '@shared/types'
import type { ArtifactKind } from '@shared/runtime/artifact'

setOpenAIConstructorForTest(OpenAI)

const dirs: string[] = []
const stores: RuntimeStore[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* 忽略收尾异常 */ }
  }
  for (const s of stores.splice(0)) {
    try { s.close() } catch { /* 忽略 */ }
  }
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
  setDefaultArtifactStore(null)
})

function tmpDir(prefix = 'runtime-b3-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function makeStore(file?: string): RuntimeStore {
  const s = new RuntimeStore(file ?? join(tmpDir(), 'room', 'runtime.db'))
  stores.push(s)
  return s
}

function makeArtifactStore(dir = tmpDir()): { store: RuntimeStore; artifacts: ArtifactStore } {
  const store = makeStore(join(dir, 'room', 'runtime.db'))
  const artifacts = new ArtifactStore(join(dir, 'artifacts'), store)
  return { store, artifacts }
}

/** 造一段头、中、尾标记清晰可辨认的长原文 */
function longText(total = 40_000): string {
  const midMarker = '<<<MIDDLE_SECRET_PHRASE_42>>>'
  const midStart = Math.floor(total / 2) - 100
  const midPad = 'M'.repeat(Math.max(0, midStart - total / 4))
  const chunk = `HEAD[${'H'.repeat(800)}]`
  const raw = (chunk.repeat(10) + midPad + midMarker + midPad.split('').reverse().join('') + `TAIL[${'T'.repeat(800)}]`).slice(0, total)
  return raw.length < total ? raw + 'Z'.repeat(total - raw.length) : raw
}

function wireMsgs(toolContent: string, count = 3): WireMessage[] {
  const list: Array<Record<string, unknown>> = [
    { role: 'user', content: '请帮我检索并整理这份长报告的关键细节' }
  ]
  for (let i = 0; i < count - 1; i++) {
    list.push({ role: 'tool', tool_call_id: `call_${i}`, content: toolContent })
  }
  return list as unknown as WireMessage[]
}

describe('ADR-51 ArtifactStore 不可变原文库与读回', () => {
  it('写入 → offset/maxChars 连续分页读到 eof 拼回全文；tail 尾部读取；同内容幂等复用', () => {
    const { artifacts } = makeArtifactStore()
    const full = longText(42_345)
    const rec = artifacts.save(full, { kind: 'tool-output', sourceTool: 'web_search' })
    expect(rec.charLength).toBe(full.length)
    expect(rec.byteLength).toBe(Buffer.byteLength(full, 'utf8'))

    let offset = 0
    let joined = ''
    let steps = 0
    while (true) {
      const r = artifacts.read(rec.id, { offset, maxChars: 12_000 })
      expect(r.ok).toBe(true)
      joined += r.content!
      steps++
      expect(r.nextOffset!).toBe(offset + r.returnedChars!)
      offset = r.nextOffset!
      if (r.eof) break
      expect(steps).toBeLessThan(10)
    }
    expect(steps).toBe(4)
    expect(joined).toBe(full)

    const tail = artifacts.read(rec.id, { tail: 200 })
    expect(tail.content).toBe(full.slice(-200))
    expect(tail.offset).toBe(full.length - 200)
    expect(tail.eof).toBe(true)

    // 内容寻址幂等：同样内容重复保存不会生成新记录或改变元数据
    const again = artifacts.save(full, { kind: 'log', sourceTool: 'other' })
    expect(again.id).toBe(rec.id)
    expect(artifacts.get(rec.id)?.kind).toBe('tool-output')
    expect(artifacts.list({})).toHaveLength(1)
  })

  it('文件损坏 / 文件被删 / ID 不存在时如实报错，绝不拿摘要或乱码冒充原文；非法 ID 拒绝路径穿越', () => {
    const { artifacts } = makeArtifactStore()
    const rec = artifacts.save('hello world original content')
    const file = join((artifacts as unknown as { artifactsDir: string }).artifactsDir, `${rec.id}.txt`)
    writeFileSync(file, 'corrupted content different from saved', 'utf8')
    const bad = artifacts.read(rec.id)
    expect(bad.ok).toBe(false)
    expect(bad.error).toBe('artifact-checksum-mismatch')

    rmSync(file)
    const missingFile = artifacts.read(rec.id)
    expect(missingFile.ok).toBe(false)
    expect(missingFile.error).toBe('artifact-content-missing')

    const missingRec = artifacts.read('art_00000000000000000000000000000000')
    expect(missingRec.ok).toBe(false)
    expect(missingRec.error).toBe('artifact-not-found')

    expect(artifacts.read('../../etc/passwd').ok).toBe(false)
  })
})

describe('ADR-51 统一工具结果视图管线（原文不可被摘要替代/丢失）', () => {
  it('蒸馏两次失败：超长原文被裁成有界预览，但 artifact_read 能无缝读回被省略的全部原文', async () => {
    const { artifacts } = makeArtifactStore()
    const original = longText(38_000)
    const toolMsgIdx = 1
    const conv = wireMsgs('占位', 2)
    conv[toolMsgIdx].content = original

    const book = createDistillBookkeeper({
      conversation: conv,
      artifactize: artifacts.createToolArtifactizer(),
      artifactPreviewChars: 12_000,
      distillToolResult: async () => {
        throw new Error('distiller down')
      }
    })
    book.record({ index: toolMsgIdx, toolName: 'web_search', toolCallId: 'call_1', result: original, resultMode: 'distill' })
    await book.flush()

    const view = conv[toolMsgIdx].content
    expect(view.length).toBeLessThan(15_000)
    expect(view).toContain('派生预览')
    const idMatch = view.match(/Artifact ID=(art_[a-f0-9]+)/)
    expect(idMatch).toBeTruthy()
    const artifactId = idMatch![1]

    // 用真正的 ArtifactReadTool 分页读回全文，验证与原始 result 一字不差
    const reader = new ArtifactReadTool(artifacts)
    let offset = 0
    let recovered = ''
    for (let page = 0; page < 20; page++) {
      const out = await reader.execute({ artifactId, offset, maxChars: 12_000 })
      expect(out.ok).toBe(true)
      const data = out.data as { content: string; nextOffset: number; eof: boolean }
      recovered += data.content
      offset = data.nextOffset
      if (data.eof) break
    }
    expect(recovered).toBe(original)
    expect(recovered).toContain('<<<MIDDLE_SECRET_PHRASE_42>>>')
  })

  it('蒸馏成功：摘要附 Artifact 索引尾注，且原文仍完整可查；未落盘成功时绝不裁切原文', async () => {
    const { artifacts } = makeArtifactStore()
    const original = 'X'.repeat(30_000) + 'UNIQUE_DETAIL_AT_TAIL'
    const out = await distillResultText({
      toolName: 'read_file',
      toolCallId: 'c1',
      result: original,
      distillToolResult: async () => '这是蒸馏摘要',
      artifactRef: (() => {
        const r = artifacts.save(original)
        return { artifactId: r.id, totalChars: r.charLength }
      })(),
      maxPreviewChars: 10_000
    })
    expect(out.startsWith('这是蒸馏摘要')).toBe(true)
    expect(out).toContain('art_')
    expect(out).toContain('原文 Artifact 索引')
    const footerId = out.match(/Artifact ID=(art_[a-f0-9]+)/)![1]
    const full = artifacts.read(footerId, { offset: 0, maxChars: 50_000 })
    expect(full.content).toBe(original)

    // 安全不变量：artifactize 未成功（返回 undefined）且蒸馏失败 → 必须返回逐字原文，绝不用预览覆盖
    const unsaved = await distillResultText({
      toolName: 'read_file',
      toolCallId: 'c2',
      result: original,
      distillToolResult: async () => undefined,
      artifactRef: undefined,
      maxPreviewChars: 5_000
    })
    expect(unsaved).toBe(original)

    // 显式 resultMode='full'：即使有 Artifact 与超小预览阈值也绝不裁切
    const conv = wireMsgs(original, 2)
    const book = createDistillBookkeeper({
      conversation: conv,
      artifactize: artifacts.createToolArtifactizer(),
      artifactPreviewChars: 100,
      distillToolResult: async () => '摘要'
    })
    book.record({ index: 1, toolName: 'read_file', toolCallId: 'c3', result: original, resultMode: 'full' })
    await book.flush()
    expect(conv[1].content).toBe(original)
  })

  it('streamWithTools 真接线：下一轮 LLM 请求收到有界预览，不再收到未落盘裸摘要（原文 38k 可从 Artifact 读回）', async () => {
    mockCreate.mockReset()
    mockCreate
      .mockImplementationOnce(() => Promise.resolve(makeToolCallStream('web_search', { query: 'k' })))
      .mockImplementationOnce(() => Promise.resolve(makeTextStream('完成')))

    const { artifacts } = makeArtifactStore()
    setDefaultArtifactStore(artifacts)
    const originalPayload = 'H'.repeat(15_000) + 'SECRET_MID_PAYLOAD_999' + 'T'.repeat(15_000)
    const rawResult = JSON.stringify({ ok: true, data: originalPayload })

    const cfg: LLMConfig = {
      provider: 'openai',
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'test-key',
      model: 'gpt-test',
      temperature: 0.7,
      maxTokens: 2048,
      reasoningEffort: 'off',
      streamingSpeed: 1
    } as unknown as LLMConfig
    const client = new LLMClient(cfg)
    const tool = {
      name: 'web_search',
      description: 'search',
      parameters: {},
      execute: async () => rawResult
    }

    await client.streamWithTools(
      [{ id: 'm1', role: 'user', content: 'hi', createdAt: Date.now() }] as ChatMessage[],
      [tool],
      {
        onToken: () => {},
        onDone: () => {},
        onError: (e) => { throw e },
        toolArtifactize: artifacts.createToolArtifactizer(),
        artifactPreviewChars: 12_000,
        // 蒸馏抛错（重试 2 次均失败）→ 走 Artifact 有界预览回退
        distillToolResult: async () => { throw new Error('llm distill timeout') }
      }
    )

    const body2 = mockCreate.mock.calls[1][0] as { messages: Array<{ role: string; content: string }> }
    const toolMsgs = body2.messages.filter((m) => m.role === 'tool')
    expect(toolMsgs).toHaveLength(1)
    const secondRoundContent = toolMsgs[0].content
    expect(secondRoundContent).toContain('派生预览')
    expect(secondRoundContent).toContain('art_')
    expect(secondRoundContent).not.toContain('SECRET_MID_PAYLOAD_999')

    const footerId = secondRoundContent.match(/Artifact ID=(art_[a-f0-9]+)/)![1]
    const rec = artifacts.read(footerId, { offset: 0, maxChars: 50_000 })
    expect(rec.content).toBe(rawResult)
    expect(rec.content).toContain('SECRET_MID_PAYLOAD_999')
  })
})

describe('ADR-51 蒸馏真实开销记账与成本账本', () => {
  it('缓存命中不产生额外 LLM 调用统计；provider 报 usage 记真实 token、不报记 usageReported=false；费用未知为 null', async () => {
    let llmCalls = 0
    const fakeLlm: DistillLLM = {
      chatWithTools: async () => {
        llmCalls++
        if (llmCalls === 1) {
          return { content: '{"useful":true,"summary":"要点"}', usage: { inputTokens: 800, outputTokens: 30, cacheReadTokens: 20 } }
        }
        return { content: null } // 第二次失败且 provider 未返回 usage
      }
    }
    const stats: Array<Record<string, unknown>> = []
    const store = makeStore()
    const writeStat = createDistillStatWriter(store)
    const distiller = new ToolResultDistiller(
      () => fakeLlm,
      () => ({ ...DEFAULT_DISTILL_CONFIG, enabled: true, minChars: 0 }),
      false,
      { onStat: (s) => { stats.push(s as unknown as Record<string, unknown>); writeStat(s) }, resolveModel: () => 'qwen-local' }
    )

    // 同入参第 1 次走 LLM、第 2 次命中缓存（llmCalls 不变，不重复记 LLM 开销）
    const first = await distiller.distill('web_search', 'a'.repeat(5000), 'intent')
    const cached = await distiller.distill('web_search', 'a'.repeat(5000), 'intent')
    expect(first).toBeTruthy()
    expect(cached).toBe(first)
    expect(llmCalls).toBe(1)

    // 新内容第 3 次调 LLM 但返回 null（失败，无 usage）
    await distiller.distill('web_search', 'b'.repeat(5000), 'intent')
    expect(llmCalls).toBe(2)
    expect(stats).toHaveLength(2)
    expect(stats[0]).toMatchObject({ model: 'qwen-local', ok: true, usageReported: true, inputTokens: 800, outputTokens: 30 })
    expect(stats[1]).toMatchObject({ model: 'qwen-local', ok: false, usageReported: false })
    expect(stats[1].inputTokens).toBeUndefined()

    // 写入两个 Run：一个已知 costUsd=0.02，一个 costUsd=null → 总 costUsd 必须为 null 而非部分和 0.02
    store.createRun({ id: 'run-cost-1', sessionId: 's', kind: 'chat', idempotencyKey: 'ik-cost-1', inputRef: 'x', modelProfile: 'prof-a' })
    store.recordRunUsage('run-cost-1', { inputTokens: 100, outputTokens: 20, costUsd: 0.02 })
    store.createRun({ id: 'run-cost-2', sessionId: 's', kind: 'chat', idempotencyKey: 'ik-cost-2', inputRef: 'x', modelProfile: 'prof-a' })
    store.recordRunUsage('run-cost-2', { inputTokens: 200, outputTokens: 10 })

    const ledger = aggregateRuntimeUsage(store.listRuns({ limit: 10 }), store.listEventsByType('tool.distill'))
    expect(ledger.distill).toMatchObject({ llmCalls: 2, failedCalls: 1, usageReportedCalls: 1, inputTokens: 800, outputTokens: 30, costUsd: null })
    expect(ledger.totals.runs).toBe(2)
    expect(ledger.totals.inputTokens).toBe(300)
    expect(ledger.totals.knownCostUsd).toBeCloseTo(0.02)
    expect(ledger.totals.costUnknownRuns).toBe(1)
    expect(ledger.totals.costUsd).toBeNull()
    expect(ledger.byModel[0].model).toBe('prof-a')
  })

  it('buildDistillCallbacks 统一出口返回 toolArtifactize 与 artifactPreviewChars', () => {
    const { artifacts } = makeArtifactStore()
    const cfgStore = { get: () => ({ toolResultDistill: { artifactPreviewChars: 9000 } }) } as unknown as Parameters<typeof buildDistillCallbacks>[1]
    const distiller = new ToolResultDistiller(() => null, () => DEFAULT_DISTILL_CONFIG)
    const cbs = buildDistillCallbacks(distiller, cfgStore, { artifactStore: artifacts })
    expect(typeof cbs.toolArtifactize).toBe('function')
    expect(cbs.artifactPreviewChars).toBe(9000)
    const ref = cbs.toolArtifactize!('read_file', 'tc', 'hello artifact world')
    expect(ref?.totalChars).toBe('hello artifact world'.length)
    expect(artifacts.get(ref!.artifactId)?.sourceTool).toBe('read_file')
  })
})

describe('ADR-51 AUTO 模型路由默认不按固定文案长度/轮次暗中切模型', () => {
  const POOL = [
    { id: 'fast-model', tier: 'fast' as const, enabled: true },
    { id: 'strong-model', tier: 'strong' as const, enabled: true }
  ]
  const baseFeatures = { round: 3, prevToolCalls: 0, prevToolFailures: 0, guardrailActive: false, userMessageLength: 9_000, contextRatio: null }

  it('默认 heuristicLength/heuristicRounds 关闭：长文案+多轮收尾近似不切模型；显式开启才切', () => {
    const common = {
      baseURL: undefined,
      currentModel: 'fast-model',
      features: baseFeatures,
      dwellRounds: 99,
      availableModels: ['fast-model', 'strong-model']
    }
    const off = resolveRoundModel({ ...common, router: { enabled: true, pool: POOL } })
    expect(off.switched).toBe(false)
    expect(off.model).toBe('fast-model')

    const lenOn = resolveRoundModel({ ...common, router: { enabled: true, pool: POOL, heuristicLength: true } })
    expect(lenOn.switched).toBe(true)
    expect(lenOn.model).toBe('strong-model')
    expect(lenOn.reason).toContain('长度启发(显式开启)')

    const roundOn = resolveRoundModel({
      ...common,
      features: { ...baseFeatures, userMessageLength: 10 },
      router: { enabled: true, pool: POOL, heuristicRounds: true }
    })
    expect(roundOn.switched).toBe(true)
    expect(roundOn.reason).toContain('轮次启发(显式开启)')
  })

  it('真实故障信号（工具失败）仍默认切 strong，切换理由可审计', () => {
    const res = resolveRoundModel({
      baseURL: undefined,
      router: { enabled: true, pool: POOL },
      currentModel: 'fast-model',
      features: { ...baseFeatures, userMessageLength: 10, prevToolFailures: 2 },
      dwellRounds: 99,
      availableModels: ['fast-model', 'strong-model']
    })
    expect(res.switched).toBe(true)
    expect(res.model).toBe('strong-model')
    expect(res.reason).toContain('上轮失败 2')
  })
})

describe('ADR-51 artifact_read 工具与统一查询 façade', () => {
  it('artifact_read 注册进工具目录（defaultEnabled/riskLevel=low），execute 分页与错误提示准确', async () => {
    const entry = TOOL_REGISTRY.find((t) => t.id === 'artifact_read')
    expect(entry).toBeTruthy()
    expect(entry!.defaultEnabled).toBe(true)
    expect(entry!.riskLevel).toBe('low')

    const { artifacts } = makeArtifactStore()
    const text = '0123456789'.repeat(500) // 5000 字符
    const rec = artifacts.save(text, { sourceTool: 'shell' })
    setDefaultArtifactStore(artifacts) // 也验证默认单例解析路径

    const tool = new ArtifactReadTool(artifacts)
    const p1 = await tool.execute({ artifactId: rec.id, offset: 100, maxChars: 1000 })
    expect(p1.ok).toBe(true)
    const d1 = p1.data as { content: string; nextOffset: number; eof: boolean; hint: string }
    expect(d1.content).toBe(text.slice(100, 1100))
    expect(d1.nextOffset).toBe(1100)
    expect(d1.eof).toBe(false)
    expect(d1.hint).toContain('"offset":1100')

    const tailRes = await tool.execute({ artifactId: rec.id, tail: 50 })
    expect((tailRes.data as { content: string }).content).toBe(text.slice(-50))

    const notFound = await tool.execute({ artifactId: 'art_ffffffffffffffffffffffffffffffff' })
    expect(notFound.ok).toBe(false)
    expect(notFound.error).toContain('未找到该 Artifact')
  })

  it('ContextQueryFacade：Artifact 关键字命中原文深处并给出精确读回 offset；会话 index.db SQL 只读查询返回 QueryHit', async () => {
    const { store, artifacts } = makeArtifactStore()
    const filler = 'N'.repeat(20_000)
    const text = `${filler}NEEDLE_MAGIC_TOKEN_XYZ${'M'.repeat(5000)}`
    const rec = artifacts.save(text, { kind: 'search', sourceTool: 'grep' })
    const facade = new ContextQueryFacade(store, artifacts)

    const hits = facade.queryArtifacts({ keyword: 'needle_magic_token_xyz' })
    expect(hits).toHaveLength(1)
    expect(hits[0].sourceRef).toBe(`artifact:${rec.id}`)
    expect(hits[0].score).toBeNull()
    expect(hits[0].excerpt).toContain('NEEDLE_MAGIC_TOKEN_XYZ')
    const loc = hits[0].locator as { matchOffset: number; readOffset: number; artifactId: string }
    expect(text.slice(loc.matchOffset, loc.matchOffset + 'NEEDLE_MAGIC_TOKEN_XYZ'.length)).toBe('NEEDLE_MAGIC_TOKEN_XYZ')
    const slice = facade.readArtifact(loc.artifactId, { offset: loc.readOffset, maxChars: 500 })
    expect(slice.content).toContain('NEEDLE_MAGIC_TOKEN_XYZ')

    // 建临时会话 index.db 测试统一 QueryHit 输出
    const dir = tmpDir()
    const idxFile = join(dir, 'index.db')
    const db = new DatabaseSync(idxFile)
    db.exec(`CREATE TABLE archives (id TEXT PRIMARY KEY, title TEXT, summary TEXT, abs_path TEXT, file_path TEXT, updated_at INTEGER, total_chars INTEGER)`)
    db.prepare(`INSERT INTO archives VALUES ('s_ext_1', '计划会话', '讲上下文数据库化', '/tmp/a.json', 'a.json', 123, 500)`).run()
    db.close()

    const sRes = facade.querySessionsBySql({
      indexDbPath: idxFile,
      sql: 'SELECT id, title, summary, abs_path, file_path FROM archives WHERE id = ?',
      params: ['s_ext_1']
    })
    expect(sRes.ok).toBe(true)
    expect(sRes.hits![0].sourceRef).toBe('session:s_ext_1')
    expect(sRes.hits![0].excerpt).toContain('讲上下文数据库化')
    expect((sRes.hits![0].locator as { absPath: string }).absPath).toBe('/tmp/a.json')

    const writeAttempt = facade.querySessionsBySql({ indexDbPath: idxFile, sql: `DELETE FROM archives`, params: [] })
    expect(writeAttempt.ok).toBe(false)
  })
})

describe('ADR-51 /api/runtime Artifact / 用量 / 查询 HTTP 端点（全局 Bearer 保护）', () => {
  it('无 token 401；带 token 可分页读 Artifact、查 usage（未知费用 null）、关键字查询 artifacts 与 sessions', async () => {
    const dir = tmpDir()
    const runtime = makeStore(join(dir, 'room', 'runtime.db'))
    const artifacts = new ArtifactStore(join(dir, 'artifacts'), runtime)
    const rec = artifacts.save('B'.repeat(500) + 'HTTP_UNIQUE_KEYWORD' + 'C'.repeat(500), { kind: 'tool-output' as ArtifactKind, sourceTool: 'web_search' })
    runtime.createRun({ id: 'run-u1', sessionId: 's1', kind: 'chat', idempotencyKey: 'iku1', inputRef: 'x', modelProfile: 'prof-http' })
    runtime.recordRunUsage('run-u1', { inputTokens: 77, outputTokens: 11 })

    const idxFile = join(dir, 'index.db')
    const db = new DatabaseSync(idxFile)
    db.exec(`CREATE TABLE archives (id TEXT PRIMARY KEY, title TEXT, summary TEXT, abs_path TEXT, file_path TEXT, updated_at INTEGER, total_chars INTEGER)`)
    db.prepare(`INSERT INTO archives VALUES ('s_http_1', 'HTTP会话', '', '/tmp/http.json', 'http.json', 999, 10)`).run()
    db.close()

    const app = express()
    const secret = 'b3-test-secret-token'
    installAuthMiddleware(app, { getApiTokenSecret: () => secret })
    app.use(express.json())
    const hub = { store: runtime } as unknown as import('../electron/main/runtime/runtime-hub').RuntimeHub
    installRuntimeHttpRoutes(app, {
      getDataRoot: () => dir,
      resolveHub: () => hub,
      resolveArtifactStore: () => artifacts,
      resolveIndexDbPath: () => idxFile
    })

    const server = app.listen(0)
    cleanups.push(() => new Promise<void>((res) => server.close(() => res())))
    await new Promise<void>((res) => server.once('listening', () => res()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const base = `http://127.0.0.1:${port}`
    expect(port).not.toBe(62002)

    expect((await fetch(`${base}/api/runtime/artifacts`)).status).toBe(401)
    expect((await fetch(`${base}/api/runtime/usage`)).status).toBe(401)
    expect((await fetch(`${base}/api/runtime/query/artifacts`)).status).toBe(401)

    const auth = { Authorization: `Bearer ${secret}` }
    const part = await (await fetch(`${base}/api/runtime/artifacts/${rec.id}?offset=500&maxChars=16`, { headers: auth })).json() as {
      ok: boolean; content: string; nextOffset: number; eof: boolean
    }
    expect(part.ok).toBe(true)
    expect(part.content).toBe('HTTP_UNIQUE_KEYW')
    expect(part.nextOffset).toBe(516)

    const missing = await fetch(`${base}/api/runtime/artifacts/art_00000000000000000000000000000000`, { headers: auth })
    expect(missing.status).toBe(404)

    const usage = await (await fetch(`${base}/api/runtime/usage`, { headers: auth })).json() as {
      usage: { totals: { costUsd: number | null; inputTokens: number }; byModel: Array<{ model: string; costUsd: number | null }> }
    }
    expect(usage.usage.totals.inputTokens).toBe(77)
    expect(usage.usage.totals.costUsd).toBeNull()
    expect(usage.usage.byModel[0]).toMatchObject({ model: 'prof-http', costUsd: null })

    const qHits = await (await fetch(`${base}/api/runtime/query/artifacts?keyword=${encodeURIComponent('HTTP_UNIQUE_KEYWORD')}`, { headers: auth })).json() as {
      ok: boolean; hits: Array<{ sourceRef: string; excerpt: string }>
    }
    expect(qHits.hits).toHaveLength(1)
    expect(qHits.hits[0].excerpt).toContain('HTTP_UNIQUE_KEYWORD')

    const sHits = await (await fetch(`${base}/api/runtime/query/sessions?sql=${encodeURIComponent('SELECT id, title, abs_path FROM archives')}`, { headers: auth })).json() as {
      ok: boolean; hits: Array<{ sourceRef: string }>
    }
    expect(sHits.hits[0].sourceRef).toBe('session:s_http_1')

    // 非 SELECT 写 SQL 返回 400 不执行
    const badSql = await fetch(`${base}/api/runtime/query/sessions?sql=${encodeURIComponent('DROP TABLE archives')}`, { headers: auth })
    expect(badSql.status).toBe(400)
  })
})

function makeToolCallStream(name: string, args: Record<string, unknown>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name, arguments: JSON.stringify(args) } }] } }]
      }
      yield { choices: [{ delta: {} }] }
    }
  }
}

function makeTextStream(text = 'done') {
  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: text } }] }
    }
  }
}
