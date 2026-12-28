import { describe, it, expect } from 'vitest'
import { DEFAULT_MONITOR_CONFIG, mergeConfig } from '../electron/main/monitor/monitor-config'

describe('mergeConfig', () => {
  it('partial 顶层缺字段时保留 base 值', () => {
    const merged = mergeConfig(DEFAULT_MONITOR_CONFIG, { abyssac_root: 'custom_root' })
    expect(merged.abyssac_root).toBe('custom_root')
    expect(merged.watchdog.timeout_minutes).toBe(DEFAULT_MONITOR_CONFIG.watchdog.timeout_minutes)
  })

  it('sessionSummary 深合并：只改 contextBudgetTokens 时其余子字段保留', () => {
    const merged = mergeConfig(DEFAULT_MONITOR_CONFIG, {
      sessionSummary: { contextBudgetTokens: 123456 }
    } as unknown as Parameters<typeof mergeConfig>[1])
    expect(merged.sessionSummary.contextBudgetTokens).toBe(123456)
    expect(merged.sessionSummary.enabled).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.enabled)
    expect(merged.sessionSummary.summaryMaxChars).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.summaryMaxChars)
    expect(merged.sessionSummary.userShardMaxBytes).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.userShardMaxBytes)
  })

  it('旧 summaryBudgetChars（字符）不再映射到 contextBudgetTokens，显式新字段优先', () => {
    const legacyOnly = mergeConfig(DEFAULT_MONITOR_CONFIG, {
      sessionSummary: { summaryBudgetChars: 30000, summaryMaxChars: 200 }
    } as unknown as Parameters<typeof mergeConfig>[1])
    expect(legacyOnly.sessionSummary.contextBudgetTokens).toBe(DEFAULT_MONITOR_CONFIG.sessionSummary.contextBudgetTokens)

    const withExplicit = mergeConfig(DEFAULT_MONITOR_CONFIG, {
      sessionSummary: { summaryBudgetChars: 30000, contextBudgetTokens: 64000 }
    } as unknown as Parameters<typeof mergeConfig>[1])
    expect(withExplicit.sessionSummary.contextBudgetTokens).toBe(64000)
  })

  it('memoryWorkflow 深合并：只改 enabled 时 batch_size/check_interval 保留', () => {
    const merged = mergeConfig(DEFAULT_MONITOR_CONFIG, { memoryWorkflow: { enabled: false } } as unknown as Parameters<typeof mergeConfig>[1])
    expect(merged.memoryWorkflow.enabled).toBe(false)
    expect(merged.memoryWorkflow.batch_size).toBe(DEFAULT_MONITOR_CONFIG.memoryWorkflow.batch_size)
    expect(merged.memoryWorkflow.check_interval_seconds).toBe(DEFAULT_MONITOR_CONFIG.memoryWorkflow.check_interval_seconds)
  })

  it('diaryWorkflow 深合并：只改 check_interval_seconds 时 enabled 保留', () => {
    const merged = mergeConfig(DEFAULT_MONITOR_CONFIG, { diaryWorkflow: { check_interval_seconds: 60 } } as unknown as Parameters<typeof mergeConfig>[1])
    expect(merged.diaryWorkflow.check_interval_seconds).toBe(60)
    expect(merged.diaryWorkflow.enabled).toBe(DEFAULT_MONITOR_CONFIG.diaryWorkflow.enabled)
  })
})