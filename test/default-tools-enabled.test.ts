/**
 * 默认就把手脚接上
 * - run_command / launch_app / clipboard / system_setting / DeleteFile（及 device_register / device_call）
 *   目录默认启用；用户显式关闭的保持关闭。
 * - 提示词/注释与真实权限行为一致（只读白名单直接放行，写/灰名单/高危需用户确认，黑名单拒绝）。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { TOOL_MAP } from '@shared/tools/registry'
import { createToolRegistry } from '../electron/main/tools/index'

const MUST_ENABLE = [
  'DeleteFile',
  'run_command',
  'launch_app',
  'system_setting',
  'clipboard',
  'device_register',
  'device_call'
] as const

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function readSrc(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf-8')
}

describe('默认工具目录', () => {
  it('手脚类工具 defaultEnabled 均为 true', () => {
    for (const id of MUST_ENABLE) {
      expect(TOOL_MAP[id], `缺少目录项 ${id}`).toBeTruthy()
      expect(TOOL_MAP[id].defaultEnabled, `${id} 应默认启用`).toBe(true)
    }
  })

  it('空策略下这些工具全部注册进默认工具表；显式关闭的仍被排除', () => {
    const reg = createToolRegistry({}, { toolsPolicy: {} })
    const names = Array.from(reg.tools.keys())
    for (const id of MUST_ENABLE) {
      expect(names, `${id} 应默认注册`).toContain(id)
    }
    const off = createToolRegistry(
      {},
      {
        toolsPolicy: {
          run_command: { enabled: false },
          DeleteFile: { enabled: false }
        }
      }
    )
    const offNames = Array.from(off.tools.keys())
    expect(offNames).not.toContain('run_command')
    expect(offNames).not.toContain('DeleteFile')
    // 未被显式关闭的保持默认启用
    expect(offNames).toContain('launch_app')
    expect(offNames).toContain('clipboard')
    expect(offNames).toContain('system_setting')
  })
})

describe('提示词与注释与实际权限行为一致', () => {
  it('tool-bridge 不再写「run_command（需用户确认）」一刀切说法', () => {
    const src = readSrc('electron/main/api/tool-bridge.ts')
    expect(src).not.toContain('run_command（需用户确认）')
    expect(src).toContain('run_command')
    expect(src).toContain('只读')
    expect(src).toContain('需用户确认')
    expect(src).toContain('黑名单')
  })

  it('共享提示词不再写「都直接放行」，改为真实策略说明', () => {
    const src = readSrc('electron/main/prompts/shared/1-工具调用机制.md')
    expect(src).not.toContain('都直接放行')
    expect(src).toContain('需用户确认')
    expect(src).toContain('黑名单')
  })

  it('绿通/手动启用过时注释已更新', () => {
    const registrySrc = readSrc('electron/main/tools/tool-registry.ts')
    expect(registrySrc).not.toContain('由用户在设置页手动启用')
    const serverSrc = readSrc('electron/main/api/server.ts')
    expect(serverSrc).not.toContain('绿通自动启用系统调用工具')
    const assemblySrc = readSrc('electron/main/api/server-assembly.ts')
    expect(assemblySrc).not.toContain('绿通开关切换 → 系统调用工具启用集变化')
  })
})
