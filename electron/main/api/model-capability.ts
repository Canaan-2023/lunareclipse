/**
 * 模型能力解析：按模型名查官方最大输出 token 上限（内置精确表 → 家族推断 → 无）。
 * 上下文大小不在这里推算：月蚀只认用户设置的 contextBudgetTokens，不按模型名猜窗口。
 * 表里只登记有官方输出上限的型号；其余模型 maxTokens 原样发送。
 */
import type { ModelInfo } from '@shared/types'

/** 能力来源：registry=精确表命中 / fallback=表里没有 */
export type CapabilitySource = 'registry' | 'fallback'

export interface ResolvedCapability {
  /** 最大输出 token（官方规格）；未知时省略，maxTokens 原样发送 */
  maxOutputTokens?: number
  source: CapabilitySource
}

interface RegistryRule {
  /** 小写前缀；模型 id 以此前缀开头即命中（覆盖 gpt-4o-2025-01-01 这类带版本后缀 id） */
  prefix: string
  cap: ResolvedCapability
}

/** 内置模型能力表：前缀匹配优先最长命中，顺序即优先级（长前缀需排在同前缀短项之前或由匹配逻辑保证最长命中） */
const MODEL_REGISTRY: RegistryRule[] = [
  // ---- OpenAI ----
  { prefix: 'gpt-4o-mini', cap: { maxOutputTokens: 16384, source: 'registry' } },
  { prefix: 'gpt-4o', cap: { maxOutputTokens: 16384, source: 'registry' } },
  { prefix: 'gpt-4.1-mini', cap: { maxOutputTokens: 32768, source: 'registry' } },
  { prefix: 'gpt-4.1', cap: { maxOutputTokens: 32768, source: 'registry' } },
  { prefix: 'o1', cap: { maxOutputTokens: 100000, source: 'registry' } },
  // ---- Anthropic ----
  { prefix: 'claude-3-7-sonnet', cap: { maxOutputTokens: 64000, source: 'registry' } },
  { prefix: 'claude-3-5-sonnet', cap: { maxOutputTokens: 64000, source: 'registry' } },
  { prefix: 'claude-sonnet-4', cap: { maxOutputTokens: 64000, source: 'registry' } }
]

/** 最长前缀命中：遍历注册表取前缀长度最大的匹配（gpt-4o-mini 优先于 gpt-4o） */
function lookupRegistry(modelId: string): RegistryRule | null {
  let best: RegistryRule | null = null
  for (const rule of MODEL_REGISTRY) {
    if (modelId.startsWith(rule.prefix)) {
      if (!best || rule.prefix.length > best.prefix.length) best = rule
    }
  }
  return best
}

/** 解析模型能力：registry 精确命中 → 表里没有（无输出上限） */
export function resolveModelCapability(model: string | undefined | null): ResolvedCapability {
  const id = (model ?? '').trim().toLowerCase()
  if (!id) return { source: 'fallback' }
  const hit = lookupRegistry(id)
  if (hit) return hit.cap
  return { source: 'fallback' }
}

/**
 * 批量解析：把模型 id 列表映射为能力信息（listModels 扩展用）。
 * registry/infer 均无 IO，同步完成。
 */
export function resolveModelCapabilities(ids: string[]): ModelInfo[] {
  return ids.map((id) => {
    const cap = resolveModelCapability(id)
    return {
      id,
      ...(cap.maxOutputTokens != null ? { maxOutputTokens: cap.maxOutputTokens } : {}),
      source: cap.source
    } satisfies ModelInfo
  })
}

// ===== clamp 限幅纯函数（config:set 写入侧校验用）=====

/**
 * maxTokens 限幅：模型有官方输出上限时夹到 [1, 上限]；没有上限时原样保留，不拿上下文预算兜底。
 * null 保留（不设输出上限）。
 */
export function clampMaxTokens(value: number | null, maxOutputTokens?: number): number | null {
  if (value == null) return null
  if (maxOutputTokens == null || !Number.isFinite(maxOutputTokens) || maxOutputTokens < 1) return value
  return Math.min(Math.max(value, 1), Math.floor(maxOutputTokens))
}

/** 按模型解析结果 clamp 单个 LLM 配置里的 maxTokens（会话配置用） */
export function clampLlmMaxTokens(
  maxTokens: number | null,
  model: string | undefined | null
): number | null {
  return clampMaxTokens(maxTokens, resolveModelCapability(model).maxOutputTokens)
}
