/**
 * 上下文 / RAW 统一预算（Token）契约测试。
 * 预算只有一个来源：config.contextBudgetTokens（默认 256000）。程序不按模型名推算上下文窗口，
 * 生效值就是配置值；会话正文 Token 统计走统一计数入口（countMessageTokens）。
 */
import { describe, it, expect } from 'vitest'
import {
  resolveContextBudgetTokens,
  resolveEffectiveContextBudget,
  resolveSessionInjectionBudget,
  sessionBodyTokens
} from '../electron/main/api/server-utils'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import { countMessageTokens } from '@shared/utils/token-estimate'
import { RAW_TOKEN_BUDGET_DEFAULT } from '../electron/main/services/raw-memory-writer'
import {
  resolveModelCapability,
  resolveModelCapabilities,
  clampMaxTokens,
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

describe('resolveEffectiveContextBudget（生效值 = 配置值，不看模型）', () => {
  it('配置值原样生效', () => {
    const b = resolveEffectiveContextBudget(256000)
    expect(b.configured).toBe(256000)
    expect(b.effective).toBe(256000)
  })

  it('非法配置回落默认 256000', () => {
    const b = resolveEffectiveContextBudget(undefined)
    expect(b.configured).toBe(256000)
    expect(b.effective).toBe(256000)
  })

  it('超出任何模型表的预算也不被夹小', () => {
    const b = resolveEffectiveContextBudget(5_000_000)
    expect(b.effective).toBe(5_000_000)
  })

  it('不再输出模型窗口 / 预留 / 夹取字段', () => {
    const b = resolveEffectiveContextBudget(256000) as unknown as Record<string, unknown>
    expect(b).not.toHaveProperty('modelWindow')
    expect(b).not.toHaveProperty('reservedTokens')
    expect(b).not.toHaveProperty('clampedByModel')
  })
})

describe('resolveSessionInjectionBudget（注入总量裁剪阈值）', () => {
  it('固定为预算的 1.5 倍：换档在此之前接管，裁剪只是极端兜底', () => {
    expect(resolveSessionInjectionBudget(100000)).toBe(150000)
    expect(resolveSessionInjectionBudget(20000)).toBe(30000)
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

describe('模型能力：只保留输出上限，不再推算上下文窗口', () => {
  it('能力解析结果没有 contextWindow 字段', () => {
    expect(resolveModelCapability('deepseek-flash')).not.toHaveProperty('contextWindow')
    expect(resolveModelCapability(undefined)).not.toHaveProperty('contextWindow')
  })

  it('listModels 扩展信息不输出 contextWindow', () => {
    const [info] = resolveModelCapabilities(['gpt-4o'])
    expect(info).not.toHaveProperty('contextWindow')
    expect(info.maxOutputTokens).toBe(16384)
  })

  it('maxTokens 有官方输出上限时按上限限幅，没有则原样保留', () => {
    expect(clampMaxTokens(20000, 16384)).toBe(16384)
    expect(clampMaxTokens(12000, 16384)).toBe(12000)
    expect(clampMaxTokens(20000, undefined)).toBe(20000)
    expect(clampMaxTokens(null, 16384)).toBeNull()
    expect(clampLlmMaxTokens(20000, 'gpt-4o')).toBe(16384)
    expect(clampLlmMaxTokens(20000, 'deepseek-v4-flash')).toBe(20000)
  })
})
