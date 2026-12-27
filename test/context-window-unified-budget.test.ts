/**
 * 上下文窗口 / RAW / 内部会话预算「只有一个数字」的回归测试。
 *
 * 为什么存在：这三者共用 config.contextBudgetTokens，但历史上设置页有三个输入
 * （角色 → 上下文窗口、记忆工作流 → RAW 预算、数据 → 内部会话存储），其中两个写同一个 key、
 * 三个互相覆盖。收敛后 contextWindow 变成该预算的**派生投影**，本文件钉住这条不变量，
 * 防止有人再把 contextWindow 当独立配置写回去。
 * 作用：覆盖 deriveContextWindowFromBudget 的口径、ConfigStore 在 load/save 两侧的派生与忽略旧值、
 * 以及模型窗口夹紧后的生效值。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { ConfigStore } from '../electron/main/api/config-store'
import {
  deriveContextWindowFromBudget,
  resolveEffectiveContextBudget
} from '../electron/main/api/server-utils'
import { DEFAULT_CONFIG } from '@shared/types'

const DIR = join(tmpdir(), `context-window-unified-${process.pid}-${Date.now()}`)
const FILE = join(DIR, 'config.json')

beforeEach(() => mkdirSync(DIR, { recursive: true }))
afterEach(() => rmSync(DIR, { recursive: true, force: true }))

const write = (obj: unknown) => writeFileSync(FILE, JSON.stringify(obj, null, 2), 'utf-8')

describe('deriveContextWindowFromBudget —— 上下文窗口是预算的派生投影', () => {
  it('mode 恒为 chars、chars 等于生效预算，pairs 只为 tool-result 清理视野保留出厂值', () => {
    const cw = deriveContextWindowFromBudget(64000, 'gemini-2.5-pro')
    expect(cw.mode).toBe('chars')
    expect(cw.tokensMode).toBe(true)
    expect(cw.chars).toBe(resolveEffectiveContextBudget(64000, 'gemini-2.5-pro').effective)
    expect(cw.chars).toBe(64000)
    expect(cw.pairs).toBe(DEFAULT_CONFIG.contextWindow.pairs)
  })

  it('预算超过模型窗口时按「窗口 − system/工具/输出预留」夹紧（不是配置值）', () => {
    const cw = deriveContextWindowFromBudget(2_000_000, 'gpt-4o')
    const budget = resolveEffectiveContextBudget(2_000_000, 'gpt-4o')
    expect(budget.clampedByModel).toBe(true)
    expect(cw.chars).toBe(budget.effective)
    expect(cw.chars).toBe(128000 - 98304 - 8192)
  })

  it('非法预算回落默认 256000（再由模型窗口夹紧）', () => {
    expect(deriveContextWindowFromBudget(undefined, 'gemini-2.5-pro').chars).toBe(256000)
    expect(deriveContextWindowFromBudget(-1, 'gemini-2.5-pro').chars).toBe(256000)
  })
})

describe('ConfigStore —— 落盘/加载两侧都从预算重算上下文窗口', () => {
  it('save 时忽略调用方单独写的 contextWindow，按预算与当前模型重算', () => {
    const store = new ConfigStore(FILE)
    const base = store.get()
    store.save({
      ...base,
      contextBudgetTokens: 64000,
      llm: { ...base.llm, model: 'gemini-2.5-pro' },
      // 旧口径的独立配置：必须被丢弃
      contextWindow: { mode: 'pairs', pairs: 9, chars: 321, tokensMode: true }
    })
    expect(store.get().contextWindow).toEqual({
      mode: 'chars',
      chars: 64000,
      pairs: DEFAULT_CONFIG.contextWindow.pairs,
      tokensMode: true
    })
    // 落盘的也是派生值，不会被下一次加载当成用户配置读回来
    const disk = JSON.parse(readFileSync(FILE, 'utf-8'))
    expect(disk.contextWindow).toEqual(store.get().contextWindow)
  })

  it('换模型后预算不变、窗口跟着模型窗口变', () => {
    const store = new ConfigStore(FILE)
    const base = store.get()
    store.save({
      ...base,
      contextBudgetTokens: 2_000_000,
      llm: { ...base.llm, model: 'gpt-4o' }
    })
    expect(store.get().contextWindow.chars).toBe(128000 - 98304 - 8192)

    store.save({ ...store.get(), llm: { ...store.get().llm, model: 'gemini-2.5-pro' } })
    expect(store.get().contextWindow.chars).toBe(893504) // 1M − 98304 − 8192
  })

  it('加载旧配置：残留的 pairs/chars 一律忽略，重算结果与 save 后一致', () => {
    write({
      contextBudgetTokens: 64000,
      llm: { model: 'gemini-2.5-pro' },
      contextWindow: { mode: 'pairs', pairs: 3, chars: 8000, tokensMode: false },
      featureDefaultsVersion: 4
    })
    const store = new ConfigStore(FILE)
    expect(store.get().contextWindow.mode).toBe('chars')
    expect(store.get().contextWindow.chars).toBe(64000)
    expect(store.get().contextWindow.pairs).toBe(DEFAULT_CONFIG.contextWindow.pairs)
    // 重载幂等：派生值已落盘，不会每次启动都变
    const again = new ConfigStore(FILE)
    expect(again.get().contextWindow).toEqual(store.get().contextWindow)
  })

  it('覆盖层改预算时 getEffective 同步重算（不出现两套口径）', () => {
    const store = new ConfigStore(FILE, () => [{ contextBudgetTokens: 32000 }])
    const eff = store.getEffective()
    expect(eff.contextBudgetTokens).toBe(32000)
    expect(eff.contextWindow.chars).toBe(
      resolveEffectiveContextBudget(32000, eff.llm?.model, {
        outputReserveTokens: eff.llm?.maxTokens ?? undefined
      }).effective
    )
  })
})
