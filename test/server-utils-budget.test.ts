/**
 * 上下文 / RAW 统一预算（Token）契约测试。
 * 任务 3：预算单位统一为 Token，默认 256000；生效值受模型窗口与 system/工具/输出预留约束；
 * 会话正文 Token 统计走统一计数入口（countMessageTokens）。
 */
import { describe, it, expect } from 'vitest'
import {
  resolveContextBudgetTokens,
  resolveEffectiveContextBudget,
  resolveSessionInjectionBudget,
  sessionBodyTokens,
  estimateModelWindow,
  CONTEXT_RESERVE_SYSTEM_TOKENS,
  CONTEXT_RESERVE_OUTPUT_TOKENS,
  MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS
} from '../electron/main/api/server-utils'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import { countMessageTokens } from '@shared/utils/token-estimate'
import { RAW_TOKEN_BUDGET_DEFAULT } from '../electron/main/services/raw-memory-writer'
import {
  clampContextCharsForModel,
  clampTokenBudgetForModel,
  clampLlmMaxTokens
} from '../electron/main/api/model-capability'

describe('resolveContextBudgetTokens（默认 256000 Token）', () => {
  it('默认常量与 RAW 默认共用同一数值 256000', () => {
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS).toBe(256000)
    expect(RAW_TOKEN_BUDGET_DEFAULT).toBe(DEFAULT_CONTEXT_BUDGET_TOKENS)
  })

  it('正数手动值原样生效（向下取整）', () => {
    expect(resolveContextBudgetTokens(500000)).toBe(500000)
    expect(resolveContextBudgetTokens(12345.8)).toBe(12345)
  })

  it('<=0 / 缺省 / 非法类型一律回落默认 256000', () => {
    for (const bad of [0, -1, undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
      expect(resolveContextBudgetTokens(bad)).toBe(256000)
    }
  })
})

describe('resolveEffectiveContextBudget（受模型窗口与预留约束）', () => {
  it('大窗口模型（1M）下 256000 原样生效', () => {
    const b = resolveEffectiveContextBudget(256000, 'deepseek-v4-flash')
    expect(b.configured).toBe(256000)
    expect(b.effective).toBe(256000)
    expect(b.modelWindow).toBe(1000000)
    expect(b.clampedByModel).toBe(false)
    expect(b.reservedTokens).toBe(CONTEXT_RESERVE_SYSTEM_TOKENS + CONTEXT_RESERVE_OUTPUT_TOKENS)
  })

  it('128K 窗口模型：生效值被夹到 窗口 - 预留，避免越过真实窗口', () => {
    const b = resolveEffectiveContextBudget(undefined, 'deepseek-flash')
    expect(b.configured).toBe(256000)
    expect(b.modelWindow).toBe(128000)
    expect(b.effective).toBe(128000 - CONTEXT_RESERVE_SYSTEM_TOKENS - CONTEXT_RESERVE_OUTPUT_TOKENS)
    expect(b.clampedByModel).toBe(true)
  })

  it('小窗口模型（32K）：生效值更低，但不低于保底下限', () => {
    const b = resolveEffectiveContextBudget(256000, 'qwen2.5-7b-instruct')
    expect(b.modelWindow).toBe(32000)
    expect(b.effective).toBe(Math.max(MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS, 32000 - CONTEXT_RESERVE_SYSTEM_TOKENS - CONTEXT_RESERVE_OUTPUT_TOKENS))
    expect(b.effective).toBeGreaterThanOrEqual(MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS)
  })

  it('显式输出预留（llm.maxTokens）参与约束；未配置用默认输出预留', () => {
    const b = resolveEffectiveContextBudget(100000, 'deepseek-flash', { outputReserveTokens: 30000 })
    expect(b.reservedTokens).toBe(CONTEXT_RESERVE_SYSTEM_TOKENS + 30000)
    expect(b.effective).toBe(Math.max(MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS, 128000 - CONTEXT_RESERVE_SYSTEM_TOKENS - 30000))
    expect(b.clampedByModel).toBe(true)
  })

  it('小配置值不被模型约束放大（取较小者）', () => {
    const b = resolveEffectiveContextBudget(12345, 'qwen2.5-72b-instruct')
    expect(b.effective).toBe(12345)
    expect(b.clampedByModel).toBe(false)
  })
})

describe('resolveSessionInjectionBudget（注入总预算与换档兜底）', () => {
  const base = {
    configured: 100000,
    effective: 100000,
    modelWindow: 1000000,
    reservedTokens: 73728,
    clampedByModel: false
  }

  it('1M 模型：换档在飞时可放大到 1.5 倍', () => {
    expect(resolveSessionInjectionBudget(base, false)).toBe(100000)
    expect(resolveSessionInjectionBudget(base, true)).toBe(150000)
  })

  it('任何窗口：1.5 倍兜底不得越过模型窗口减去预留', () => {
    const constrained = { ...base, modelWindow: 140000, reservedTokens: 20000 }
    expect(resolveSessionInjectionBudget(constrained, true)).toBe(120000)
  })
})

describe('sessionBodyTokens（只统计正文 Token，不含摘要）', () => {
  it('使用统一计数口径逐条累计（含每条结构开销）', () => {
    const msgs = [
      { role: 'user', content: 'abcd' },
      { role: 'assistant', content: '你好世界' }
    ]
    expect(sessionBodyTokens(msgs)).toBe(5 + 8)
    expect(sessionBodyTokens(msgs)).toBe(msgs.reduce((s, m) => s + countMessageTokens(m), 0))
  })
})

describe('读取侧预算限幅（patch 覆盖层不得越窗）', () => {
  it('未登记的 deepseek 变体按 128k 保守推断（不高估窗口）', () => {
    expect(estimateModelWindow('deepseek-flash')).toBe(128000)
  })

  it('已登记的 1M 型号仍按 registry 精确值', () => {
    expect(estimateModelWindow('deepseek-v4-flash')).toBe(1000000)
  })

  it('显式摘要 maxTokens 也受已登记模型输出上限约束', () => {
    expect(clampLlmMaxTokens(20000, 'gpt-4o')).toBe(16384)
    expect(clampLlmMaxTokens(12096, 'deepseek-v4-flash')).toBe(12096)
  })

  it('tokenBudget 超过模型窗口时被夹到窗口（800k patch 对 128k 模型 → 128000）', () => {
    expect(clampTokenBudgetForModel(800000, 'deepseek-flash')).toBe(128000)
  })

  it('tokenBudget 在窗口内时原样保留（1M 模型上的 800k 合法）', () => {
    expect(clampTokenBudgetForModel(800000, 'deepseek-v4-flash')).toBe(800000)
  })

  it('未配置（null / 0）保留「走软预算」语义', () => {
    expect(clampTokenBudgetForModel(null, 'deepseek-flash')).toBeNull()
    expect(clampTokenBudgetForModel(0, 'deepseek-flash')).toBeNull()
  })

  it('contextWindow.chars 同样按模型窗口夹（token 模式的注入上限）', () => {
    expect(clampContextCharsForModel(800000, 'deepseek-flash')).toBe(128000)
    expect(clampContextCharsForModel(5000, 'deepseek-flash')).toBe(5000)
    expect(clampContextCharsForModel(0, 'deepseek-flash')).toBeNull()
  })
})