/**
 * 9 段式压缩摘要（dsh-claude-preset 融合）回归：
 * 1) 提取层 —— analysis 剥离、<summary> XML 兜底、乱码不被当摘要；
 * 2) 继承摘要 —— analysis 字段丢弃、toolSummaries 进入原料、异常长输出截断、失败语义不变；
 * 3) 提示词契约 —— 9 段结构与「被省略工具结果不臆测」规则必须在文案里。
 */
import { describe, it, expect, vi } from 'vitest'
import { generateInheritanceSummary } from '../electron/main/services/session-summarizer'
import { stripAnalysisBlocks, extractSummaryText } from '../electron/main/services/session-utils'
import { COMPACTION_SUMMARY_SYSTEM_PROMPT } from '../electron/main/prompts/compaction'
import { countTokens } from '../shared/utils/token-estimate'
import type { InternalSession } from '../shared/types'

function internal(over: Partial<InternalSession> = {}): InternalSession {
  const base: InternalSession = {
    filePath: 'x.json',
    id: 'is_compact',
    ownerSessionId: 'ses_1',
    title: '压缩源会话',
    summary: '旧摘要',
    createdAt: 1725000000000,
    updatedAt: 1725000000000,
    messages: [
      { id: 'm1', role: 'user', content: '把摘要改成分段结构', createdAt: 1 },
      {
        id: 'm2',
        role: 'assistant',
        content: '已改。',
        createdAt: 2,
        toolSummaries: ['read: 读了 prompts/internal-session.ts', 'edit: 改了继承提示词']
      }
    ],
    totalChars: 100,
    cacheLocations: ['memory/block-a']
  }
  return { ...base, ...over }
}

describe('压缩摘要提取层', () => {
  it('stripAnalysisBlocks 去掉 analysis 块并保留 summary 内容', () => {
    const text = '<analysis>这段是草稿</analysis>\n1. 用户请求：做 X\n2. 关键概念：Y'
    expect(stripAnalysisBlocks(text)).toBe('1. 用户请求：做 X\n2. 关键概念：Y')
  })

  it('extractSummaryText 取最后一个非空 <summary> 块', () => {
    const raw = '<analysis>草稿</analysis><summary>第一版</summary><summary>终版</summary>'
    expect(extractSummaryText(raw)).toBe('终版')
  })

  it('extractSummaryText 无 summary 内容 → null', () => {
    expect(extractSummaryText('<analysis>只有草稿</analysis>')).toBeNull()
    expect(extractSummaryText('   ')).toBeNull()
  })
})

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

describe('继承摘要（9 段式压缩）', () => {
  it('JSON 带 analysis + summary → analysis 丢弃，只留 summary 正文', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({
      analysis: '逐段梳理：用户要求改摘要结构……',
      summary: nine('把摘要改成分段结构'),
      title: '摘要结构化'
    }))
    const plan = await generateInheritanceSummary(chat, { internal: internal() })
    expect(plan).not.toBeNull()
    expect(plan!.summary).toContain('1. 用户的主要请求与意图')
    expect(plan!.summary).not.toContain('逐段梳理')
    expect(plan!.title).toBe('摘要结构化')
  })

  it('summary 字段里混入 <analysis> → 仍被剥离', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({
      summary: `<analysis>草稿</analysis>\n${nine('X')}`
    }))
    const plan = await generateInheritanceSummary(chat, { internal: internal() })
    expect(plan!.summary).toBe(nine('X'))
  })

  it('toolSummaries 进入原料（工具面不缺席）', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('工具') }))
    await generateInheritanceSummary(chat, { internal: internal() })
    const user = chat.mock.calls[0][0][1].content as string
    expect(user).toContain('【工具调用摘要】')
    expect(user).toContain('读了 prompts/internal-session.ts')
    expect(user).toContain('被省略的内容不要臆测')
  })

  it('无 JSON 但含 <summary> 块 → XML 兜底采纳', async () => {
    const chat = vi.fn().mockResolvedValue(`<analysis>草稿</analysis><summary>${nine('X')}</summary>`)
    const plan = await generateInheritanceSummary(chat, { internal: internal() })
    expect(plan?.summary).toBe(nine('X'))
  })

  it('无 JSON 且无 summary 标签 → null（旧失败语义不变）', async () => {
    const chat = vi.fn().mockResolvedValue('这是一段普通文字，不是摘要结构')
    expect(await generateInheritanceSummary(chat, { internal: internal() })).toBeNull()
  })

  it('summary 仅含 analysis → null（宁可不继承）', async () => {
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: '<analysis>只有草稿</analysis>' }))
    expect(await generateInheritanceSummary(chat, { internal: internal() })).toBeNull()
  })

  it('异常长摘要 → 按 Token 上限压缩第 6 段而不是截掉尾部（7~9 段仍在）', async () => {
    const longSection6 = `6. 全部用户消息：\n- 禁止删库\n${Array.from({ length: 30 }, (_, i) => `- 用户消息${i}：${'很长的内容'.repeat(80)}`).join('\n')}`
    const chat = vi.fn().mockResolvedValue(JSON.stringify({ summary: nine('长摘要', { 6: longSection6 }) }))
    const plan = await generateInheritanceSummary(chat, { internal: internal(), maxSummaryTokens: 800 })
    expect(plan).not.toBeNull()
    expect(countTokens(plan!.summary)).toBeLessThanOrEqual(800)
    expect(plan!.summary).toContain('禁止删库')
    expect(plan!.summary).toContain('7. 待办任务：无')
    expect(plan!.summary).toContain('9. 续接上下文：无')
  })
})

describe('压缩提示词契约', () => {
  it('包含 9 段结构与关键诚信规则', () => {
    const p = COMPACTION_SUMMARY_SYSTEM_PROMPT
    for (const n of ['1. 用户的主要请求与意图', '2. 关键技术概念', '3. 文件与代码段', '4. 错误与修复',
      '5. 问题解决', '6. 全部用户消息', '7. 待办任务', '8. 已完成工作', '9. 续接上下文']) {
      expect(p).toContain(n)
    }
    expect(p).toContain('被省略/蒸馏的内容')
    expect(p).toContain('不要提及')
    // 任务 5：不再要求「先写 analysis」；summary 直接作为主字段，长度按 Token 计
    expect(p).not.toContain('先写 analysis')
    expect(p).toContain('summary')
    expect(p).toContain('Token')
    expect(p).toContain('优先压缩本节')
  })
})