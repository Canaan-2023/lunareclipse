/**
 * 为什么存在：监控体系各项节流/开关/预算参数需要集中可调并落盘，避免散落硬编码导致运行时无法调优。
 * 作用：导出默认监控配置并提供 load/save/merge 工具（memory/diary/sessionSummary 等工作流参数）。
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'fs'
import { join } from 'path'
import type { MonitorConfig } from '@shared/types'

export type { MonitorConfig }

/** 记忆工作流监控配置目录名（相对数据根，如 abyssac_data/.memory_workflow/config.json） */
export const MONITOR_CONFIG_DIR_NAME = '.memory_workflow'
/**
 * 历史遗留：旧 DMN 语义的监控配置目录名。
 * 为什么保留：仅用于启动期一次性迁移（旧目录存在时 rename 到 MONITOR_CONFIG_DIR_NAME），
 * 不得再作为读写目标——旧语义只允许留在历史数据兼容迁移处。
 */
export const LEGACY_MONITOR_CONFIG_DIR_NAME = '.dmn_monitor'

/**
 * 解析记忆工作流监控配置目录：新目录 .memory_workflow 为唯一读写目标；
 * 旧 .dmn_monitor 存在而新目录不存在时做一次性迁移（rename 保数据），迁移失败回退旧目录
 * 以保证 supervisor 读写与 internal-session/segments 读取同源不漂移。
 */
export function resolveMonitorConfigDir(root: string): string {
  const newDir = join(root, MONITOR_CONFIG_DIR_NAME)
  const legacyDir = join(root, LEGACY_MONITOR_CONFIG_DIR_NAME)
  if (!existsSync(newDir) && existsSync(legacyDir)) {
    try {
      renameSync(legacyDir, newDir)
      console.info(`[monitor-config] 迁移旧配置目录 ${LEGACY_MONITOR_CONFIG_DIR_NAME} → ${MONITOR_CONFIG_DIR_NAME}`)
    } catch (err) {
      // 迁移失败（目录被占用/只读）时继续用旧目录，避免用户设置丢失；下次启动再试
      console.warn(`[monitor-config] 迁移旧配置目录失败，继续使用旧目录：${(err as Error)?.message ?? err}`)
      return legacyDir
    }
  }
  return newDir
}

export const DEFAULT_MONITOR_CONFIG: MonitorConfig = {
  abyssac_root: 'abyssac_data',
  // 记忆处理工作流调度（替代旧 DMN + heartbeat，由 raw_memory 驱动 L8 工作流引擎）
  memoryWorkflow: {
    enabled: true,
    check_interval_seconds: 10,
    // 修复：v1 时代遗留默认值 3 → v2 架构（主调度器 → 子 AGENT → review）
    // 每批只处理 1 个封口 RAW（调度器只取 batch[0]），batch_size>1 时第 2/3 个 RAW 被永久跳过
    batch_size: 1
  },
  // 日记工作流调度（后端自主日记调度，替代 AI 侧 cron diary-daily-write）
  diaryWorkflow: {
    enabled: true,
    check_interval_seconds: 30
  },
// 双层会话摘要配置（替代旧 contextTree 段）。
  // 换档/注入预算统一取 config.contextBudgetTokens（单位 Token，默认 256000，
  // 完整生效值见 internal-session 的 resolveEffectiveContextBudget）；这里的
  // contextBudgetTokens 只是类型默认占位，运行时由配置解析覆盖；旧落盘 JSON 的
  // summaryBudgetChars（字符）仅历史兼容、直接忽略。
  // summaryMaxChars 也是历史兼容字段（旧摘要单条字符上限），不参与 Token 预算与摘要输出限制。
  sessionSummary: {
    enabled: true,
    summaryMaxChars: 200,
    contextBudgetTokens: 0,
    userShardMaxBytes: 500000
  },
  mutex: {
    acquire_timeout_seconds: 30
  },
  watchdog: {
    timeout_minutes: 2,
    tool_timeout_seconds: 30,
    continue_check_seconds: 10,
    max_retry: 2
  },
  freeze: {
    timeout_minutes: 5
  },
  task_log_max_entries: 200,
  shutdown: {
    grace_period_seconds: 30
  }
}

