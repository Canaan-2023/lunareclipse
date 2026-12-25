/**
 * resolveRawUnifiedBudgetChars（上下文与 RAW 统一上限解析）契约测试。
 * 用户 2026-12-25：「上下文大小按照 RAW 统一，用户可以自定义大小」——会话换档上限与
 * 注入预算统一取 config.rawMaxChars，非法值回落 RAW_MAX_CHARS（20000），不再按模型窗口推导。
 */
import { describe, it, expect } from 'vitest'
import {
  resolveRawUnifiedBudgetChars,
  sessionBodyChars,
  estimateModelWindow
} from '../electron/main/api/server-utils'
import { RAW_MAX_CHARS } from '../electron/main/services/raw-memory-writer'
import {
  clampContextCharsForModel,
  clampTokenBudgetForModel
} from '../electron/main/api/model-capability'

describe('resolveRawUnifiedBudgetChars', () => {
  it('正数手动值原样生效（向下取整）', () => {
    expect(resolveRawUnifiedBudgetChars(500000)).toBe(500000)
    expect(resolveRawUnifiedBudgetChars(12345.8)).toBe(12345)
  })

  it('<=0 / 缺省 / 非法类型一律回落 RAW_MAX_CHARS，与模型窗口无关', () => {
    for (const bad of [0, -1, undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 'abc']) {
      expect(resolveRawUnifiedBudgetChars(bad)).toBe(RAW_MAX_CHARS)
      expect(RAW_MAX_CHARS).toBe(20000)
    }
  })

  it('sessionBodyChars 只统计正文字符（不含摘要），供换档上限判定', () => {
    expect(sessionBodyChars([
      { content: 'abcd' },
      { content: 'efgh' },
      { content: undefined }
    ])).toBe(8)
  })
})

describe('读取侧预算限幅（patch 覆盖层不得越窗）', () => {
  it('未登记的 deepseek 变体按 128k 保守推断（不高估窗口）', () => {
    // 只有 registry 登记的 deepseek-v4 系列是 1M；deepseek-flash 这类未登记变体走家族推断，
    // 必须保守 128k——高估窗口会让压缩/截断永不触发，越过真实窗口就是整轮失败。
    expect(estimateModelWindow('deepseek-flash')).toBe(128000)
  })

  it('已登记的 1M 型号仍按 registry 精确值', () => {
    expect(estimateModelWindow('deepseek-v4-flash')).toBe(1000000)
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