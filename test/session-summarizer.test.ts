import { describe, it, expect, vi } from 'vitest'
import {
  generateInheritanceSummary,
  buildMechanicalInheritanceSummary,
  normalizeNineSectionSummary,
  compressSectionSixForTokenLimit,
  computeSummaryMaxTokens
} from '../electron/main/services/session-summarizer'
import { countTokens } from '../shared/utils/token-estimate'
import type { InternalSession } from '../shared/types'

/**
 * 会话摘要服务回归（session-summarizer，任务 4/5 起只在换档时生成）：
 * 1) 换档继承摘要 —— summary 必填、title/cacheLocations 可选、失败=null；
 * 2) Token 长度约束 —— 上限 min(有效预算×30%, 8000)，超长优先压缩第 6 段（约束/禁令保留原话、
 *    较早消息合并），不切尾部；
 * 3) finishReason === 'length' 算失败；机械摘要兜底仍满足九段结构。
 */
function internal(over: Partial<InternalSession> = {}): InternalSession {
  const base: InternalSession = {
    filePath: 'x.json',
    id: 'is_test',
    ownerSessionId: 'ses_1',
    title: '测试会话',
    summary: '旧摘要',
    inheritedSummary: '旧摘要',
    createdAt: 1725000000000,
    updatedAt: 1725000000000,
    messages: [
      { id: 'm1', role: 'user', content: '问题一', createdAt: 1725000000000 },
      { id: 'm2', role: 'assistant', content: '回答一', createdAt: 1725000001000 },
      { id: 'm3', role: 'user', content: '问题二', createdAt: 1725000002000 }
    ],
    totalChars: 100,
    cacheLocations: ['memory/block-a', 'memory/block-b']
  }
  return { ...base, ...over }
}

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

describe('session-summarizer 换档继承摘要', () => {
  it('LLM 返回总结 → 继承摘要采纳（summary 必填、title/cacheLocations 可选采纳、无 keepIds）', async () => {
    const session = internal()
    const chat = vi.fn().mockResolvedValue(JSON.stringify({
      summary: nine('A 方案选型：选定 A，B 已弃用；下一步实现模块 X'),
      cacheLocations: ['memory/block-a'],
      title: 'A方案落地'
    }))
    const plan = await generateInheritanceSummary(chat, { internal: session })
    expect(plan).not.toBeNull()
    expect(plan!.summary).toContain('A 方案选型')
    expect(plan!.cacheLocations).toEqual(['memory/block-a'])
    expect(plan!.title).toBe('A方案落地')
    expect(plan).not.toHaveProperty('keepIds')
    // 提示词带 Token 长度要求与九段契约
    const [msgs, , callOpts] = chat.mock.calls[0]
    expect(msgs[0].content).toContain('1. 用户的主要请求与意图')
    expect(msgs[0].content).toContain('9. 续接上下文')
    expect(msgs[1].content).toContain('Token')
    expect(callOpts.timeoutMs).toBeGreaterThanOrEqual(180000)
    expect(callOpts.maxTokens).toBeGreaterThan(2048)
  })

  it('summary 缺失/空/缺段 → null（宁可不继承，由上层重试/机械兜底）', async () => {
    const session = internal()
    expect(await generateInheritanceSummary(vi.fn().mockResolvedValue(JSON.stringify({ title: '没有摘要' })), { internal: session })).toBeNull()
    expect(await generateInheritanceSummary(vi.fn().mockResolvedValue(JSON.stringify({ summary: '   ' })), { internal: session })).toBeNull()
    expect(await generateInheritanceSummary(vi.fn().mockResolvedValue(JSON.stringify({ summary: '1. 用户请求：只有一段' })), { internal: session })).toBeNull()
  })

  it('title/cacheLocations 缺省 → 仅 summary', async () => {
    const session = internal()
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('仅摘要') }))
    const plan = await generateInheritanceSummary(chat, { internal: session })
    expect(plan).toEqual({ summary: nine('仅摘要') })
  })

  it('LLM 抛错 / 非法输出 / 字段类型错 / finishReason=length → null', async () => {
    expect(await generateInheritanceSummary(vi.fn().mockRejectedValue(new Error('boom')), { internal: internal() })).toBeNull()
    expect(await generateInheritanceSummary(vi.fn().mockResolvedValue('随便说说'), { internal: internal() })).toBeNull()
    expect(await generateInheritanceSummary(vi.fn().mockResolvedValue(JSON.stringify({ summary: 123 })), { internal: internal() })).toBeNull()
    const truncated = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('被截断') }))
    truncated.mockResolvedValue({ content: JSON.stringify({ summary: nine('被截断') }), finishReason: 'length' })
    expect(await generateInheritanceSummary(truncated, { internal: internal() })).toBeNull()
  })

  it('JSON 九段完整保留：不再按旧字符数 20000 截断，但受 Token 上限约束', async () => {
    const full = nine('采用 A 方案')
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: full }))
    const out = await generateInheritanceSummary(chat, { internal: internal(), maxSummaryTokens: 8000 })
    expect(out!.summary).toBe(full)
  })

  it('markdown JSON 与 XML 兜底可解析，analysis 被剥离', async () => {
    const fenced = vi.fn().mockResolvedValue(`\`\`\`json\n${JSON.stringify({ summary: nine('围栏') })}\n\`\`\``)
    expect((await generateInheritanceSummary(fenced, { internal: internal() }))!.summary).toBe(nine('围栏'))
    const xml = vi.fn().mockResolvedValue(`<analysis>草稿</analysis><summary>${nine('XML')}</summary>`)
    expect((await generateInheritanceSummary(xml, { internal: internal() }))!.summary).toBe(nine('XML'))
  })

  it('sourceMessages 进入原料（含上一档尾巴时以 sourceMessages 为准）', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('尾巴') }))
    await generateInheritanceSummary(chat, {
      internal: internal(),
      sourceMessages: [
        { id: 'p1', role: 'user', content: '【上一档未纳入继承摘要的原文】旧问题', createdAt: 1 },
        { id: 'm1', role: 'user', content: '本档问题', createdAt: 2 }
      ]
    })
    const user = chat.mock.calls[0][0][1].content as string
    expect(user).toContain('【上一档未纳入继承摘要的原文】旧问题')
    expect(user).toContain('本档问题')
  })
})

