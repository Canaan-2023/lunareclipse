import { describe, it, expect, vi } from 'vitest'
import { generateSummaryUpdate, generateInheritanceSummary } from '../electron/main/services/session-summarizer'
import type { SessionSummaryConfig, InternalSession } from '../shared/types'

/**
 * 会话摘要服务回归（session-summarizer）：
 * 1) summarizer 常态增量 —— 截断输入/输出、失败=未执行(null)、旧摘要保持；
 * 2) summarizer 超限继承 —— AI 再加工旧会话产出继承摘要（summary 必填、title/cacheLocations
 *    可选）、失败=未继承；【不输出 keepIds、不删消息】——层内删消息的旧压缩方案已被
 *    用户否决（原会话不动，新建子会话承接，原始数据保留供回翻）；
 */
const cfg: SessionSummaryConfig = {
  enabled: true,
  summaryMaxChars: 200,
  summaryBudgetChars: 700000,
  userShardMaxBytes: 500000
}

function internal(over: Partial<InternalSession> = {}): InternalSession {
  const base: InternalSession = {
    filePath: 'x.json',
    id: 'is_test',
    ownerSessionId: 'ses_1',
    title: '测试会话',
    summary: '旧摘要',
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

describe('session-summarizer 常态九段增量', () => {
  it('JSON 九段摘要完整保留，不再按 summaryMaxChars=200 截断', async () => {
    const full = `${nine('采用 A 方案')}\n${'补充'.repeat(500)}`
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ analysis: '草稿', summary: full }))
    const out = await generateSummaryUpdate(chat, {
      oldSummary: nine('旧摘要'), userContent: '我们选 A 还是 B？', assistantContent: '选 A。',
      toolSummaries: ['read: 文件内容'], createdAt: 1725000000000
    }, cfg)
    expect(out).toBe(full)
    const sys = chat.mock.calls[0][0][0].content
    expect(sys).toContain('1. 用户的主要请求与意图')
    expect(sys).toContain('9. 续接上下文')
    const user = chat.mock.calls[0][0][1].content
    expect(user).toContain(nine('旧摘要'))
  })

  it('markdown JSON 与 Claude 式 XML 都可解析，analysis 被剥离', async () => {
    const chat = vi.fn().mockResolvedValue(`\`\`\`json\n${JSON.stringify({ summary: nine('围栏') })}\n\`\`\``)
    expect(await generateSummaryUpdate(chat, { oldSummary: '', userContent: 'x', assistantContent: 'y', toolSummaries: [], createdAt: 1 }, cfg)).toBe(nine('围栏'))
    const xml = vi.fn().mockResolvedValue(`<analysis>草稿</analysis><summary>${nine('XML')}</summary>`)
    expect(await generateSummaryUpdate(xml, { oldSummary: '', userContent: 'x', assistantContent: 'y', toolSummaries: [], createdAt: 1 }, cfg)).toBe(nine('XML'))
  })

  it('LLM 抛错、普通文本、空摘要或缺段 → null，旧摘要由调用方保留', async () => {
    const args = { oldSummary: '旧', userContent: 'x', assistantContent: 'y', toolSummaries: [], createdAt: 1 }
    expect(await generateSummaryUpdate(vi.fn().mockRejectedValue(new Error('down')), args, cfg)).toBeNull()
    expect(await generateSummaryUpdate(vi.fn().mockResolvedValue('这不是 JSON'), args, cfg)).toBeNull()
    expect(await generateSummaryUpdate(vi.fn().mockResolvedValue(JSON.stringify({ summary: '   ' })), args, cfg)).toBeNull()
    expect(await generateSummaryUpdate(vi.fn().mockResolvedValue(JSON.stringify({ summary: '1. 用户请求：只有一段' })), args, cfg)).toBeNull()
  })

  it('旧摘要、本轮用户输入、AI 回复和工具摘要全量进入增量原料，不做物理截断', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('完整输入') }))
    const oldSummary = nine('旧').padEnd(5000, '旧')
    const userContent = 'u'.repeat(5000)
    const assistantContent = 'a'.repeat(5000)
    const tool = 't'.repeat(2000)
    await generateSummaryUpdate(chat, { oldSummary, userContent, assistantContent, toolSummaries: [tool], createdAt: 1 }, cfg)
    const user = chat.mock.calls[0][0][1].content
    expect(user).toContain(oldSummary)
    expect(user).toContain(userContent)
    expect(user).toContain(assistantContent)
    expect(user).toContain(tool)
  })
})

describe('session-summarizer 超限继承', () => {
  it('LLM 返回总结 → 继承摘要采纳（summary 必填、title/cacheLocations 可选采纳、纯文本不被当消息删除）', async () => {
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
    // 继承摘要契约：无 keepIds 字段——不删任何消息（原会话完整保留供回翻）
    expect(plan).not.toHaveProperty('keepIds')
  })

  it('summary 缺失/空 → 继承作废（原会话保持，宁可不继承）', async () => {
    const session = internal()
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ title: '没有摘要' }))
    const plan = await generateInheritanceSummary(chat, { internal: session })
    expect(plan).toBeNull()
    const chat2 = vi.fn().mockResolvedValue(JSON.stringify({ summary: '   ' }))
    const plan2 = await generateInheritanceSummary(chat2, { internal: session })
    expect(plan2).toBeNull()
  })

  it('title/cacheLocations 缺省 → 继承摘要仅 summary（上层沿用父会话值）', async () => {
    const session = internal()
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('仅摘要') }))
    const plan = await generateInheritanceSummary(chat, { internal: session })
    expect(plan).toEqual({ summary: nine('仅摘要') })
  })

  it('LLM 抛错 / 非法输出 / 字段类型错 → null（本次继承未执行）', async () => {
    const chat = vi.fn().mockRejectedValue(new Error('boom'))
    const out = await generateInheritanceSummary(chat, { internal: internal() })
    expect(out).toBeNull()
    const chat2 = vi.fn().mockResolvedValue('随便说说')
    const out2 = await generateInheritanceSummary(chat2, { internal: internal() })
    expect(out2).toBeNull()
    const chat3 = vi.fn().mockResolvedValue(JSON.stringify({ summary: 123 }))
    const out3 = await generateInheritanceSummary(chat3, { internal: internal() })
    expect(out3).toBeNull()
  })
})
