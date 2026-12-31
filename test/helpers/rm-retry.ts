/**
 * 为什么存在：Windows 上删测试临时目录经常被短暂句柄占用（文件监视器、杀软扫描、
 * 索引器），直接 rmSync 会抛 EPERM/ENOTEMPTY，表现为「用例莫名其妙失败」——
 * 全量测试并行跑时尤其明显，和被测逻辑毫无关系。
 *
 * 作用：带退避重试的删除。断言一律不变，只让清理这一步不假失败。
 * rmSync 自带的 maxRetries 只对部分错误码生效且窗口很短，这里再加一层。
 *
 * 两个版本怎么选：
 * - `removeDirRetry`（同步）：纯文件目录用它即可（beforeEach 里删上次残留等）。
 * - `removeDirRetryAsync`（让出事件循环）：刚 `fs.watch(...).close()` 完就删目录时**必须**用这个。
 *   libuv 的句柄关闭要等事件循环再转一圈才真正释放；同步版用 Atomics.wait 把线程睡死，
 *   事件循环一直没机会跑，句柄永远不释放——重试多少次都 EPERM（实测在干净源码树全量并行时必现）。
 */
import { rmSync } from 'fs'

const RETRYABLE = new Set(['EPERM', 'ENOTEMPTY', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE'])

/** 同步小睡（纯同步清理场景用） */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isRetryable(err: unknown): boolean {
  return RETRYABLE.has((err as NodeJS.ErrnoException).code ?? '')
}

export function removeDirRetry(path: string, attempts = 12, baseDelayMs = 100): void {
  for (let i = 0; i < attempts; i++) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (code === 'ENOENT') return
      // 最后一次仍失败就抛：真删不掉要暴露出来，不能吞掉
      if (!isRetryable(err) || i === attempts - 1) throw err
      sleepSync(baseDelayMs * (i + 1))
    }
  }
}

/** 异步重试版：每次失败都 await 让出事件循环，等 watcher 句柄真正释放后再试 */
export async function removeDirRetryAsync(path: string, attempts = 20, baseDelayMs = 100): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (code === 'ENOENT') return
      if (!isRetryable(err) || i === attempts - 1) throw err
      await sleep(baseDelayMs * (i + 1))
    }
  }
}
