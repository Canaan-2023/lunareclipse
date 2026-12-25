/**
 * @category 核心
 * @summary 运行时 / Task Center preload 域（ADR-50）
 * 挂载时 invoke 一次全量快照，此后靠 `onRuntimeEvent` 推送更新；禁止在渲染端 setInterval 轮询。
 */
import { ipcRenderer } from 'electron'
import type { RunKind, RunRecord, RunStatus, RuntimeEvent, TaskRecord } from '@shared/runtime/run'

export const api = {
  runtimeList: (opts?: { limit?: number }) =>
    ipcRenderer.invoke('runtime:list', opts) as Promise<{
      ok: boolean
      error?: string
      tasks: TaskRecord[]
      runs: RunRecord[]
    }>,
  runtimeListRuns: (opts?: { taskId?: string; sessionId?: string; status?: RunStatus; kind?: RunKind; limit?: number }) =>
    ipcRenderer.invoke('runtime:listRuns', opts) as Promise<{ ok: boolean; runs: RunRecord[] }>,
  runtimeEventsAfter: (afterSeq: number, limit?: number) =>
    ipcRenderer.invoke('runtime:eventsAfter', afterSeq, limit) as Promise<{ ok: boolean; events: RuntimeEvent[] }>,
  runtimeCancelRun: (runId: string, reason?: string) =>
    ipcRenderer.invoke('runtime:cancelRun', { runId, reason }) as Promise<{
      ok: boolean
      requested: boolean
      run?: RunRecord | null
      error?: string
    }>,
  onRuntimeEvent: (callback: (payload: { events: RuntimeEvent[] }) => void) => {
    const handler = (_e: unknown, payload: unknown) => callback(payload as { events: RuntimeEvent[] })
    ipcRenderer.on('runtime:event', handler)
    return () => void ipcRenderer.removeListener('runtime:event', handler)
  }
}
