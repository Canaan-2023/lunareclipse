/**
 * @category 工具
 * @summary 代码沙箱的子进程基座：Node 子进程 JS 执行器、子进程环境过滤、超时常量、Windows 降优先级
 *
 * 为什么存在：code-sandbox.ts 承载 Worker 沙箱、Python 探测、通用子进程、code_run 工具与 IPC 五块职责，
 * 已顶到体量红线；「以 ELECTRON_RUN_AS_NODE 起 node 子进程跑带 require 的 JS」与三处子进程共用的
 * 基础设施（敏感环境变量过滤 / 超时上限 / 降优先级）自成一块，拆出后两边各自可读。
 * 不删理由：runCode('javascript') 对含 require/module 代码的分支唯一实现就在这里；filterSensitiveEnv 是
 * Python / 通用子进程 / Node 子进程三条路径共同的密钥隔离点，删掉即子进程继承全部 API Key。
 */
import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import type { CodeSandboxOptions, CodeSandboxResult } from './code-sandbox'

export const DEFAULT_SANDBOX_TIMEOUT_MS = 5000
export const MAX_SANDBOX_TIMEOUT_MS = 30000
const SENSITIVE_ENV_PATTERNS = [ // Python/Node/通用子进程环境变量敏感键过滤
  /API_?KEY/i, /TOKEN/i, /SECRET/i, /PASSWORD/i, /CREDENTIAL/i, /^(API_)?AUTH$/i, /PRIVATE_?KEY/i
]

/** 从子进程环境里剔掉密钥类变量（三条子进程路径共用；不剔除即子进程继承全部 API Key） */
export function filterSensitiveEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const filtered: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (SENSITIVE_ENV_PATTERNS.some((p) => p.test(key))) continue
    filtered[key] = value
  }
  return filtered
}

/**
 * Windows 下把刚起的子进程降为 BelowNormal，防止重活饿死 Electron 主进程（其他平台由 CPU 互斥兜底）。
 * pid 必须直接拼进命令串：`-Command` 后面的参数会被 PowerShell 拼成命令文本，`$args[0]` 在
 * `-Command` 字符串里恒为空——原写法 Get-Process -Id $null 报错被 stdio:'ignore' 吞掉，一直是空操作。
 * pid 是 spawn 返回的数字，拼接无注入面。失败无害（fire-and-forget）。
 */
export function lowerProcessPriority(pid: number | undefined): void {
  if (process.platform !== 'win32') return
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return
  try {
    spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).PriorityClass='BelowNormal'`],
      { windowsHide: true, stdio: 'ignore' }
    )
  } catch {
    /* 降优先级失败无害，互斥队列仍兜底 */
  }
}

/** 刚起的子进程降优先级（spawn 之后立刻调用） */
export function lowerChildProcessPriority(proc: ChildProcess): void {
  lowerProcessPriority(proc.pid)
}

/**
 * 用 node 子进程执行 JS（允许 require / module / __dirname 等 Node 能力）。
 * 以 ELECTRON_RUN_AS_NODE=1 启动当前可执行文件（Electron 主进程即 node 模式；测试环境为 node），
 * 代码经 stdin 传入（无命令行长度限制，相对 require 以当前工作目录为基准）。
 * 仅供 runCode('javascript') 在代码使用 Node 能力时调用；hook 的 runJavaScript 不经过这里（仍走 Worker 隔离）。
 */
export function runJavaScriptNode(
  code: string,
  options: CodeSandboxOptions = {}
): Promise<CodeSandboxResult> {
  return new Promise((resolve) => {
    const start = Date.now()
    const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS, MAX_SANDBOX_TIMEOUT_MS)
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(process.execPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...filterSensitiveEnv(process.env),
          ELECTRON_RUN_AS_NODE: '1'
        }
      })
      lowerChildProcessPriority(proc)
      proc.stdin?.write(code)
      proc.stdin?.end()
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: `无法启动 Node.js 运行时: ${(err as Error).message}\n`,
        durationMs: Date.now() - start,
        timedOut: false,
        errorMessage: (err as Error).message
      })
      return
    }

    proc.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8')
      stdoutChunks.push(text)
      options.onStdout?.(text)
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8')
      stderrChunks.push(text)
      options.onStderr?.(text)
    })

    proc.on('error', (err) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        ok: false,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join('') + err.message + '\n',
        durationMs: Date.now() - start,
        timedOut: false,
        errorMessage: err.message
      })
    })

    proc.on('close', (exitCode) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        ok: exitCode === 0,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        durationMs: Date.now() - start,
        timedOut: false
      })
    })

    timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { proc.kill('SIGKILL') } catch { /* 进程可能已退出 */ }
      resolve({
        ok: false,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join('') + `\n[超时] JS(Node) 代码执行超过 ${timeoutMs}ms 被强制终止\n`,
        durationMs: Date.now() - start,
        timedOut: true,
        errorMessage: `Script execution timed out after ${timeoutMs}ms`
      })
    }, timeoutMs)
  })
}
