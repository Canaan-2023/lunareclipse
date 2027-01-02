/**
 * @category 核心
 * @summary Task Center IPC 域（ADR-50）：运行时任务/Run 查询、事件增量读取、Run 取消与提交事件推送
 *
 * 为什么存在：右侧抽屉 Task Center 挂载时读一次全量快照，此后通过 `runtime:event` 推送更新，
 * 不使用任何 setInterval 轮询；点击「停止」经 `RunManager.cancelRun` 走真实执行链（原生 Run abort / 外部真源停止）。
 * 不删理由：渲染进程没有 Node 能力，读写运行时状态必须经 IPC 桥。
 */
import { BrowserWindow, type ipcMain } from 'electron'
import { join } from 'path'
import type { BaseDataPaths } from '../../models/paths'
import type { RunKind, RunStatus } from '@shared/runtime/run'
import { getRuntimeHub, type RuntimeHub } from '../../runtime/runtime-hub'
import type { RuntimeStore } from '../../runtime/runtime-store'

const pushAttached = new WeakMap<RuntimeStore, () => void>()

function ensurePush(hub: RuntimeHub): void {
  if (pushAttached.has(hub.store)) return
  const off = hub.store.onCommit((events) => {
    if (!events.length) return
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('runtime:event', { events })
    }
  })
  pushAttached.set(hub.store, off)
}

export function registerRuntimeHandlers(
  ipc: typeof ipcMain,
  getDataPaths: () => BaseDataPaths | null,
  resolveHub?: (root: string) => RuntimeHub
): void {
  const hubOrNull = (): RuntimeHub | null => {
    const p = getDataPaths()
    if (!p?.root) return null
    const hub = resolveHub ? resolveHub(p.root) : getRuntimeHub(join(p.root, 'room'))
    ensurePush(hub)
    return hub
  }

  ipc.handle('runtime:list', (_e, opts?: { limit?: number }) => {
    const hub = hubOrNull()
    if (!hub) return { ok: false, error: 'data-paths-unavailable', tasks: [], runs: [] }
    const limit = Math.min(1000, Math.max(1, opts?.limit ?? 300))
    return { ok: true, tasks: hub.store.listTasks({ limit }), runs: hub.store.listRuns({ limit: limit * 3 }) }
  })

  ipc.handle('runtime:eventsAfter', (_e, afterSeq: number, limit?: number) => {
    const hub = hubOrNull()
    if (!hub) return { ok: false, events: [] }
    return { ok: true, events: hub.store.eventsAfter(Math.max(0, Number(afterSeq) || 0), Math.min(1000, limit ?? 200)) }
  })

  ipc.handle('runtime:cancelRun', (_e, payload: { runId: string; reason?: string }) => {
    const hub = hubOrNull()
    if (!hub) return { ok: false, requested: false, error: 'data-paths-unavailable' }
    if (!payload?.runId || typeof payload.runId !== 'string') return { ok: false, requested: false, error: 'invalid-run-id' }
    const out = hub.runManager.cancelRun(payload.runId, payload.reason || 'user-stopped')
    return { ok: out.requested, requested: out.requested, run: out.run }
  })

  ipc.handle('runtime:listRuns', (_e, opts?: { taskId?: string; sessionId?: string; status?: RunStatus; kind?: RunKind; limit?: number }) => {
    const hub = hubOrNull()
    if (!hub) return { ok: false, runs: [] }
    return {
      ok: true,
      runs: hub.store.listRuns({
        ...(opts?.taskId ? { taskId: opts.taskId } : {}),
        ...(opts?.kind ? { kind: opts.kind } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.status ? { status: opts.status } : {}),
        limit: opts?.limit ?? 300
      })
    }
  })
}
