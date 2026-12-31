/**
 * 工具纪律测试（2026-10-15 建，2026-12-18 改口径）。
 *
 * 为什么存在：搜索纪律原先靠内置 PreToolUse Hook 拦截（"靠 HOOK 拦截一部分指令"的 hack），
 * 后来收敛进工具自身 execute 层。2026-12-18 用户裁决「把限制拿走」——硬报错本身就是
 * AI 使用工具时的失败源（少传一个参数就整轮作废），所以口径改为：**自动兜底 + notice 告知**，
 * 不再是 ok:false。本文件钉住新口径：
 * 1. Grep 无 path/glob → ok:true，自动限定到 ctx 工作根并在 data.notice 说明；
 * 2. Grep content 模式无 head_limit → ok:true，自动按默认上限截断并 notice；
 * 3. LS 无 path → ok:true，列出工作根并 notice；
 * 4. Agent tasks 超限仍拦截（并行≤5 / 串行≤8）——这是资源上限，不是危险裁决；
 * 5. 默认 Hook 列表只含 PostToolUse 审计，不再含 PreToolUse 守卫。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { GrepTool } from '../electron/main/tools/grep'
import { LSTool } from '../electron/main/tools/ls'
import { AgentTool, AGENT_PARALLEL_LIMIT, AGENT_SERIAL_LIMIT } from '../electron/main/tools/agent'
import { getDefaultHooks } from '../electron/main/hooks/defaults'
import type { ToolContext } from '../electron/main/tools/base-tool'

const emptyCtx: ToolContext = {}

describe('GrepTool 范围兜底（提示不拦）', () => {
  let root: string
  let ctx: ToolContext

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'grep-disc-'))
    writeFileSync(join(root, 'a.ts'), 'HelloWorld\n', 'utf-8')
    // ctx.resolvePath 把相对路径解析到临时根：模拟生产里"未给 path 时回到工作根"
    ctx = { resolvePath: (p: string) => resolve(root, p) } as unknown as ToolContext
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('无 path 且无 glob → 不报错，自动限定到工作根并给 notice', async () => {
    const res = await new GrepTool().execute({ pattern: 'Hello' }, ctx)
    expect(res.ok).toBe(true)
    const data = res.data as { base: string; files: string[]; notice?: string[] }
    expect(data.base).toBe(root)
    expect(data.files).toHaveLength(1)
    expect((data.notice ?? []).join(' ')).toContain('未指定 path/glob')
  })

  it('content 模式无 head_limit → 不报错，自动按默认上限截断并 notice', async () => {
    const res = await new GrepTool().execute({ pattern: 'Hello', path: root, output_mode: 'content' }, ctx)
    expect(res.ok).toBe(true)
    const data = res.data as { count: number; notice?: string[] }
    expect(data.count).toBe(1)
    expect((data.notice ?? []).join(' ')).toContain('head_limit')
  })

  it('带 path + glob（files_with_matches）正常执行且无 notice', async () => {
    const res = await new GrepTool().execute({ pattern: 'Hello', path: root, glob: '*.ts' }, emptyCtx)
    expect(res.ok).toBe(true)
    const data = res.data as { files: string[]; notice?: string[] }
    expect(data.files).toHaveLength(1)
    expect(data.notice).toBeUndefined()
  })

  it('content 模式带 head_limit 正常执行', async () => {
    const res = await new GrepTool().execute({ pattern: 'Hello', path: root, output_mode: 'content', head_limit: 5 }, emptyCtx)
    expect(res.ok).toBe(true)
    const data = res.data as { count: number }
    expect(data.count).toBe(1)
  })
})

describe('LSTool 路径兜底（提示不拦）', () => {
  let root: string
  let ctx: ToolContext

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ls-disc-'))
    writeFileSync(join(root, 'x.txt'), 'x\n', 'utf-8')
    ctx = { resolvePath: (p: string) => resolve(root, p) } as unknown as ToolContext
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('无 path → 不报错，列工作根并给 notice', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await new LSTool().execute({} as any, ctx)
    expect(res.ok).toBe(true)
    const data = res.data as { path: string; count: number; notice?: string }
    expect(data.path).toBe(root)
    expect(data.count).toBe(1)
    expect(data.notice).toContain('未指定 path')
  })

  it('带 path 可正常列目录（无 notice）', async () => {
    const res = await new LSTool().execute({ path: root }, emptyCtx)
    expect(res.ok).toBe(true)
    const data = res.data as { count: number; notice?: string }
    expect(data.count).toBe(1)
    expect(data.notice).toBeUndefined()
  })
})

describe('AgentTool 内建派发上限', () => {
  const ctx: ToolContext = {
    launchSubAgent: async () => ['ok']
  }

  it('并行超限被拦截', async () => {
    const tasks = Array.from({ length: AGENT_PARALLEL_LIMIT + 1 }, (_, i) => ({ prompt: `task ${i}` }))
    const res = await new AgentTool().execute({ tasks, mode: 'parallel' }, ctx)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('并行守护')
    expect(res.error).toContain(`最多派 ${AGENT_PARALLEL_LIMIT}`)
  })

  it('串行超限被拦截（上限更宽松）', async () => {
    const tasks = Array.from({ length: AGENT_SERIAL_LIMIT + 1 }, (_, i) => ({ prompt: `task ${i}` }))
    const res = await new AgentTool().execute({ tasks, mode: 'serial' }, ctx)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('并行守护')
    expect(res.error).toContain(`最多派 ${AGENT_SERIAL_LIMIT}`)
  })

  it('并行未超限正常派发', async () => {
    const tasks = Array.from({ length: AGENT_PARALLEL_LIMIT }, (_, i) => ({ prompt: `task ${i}` }))
    const res = await new AgentTool().execute({ tasks, mode: 'parallel' }, ctx)
    expect(res.ok).toBe(true)
  })

  it('串行未超限正常派发（默认 mode 视为串行）', async () => {
    const tasks = Array.from({ length: AGENT_SERIAL_LIMIT }, (_, i) => ({ prompt: `task ${i}` }))
    const res = await new AgentTool().execute({ tasks }, ctx)
    expect(res.ok).toBe(true)
  })
})

describe('defaults.ts 默认 Hook 清理', () => {
  it('默认列表只含 PostToolUse 审计 hook，不再含 PreToolUse 守卫', () => {
    const hooks = getDefaultHooks()
    expect(hooks.length).toBeGreaterThan(0)
    expect(hooks.every((h) => h.event === 'PostToolUse')).toBe(true)
    expect(hooks.some((h) => h.event === 'PreToolUse')).toBe(false)
  })

  it('审计 hook 的 matcher 覆盖所有工具且为 javascript 类型', () => {
    const hooks = getDefaultHooks()
    for (const h of hooks) {
      expect(h.handler.type).toBe('javascript')
      expect(h.matcher).toBe('.*')
    }
  })
})
