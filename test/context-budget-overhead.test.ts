import { describe, expect, it } from 'vitest'
import { createAllTools } from '../electron/main/tools/tool-ctors'
import { toolParametersToJsonSchema } from '../electron/main/api/tool-bridge'
import { CONTEXT_RESERVE_SYSTEM_TOKENS } from '../electron/main/api/server-utils'
import { countTokens } from '../shared/utils/token-estimate'

describe('上下文固定开销预留（最低 1M 窗口设计）', () => {
  it('全部内置工具 schema 估算不超过 system/工具预留的一半', () => {
    const tools = createAllTools().map((tool) => {
      const base = toolParametersToJsonSchema(tool.parameters) as {
        properties?: Record<string, unknown>
      }
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: {
            ...base,
            properties: {
              ...(base.properties ?? {}),
              _result_mode: {
                type: 'string',
                enum: ['full', 'distill'],
                description: '本工具调用的结果处理方式（可选）'
              }
            }
          }
        }
      }
    })
    const tokens = countTokens(JSON.stringify(tools))
    // 96K 预留中一半给工具，另一半给系统提示词、动态段与 Hook；工具扩表时本测试会提醒重新校准。
    expect(tokens).toBeLessThan(CONTEXT_RESERVE_SYSTEM_TOKENS / 2)
  })
})
