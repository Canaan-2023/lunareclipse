/**
 * 延迟披露真正生效
 * - 组装请求工具表时排除 deferred 工具（不只是提示词文字清单）；
 * - tool_search 命中后，从下一轮起把命中工具加入本会话请求工具表（可调用）；
 * - 目录把低频工具标为 deferred。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import OpenAI from 'openai'
import { LLMClient } from '../electron/main/api/llm'
import { setOpenAIConstructorForTest } from '../electron/main/api/llm/llm-client'
import type { LLMConfig, ChatMessage } from '@shared/types'
import type { StreamCallbacks, ToolExecutor } from '../electron/main/api/llm-types'
import { TOOL_MAP } from '@shared/tools/registry'
import { createToolRegistry } from '../electron/main/tools/index'
import { toToolExecutor } from '../electron/main/api/tool-bridge'

setOpenAIConstructorForTest(OpenAI)

const mockCreate = vi.fn()
vi.mock('openai', () => {
  return {
    default: class MockOpenAI {
      chat = { completions: { create: mockCreate } }
    }
  }
})

function cbs(): StreamCallbacks {
  return { onToken: () => {}, onDone: () => {}, onError: () => {} }
}

function config(): LLMConfig {
  return {
    provider: 'openai',
    baseURL: 'https://api.deepseek.com/v1',
    apiKey: 'k',
    model: 'deepseek-chat',
    temperature: 0.7,
    maxTokens: 2048,
    reasoningEffort: 'off',
    streamingSpeed: 1
  }
}

function hist(content: string): ChatMessage {
  return { id: 'u1', role: 'user', content, createdAt: Date.now() }
}

function emptyStream() {
  return { async *[Symbol.asyncIterator]() {} }
}

function toolCallStream(calls: Array<{ id: string; name: string; args: string }>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        choices: [
          {
            delta: {
              tool_calls: calls.map((c, index) => ({
                index,
                id: c.id,
                function: { name: c.name, arguments: c.args }
              }))
            }
          }
        ]
      }
    }
  }
}

function bodyToolNames(body: unknown): string[] {
  const tools = (body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []
  return tools.map((t) => t.function?.name ?? '')
}

function makeExecutor(name: string, deferred?: boolean, run?: () => Promise<string>): ToolExecutor {
  return {
    name,
    description: `${name} desc`,
    parameters: { type: 'object', properties: {} },
    ...(deferred !== undefined ? { deferred } : {}),
    execute: run ?? (async () => JSON.stringify({ ok: true }))
  }
}

beforeEach(() => {
  mockCreate.mockClear()
})

describe('deferred 工具不进请求工具表，tool_search 命中后下一轮解锁', () => {
  it('首轮请求排除 deferred；tool_search 命中后下一轮包含被命中工具', async () => {
    mockCreate
      .mockResolvedValueOnce(
        toolCallStream([{ id: 'c_search', name: 'tool_search', args: '{"query":"notebook"}' }])
      )
      .mockResolvedValueOnce(emptyStream())
    const tools: ToolExecutor[] = [
      makeExecutor('Read', false),
      makeExecutor('NotebookEdit', true),
      makeExecutor('code_intel', true),
      makeExecutor('mcp_dynamic_tool', undefined),
      makeExecutor('tool_search', false, async () =>
        JSON.stringify({
          ok: true,
          data: { tools: [{ id: 'NotebookEdit', name: 'NotebookEdit' }] }
        })
      )
    ]
    const client = new LLMClient(config())
    await client.streamWithTools([hist('看 notebook')], tools, cbs(), {
      guardrailSessionId: 'deferred-sess'
    })
    expect(mockCreate).toHaveBeenCalledTimes(2)
    const first = bodyToolNames(mockCreate.mock.calls[0][0])
    expect(first).toContain('Read')
    expect(first).toContain('tool_search')
    expect(first).toContain('mcp_dynamic_tool')
    expect(first).not.toContain('NotebookEdit')
    expect(first).not.toContain('code_intel')

    const second = bodyToolNames(mockCreate.mock.calls[1][0])
    expect(second).toContain('NotebookEdit')
    expect(second).not.toContain('code_intel')
  })

  it('tool_search 解锁的 deferred 工具在本会话后续消息的请求工具表里保留', async () => {
    mockCreate
      .mockResolvedValueOnce(
        toolCallStream([{ id: 'c_search', name: 'tool_search', args: '{"query":"notebook"}' }])
      )
      .mockResolvedValueOnce(emptyStream())
      .mockResolvedValueOnce(emptyStream())
    const tools: ToolExecutor[] = [
      makeExecutor('Read', false),
      makeExecutor('NotebookEdit', true),
      makeExecutor('tool_search', false, async () =>
        JSON.stringify({
          ok: true,
          data: { tools: [{ id: 'NotebookEdit', name: 'NotebookEdit' }] }
        })
      )
    ]
    const client = new LLMClient(config())
    await client.streamWithTools([hist('看 notebook')], tools, cbs(), {
      guardrailSessionId: 'deferred-sess-persist'
    })
    expect(bodyToolNames(mockCreate.mock.calls[0][0])).not.toContain('NotebookEdit')
    expect(bodyToolNames(mockCreate.mock.calls[1][0])).toContain('NotebookEdit')
    // 同会话下一条消息（新的 streamWithTools 调用）首轮请求即包含已解锁工具
    await client.streamWithTools([hist('继续改 notebook')], tools, cbs(), {
      guardrailSessionId: 'deferred-sess-persist'
    })
    expect(bodyToolNames(mockCreate.mock.calls[2][0])).toContain('NotebookEdit')
  })

  it('被解锁的 deferred 工具在下一轮可以直接调用执行', async () => {
    let executed = false
    mockCreate
      .mockResolvedValueOnce(
        toolCallStream([{ id: 'c_s', name: 'tool_search', args: '{"query":"code"}' }])
      )
      .mockResolvedValueOnce(
        toolCallStream([{ id: 'c_ci', name: 'code_intel', args: '{"operation":"documentSymbol"}' }])
      )
      .mockResolvedValueOnce(emptyStream())
    const tools: ToolExecutor[] = [
      makeExecutor('tool_search', false, async () =>
        JSON.stringify({ ok: true, data: { tools: [{ id: 'code_intel', name: 'code_intel' }] } })
      ),
      makeExecutor('code_intel', true, async () => {
        executed = true
        return JSON.stringify({ ok: true, data: { symbols: [] } })
      })
    ]
    const client = new LLMClient(config())
    await client.streamWithTools([hist('查符号')], tools, cbs(), {
      guardrailSessionId: 'deferred-sess-2'
    })
    expect(executed).toBe(true)
    expect(bodyToolNames(mockCreate.mock.calls[1][0])).toContain('code_intel')
  })

  it('toToolExecutor 按目录 meta 给内置工具标 deferred', () => {
    const reg = createToolRegistry({}, { toolsPolicy: {} })
    const execs = Array.from(reg.tools.values()).map((t) => toToolExecutor(t, reg))
    const byName = new Map(execs.map((e) => [e.name, e]))
    expect(byName.get('NotebookEdit')?.deferred).toBe(true)
    expect(byName.get('code_intel')?.deferred).toBe(true)
    expect(byName.get('Read')?.deferred).toBeFalsy()
  })

  it('目录把低频工具标为 deferred', () => {
    const mustDeferred = [
      'friend_manage',
      'chat_room_manage',
      'publish_board_manage',
      'search_users',
      'get_user_profile',
      'workflow_define',
      'workflow_run',
      'workflow_status',
      'workflow_modify',
      'workflow_save',
      'workflow_list',
      'workflow_edit',
      'workflow_io',
      'list_mcp_resources',
      'read_mcp_resource',
      'list_mcp_prompts',
      'get_mcp_prompt',
      'mcp_list_servers',
      'lan_control',
      'plugin_manage',
      'skill_manage',
      'curator',
      'create_ai',
      'device_scan',
      'collect_environment',
      'NotebookEdit',
      'code_intel'
    ]
    for (const id of mustDeferred) {
      expect(TOOL_MAP[id]?.deferred, `${id} 应标记 deferred`).toBe(true)
    }
    expect(TOOL_MAP['Read']?.deferred).toBeFalsy()
  })
})
