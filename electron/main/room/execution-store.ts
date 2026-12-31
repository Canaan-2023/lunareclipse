/**
 * ROOM 执行窗口与 assignment 持久化注册表（ADR-47）。
 *
 * 硬保证：
 * 1. 原子写（tmp + rename）：崩溃不会留下半截 JSON；
 * 2. 终态不可变：迟到完成只补日志，不改终态、不产生第二次通知；
 * 3. 启动崩溃恢复：上次遗留的 queued/running/cancelling 一律改为 interrupted/process-restarted，
 *    且 notification='pending'（重启后规划 AI 重启时补收，不自动重跑指令）。
 */
import { mkdirSync, readFileSync, renameSync, existsSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import type {
  AssignmentEndReason,
  AssignmentStatus,
  ExecutionAssignment,
  ExecutionWindow
} from '@shared/room/execution'

/** 持久化成功后的变更通知（供 ADR-48 运行时投影双写订阅；不影响主存储）。 */
export type ExecutionRegistryChange =
  | { kind: 'upserted'; assignments: ExecutionAssignment[] }
  | { kind: 'delivered'; ids: string[] }

export interface ExecutionRegistryFile {
  schemaVersion: 1
  windows: ExecutionWindow[]
  assignments: ExecutionAssignment[]
}

const TERMINAL: ReadonlySet<AssignmentStatus> = new Set([
  'completed',
  'failed',
  'timeout',
  'interrupted',
  'cancelled'
])

const ALLOWED_NEXT: Record<AssignmentStatus, ReadonlySet<AssignmentStatus>> = {
  queued: new Set(['running', 'cancelled']),
  running: new Set(['completed', 'failed', 'timeout', 'interrupted', 'cancelled', 'cancelling']),
  cancelling: new Set(['completed', 'failed', 'timeout', 'interrupted', 'cancelled']),
  completed: new Set(),
  failed: new Set(),
  timeout: new Set(),
  interrupted: new Set(),
  cancelled: new Set()
}

export function isTerminalStatus(s: AssignmentStatus): boolean {
  return TERMINAL.has(s)
}

export interface TerminalPatch {
  endReason: AssignmentEndReason
  error?: string
  resultPreview?: string
  resultChars?: number
  resultTruncated?: boolean
  userMessageIndex?: number
  assistantMessageIndex?: number
  cleanupPending?: boolean
}

export class ExecutionRegistryStore {
  private file: ExecutionRegistryFile = { schemaVersion: 1, windows: [], assignments: [] }
  private seq = 0
  private readonly now: () => number
  private readonly listeners = new Set<(change: ExecutionRegistryChange) => void>()

  constructor(private readonly filePath: string, now: () => number = () => Date.now()) {
    this.now = now
    this.loadFromDisk()
    // 启动恢复：把上次未收尾项标为中断并留待通知
    const t = this.now()
    let changed = false
    for (const a of this.file.assignments) {
      if (!TERMINAL.has(a.status)) {
        a.status = 'interrupted'
        a.endReason = 'process-restarted'
        a.endedAt = t
        a.error = a.error ?? '上次进程结束时该指令仍在执行或排队，未自动重跑'
        a.notification = 'pending'
        changed = true
      }
    }
    if (changed || !existsSync(filePath)) this.persist()
  }

  private loadFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) return
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8')) as Partial<ExecutionRegistryFile>
      if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.windows) && Array.isArray(parsed.assignments)) {
        this.file = { schemaVersion: 1, windows: parsed.windows, assignments: parsed.assignments }
      }
    } catch (err) {
      console.error('[room-execution] 注册表读取失败，从空表起步（原文件保留）:', (err as Error).message)
    }
  }

  addListener(listener: (change: ExecutionRegistryChange) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  listAll(): ExecutionAssignment[] {
    return this.file.assignments.map((a) => ({ ...a }))
  }

  private emitChange(change: ExecutionRegistryChange): void {
    for (const fn of this.listeners) {
      // 单个投影订阅方失败不能阻断后续订阅方或改变已落盘结果；由订阅方自行上报错误
      fn(change)
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(this.file, null, 2), 'utf-8')
      renameSync(tmp, this.filePath)
    } catch (err) {
      console.error('[room-execution] 注册表写盘失败:', (err as Error).message)
    }
  }

  registerWindow(w: ExecutionWindow): void {
    if (!this.file.windows.some((x) => x.sessionId === w.sessionId)) {
      this.file.windows.push({ ...w })
      this.persist()
    }
  }

  getWindow(sessionId: string): ExecutionWindow | undefined {
    const w = this.file.windows.find((x) => x.sessionId === sessionId)
    return w ? { ...w } : undefined
  }

  listWindows(plannerSessionId?: string): ExecutionWindow[] {
    return this.file.windows
      .filter((w) => plannerSessionId === undefined || w.plannerSessionId === plannerSessionId)
      .map((w) => ({ ...w }))
  }

  removeWindow(sessionId: string): void {
    const before = this.file.windows.length
    this.file.windows = this.file.windows.filter((w) => w.sessionId !== sessionId)
    if (this.file.windows.length !== before) this.persist()
  }

  enqueue(input: {
    windowSessionId: string
    plannerSessionId: string
    aiId: number
    instruction: string
    timeoutMs: number
  }): ExecutionAssignment {
    const t = this.now()
    this.seq += 1
    const id = `ra_${t}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`
    const a: ExecutionAssignment = {
      id,
      windowSessionId: input.windowSessionId,
      plannerSessionId: input.plannerSessionId,
      aiId: input.aiId,
      instruction: input.instruction,
      status: 'queued',
      timeoutMs: input.timeoutMs,
      queuedAt: t,
      notification: 'not-applicable'
    }
    this.file.assignments.push(a)
    this.persist()
    this.emitChange({ kind: 'upserted', assignments: [{ ...a }] })
    return { ...a }
  }

  get(id: string): ExecutionAssignment | undefined {
    const a = this.file.assignments.find((x) => x.id === id)
    return a ? { ...a } : undefined
  }

  /** 状态迁移（合法才落盘）。返回是否真正发生迁移；已终态一律返回 false（幂等）。 */
  transition(id: string, next: AssignmentStatus, patch?: Partial<ExecutionAssignment>): boolean {
    const a = this.file.assignments.find((x) => x.id === id)
    if (!a) return false
    if (TERMINAL.has(a.status)) return false
    if (!ALLOWED_NEXT[a.status].has(next)) {
      console.warn(`[room-execution] 非法状态迁移 ${a.status} → ${next}（${id}）`)
      return false
    }
    a.status = next
    if (next === 'running' && a.startedAt === undefined) a.startedAt = this.now()
    if (TERMINAL.has(next)) {
      a.endedAt = this.now()
      a.notification = 'pending'
      if (patch?.endReason) a.endReason = patch.endReason
      if (patch?.error !== undefined) a.error = patch.error
      if (patch?.resultPreview !== undefined) a.resultPreview = patch.resultPreview
      if (patch?.resultChars !== undefined) a.resultChars = patch.resultChars
      if (patch?.resultTruncated !== undefined) a.resultTruncated = patch.resultTruncated
      if (patch?.userMessageIndex !== undefined) a.userMessageIndex = patch.userMessageIndex
      if (patch?.assistantMessageIndex !== undefined) a.assistantMessageIndex = patch.assistantMessageIndex
      if (patch?.cleanupPending !== undefined) a.cleanupPending = patch.cleanupPending
    } else {
      if (patch?.startedAt !== undefined) a.startedAt = patch.startedAt
      if (patch?.error !== undefined) a.error = patch.error
    }
    this.persist()
    this.emitChange({ kind: 'upserted', assignments: [{ ...a }] })
    return true
  }

  nextQueued(windowSessionId: string): ExecutionAssignment | undefined {
    const a = this.file.assignments
      .filter((x) => x.windowSessionId === windowSessionId && x.status === 'queued')
      .sort((x, y) => x.queuedAt - y.queuedAt || x.id.localeCompare(y.id))[0]
    return a ? { ...a } : undefined
  }

  listActive(plannerSessionId?: string): ExecutionAssignment[] {
    return this.file.assignments
      .filter(
        (x) =>
          (plannerSessionId === undefined || x.plannerSessionId === plannerSessionId) &&
          !TERMINAL.has(x.status)
      )
      .map((x) => ({ ...x }))
  }

  listRecent(opts?: { plannerSessionId?: string; windowSessionId?: string; limit?: number }): ExecutionAssignment[] {
    const limit = opts?.limit ?? 50
    return this.file.assignments
      .filter(
        (x) =>
          (opts?.plannerSessionId === undefined || x.plannerSessionId === opts.plannerSessionId) &&
          (opts?.windowSessionId === undefined || x.windowSessionId === opts.windowSessionId)
      )
      .slice()
      .sort((a, b) => (b.startedAt ?? b.queuedAt) - (a.startedAt ?? a.queuedAt))
      .slice(0, limit)
      .map((x) => ({ ...x }))
  }

  pendingNotifications(plannerSessionId?: string): ExecutionAssignment[] {
    return this.file.assignments
      .filter(
        (x) =>
          x.notification === 'pending' &&
          (plannerSessionId === undefined || x.plannerSessionId === plannerSessionId)
      )
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0) || a.id.localeCompare(b.id))
      .map((x) => ({ ...x }))
  }

  markDelivered(ids: readonly string[]): void {
    if (ids.length === 0) return
    const set = new Set(ids)
    const t = this.now()
    const changedIds: string[] = []
    for (const a of this.file.assignments) {
      if (set.has(a.id) && a.notification === 'pending') {
        a.notification = 'delivered'
        a.deliveredAt = t
        changedIds.push(a.id)
      }
    }
    if (changedIds.length > 0) {
      this.persist()
      this.emitChange({ kind: 'delivered', ids: changedIds })
    }
  }
}
