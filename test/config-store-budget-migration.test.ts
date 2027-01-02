/**
 * 任务 3 配置迁移：rawMaxChars（字符）→ contextBudgetTokens（Token，默认 256000）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { ConfigStore, FEATURE_DEFAULTS_VERSION } from '../electron/main/api/config-store'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import { legacyCharBudgetToTokens } from '@shared/utils/token-estimate'

const DIR = join(tmpdir(), `config-budget-migration-${process.pid}-${Date.now()}`)
const FILE = join(DIR, 'config.json')

beforeEach(() => mkdirSync(DIR, { recursive: true }))
afterEach(() => rmSync(DIR, { recursive: true, force: true }))

const write = (obj: unknown) => writeFileSync(FILE, JSON.stringify(obj, null, 2), 'utf-8')
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

describe('ConfigStore：上下文预算 Token 迁移', () => {
  it('全新配置默认 256000 Token，不写旧字段', () => {
    const store = new ConfigStore(FILE)
    const cfg = store.get()
    expect(cfg.contextBudgetTokens).toBe(256000)
    expect(DEFAULT_CONTEXT_BUDGET_TOKENS).toBe(256000)
    expect((cfg as unknown as Record<string, unknown>).rawMaxChars).toBeUndefined()
    expect(FEATURE_DEFAULTS_VERSION).toBeGreaterThanOrEqual(4)
  })

  it('旧默认值 rawMaxChars=10000 → 256000，删除旧键并回写，重载幂等', async () => {
    write({ rawMaxChars: 10000, featureDefaultsVersion: 3 })
    const store = new ConfigStore(FILE)
    expect(store.get().contextBudgetTokens).toBe(256000)
    expect((store.get() as unknown as Record<string, unknown>).rawMaxChars).toBeUndefined()
    await wait()
    const disk = JSON.parse(readFileSync(FILE, 'utf-8'))
    expect(disk.contextBudgetTokens).toBe(256000)
    expect('rawMaxChars' in disk).toBe(false)
    // 幂等：再次加载不重复换算/不改变值
    const again = new ConfigStore(FILE)
    expect(again.get().contextBudgetTokens).toBe(256000)
  })

  it('用户自定义字符预算按统一 Token 口径换算（不重置为默认、不原样同值）', () => {
    write({ rawMaxChars: 50000, featureDefaultsVersion: 3 })
    const store = new ConfigStore(FILE)
    const expected = legacyCharBudgetToTokens(50000)
    expect(store.get().contextBudgetTokens).toBe(expected)
    expect(store.get().contextBudgetTokens).not.toBe(256000)
    expect(store.get().contextBudgetTokens).not.toBe(50000)
    expect(expected).toBeLessThan(50000)
    expect(expected).toBeGreaterThan(1000)
  })

  it('已有合法 contextBudgetTokens 原样保留；残留旧 rawMaxChars 被清除', () => {
    write({ contextBudgetTokens: 64000, rawMaxChars: 10000, featureDefaultsVersion: 4 })
    const store = new ConfigStore(FILE)
    expect(store.get().contextBudgetTokens).toBe(64000)
    expect((store.get() as unknown as Record<string, unknown>).rawMaxChars).toBeUndefined()
  })

  it('非法旧值 / 非法新值 → 回落默认 256000', () => {
    write({ rawMaxChars: 0, featureDefaultsVersion: 3 })
    expect(new ConfigStore(FILE).get().contextBudgetTokens).toBe(256000)
    write({ contextBudgetTokens: -5, rawMaxChars: 'abc', featureDefaultsVersion: 3 })
    expect(new ConfigStore(FILE).get().contextBudgetTokens).toBe(256000)
  })
})