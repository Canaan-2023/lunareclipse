/**
 * @category 核心
 * @summary L8 工作流事件 → RuntimeStore Task/Run 投影器（ADR-50）
 *
 * 为什么存在：L8 擅长固定顺序 DAG，保留它自己的模板、暂停/恢复与人工节点机制；但外层 Task Center
 * 需要一个统一视图看「哪个工作流目标在进行、哪些 LLM/tool 节点正在跑、失败原因是什么」。
 * 本类只订阅 `WorkflowManager.onEvent` 投影事实，不改 L8 状态机、不接管取消或重试决策。
 * 不删理由：B2 起 L8 作为 Task/Run 的一种来源视图存在，订阅失效会导致 L8 任务在 Task Center 不可见。
 */
import type { WorkflowEngineEvent } from '@shared/workflow/types'
import type { TaskStatus } from '@shared/runtime/run'
import { RuntimeStore } from './runtime-store'
import { isTerminalRunStatus } from '@shared/runtime/run'

function taskStatusOfL8(s: string): TaskStatus {
  switch (s) {
    case 'running':
    case 'pending':
      return 'active'
    case 'paused':
      return 'waiting'
    case 'completed':
      return 'done'
    case 'failed':
      return 'blocked'
    case 'cancelled':
      return 'cancelled'
    default:
      return 'active'
  }
}

export class L8RunProjector {
  private unsubscribe: (() => void) | null = null
  private seqByKey = new Map<string, number>()
  private openRunByNode = new Map<string, string>()

  constructor(private readonly runtime: RuntimeStore) {}

  private upsertL8Task(instanceId: string, status: TaskStatus, title?: string, meta?: Record<string, unknown>): void {
    const id = `wf_${instanceId}`
    const prev = this.runtime.getTask(id)
    this.runtime.upsertTask({
      id,
      ownerSessionId: prev?.ownerSessionId ?? `workflow:${instanceId}`,
      title: title ?? prev?.title ?? `L8 工作流 ${instanceId}`,
      goalRef: `workflow:${instanceId}`,
      status,
      meta: { ...(prev?.meta ?? {}), source: 'l8', instanceId, ...(meta ?? {}) }
    })
  }

  attach(manager: { onEvent: (fn: (e: WorkflowEngineEvent) => void) => () => void }): void {
    this.detach()
    this.unsubscribe = manager.onEvent((e) => {
      try {
        this.handle(e)
      } catch (err) {
        console.error('[l8-run-projector] 投影失败（不影响工作流本身）:', (err as Error).message)
      }
    })
  }

  detach(): void {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  handle(e: WorkflowEngineEvent): void {
    const taskId = `wf_${e.instanceId}`
    const sessionId = `workflow:${e.instanceId}`

    switch (e.type) {
      case 'wf:started': {
        this.upsertL8Task(e.instanceId, 'active', `L8 · ${e.templateName}`, {
          templateName: e.templateName,
          mode: e.mode
        })
        return
      }
      case 'wf:node_start': {
        const nodeKey = `${e.instanceId}:${e.nodeId}`
        const n = (this.seqByKey.get(nodeKey) ?? 0) + 1
        this.seqByKey.set(nodeKey, n)
        const runId = `l8run_${e.instanceId}_${e.nodeId}_${n}`
        const prevOpen = this.openRunByNode.get(nodeKey)
        if (prevOpen) {
          const prevRun = this.runtime.getRun(prevOpen)
          if (prevRun && !isTerminalRunStatus(prevRun.status)) {
            this.runtime.syncProjectedRun({
              id: prevOpen,
              idempotencyKey: `l8node:${prevOpen}`,
              sessionId,
              kind: 'workflow-node',
              inputRef: nodeKey,
              taskId,
              status: 'cancelled',
              endReason: 'superseded-by-new-node-run'
            })
          }
        }
        this.upsertL8Task(e.instanceId, 'active', undefined, { lastEvent: e.type })
        this.runtime.syncProjectedRun({
          id: runId,
          idempotencyKey: `l8node:${runId}`,
          sessionId,
          kind: 'workflow-node',
          inputRef: `node:${e.nodeId}`,
          taskId,
          status: 'running',
          startedAt: Date.now(),
          meta: { source: 'l8', nodeId: e.nodeId, nodeName: e.nodeName, nodeType: e.nodeType }
        })
        // syncProjectedRun 首次见到非终态会直接建 running 行，不会发 run.created 之外的 running 事件——已足够可观察
        this.openRunByNode.set(nodeKey, runId)
        return
      }
      case 'wf:node_done': {
        this.closeNode(e.instanceId, e.nodeId, 'succeeded', undefined, e.output)
        return
      }
      case 'wf:node_failed': {
        this.closeNode(e.instanceId, e.nodeId, 'failed', e.error, undefined)
        return
      }
      case 'wf:paused':
      case 'wf:resumed':
      case 'wf:completed':
      case 'wf:failed':
      case 'wf:cancelled': {
        const isTerminalWf = e.type === 'wf:completed' || e.type === 'wf:failed' || e.type === 'wf:cancelled'
        this.upsertL8Task(e.instanceId, taskStatusOfL8(e.type.replace('wf:', '')), undefined, {
          lastEvent: e.type,
          ...(e.type === 'wf:failed' ? { error: e.error } : {}),
          ...(e.type === 'wf:paused' ? { pauseReason: e.reason } : {})
        })
        if (isTerminalWf) {
          for (const [key, openId] of [...this.openRunByNode.entries()]) {
            if (!key.startsWith(`${e.instanceId}:`)) continue
            const r = this.runtime.getRun(openId)
            if (r && !isTerminalRunStatus(r.status)) {
              this.runtime.syncProjectedRun({
                id: openId,
                idempotencyKey: `l8node:${openId}`,
                sessionId,
                kind: 'workflow-node',
                inputRef: `node:${r.meta?.nodeId ?? ''}`,
                taskId,
                status: e.type === 'wf:completed' ? 'succeeded' : e.type === 'wf:cancelled' ? 'cancelled' : 'failed',
                endReason: `workflow-${e.type.slice(3)}`
              })
            }
            this.openRunByNode.delete(key)
          }
        }
        return
      }
      default:
        return
    }
  }

  private closeNode(instanceId: string, nodeId: string, status: 'succeeded' | 'failed', error?: string, output?: string): void {
    const nodeKey = `${instanceId}:${nodeId}`
    const runId = this.openRunByNode.get(nodeKey)
    if (!runId) return
    this.runtime.syncProjectedRun({
      id: runId,
      idempotencyKey: `l8node:${runId}`,
      sessionId: `workflow:${instanceId}`,
      kind: 'workflow-node',
      inputRef: `node:${nodeId}`,
      taskId: `wf_${instanceId}`,
      status,
      ...(error ? { endReason: error } : { endReason: 'completed' }),
      ...(output ? { resultRef: `l8:${instanceId}:${nodeId}:output` } : {}),
      meta: { ...(error ? { error } : {}), ...(output ? { resultChars: output.length } : {}) }
    })
    this.openRunByNode.delete(nodeKey)
  }
}
