/**
 * config_patch 写入/删除覆盖层后走与设置页保存相同的配置订阅通知（传生效配置的新旧值），
 * 让工具表、LLM 配置当场重建；下一条消息即生效。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ConfigStore } from '../electron/main/api/config-store'
import { readPatchFiles } from '../electron/main/kernel/config-layer'
import { ConfigPatchTool } from '../electron/main/tools/config-patch'
import type { ToolContext } from '../electron/main/tools/base-tool'

let root: string
let store: ConfigStore
let patchFiles: Array<Record<string, unknown>>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'config-patch-live-'))
  patchFiles = []
  store = new ConfigStore(join(root, 'config.json'))
  store.setPatchProvider(() => [...patchFiles, ...readPatchFiles(root)])
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeCtx(): ToolContext {
  return {
    paths: { root } as unknown as ToolContext['paths'],
    get config() {
      return store.getEffective() as unknown as Record<string, unknown>
    },
    notifyConfigEffectiveChange: (oldEffective: Record<string, unknown>) =>
      store.notifyEffectiveChange(oldEffective as never)
  } as unknown as ToolContext
}

describe('config_patch 即时生效通知', () => {
  it('ConfigStore.notifyEffectiveChange 用生效配置新旧值通知订阅者', () => {
    const seen: Array<{ oldVal: unknown; newVal: unknown }> = []
    store.subscribe((newConfig, oldConfig) => {
      seen.push({ newVal: newConfig, oldVal: oldConfig })
    })
    const oldEffective = JSON.parse(JSON.stringify(store.getEffective()))
    patchFiles.push({ frontendToolPolicy: { tools: { run_command: { enabled: true } } } })
    const notified = store.notifyEffectiveChange(oldEffective)
    expect(notified).toBe(true)
    expect(seen).toHaveLength(1)
    expect(
      (seen[0].newVal as { frontendToolPolicy: { tools: Record<string, unknown> } }).frontendToolPolicy
        .tools.run_command
    ).toEqual({ enabled: true })
    expect(
      (seen[0].oldVal as { frontendToolPolicy: { tools: Record<string, unknown> } }).frontendToolPolicy
        .tools.run_command
    ).toBeUndefined()
    // 无变化不重复通知
    const again = store.notifyEffectiveChange(
      JSON.parse(JSON.stringify(store.getEffective()))
    )
    expect(again).toBe(false)
    expect(seen).toHaveLength(1)
  })

  it('config_patch write 打开工具后通知订阅者（旧生效值没有、新生效值有），delete 后再次通知恢复', async () => {
    const tool = new ConfigPatchTool()
    const ctx = makeCtx()
    const events: Array<{ oldHas: boolean; newHas: boolean }> = []
    store.subscribe((newConfig, oldConfig) => {
      const get = (c: unknown): boolean =>
        Boolean(
          (
            c as {
              frontendToolPolicy?: { tools?: Record<string, { enabled?: boolean }> }
            }
          ).frontendToolPolicy?.tools?.run_command?.enabled
        )
      events.push({ oldHas: get(oldConfig), newHas: get(newConfig) })
    })

    const writeRes = await tool.execute(
      {
        action: 'write',
        name: '010-enable-run-command',
        patch: { frontendToolPolicy: { tools: { run_command: { enabled: true } } } }
      },
      ctx
    )
    expect(writeRes.ok).toBe(true)
    expect(events).toEqual([{ oldHas: false, newHas: true }])
    expect((writeRes.data as { note?: string } | undefined)?.note).toContain('即时生效')

    // 模拟下一条消息的读取点：生效配置已含 run_command
    const effective = store.getEffective() as unknown as {
      frontendToolPolicy: { tools: Record<string, { enabled?: boolean }> }
    }
    expect(effective.frontendToolPolicy.tools.run_command?.enabled).toBe(true)

    const delRes = await tool.execute({ action: 'delete', name: '010-enable-run-command' }, ctx)
    expect(delRes.ok).toBe(true)
    expect(events).toEqual([
      { oldHas: false, newHas: true },
      { oldHas: true, newHas: false }
    ])
    expect((delRes.data as { note?: string } | undefined)?.note).toContain('已删除覆盖')
  })

  it('写覆盖改 llm.model 时通知的新旧值包含 llm 变化（LLMClient 重建条件）', async () => {
    const tool = new ConfigPatchTool()
    const ctx = makeCtx()
    const llmChanges: Array<{ oldModel: string; newModel: string }> = []
    store.subscribe((newConfig, oldConfig) => {
      if (JSON.stringify(newConfig.llm) !== JSON.stringify(oldConfig.llm)) {
        llmChanges.push({ oldModel: oldConfig.llm.model, newModel: newConfig.llm.model })
      }
    })
    const res = await tool.execute(
      { action: 'write', name: '020-model', patch: { llm: { model: 'patched-model' } } },
      ctx
    )
    expect(res.ok).toBe(true)
    expect(llmChanges).toHaveLength(1)
    expect(llmChanges[0].oldModel).not.toBe('patched-model')
    expect(llmChanges[0].newModel).toBe('patched-model')
  })
})
