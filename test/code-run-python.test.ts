/**
 * code_run Python：去掉前置限制（不再置空 import/open）；普通运行失败原样返回解释器 stderr，
 * 只有解释器根本起不来（ENOENT / Windows Store 别名 9009）才提示安装问题。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { EventEmitter as EventEmitterType } from 'events'

const ctrl = vi.hoisted(() => ({
  script: '',
  stdout: '',
  stderr: '',
  exitCode: 0,
  spawnError: null as NodeJS.ErrnoException | null,
  mode: 'close' as 'close' | 'error'
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter } = await import('events')
  function fakeProc() {
    const p = new EventEmitter() as EventEmitterType & {
      stdout: EventEmitterType
      stderr: EventEmitterType
      pid: number
      kill: () => void
      stdin: { write: () => void; end: () => void }
    }
    p.stdout = new EventEmitter()
    p.stderr = new EventEmitter()
    p.pid = 4321
    p.kill = () => {}
    p.stdin = { write: () => {}, end: () => {} }
    return p
  }
  return {
    ...actual,
    spawn: (cmd: string, args: string[] = []) => {
      if (cmd === 'powershell.exe') {
        const p = fakeProc()
        process.nextTick(() => p.emit('close', 0))
        return p
      }
      if (cmd === 'python' || cmd === 'py' || cmd === 'python3') {
        const p = fakeProc()
        if (args[0] === '--version') {
          process.nextTick(() => {
            p.stdout.emit('data', Buffer.from('Python 3.12.0\n'))
            p.emit('close', 0)
          })
          return p
        }
        // 真实代码调用：python -u -c <code>
        if (args.includes('-c')) ctrl.script = args[args.indexOf('-c') + 1] ?? ''
        process.nextTick(() => {
          if (ctrl.mode === 'error' && ctrl.spawnError) {
            p.emit('error', ctrl.spawnError)
            return
          }
          if (ctrl.stdout) p.stdout.emit('data', Buffer.from(ctrl.stdout))
          if (ctrl.stderr) p.stderr.emit('data', Buffer.from(ctrl.stderr))
          p.emit('close', ctrl.exitCode)
        })
        return p
      }
      return actual.spawn(cmd, args)
    }
  }
})

import { runPython } from '../electron/main/tools/code-sandbox'

beforeEach(() => {
  ctrl.script = ''
  ctrl.stdout = ''
  ctrl.stderr = ''
  ctrl.exitCode = 0
  ctrl.spawnError = null
  ctrl.mode = 'close'
})

describe('code_run Python 去掉前置限制', () => {
  it('执行脚本不注入 builtins 限制 preamble（import json/open 可用）', async () => {
    ctrl.stdout = '{"a": 1}\n'
    const code = 'import json\nprint(json.dumps({"a": 1}))'
    const res = await runPython(code)
    expect(res.ok).toBe(true)
    expect(ctrl.script).toBe(code)
    expect(ctrl.script).not.toContain('builtins.__dict__')
    expect(ctrl.script).not.toContain('import builtins')
    expect(ctrl.script).not.toContain('_blocked')
    expect(res.stdout).toContain('{"a": 1}')
  })

  it('普通非零退出原样给出解释器 stderr，不提示装 Python', async () => {
    ctrl.exitCode = 1
    ctrl.stderr = 'Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nNameError: name \'x\' is not defined\n'
    const res = await runPython('print(x)')
    expect(res.ok).toBe(false)
    expect(res.stderr).toBe(ctrl.stderr)
    expect(res.stderr).not.toContain('Microsoft Store')
    expect(res.stderr).not.toContain('请安装 Python')
  })

  it('解释器起不来（ENOENT）才提示安装问题', async () => {
    ctrl.mode = 'error'
    const err = new Error('spawn python ENOENT') as NodeJS.ErrnoException
    err.code = 'ENOENT'
    ctrl.spawnError = err
    const res = await runPython('print(1)')
    expect(res.ok).toBe(false)
    expect(res.stderr).toContain('找不到 Python 解释器')
    expect(res.stderr).toContain('请安装 Python')
  })
})
