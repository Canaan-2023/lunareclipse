/**
 * 为什么存在：后台同步失败若只记内存，重启即丢失且无从重试；落盘后可按策略补做并标记永久失败，不重复打扰用户。
 * 作用：持久化同步/崩溃/自定义任务的错误条目（含重试计数与永久失败标记），提供回读、清理与定时重试。
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'fs'
import { dirname } from 'path'
import { randomUUID } from 'crypto'
import { nowIso } from '../models/memory'
import type { TimerRegistry, TimerHandle } from './timer-registry'

export interface ErrorLogEntry {
  id: string
  timestamp: string
  error: string
  task: ErrorLogTask
  retry_count: number
  permanent_failure: boolean
  last_retry_at: string | null
}

export type ErrorLogTask =
  | { type: 'nng_sync'; path: string }
  | { type: 'cache_sync'; path: string }
  | { type: 'memory_sync'; path: string }
  | { type: 'index_sync'; path: string }
  | { type: 'orphan_check'; path: string; file_type: 'nng' | 'cache' | 'memory' | 'index' }
  | { type: 'startup_check'; path: string }
  | { type: 'task_crash'; taskId: string }
  | { type: 'dmn_crash'; taskId: string } // 历史队列兼容：旧 DMN 崩溃重试任务（DMN 概念已退役，仅消费磁盘残留）
  | { type: 'custom'; path: string; detail: string }

export interface ErrorLogConfig {
  retry_interval_ms: number
  max_retry: number
  /**
   * 条目上限（超出从最旧丢弃）。
   * 为什么存在：条目只在重试成功时删除，permanent_failure 条目永不自动消失，
   * 无上限时「错误日志.jsonl」会随运行时长无限增长，且每轮重试都整表重写、每 5s 一并推给监控面板。
   * 未配置时取 DEFAULT_ERROR_LOG_MAX_ENTRIES。
   */
  max_entries?: number
  /**
   * 保留天数（早于该天数的条目在加载与新增时清掉）。
   * 为什么需要：上限只保证条数，长期低频错误仍会占满 200 条且永远陈旧。
   */
  max_age_days?: number
}

export const DEFAULT_ERROR_LOG_CONFIG: ErrorLogConfig = {
  retry_interval_ms: 5 * 60 * 1000,
  max_retry: 10,
  max_entries: 200,
  max_age_days: 7
}

/** 条目上限默认值（条数） */
export const DEFAULT_ERROR_LOG_MAX_ENTRIES = 200
/** 保留天数默认值 */
export const DEFAULT_ERROR_LOG_MAX_AGE_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000

export class ErrorLog {
  private logPath: string
  private config: ErrorLogConfig
  private entries: ErrorLogEntry[] = []
  private loaded = false
  private retryHandle: TimerHandle | null = null
  private retryHandler: ((entry: ErrorLogEntry) => Promise<boolean>) | null = null
  private timerRegistry?: TimerRegistry
  private readonly maxEntries: number
  private readonly maxAgeDays: number

  constructor(logPath: string, config: ErrorLogConfig = DEFAULT_ERROR_LOG_CONFIG, timerRegistry?: TimerRegistry) {
    this.logPath = logPath
    this.config = config
    this.timerRegistry = timerRegistry
    this.maxEntries = config.max_entries ?? DEFAULT_ERROR_LOG_MAX_ENTRIES
    this.maxAgeDays = config.max_age_days ?? DEFAULT_ERROR_LOG_MAX_AGE_DAYS
  }

  setRetryHandler(handler: (entry: ErrorLogEntry) => Promise<boolean>): void {
    this.retryHandler = handler
  }

  start(): void {
    this.load()
    if (this.retryHandle) {
      this.timerRegistry?.clearInterval(this.retryHandle)
    }
    const cb = () => {
      void this.retryPending()
    }
    this.retryHandle = this.timerRegistry
      ? this.timerRegistry.setInterval(cb, this.config.retry_interval_ms, 'error-log.retry')
      : setInterval(cb, this.config.retry_interval_ms) as unknown as TimerHandle
  }

