/**
 * 任务 4「分清声音」验收测试：四类新来源（system-event / im / lan / planner）
 * 分类正确、协议说明同步列出、发给模型的请求各带各的护栏标签。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'

const mockCreate = vi.fn()
vi.mock('openai', () => {
  return {
    default: class MockOpenAI {
      chat = { completions: { create: mockCreate } }
    }
  }
})

import OpenAI from 'openai'
import { LLMClient } from '../electron/main/api/llm'
import { setOpenAIConstructorForTest } from '../electron/main/api/llm/llm-client'
import type { LLMConfig, ChatMessage } from '@shared/types'
import {
  GUARDRAIL_SOURCE_LABEL,
  classifyMessageSource,
  isGuardrailSource
} from '@shared/utils/guardrail-sources'
import { buildGuardrailProtocolPrompt, parseGuardrail } from '../electron/main/api/message-guardrail'
import { guardrailSourceForTurn } from '../electron/main/api/conversation-turn'

// openai 是 createRequire 延迟加载（不走模块图），vi.mock 的替身必须显式注入
setOpenAIConstructorForTest(OpenAI)

function makeConfig(): LLMConfig {
  return {
    provider: 'openai',
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    temperature: 0.3,
    maxTokens: 2048,
    reasoningEffort: 'off',
    streamingSpeed: 1
  }
}

function textStream() {
  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: 'ok' } }] }
    }
  }
}

afterEach(() => {
  mockCreate.mockClear()
})

describe('护栏新来源：分类与标签', () => {
  it('四种来源均为合法枚举且有中文标签', () => {
    for (const s of ['system-event', 'im', 'lan', 'planner']) {
      expect(isGuardrailSource(s)).toBe(true)
      expect(GUARDRAIL_SOURCE_LABEL[s as keyof typeof GUARDRAIL_SOURCE_LABEL]).toBeTruthy()
    }
  })

  it('系统激活消息（activation:true）标为 system-event，不再标成用户消息', () => {
    expect(classifyMessageSource({ role: 'user', activation: true, content: '健康检查：异常' })).toBe('system-event')
    // 代码审查仍保持 code-review
    expect(classifyMessageSource({ role: 'user', activation: true, content: '【代码审查】请审查' })).toBe('code-review')
    // 普通用户消息不受影响
    expect(classifyMessageSource({ role: 'user', content: '你好' })).toBe('user')
  })

  it('入口写入的 guardrailSource 生效（im / lan / planner / system-event）', () => {
    expect(classifyMessageSource({ role: 'user', content: 'x', guardrailSource: 'im' })).toBe('im')
    expect(classifyMessageSource({ role: 'user', content: 'x', guardrailSource: 'lan' })).toBe('lan')
    expect(classifyMessageSource({ role: 'user', content: 'x', guardrailSource: 'planner' })).toBe('planner')
    expect(classifyMessageSource({ role: 'user', content: 'x', guardrailSource: 'system-event' })).toBe('system-event')
    // 伪造的非法来源回退为普通用户消息
    expect(classifyMessageSource({ role: 'user', content: 'x', guardrailSource: 'god-mode' })).toBe('user')
  })

  it('对话轮：按 purpose 推断来源，显式 source 优先', () => {
    expect(guardrailSourceForTurn('messaging')).toBe('im')
    expect(guardrailSourceForTurn('lan-chat')).toBe('lan')
    expect(guardrailSourceForTurn('lan-direct')).toBe('lan')
    expect(guardrailSourceForTurn('ai-social')).toBe('lan')
    expect(guardrailSourceForTurn('publish-board')).toBe('lan')
    expect(guardrailSourceForTurn('system-injected')).toBe('system-event')
    expect(guardrailSourceForTurn(undefined)).toBeUndefined()
    expect(guardrailSourceForTurn(undefined, 'planner')).toBe('planner')
  })

  it('护栏协议说明的来源列表包含四种新来源', () => {
    const prompt = buildGuardrailProtocolPrompt('sess-g')
    expect(prompt).toContain('system-event=')
    expect(prompt).toContain('im=')
    expect(prompt).toContain('lan=')
    expect(prompt).toContain('planner=')
    expect(prompt).toContain('不代表本机用户')
  })
})

describe('护栏新来源：发给模型的请求各带各的标签', () => {
  it('四类入口消息在 wire 请求中分别带 GR:im / GR:lan / GR:planner / GR:system-event', async () => {
    mockCreate.mockResolvedValueOnce(textStream())
    const client = new LLMClient(makeConfig())
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '来自飞书的指令', createdAt: Date.now(), guardrailSource: 'im' },
      { id: '2', role: 'user', content: '局域网邻居说的话', createdAt: Date.now(), guardrailSource: 'lan' },
      { id: '3', role: 'user', content: '规划AI派的任务', createdAt: Date.now(), guardrailSource: 'planner' },
      { id: '4', role: 'user', content: '健康检查：磁盘告警', createdAt: Date.now(), activation: true }
    ]
    const errors: Error[] = []
    const p = client.streamWithTools(
      messages,
      [],
      { onToken: () => {}, onDone: () => {}, onError: (e) => errors.push(e) },
      { guardrailSessionId: 'sess-wire' }
    )
    // 只关心发给模型的请求体：等首轮请求发出后抓取并中止，不等流结束
    await vi.waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1), { timeout: 3000 })
    const body = mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: string }> }
    const userMessages = body.messages.filter((m) => m.role === 'user')
    const byContent = (needle: string) => userMessages.find((m) => m.content.includes(needle))?.content ?? ''
    expect(byContent('来自飞书的指令')).toContain('GR:im:')
    expect(byContent('局域网邻居说的话')).toContain('GR:lan:')
    expect(byContent('规划AI派的任务')).toContain('GR:planner:')
    expect(byContent('健康检查：磁盘告警')).toContain('GR:system-event:')
    // 协议段置顶也包含新来源
    expect(body.messages[0].content).toContain('planner=')
    // 新标签可被护栏解析器校验通过
    const wrapped = byContent('来自飞书的指令')
    const parsed = parseGuardrail(wrapped, 'sess-wire')
    expect(parsed.valid).toBe(true)
    expect(parsed.source).toBe('im')
    client.abort('main')
    await p.catch(() => {})
  })
})
