import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ErrorLog, DEFAULT_ERROR_LOG_CONFIG } from '../electron/main/monitor/error-log'
import type { ErrorLogTask } from '../electron/main/monitor/error-log'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

describe('ErrorLog', () => {
  let tmpDir: string
  let logPath: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'errorlog-test-'))
    logPath = join(tmpDir, '错误日志.jsonl')
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const makeTask = (): ErrorLogTask => ({ type: 'custom', path: '/test', detail: 'unit-test' })

  it('add 创建条目并持久化到 JSONL 文件', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    const entry = log.add('test error', makeTask())
    expect(entry.id).toBeTruthy()
    expect(entry.error).toBe('test error')
    expect(entry.retry_count).toBe(0)
    expect(entry.permanent_failure).toBe(false)
    expect(existsSync(logPath)).toBe(true)
    const raw = readFileSync(logPath, 'utf-8').trim()
    expect(JSON.parse(raw).error).toBe('test error')
  })

  it('list 返回所有条目', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    log.add('err1', makeTask())
    log.add('err2', makeTask())
    expect(log.list()).toHaveLength(2)
  })

  it('remove 删除指定条目并重写文件', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    const e1 = log.add('err1', makeTask())
    log.add('err2', makeTask())
    log.remove(e1.id)
    expect(log.list()).toHaveLength(1)
    expect(log.list()[0].error).toBe('err2')
  })

  it('retryPending 成功时删除条目', async () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    log.setRetryHandler(async () => true)
    log.add('retryable', makeTask())
    await log.retryPending()
    expect(log.list()).toHaveLength(0)
  })

  it('retryPending 失败时递增 retry_count', async () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    log.setRetryHandler(async () => false)
    log.add('will-fail', makeTask())
    await log.retryPending()
    const entries = log.list()
    expect(entries).toHaveLength(1)
    expect(entries[0].retry_count).toBe(1)
    expect(entries[0].permanent_failure).toBe(false)
    expect(entries[0].last_retry_at).not.toBeNull()
  })

  it('retry_count 达到 max_retry 时标记 permanent_failure', async () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 2 })
    log.setRetryHandler(async () => false)
    log.add('permanent', makeTask())
    await log.retryPending() // retry_count → 1
    await log.retryPending() // retry_count → 2 → permanent
    const entries = log.list()
    expect(entries[0].retry_count).toBe(2)
    expect(entries[0].permanent_failure).toBe(true)
  })

  it('permanent_failure 条目不再重试', async () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 1 })
    const handler = vi.fn(async () => false)
    log.setRetryHandler(handler)
    log.add('once', makeTask())
    await log.retryPending() // → permanent
    handler.mockClear()
    await log.retryPending() // 应跳过 permanent 条目
    expect(handler).not.toHaveBeenCalled()
  })

  it('从已有文件加载条目', () => {
    // 第一次实例写入
    const log1 = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    log1.add('persisted', makeTask())
    // 新实例读取
    const log2 = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    const entries = log2.list()
    expect(entries).toHaveLength(1)
    expect(entries[0].error).toBe('persisted')
  })

  it('文件不存在时 list 返回空数组', () => {
    const log = new ErrorLog(join(tmpDir, 'nonexistent.jsonl'), DEFAULT_ERROR_LOG_CONFIG)
    expect(log.list()).toHaveLength(0)
  })

  it('stop 清理重试定时器不报错', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 100, max_retry: 3 })
    log.start()
    log.stop()
    // 不抛异常即通过
  })

  it('条目超过上限时丢最旧，并把文件一起收缩（不留无界增长）', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3, max_entries: 3 })
    for (const name of ['e1', 'e2', 'e3', 'e4', 'e5']) log.add(name, makeTask())
    expect(log.list().map((e) => e.error)).toEqual(['e3', 'e4', 'e5'])
    const lines = readFileSync(logPath, 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(3)
    expect(JSON.parse(lines[2]).error).toBe('e5')
  })

  it('加载时清掉超过保留天数的条目', () => {
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const fresh = new Date().toISOString()
    writeFileSync(
      logPath,
      [
        JSON.stringify({ id: 'old', timestamp: old, error: 'old', task: { type: 'custom', path: '/x', detail: 'd' }, retry_count: 0, permanent_failure: false, last_retry_at: null }),
        JSON.stringify({ id: 'new', timestamp: fresh, error: 'new', task: { type: 'custom', path: '/x', detail: 'd' }, retry_count: 0, permanent_failure: false, last_retry_at: null })
      ].join('\n') + '\n',
      'utf-8'
    )
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3, max_age_days: 7 })
    expect(log.list().map((e) => e.error)).toEqual(['new'])
    // 收敛后文件同步重写，陈旧条目不再留在磁盘
    expect(readFileSync(logPath, 'utf-8')).not.toContain('"old"')
  })

  it('时间戳不可解析的条目不因保留策略被丢弃', () => {
    writeFileSync(
      logPath,
      JSON.stringify({ id: 'x', timestamp: 'not-a-date', error: 'weird', task: { type: 'custom', path: '/x', detail: 'd' }, retry_count: 0, permanent_failure: false, last_retry_at: null }) + '\n',
      'utf-8'
    )
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3, max_age_days: 1 })
    expect(log.list().map((e) => e.error)).toEqual(['weird'])
  })

  it('clear 清空全部条目并清空文件', () => {
    const log = new ErrorLog(logPath, { retry_interval_ms: 60000, max_retry: 3 })
    log.add('e1', makeTask())
    log.add('e2', makeTask())
    log.clear()
    expect(log.list()).toHaveLength(0)
    expect(readFileSync(logPath, 'utf-8')).toBe('')
  })
})