  stop(): void {
    if (this.retryHandle) {
      if (this.timerRegistry) {
        this.timerRegistry.clearInterval(this.retryHandle)
      } else {
        clearInterval(this.retryHandle as unknown as ReturnType<typeof setInterval>)
      }
      this.retryHandle = null
    }
  }

  add(error: string, task: ErrorLogTask): ErrorLogEntry {
    this.ensureLoaded()
    const entry: ErrorLogEntry = {
      id: randomUUID(),
      timestamp: nowIso(),
      error,
      task,
      retry_count: 0,
      permanent_failure: false,
      last_retry_at: null
    }
    this.entries.push(entry)
    // 上限/超龄清理：只在真的丢了条目时整表重写，否则保持追加（避免每条都重写整个文件）
    if (this.applyRetention()) {
      this.rewriteFile()
    } else {
      this.appendToFile(entry)
    }
    return entry
  }

  remove(id: string): void {
    this.ensureLoaded()
    this.entries = this.entries.filter((e) => e.id !== id)
    this.rewriteFile()
  }

  /** 清空全部条目（监控面板「清空错误记录」；同时结束这些条目的重试） */
  clear(): void {
    this.ensureLoaded()
    this.entries = []
    this.rewriteFile()
  }

  list(): ErrorLogEntry[] {
    this.ensureLoaded()
    return [...this.entries]
  }

  async retryPending(): Promise<void> {
    this.ensureLoaded()
    if (!this.retryHandler) return
    const pending = this.entries.filter((e) => !e.permanent_failure)
    try {
      for (const entry of pending) {
        const ok = await this.retryHandler(entry)
        entry.last_retry_at = nowIso()
        if (ok) {
          this.entries = this.entries.filter((e) => e.id !== entry.id)
        } else {
          entry.retry_count += 1
          if (entry.retry_count >= this.config.max_retry) {
            entry.permanent_failure = true
          }
        }
      }
    } finally {
      this.rewriteFile()
    }
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.load()
    }
  }

  private load(): void {
    this.loaded = true
    if (!existsSync(this.logPath)) {
      this.entries = []
      return
    }
    try {
      const raw = readFileSync(this.logPath, 'utf-8')
      const lines = raw.split('\n').filter((l) => l.trim().length > 0)
      this.entries = []
      for (const line of lines) {
        try {
          this.entries.push(JSON.parse(line) as ErrorLogEntry)
        } catch {
          // 跳过损坏行，保留可解析的记录
        }
      }
      // 启动即按保留策略收敛（历史文件可能已无界增长），有丢条目才回写
      if (this.applyRetention()) {
        this.rewriteFile()
      }
    } catch {
      this.entries = []
    }
  }

  /**
   * 按保留策略收敛条目，返回是否丢弃了条目。
   * 顺序：先按超龄（timestamp 早于 max_age_days 前）过滤，再按条数上限保留最新。
   * 时间不可解析的条目按「保留」处理——宁可留着也不静默丢一条排障线索。
   */
  private applyRetention(): boolean {
    const before = this.entries.length
    if (this.maxAgeDays > 0) {
      const cutoff = Date.now() - this.maxAgeDays * DAY_MS
      this.entries = this.entries.filter((e) => {
        const ts = Date.parse(e.timestamp)
        return Number.isNaN(ts) || ts >= cutoff
      })
    }
    if (this.maxEntries > 0 && this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries)
    }
    return this.entries.length !== before
  }

  private appendToFile(entry: ErrorLogEntry): void {
    try {
      mkdirSync(dirname(this.logPath), { recursive: true })
      appendFileSync(this.logPath, JSON.stringify(entry) + '\n', 'utf-8')
    } catch {
      // skip
    }
  }

  private rewriteFile(): void {
    try {
      mkdirSync(dirname(this.logPath), { recursive: true })
      const text = this.entries.map((e) => JSON.stringify(e)).join('\n')
      const out = this.entries.length > 0 ? text + '\n' : ''
      writeFileSync(this.logPath, out, 'utf-8')
    } catch {
      // skip
    }
  }
}
