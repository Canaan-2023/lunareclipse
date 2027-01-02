/**
 * @category API
 * @summary 工具循环的请求工具表辅助：deferred 延迟披露的会话级解锁 + 工具 schema 注入
 *
 * 为什么独立：tool-loop 主循环需保持在 500 行软红线内；「哪些工具本轮给模型看」
 * （tool_search 解锁 + `_result_mode` 注入）是纯数据变换，与流式编排解耦。
 * 不删理由：deferred 工具默认不进请求工具表，删掉解锁/注入逻辑会让 AI 看不到也调不了
 * 延迟披露工具，或丢失每次调用可选的 full/distill 结果处理开关。
 */
import type { ToolExecutor } from '../llm-types'
import type { ToolExecResult } from './tool-loop-guards'

/**
 * 本会话已解锁的 deferred 工具（键 = guardrailSessionId，主对话即会话 id）。
 * 跨 runToolLoop 调用保留：AI 用 tool_search 发现过某工具后，本会话后续消息也直接声明，
 * 不必每条消息重新搜索；上限 200 个会话，超出淘汰最旧，避免长期运行内存无限增长。
 */
const MAX_UNLOCKED_SESSIONS = 200
const sessionUnlockedDeferred = new Map<string, Set<string>>()

export function getSessionUnlockedDeferred(key: string | undefined): Set<string> {
  if (!key) return new Set()
  const existing = sessionUnlockedDeferred.get(key)
  if (existing) return existing
  const created = new Set<string>()
  sessionUnlockedDeferred.set(key, created)
  if (sessionUnlockedDeferred.size > MAX_UNLOCKED_SESSIONS) {
    const oldest = sessionUnlockedDeferred.keys().next().value
    if (oldest !== undefined && oldest !== key) sessionUnlockedDeferred.delete(oldest)
  }
  return created
}

/** tool_search 命中 deferred 工具后，从下一轮起加入本会话请求工具表 */
export function unlockDeferredFromSearch(
  results: readonly ToolExecResult[],
  tools: ToolExecutor[],
  unlocked: Set<string>
): void {
  const deferredNames = new Set(tools.filter((t) => t.deferred).map((t) => t.name))
  if (deferredNames.size === 0) return
  for (const r of results) {
    if (r.toolName !== 'tool_search') continue
    try {
      const parsed = JSON.parse(r.result) as {
        data?: { tools?: Array<{ id?: unknown; name?: unknown }> }
      }
      const list = parsed?.data?.tools
      if (!Array.isArray(list)) continue
      for (const item of list) {
        const candidates = [item?.id, item?.name].filter(
          (v): v is string => typeof v === 'string' && v.length > 0
        )
        for (const c of candidates) {
          if (deferredNames.has(c)) unlocked.add(c)
        }
      }
    } catch {
      /* 非 JSON/其它结果忽略 */
    }
  }
}

/**
 * 工具 schema 注入结果处理选项：LLM 可在每次工具调用参数中声明
 * _result_mode = 'full'（原文完整保留）| 'distill'（蒸馏为要点，默认）。
 * 声明只在解析层被消费（剥离后不传给工具本体），不入工具参数校验。
 */
export function buildOpenaiTools(list: ToolExecutor[]): Array<{
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}> {
  return list.map((t) => {
    const parameters = (t.parameters ?? {}) as Record<string, unknown>
    const props = (parameters.properties as Record<string, unknown> | undefined) ?? {}
    return {
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: {
          ...parameters,
          properties: {
            ...props,
            _result_mode: {
              type: 'string',
              enum: ['full', 'distill'],
              description:
                '本工具调用的结果处理方式（可选）：full = 原始返回原文完整保留；distill（默认）= 把原始返回压缩为要点摘要。默认选 distill 节省后续上下文；需要完整细节（如精确错误原文、关键数值原始表述）时才选 full。'
            }
          }
        }
      }
    }
  })
}
