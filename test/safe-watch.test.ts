/**
 * safeWatch / guardWatchCallback：watcher 异常不得升级为进程级 uncaughtException。
 *
 * 现场（2026-12-27 20:21:41）uncaughtException：
 *   `EPERM: operation not permitted, watch`  栈顶 `FSWatcher._handle.onchange`
 * 成因：被监视的 .skills.json / 目录在登出切作用域、清理工作域时被删掉或被别的进程占着，
 * Node 的 watcher 走 `emit('error')`；没有 error 监听时事件直接抛成 uncaughtException。
 * 反例（会被这里锁住）：`watch(...)` 裸调、以及从 setTimeout/回调里直接调业务代码。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { safeWatch, guardWatchCallback } from '../electron/main/utils/safe-watch'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'safe-watch-'))
  dirs.push(d)
  return d
}

describe('safeWatch', () => {
  it('路径不存在时返回 null 而不抛（fs.watch 会抛 ENOENT）', () => {
    const dir = tempDir()
    const w = safeWatch(join(dir, 'nope.json'), {}, () => undefined)
    expect(w).toBeNull()
  })

  it('运行期 error（EPERM）被就地消化并关闭自身，不抛出', () => {
    const dir = tempDir()
    const w = safeWatch(dir, { recursive: false }, () => undefined)
    expect(w).not.toBeNull()
    const closeSpy = vi.spyOn(w!, 'close')

    // Node 对被删/无权限路径的处理路径：FSWatcher emit('error', EPERM)
    expect(() => {
      w!.emit('error', Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' }))
    }).not.toThrow()
    expect(closeSpy).toHaveBeenCalled()
  })

  it('非 EPERM 类的 error 同样只记日志并关闭，不向调用方抛', () => {
    const dir = tempDir()
    const w = safeWatch(dir, { recursive: false }, () => undefined)
    const closeSpy = vi.spyOn(w!, 'close')
    expect(() => w!.emit('error', new Error('unexpected'))).not.toThrow()
    expect(closeSpy).toHaveBeenCalled()
  })
})

describe('guardWatchCallback', () => {
  it('回调内抛错被吞掉（定时器里调业务代码不该打死主进程）', () => {
    const spy = vi.fn(() => {
      throw new Error('migrateLegacyScopedData 仅在登录态可执行（uid=null）')
    })
    const guarded = guardWatchCallback('skills reload', spy)

    expect(() => guarded()).not.toThrow()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('正常回调照常执行并透传参数', () => {
    const seen: Array<[number, string]> = []
    const guarded = guardWatchCallback('ok', (a: number, b: string) => {
      seen.push([a, b])
    })
    guarded(1, 'x')
    expect(seen).toEqual([[1, 'x']])
  })
})