function deepClone<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj))
}

export function loadMonitorConfig(configDir: string): MonitorConfig {
  const configPath = join(configDir, 'config.json')
  if (!existsSync(configPath)) {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      configPath,
      JSON.stringify(DEFAULT_MONITOR_CONFIG, null, 2),
      'utf-8'
    )
    return deepClone(DEFAULT_MONITOR_CONFIG)
  }
  try {
    const raw = readFileSync(configPath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<MonitorConfig>
    return mergeConfig(DEFAULT_MONITOR_CONFIG, parsed)
  } catch {
    return deepClone(DEFAULT_MONITOR_CONFIG)
  }
}

export function saveMonitorConfig(configDir: string, config: MonitorConfig): void {
  mkdirSync(configDir, { recursive: true })
  const configPath = join(configDir, 'config.json')
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')
}

export function mergeConfig(base: MonitorConfig, override: Partial<MonitorConfig>): MonitorConfig {
  // 旧落盘字段 summaryBudgetChars（已废弃，单位字符）不得直接当 Token 使用，也不映射到
  // contextBudgetTokens（避免字符与 Token 混算）；本函数只认新字段 contextBudgetTokens，
  // 缺省时保留 base 值。运行时上限最终以 config.contextBudgetTokens 解析为准。
  const mergedContextBudgetTokens =
    override.sessionSummary?.contextBudgetTokens ?? base.sessionSummary.contextBudgetTokens
  return {
    abyssac_root: override.abyssac_root ?? base.abyssac_root,
    memoryWorkflow: {
      enabled: override.memoryWorkflow?.enabled ?? base.memoryWorkflow.enabled,
      check_interval_seconds:
        override.memoryWorkflow?.check_interval_seconds ??
        base.memoryWorkflow.check_interval_seconds,
      batch_size: override.memoryWorkflow?.batch_size ?? base.memoryWorkflow.batch_size
    },
    diaryWorkflow: {
      enabled: override.diaryWorkflow?.enabled ?? base.diaryWorkflow.enabled,
      check_interval_seconds:
        override.diaryWorkflow?.check_interval_seconds ??
        base.diaryWorkflow.check_interval_seconds
    },
    sessionSummary: {
      enabled: override.sessionSummary?.enabled ?? base.sessionSummary.enabled,
      summaryMaxChars:
        override.sessionSummary?.summaryMaxChars ?? base.sessionSummary.summaryMaxChars,
      contextBudgetTokens: mergedContextBudgetTokens,
      userShardMaxBytes:
        override.sessionSummary?.userShardMaxBytes ?? base.sessionSummary.userShardMaxBytes
    },
    mutex: {
      acquire_timeout_seconds:
        override.mutex?.acquire_timeout_seconds ?? base.mutex.acquire_timeout_seconds
    },
    watchdog: {
      timeout_minutes:
        override.watchdog?.timeout_minutes ?? base.watchdog.timeout_minutes,
      tool_timeout_seconds:
        override.watchdog?.tool_timeout_seconds ?? base.watchdog.tool_timeout_seconds,
      continue_check_seconds:
        override.watchdog?.continue_check_seconds ??
        base.watchdog.continue_check_seconds,
      max_retry: override.watchdog?.max_retry ?? base.watchdog.max_retry
    },
    freeze: {
      timeout_minutes:
        override.freeze?.timeout_minutes ?? base.freeze.timeout_minutes
    },
    task_log_max_entries:
      override.task_log_max_entries ?? base.task_log_max_entries,
    shutdown: {
      grace_period_seconds:
        override.shutdown?.grace_period_seconds ?? base.shutdown.grace_period_seconds
    }
  }
}
