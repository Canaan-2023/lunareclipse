/**
 * 记忆处理工作流 IPC：记忆分析与持续自主思考引擎的开关/状态
 * 查询等通道，把 Supervisor 的 MemoryWorkflowScheduler 能力暴露给
 * 前端设置与监控面板。
 * 为什么存在：渲染进程不能直接访问主进程的 Supervisor/配置，需经白名单 IPC 通道
 * 读写开关、状态与「会话继承预算生效值」（ 配置小卡片读显用）。
 */
import type { ipcMain as ipcMainType } from 'electron'
import type { Supervisor } from '../../monitor/supervisor'
import type { MonitorConfig } from '../../monitor/monitor-config'
import type { BaseDataPaths } from '../../models/paths'
import type { ConfigStore } from '../../api/config-store'
import type { SessionSummaryEffectiveInfo } from '@shared/types'
import { resolveEffectiveContextBudget } from '../../api/server-utils'


import { safeHandle } from './safe-handle'

/** {ok:false,error} 默认 fallback（记忆工作流写操作 handler 失败时返回） */
const ERR = (msg = '操作失败，请查看日志') => ({ ok: false as const, error: msg })

export function registerMemoryWorkflowHandlers(
  ipc: typeof ipcMainType,
  getSupervisor: () => Supervisor | null,
  _getDataPaths: () => BaseDataPaths | null,
  configStore: ConfigStore
): void {
  // 记忆处理工作流开关（MemoryWorkflowScheduler）
  safeHandle(
    ipc, 'memoryWorkflow:toggle',
    (_event, enabled: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须为布尔值' }
      supervisor.updateMemoryWorkflowEnabled(enabled)
      return { ok: true }
    },
    ERR()
  )

  safeHandle<{ enabled: boolean; running: boolean } | null>(
    ipc, 'memoryWorkflow:status',
    () => {
      const supervisor = getSupervisor()
      if (!supervisor) return null
      return {
        enabled: supervisor.isMemoryWorkflowEnabled(),
        running: supervisor.isMemoryWorkflowRunning()
      }
    },
    null
  )

  safeHandle(
    ipc, 'memoryWorkflow:answer',
    (_event, taskId: unknown, answer: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      if (typeof taskId !== 'string') return { ok: false, error: 'taskId 必须为字符串' }
      supervisor.answerWorkflowQuestion(taskId, typeof answer === 'string' ? answer : null)
      return { ok: true }
    },
    ERR()
  )

  safeHandle(
    ipc, 'memoryWorkflow:heartbeat:toggle',
    (_event, enabled: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须为布尔值' }
      // 心跳开关已合并到记忆处理工作流，开关转调 memoryWorkflow API（前端 UI 兼容）
      supervisor.updateMemoryWorkflowEnabled(enabled)
      return { ok: true }
    },
    ERR()
  )

  safeHandle(
    ipc, 'memoryWorkflow:frontend:idle',
    (_event, idle: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      if (typeof idle !== 'boolean') return { ok: false, error: 'idle 必须为布尔值' }
      supervisor.setFrontendIdle(idle)
      return { ok: true }
    },
    ERR()
  )

  // 前端切换/创建会话时通知 Supervisor 当前会话 ID
  // 供中断恢复机制定位当前会话：中断恢复按会话隔离，仅当前会话自动续接
  safeHandle(
    ipc, 'memoryWorkflow:setActiveSession',
    (_event, sessionId: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      supervisor.setActiveSessionId(typeof sessionId === 'string' ? sessionId : null)
      return { ok: true }
    },
    ERR()
  )

  safeHandle<MonitorConfig | null>(
    ipc, 'memoryWorkflow:config:get',
    () => {
      const supervisor = getSupervisor()
      if (!supervisor) return null
      return supervisor.getConfig()
    },
    null
  )

  safeHandle(
    ipc, 'memoryWorkflow:config:update',
    (_event, partial: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      if (!partial || typeof partial !== 'object' || Array.isArray(partial)) return { ok: false, error: 'partial 必须为对象' }
      supervisor.updateConfig(partial as Partial<MonitorConfig>)
      return { ok: true }
    },
    ERR()
  )

  // 会话上下文上限「生效值」回显（内部会话视图配置小卡片读显用）。
  // 单位统一为 Token：configured = config.contextBudgetTokens（非法值回落默认 256000），
  // effective = 受模型窗口与 system/工具/输出预留约束后的生效值，auto 恒 false。
  safeHandle<SessionSummaryEffectiveInfo | null>(
    ipc, 'memoryWorkflow:sessionSummary:effective',
    () => {
      const cfg = configStore.get()
      const budget = resolveEffectiveContextBudget(cfg.contextBudgetTokens, cfg.llm?.model, {
        outputReserveTokens: cfg.llm?.maxTokens ?? undefined
      })
      return {
        configured: budget.configured,
        effective: budget.effective,
        auto: false,
        modelWindow: budget.modelWindow,
        reservedTokens: budget.reservedTokens,
        clampedByModel: budget.clampedByModel
      }
    },
    null
  )

  // ===== 日记工作流 IPC =====
  safeHandle(
    ipc, 'memoryWorkflow:diary:toggle',
    (_event, enabled: unknown) => {
      const supervisor = getSupervisor()
      if (!supervisor) return { ok: false, error: 'supervisor not ready' }
      supervisor.updateDiaryWorkflowEnabled(enabled as boolean)
      return { ok: true }
    },
    ERR()
  )

  safeHandle<{ enabled: boolean; running: boolean } | null>(
    ipc, 'memoryWorkflow:diary:status',
    () => {
      const supervisor = getSupervisor()
      if (!supervisor) return null
      return {
        enabled: supervisor.isDiaryWorkflowEnabled(),
        running: supervisor.isDiaryWorkflowRunning()
      }
    },
    null
  )
}