describe('摘要 Token 上限与第 6 段压缩', () => {
  it('上限 = min(有效预算×30%, 8000 Token)', () => {
    expect(computeSummaryMaxTokens(256000)).toBe(8000)
    expect(computeSummaryMaxTokens(110880)).toBe(8000)
    expect(computeSummaryMaxTokens(20000)).toBe(6000)
    expect(computeSummaryMaxTokens(1024)).toBe(307)
  })

  it('超长摘要优先压缩第 6 段：约束/禁令保留原话，较早消息合并，7~9 段不丢', async () => {
    const items = [
      '禁止删除用户数据（绝对不能违背）',
      '必须保留中文原话约束',
      ...Array.from({ length: 40 }, (_, i) => `用户第${i + 1}条普通追问：${'细节'.repeat(60)}`)
    ]
    const section6 = `6. 全部用户消息：\n${items.map((s) => `- ${s}`).join('\n')}`
    const full = nine('压缩测试', { 6: section6 })
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: full }))
    const out = (await generateInheritanceSummary(chat, { internal: internal(), maxSummaryTokens: 900 }))!
    expect(countTokens(out.summary)).toBeLessThanOrEqual(900)
    expect(out.summary).toContain('禁止删除用户数据（绝对不能违背）')
    expect(out.summary).toContain('必须保留中文原话约束')
    expect(out.summary).toContain('较早的')
    expect(out.summary).toContain('9. 续接上下文：无')
    expect(out.summary).toContain('7. 待办任务：无')
    expect(out.summary).toContain('8. 已完成工作：无')
  })

  it('第 6 段本身不超限时原样返回', () => {
    const s = nine('短')
    expect(compressSectionSixForTokenLimit(s, 8000)).toBe(s)
    expect(normalizeNineSectionSummary(s, 8000)).toBe(s)
  })
})

describe('机械摘要兜底', () => {
  it('包含各条用户消息开头与原档路径，且仍满足九段完整结构', () => {
    const plan = buildMechanicalInheritanceSummary(internal(), { archivePath: '/data/sessions/is_test.json' })
    expect(plan.summary).toContain('问题一')
    expect(plan.summary).toContain('问题二')
    expect(plan.summary).toContain('/data/sessions/is_test.json')
    expect(normalizeNineSectionSummary(plan.summary)).toBe(plan.summary)
    expect(plan.title).toBeUndefined()
  })
})