/**
 * @category 测试
 * @summary ConfigStore 工具结果蒸馏旧默认值迁移（featureDefaultsVersion v5）的回归
 * 为什么存在：蒸馏迁移只改内存值，若不触发回写，磁盘上的 featureDefaultsVersion 不前进，
 * 每次启动都会重跑迁移。夹具必须是「除蒸馏迁移外没有别的迁移会触发回写」的安静配置，
 * 否则测试会因别的迁移顺带回写而假绿。
 * 不删理由：守的是回写条件与夹具真实性，不是迁移算术本身。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import { ConfigStore } from '../electron/main/api/config-store'
import { deriveContextWindowFromBudget } from '../electron/main/api/server-utils'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'le-distill-migration-'))
  file = join(dir, 'config.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

type Disk = Record<string, unknown>
interface DiskDistill {
  minChars: number
  maxInputChars: number
}
const write = (obj: unknown): void => writeFileSync(file, JSON.stringify(obj, null, 2), 'utf-8')
const distill = (cfg: { enabled?: boolean; minChars: number; maxInputChars: number; maxPerTurn?: number }) => ({
  enabled: true,
  maxPerTurn: 60,
  ...cfg
})
const diskDistill = (disk: Disk): DiskDistill => disk.toolResultDistill as DiskDistill
const diskVersion = (disk: Disk): number => disk.featureDefaultsVersion as number

/**
 * 安静夹具：版本停在 v4（v1~v3 迁移不再触发）、预算与派生窗口一致（预算迁移不触发）、
 * 无旧字段、无主题——除了蒸馏迁移，没有任何别的分支会要求回写。
 */
const quietConfig = (toolResultDistill: unknown): Record<string, unknown> => ({
  featureDefaultsVersion: 4,
  contextBudgetTokens: DEFAULT_CONTEXT_BUDGET_TOKENS,
  contextWindow: deriveContextWindowFromBudget(DEFAULT_CONTEXT_BUDGET_TOKENS),
  ...(toolResultDistill === undefined ? {} : { toolResultDistill })
})

/** 回写在 setImmediate 里做：轮询磁盘直到条件满足（不用固定睡眠） */
async function waitForDisk(pred: (disk: Disk) => boolean): Promise<Disk> {
  let last: Disk = {}
  for (let i = 0; i < 400; i++) {
    last = JSON.parse(readFileSync(file, 'utf-8')) as Disk
    if (pred(last)) return last
    await new Promise((r) => setTimeout(r, 5))
  }
  return last
}

describe('ConfigStore：工具结果蒸馏旧默认值迁移', () => {
  it('旧默认 0 / 24000 升级为 30000 / 200000，且仅因蒸馏迁移就回写磁盘并打上 v5', async () => {
    write(quietConfig(distill({ minChars: 0, maxInputChars: 24000 })))
    const store = new ConfigStore(file)
    expect(store.get().toolResultDistill!.minChars).toBe(30000)
    expect(store.get().toolResultDistill!.maxInputChars).toBe(200000)

    const disk = await waitForDisk((d) => diskVersion(d) >= 5)
    expect(diskVersion(disk)).toBeGreaterThanOrEqual(5)
    expect(diskDistill(disk).minChars).toBe(30000)
    expect(diskDistill(disk).maxInputChars).toBe(200000)
    expect(disk.contextWindow).toEqual(deriveContextWindowFromBudget(DEFAULT_CONTEXT_BUDGET_TOKENS))

    // 幂等：再次加载不会再动它
    const again = new ConfigStore(file)
    expect(again.get().toolResultDistill!.minChars).toBe(30000)
    expect(again.get().toolResultDistill!.maxInputChars).toBe(200000)
  })

  it('只有等于旧默认值的那一项被升级，另一项自定义值保持', async () => {
    write(quietConfig(distill({ minChars: 500, maxInputChars: 24000 })))
    const store = new ConfigStore(file)
    expect(store.get().toolResultDistill!.minChars).toBe(500)
    expect(store.get().toolResultDistill!.maxInputChars).toBe(200000)
    const disk = await waitForDisk((d) => diskVersion(d) >= 5)
    expect(diskDistill(disk).minChars).toBe(500)
    expect(diskDistill(disk).maxInputChars).toBe(200000)
  })

  it('两项都是自定义值：不改值，也不因蒸馏迁移回写', async () => {
    write(quietConfig(distill({ minChars: 500, maxInputChars: 50000 })))
    const store = new ConfigStore(file)
    expect(store.get().toolResultDistill!.minChars).toBe(500)
    expect(store.get().toolResultDistill!.maxInputChars).toBe(50000)
    await new Promise((r) => setTimeout(r, 60))
    const disk = JSON.parse(readFileSync(file, 'utf-8')) as Disk
    expect(diskVersion(disk)).toBe(4)
  })

  it('迁移只做一次：已是 v5 时手动填 0 / 24000 不会被改回', () => {
    write({ ...quietConfig(distill({ minChars: 0, maxInputChars: 24000 })), featureDefaultsVersion: 5 })
    const store = new ConfigStore(file)
    expect(store.get().toolResultDistill!.minChars).toBe(0)
    expect(store.get().toolResultDistill!.maxInputChars).toBe(24000)
  })

  it('老配置没有 toolResultDistill 段：不崩，沿用默认值', () => {
    write(quietConfig(undefined))
    const store = new ConfigStore(file)
    expect(store.get().toolResultDistill).toBeTruthy()
    expect(store.get().featureDefaultsVersion).toBeGreaterThanOrEqual(5)
  })
})
