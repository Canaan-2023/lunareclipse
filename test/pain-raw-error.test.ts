/**
 * 任务 2「痛觉」验收测试：退出码非 0 与信号终止的结果原文直达主 AI（不蒸馏、不记成功）。
 */
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { ToolResultDistiller, DEFAULT_DISTILL_CONFIG, type DistillLLM } from '../electron/main/services/tool-result-distiller'
import { RunCommandTool, type ProcessSpawner } from '../electron/main/tools/run-command'
import type { ToolContext } from '../electron/main/tools/base-tool'

function fakeLlm(content = '{"useful":true,"summary":"要点","facts":[]}'): { llm: DistillLLM; calls: number[] } {
  const calls: number[] = []
  return {
    calls,
    llm: {
      chatWithTools: async () => {
        calls.push(1)
        return { content }
      }
    }
  }
}

const cfg = { ...DEFAULT_DISTILL_CONFIG, minChars: 0, maxInputChars: 200000 }

describe('痛觉：失败原文放行', () => {
  it('退出码非 0 的命令结果不蒸馏，stderr 原文保留', async () => {
    const { llm, calls } = fakeLlm()
    const d = new ToolResultDistiller(() => llm, () => cfg)
    const stderr = 'AssertionError: expected 1 to be 2\n' + '详细堆栈'.repeat(2000)
    const result = JSON.stringify({ ok: true, data: { command: 'npm test', exitCode: 1, stdout: '', stderr } })
    expect(await d.distill('run_command', result)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('退出码为 0 的长结果照常走蒸馏', async () => {
    const { llm, calls } = fakeLlm()
    const d = new ToolResultDistiller(() => llm, () => cfg)
    const result = JSON.stringify({ ok: true, data: { command: 'npm test', exitCode: 0, stdout: 'ok '.repeat(10000), stderr: '' } })
    expect(await d.distill('run_command', result)).toBe('要点')
    expect(calls).toHaveLength(1)
  })

  it('其他带顶层 exitCode 的非 0 工具结果同样不蒸馏', async () => {
    const { llm, calls } = fakeLlm()
    const d = new ToolResultDistiller(() => llm, () => cfg)
    const result = JSON.stringify({ ok: true, exitCode: 2, data: { output: 'failed '.repeat(3000) } })
    expect(await d.distill('code_run', result)).toBeNull()
    expect(calls).toHaveLength(0)
  })
})

describe('痛觉：进程被信号结束时记为失败并写出信号名', () => {
  it('close(null, SIGTERM)：ok=false、error 含 SIGTERM、exitCode 不再是 0', async () => {
    const spawner: ProcessSpawner = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter
        stderr: EventEmitter
        pid: number
        kill: () => boolean
      }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.pid = 4243
      child.kill = () => true
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('partial out', 'utf-8'))
        child.stderr.emit('data', Buffer.from('killed by term', 'utf-8'))
        child.emit('close', null, 'SIGTERM')
      })
      return child as unknown as ReturnType<ProcessSpawner>
    }
    const tool = new RunCommandTool(spawner)
    const ctx: ToolContext = {
      sessionId: 'pain-test',
      requestPermission: vi.fn(async () => ({ allowed: true, scope: 'once' as const }))
    }
    const res = await tool.execute({ command: 'echo signal-test' }, ctx)
    expect(res.ok).toBe(false)
    expect(res.error).toContain('SIGTERM')
    const data = res.data as { exitCode?: unknown; signal?: string; stderr?: string }
    expect(data.exitCode).toBeNull()
    expect(data.signal).toBe('SIGTERM')
    expect(data.stderr).toContain('killed by term')
  })

  it('正常退出 exitCode 1 仍保留 stdout/stderr/exitCode=1', async () => {
    const spawner: ProcessSpawner = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter
        stderr: EventEmitter
        pid: number
        kill: () => boolean
      }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.pid = 4244
      child.kill = () => true
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('Error: boom', 'utf-8'))
        child.emit('close', 1, null)
      })
      return child as unknown as ReturnType<ProcessSpawner>
    }
    const tool = new RunCommandTool(spawner)
    const res = await tool.execute(
      { command: 'echo fail-test' },
      { sessionId: 'pain-test-2', requestPermission: vi.fn(async () => ({ allowed: true, scope: 'once' as const })) }
    )
    expect(res.ok).toBe(true)
    const data = res.data as { exitCode: number; stderr: string }
    expect(data.exitCode).toBe(1)
    expect(data.stderr).toContain('Error: boom')
  })
})
