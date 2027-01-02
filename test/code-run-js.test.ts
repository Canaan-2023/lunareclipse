/**
 * code_run JavaScript：支持 require（改走 node 子进程），同时保留 hook 用的 worker 隔离沙箱不被放开。
 */
import { describe, it, expect } from 'vitest'
import { runCode, runJavaScript } from '../electron/main/tools/code-sandbox'

describe('code_run JavaScript', () => {
  it('使用 require 的 JS 代码可运行（走 node 子进程，可 require 内置/相对模块）', async () => {
    const res = await runCode(
      'javascript',
      "const fs = require('fs'); console.log('HAS_FS', typeof fs.readFileSync)",
      { timeoutMs: 10000 }
    )
    expect(res.ok).toBe(true)
    expect(res.stdout).toContain('HAS_FS function')
  })

  it('不使用 require 的纯计算 JS 仍走 worker 并返回表达式结果（保持原行为）', async () => {
    const res = await runCode('javascript', 'const a = 20; return a + 22', { timeoutMs: 10000 })
    expect(res.ok).toBe(true)
    expect(res.result).toBe(42)
  })

  it('hook 用的 runJavaScript worker 沙箱仍隔离 require/process（不因 code_run 放开而破坏）', async () => {
    const res = await runJavaScript(
      "console.log(typeof require, typeof process)",
      { timeoutMs: 5000 }
    )
    expect(res.ok).toBe(true)
    expect(res.stdout.trim()).toBe('undefined undefined')
  })
})
