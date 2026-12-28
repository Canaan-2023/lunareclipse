/**
 * 安全的 fs.watch 封装：任何 watcher 都不允许把异常抛到进程级。
 *
 * 为什么存在——现场（2026-12-27 20:21）主进程两次 uncaughtException：
 * 1) `EPERM: operation not permitted, watch` 崩在 `FSWatcher._handle.onchange`：
 *    被监视的文件/目录被删掉或换成不可访问的路径（清理工作域、登出切目录、Windows 上
 *    另一个进程持有目录句柄）时，Node 的 watcher 会 `emit('error')`；没有任何 error 监听时
 *    该事件直接升级成 uncaughtException，整个主进程被打断。
 * 2) 监听回调里的热重载在登出（uid=null）后仍被 500ms 防抖定时器触发，加载器按旧约定
 *    「未登录即抛错」，同样从定时器里逃逸成 uncaughtException。
 *
 * 约定：
 * - 建立失败的 watcher 返回 null（调用方只当「没有热重载」），不抛；
 * - 运行期 error（EPERM/ENOENT/EMFILE 等）记一行日志后关闭自身，不重试风暴；
 * - 监听回调本身用 `guardWatchCallback` 包一层，回调里抛错同样只记日志。
 */
import { watch, type FSWatcher, type WatchListener, type WatchOptions } from 'fs'

/** watcher 运行期错误是否属于「路径没了/没有权限」这类可以静默收摊的错误 */
function isWatcherFatal(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code
  return code === 'EPERM' || code === 'ENOENT' || code === 'EACCES' || code === 'EMFILE'
}

/**
 * 建立 fs.watch 并挂上 error 兜底。
 * @returns watcher；路径不存在/无权限等建立失败时返回 null
 */
export function safeWatch(
  path: string,
  options: WatchOptions,
  listener: WatchListener<string | NonSharedBuffer>
): FSWatcher | null {
  let watcher: FSWatcher
  try {
    watcher = watch(path, options, listener)
  } catch (err) {
    console.warn(`[watch] 建立监听失败 ${path}:`, (err as Error)?.message ?? err)
    return null
  }
  watcher.on('error', (err) => {
    const msg = (err as Error)?.message ?? String(err)
    if (isWatcherFatal(err)) {
      // 路径被删/无权限：关闭即可，调用方下次重建时会重新判断存在性
      console.warn(`[watch] 监听失效，已关闭 ${path}: ${msg}`)
    } else {
      console.error(`[watch] 监听出错，已关闭 ${path}: ${msg}`)
    }
    try {
      watcher.close()
    } catch {
      /* 已关闭/句柄失效，忽略 */
    }
  })
  return watcher
}

/**
 * 把 watcher/定时器里的回调包成「绝不抛出」：后台热重载失败不该打死主进程。
 * 用于所有从 fs.watch 或 setTimeout 里调进业务代码的入口。
 */
export function guardWatchCallback<T extends unknown[]>(
  label: string,
  fn: (...args: T) => void
): (...args: T) => void {
  return (...args: T) => {
    try {
      fn(...args)
    } catch (err) {
      console.error(`[watch] ${label} 回调失败:`, err)
    }
  }
}
