/**
 * @category 测试
 * @summary 沙箱子进程降优先级的 PowerShell 调用必须真的把 pid 传进去
 * 为什么存在：原写法 `-Command "(Get-Process -Id $args[0])…" <pid>` 里，-Command 后面的参数会被拼进命令串，
 * `$args` 在 -Command 字符串里恒为空——Get-Process -Id $null 报错被 stdio:ignore 吞掉，降优先级一直是空操作。
 * 不删理由：守的是「重活不饿死主进程」这条承诺真的生效，而不是看起来生效。
 */
import { describe, expect, it, vi } from 'vitest'

const spawnCalls: Array<{ cmd: string; args: string[] }> = []
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return {
    ...actual,
    spawn: ((cmd: string, args: readonly string[], opts?: unknown) => {
      spawnCalls.push({ cmd, args: [...args] })
      return actual.spawn(cmd, args as string[], opts as never)
    }) as typeof actual.spawn
  }
})

import { filterSensitiveEnv, lowerProcessPriority } from '../electron/main/tools/code-sandbox-node'

describe('沙箱子进程环境过滤', () => {
  it('剔除密钥类环境变量，保留普通变量（三条子进程路径共用）', () => {
    const filtered = filterSensitiveEnv({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp-secret',
      DB_PASSWORD: 'p',
      API_AUTH: 'auth',
      PRIVATE_KEY: 'key',
      HOME: '/home/u'
    })
    expect(filtered).toEqual({ PATH: '/usr/bin', HOME: '/home/u' })
  })
})

describe.skipIf(process.platform !== 'win32')('沙箱子进程降优先级', () => {
  it('pid 直接写进 PowerShell 命令串，不依赖 $args（-Command 字符串里 $args 恒为空）', () => {
    spawnCalls.length = 0
    lowerProcessPriority(4242)
    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0].cmd.toLowerCase()).toBe('powershell.exe')
    const line = spawnCalls[0].args.join(' ')
    expect(line).toContain('BelowNormal')
    expect(line).toContain('-Id 4242')
    expect(line).not.toContain('$args')
  })

  it('非数字 pid 不执行（不拼命令串）', () => {
    spawnCalls.length = 0
    lowerProcessPriority(undefined)
    lowerProcessPriority(Number.NaN)
    expect(spawnCalls).toHaveLength(0)
  })
})
