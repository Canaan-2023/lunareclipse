/**
 * @category 核心
 * @summary RuntimeStore（ADR-48）：SQLite Run / Task / Event / Outbox 事务事实库
 *
 * 为什么存在：统一内核需要「终态与通知同事务落盘、崩溃重启后按游标续读、至少一次投递 + 幂等确认」。
 * 使用 Electron 44 内置 node:sqlite 的 DatabaseSync，无需原生模块编译；单进程内同步事务（BEGIN IMMEDIATE）
 * 保证 Run 状态迁移、Event 插入和 Outbox 入队在同一事务提交，进程崩溃不会留下「Run 已终态但通知凭空消失」。
 * 不删理由：这是后续 Task Center、事件重放、规划唤醒确认与跨入口恢复的事实库。
 */
import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { DatabaseSync } from 'node:sqlite'
import {
  ALLOWED_RUN_TRANSITIONS,
  isTerminalRunStatus,
  type RunKind,
  type RunRecord,
  type RunStatus,
  type RunUsageSummary,
  type RuntimeEvent,
  type TaskRecord
} from '@shared/runtime/run'
import type { ArtifactKind, ArtifactRecord } from '@shared/runtime/artifact'
import type { RunEvidence } from '@shared/runtime/guardian'
import { createEmptyRunEvidence } from '@shared/runtime/guardian'

import {
  SCHEMA_VERSION,
  RUN_EVIDENCE_DDL,
  ARTIFACTS_DDL,
  SCHEMA,
  parseJsonObj,
  rowToRun,
  rowToEvent,
  rowToTask,
  rowToArtifact,
  mergeRunUsage,
  type CreateRunInput,
  type TransitionRunPatch,
  type OutboxMessage,
  type RuntimeStoreOptions
} from './runtime-store-schema'

export { SCHEMA_VERSION, parseJsonObj, rowToRun, rowToEvent, rowToTask, rowToArtifact }
export type { CreateRunInput, TransitionRunPatch, OutboxMessage, RuntimeStoreOptions }
export class RuntimeStore {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private closed = false
  private txEventBuf: RuntimeEvent[] | null = null
  private spCounter = 0
  private readonly commitListeners = new Set<(events: readonly RuntimeEvent[]) => void>()

  constructor(private readonly filePath: string, opts: RuntimeStoreOptions = {}) {
    this.now = opts.now ?? (() => Date.now())
    mkdirSync(dirname(filePath), { recursive: true })
    this.db = new DatabaseSync(filePath)
    this.db.exec('PRAGMA journal_mode=WAL')
    this.db.exec('PRAGMA synchronous=NORMAL')
    this.db.exec('PRAGMA foreign_keys=ON')
    this.db.exec('PRAGMA busy_timeout=5000')
    this.db.exec(SCHEMA)
    // v1/v2 → v3 原地升级：补 meta/usage 列、建 artifacts 表并原子更新 schema_version（同一事务）。
    this.tx(() => {
      this.ensureColumn('tasks', 'meta_json', 'TEXT')
      this.ensureColumn('runs', 'meta_json', 'TEXT')
      this.ensureColumn('runs', 'usage_json', 'TEXT')
      this.db.exec(ARTIFACTS_DDL)
      this.db.exec(RUN_EVIDENCE_DDL)
      this.db
        .prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('schema_version', String(SCHEMA_VERSION))
    })
  }

  private ensureColumn(table: string, column: string, ddlType: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`)
    }
  }

  /** 订阅「事务成功提交后」新写入的事件（先落库后发内存通知；回滚的事务绝不触发回调）。 */
  onCommit(listener: (events: readonly RuntimeEvent[]) => void): () => void {
    this.commitListeners.add(listener)
    return () => this.commitListeners.delete(listener)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  get databaseFile(): string {
    return this.filePath
  }

  private tx<T>(fn: () => T): T {
    if (this.closed) throw new Error('RuntimeStore 已关闭')
    const outer = this.txEventBuf === null
    const spName = `sp_${++this.spCounter}`
    if (outer) {
      this.txEventBuf = []
      this.db.exec('BEGIN IMMEDIATE')
    } else {
      this.db.exec(`SAVEPOINT ${spName}`)
    }
    const bufStart = this.txEventBuf?.length ?? 0
    try {
      const out = fn()
      if (outer) {
        this.db.exec('COMMIT')
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${spName}`)
      }
      const committed = outer ? (this.txEventBuf ?? []) : []
      this.txEventBuf = outer ? null : this.txEventBuf
      if (outer && committed.length > 0) {
        for (const fnListener of this.commitListeners) {
          try {
            fnListener(committed)
          } catch (err) {
            console.error('[runtime-store] 提交后事件监听器异常（不影响已提交事务）:', (err as Error).message)
          }
        }
      }
      return out
    } catch (err) {
      try {
        if (outer) {
          this.db.exec('ROLLBACK')
          this.txEventBuf = null
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`)
          this.db.exec(`RELEASE SAVEPOINT ${spName}`)
          if (this.txEventBuf) this.txEventBuf.length = bufStart
        }
      } catch {
        /* 事务已随异常回滚 */
      }
      if (outer) this.txEventBuf = null
      throw err
    }
  }

  private insertEvent(e: {
    id: string
    runId?: string
    taskId?: string
    sessionId?: string
    type: string
    payload: Record<string, unknown>
    occurredAt: number
    consumers?: readonly string[]
  }): number {
    this.db
      .prepare(
        'INSERT INTO events(id, run_id, task_id, session_id, type, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        e.id,
        e.runId ?? null,
        e.taskId ?? null,
        e.sessionId ?? null,
        e.type,
        JSON.stringify(e.payload ?? {}),
        e.occurredAt
      )
    const row = this.db.prepare('SELECT seq FROM events WHERE id = ?').get(e.id) as { seq: number }
    const seq = Number(row.seq)
    const evt: RuntimeEvent = {
      seq,
      id: e.id,
      ...(e.runId ? { runId: e.runId } : {}),
      ...(e.taskId ? { taskId: e.taskId } : {}),
      ...(e.sessionId ? { sessionId: e.sessionId } : {}),
      type: e.type,
      payload: e.payload ?? {},
      occurredAt: e.occurredAt
    }
    if (this.txEventBuf) {
      this.txEventBuf.push(evt)
    } else {
      queueMicrotask(() => {
        for (const fnListener of this.commitListeners) {
          try {
            fnListener([evt])
          } catch {
            /* 已提交，监听器错误忽略 */
          }
        }
      })
    }
    const insertOutbox = this.db.prepare(
      "INSERT OR IGNORE INTO outbox(event_seq, consumer, status) VALUES (?, ?, 'pending')"
    )
    for (const consumer of new Set(e.consumers ?? [])) {
      if (consumer) insertOutbox.run(seq, consumer)
    }
    return seq
  }

  private insertRunRow(rec: RunRecord): void {
    this.db
      .prepare(
        `INSERT INTO runs(id, task_id, session_id, parent_run_id, kind, status, attempt, idempotency_key, input_ref, model_profile,
          waiting_reason, end_reason, result_ref, cleanup_pending, meta_json, usage_json, created_at, started_at, ended_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.taskId ?? null,
        rec.sessionId,
        rec.parentRunId ?? null,
        rec.kind,
        rec.status,
        rec.attempt,
        rec.idempotencyKey,
        rec.inputRef,
        rec.modelProfile,
        rec.waitingReason ?? null,
        rec.endReason ?? null,
        rec.resultRef ?? null,
        rec.cleanupPending ? 1 : 0,
        rec.meta ? JSON.stringify(rec.meta) : null,
        rec.usage ? JSON.stringify(rec.usage) : null,
        rec.createdAt,
        rec.startedAt ?? null,
        rec.endedAt ?? null,
        rec.updatedAt
      )
    // ADR-52：每个新 Run 在同事务内自动拥有 Evidence 骨架（原生 createRun 与外部投影 Run 均覆盖）
    this.db
      .prepare(
        `INSERT INTO run_evidence(run_id, session_id, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`
      )
      .run(rec.id, rec.sessionId, rec.status, JSON.stringify(createEmptyRunEvidence(rec)), rec.createdAt, rec.updatedAt)
  }

  private updateRunRow(rec: RunRecord): void {
    this.db
      .prepare(
        `UPDATE runs SET task_id=?, status=?, attempt=?, model_profile=?, waiting_reason=?, end_reason=?, result_ref=?,
          cleanup_pending=?, meta_json=?, usage_json=?, started_at=?, ended_at=?, updated_at=? WHERE id=?`
      )
      .run(
        rec.taskId ?? null,
        rec.status,
        rec.attempt,
        rec.modelProfile,
        rec.waitingReason ?? null,
        rec.endReason ?? null,
        rec.resultRef ?? null,
        rec.cleanupPending ? 1 : 0,
        rec.meta ? JSON.stringify(rec.meta) : null,
        rec.usage ? JSON.stringify(rec.usage) : null,
        rec.startedAt ?? null,
        rec.endedAt ?? null,
        rec.updatedAt,
        rec.id
      )
  }

  upsertTask(t: Omit<TaskRecord, 'createdAt' | 'updatedAt'> & { createdAt?: number; updatedAt?: number }): TaskRecord {
    const now = t.updatedAt ?? this.now()
    const existing = this.getTask(t.id)
    const rec: TaskRecord = {
      id: t.id,
      ownerSessionId: t.ownerSessionId,
      title: t.title,
      goalRef: t.goalRef,
      status: t.status,
      ...(t.meta !== undefined ? { meta: t.meta } : existing?.meta ? { meta: existing.meta } : {}),
      createdAt: existing?.createdAt ?? t.createdAt ?? now,
      updatedAt: now
    }
    this.db
      .prepare(
        `INSERT INTO tasks(id, owner_session_id, title, goal_ref, status, meta_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner_session_id=excluded.owner_session_id, title=excluded.title, goal_ref=excluded.goal_ref,
           status=excluded.status, meta_json=excluded.meta_json, updated_at=excluded.updated_at`
      )
      .run(rec.id, rec.ownerSessionId, rec.title, rec.goalRef, rec.status, rec.meta ? JSON.stringify(rec.meta) : null, rec.createdAt, rec.updatedAt)
    return rec
  }

  getTask(id: string): TaskRecord | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
    return r ? rowToTask(r as Record<string, unknown>) : null
  }

  listTasks(opts: { ownerSessionId?: string; limit?: number } = {}): TaskRecord[] {
    const limit = Math.max(1, Math.min(1000, opts.limit ?? 200))
    const rows = opts.ownerSessionId
      ? this.db.prepare('SELECT * FROM tasks WHERE owner_session_id = ? ORDER BY updated_at DESC, id LIMIT ?').all(opts.ownerSessionId, limit)
      : this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC, id LIMIT ?').all(limit)
    return rows.map((r) => rowToTask(r as Record<string, unknown>))
  }

  /**
   * 创建 Run：idempotencyKey 已存在时直接返回已有 Run（不重复建行、不重复发事件），
   * 保证「同一条指令被重试派发」不会启动两个执行。
   */
  createRun(input: CreateRunInput): { run: RunRecord; created: boolean } {
    const existing = this.getRunByIdempotencyKey(input.idempotencyKey)
    if (existing) return { run: existing, created: false }
    const now = input.now ?? this.now()
    const rec: RunRecord = {
      id: input.id ?? `run_${now}_${Math.random().toString(36).slice(2, 8)}`,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      sessionId: input.sessionId,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      kind: input.kind,
      status: 'queued',
      attempt: 1,
      idempotencyKey: input.idempotencyKey,
      inputRef: input.inputRef,
      modelProfile: input.modelProfile ?? 'default',
      createdAt: now,
      updatedAt: now
    }
    return this.tx(() => {
      // 事务内二次检查，防并发重入
      const again = this.getRunByIdempotencyKey(input.idempotencyKey)
      if (again) return { run: again, created: false }
      this.insertRunRow(rec)
      this.insertEvent({
        id: `ev_${rec.id}_created`,
        runId: rec.id,
        ...(rec.taskId ? { taskId: rec.taskId } : {}),
        sessionId: rec.sessionId,
        type: 'run.created',
        payload: { kind: rec.kind, idempotencyKey: rec.idempotencyKey },
        occurredAt: now
      })
      return { run: rec, created: true }
    })
  }

  getRun(id: string): RunRecord | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
    return r ? rowToRun(r as Record<string, unknown>) : null
  }

  getRunByIdempotencyKey(key: string): RunRecord | null {
    const r = this.db.prepare('SELECT * FROM runs WHERE idempotency_key = ?').get(key)
    return r ? rowToRun(r as Record<string, unknown>) : null
  }

  listRuns(opts: { sessionId?: string; taskId?: string; status?: RunStatus; kind?: RunKind; limit?: number } = {}): RunRecord[] {
    const limit = Math.max(1, Math.min(1000, opts.limit ?? 200))
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (opts.sessionId) {
      clauses.push('session_id = ?')
      params.push(opts.sessionId)
    }
    if (opts.kind) {
      clauses.push('kind = ?')
      params.push(opts.kind)
    }
    if (opts.taskId) {
      clauses.push('task_id = ?')
      params.push(opts.taskId)
    }
    if (opts.status) {
      clauses.push('status = ?')
      params.push(opts.status)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    params.push(limit)
    const rows = this.db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params)
    return rows.map((r) => rowToRun(r as Record<string, unknown>))
  }

  /**
   * 严格状态迁移（只供原生 RunManager / B1+ 调用）：校验 ALLOWED_RUN_TRANSITIONS、终态不可变。
   * 进终态时同一事务写 Run + Event + Outbox（按 consumers 派发）。重复完成不会二次写事件或 Outbox。
   */
  transitionRun(
    id: string,
    next: RunStatus,
    patch: TransitionRunPatch = {},
    consumers: readonly string[] = []
  ): { changed: boolean; run: RunRecord | null } {
    const cur = this.getRun(id)
    if (!cur) return { changed: false, run: null }
    if (isTerminalRunStatus(cur.status)) return { changed: false, run: cur }
    if (!ALLOWED_RUN_TRANSITIONS[cur.status].has(next)) {
      throw new Error(`非法 Run 状态迁移 ${cur.status} → ${next}（${id}）`)
    }
    const now = this.now()
    return this.tx(() => {
      const rec: RunRecord = {
        ...cur,
        status: next,
        updatedAt: now,
        ...(patch.waitingReason !== undefined
          ? { waitingReason: next === 'waiting' ? patch.waitingReason : undefined }
          : next !== 'waiting' && cur.waitingReason
            ? { waitingReason: undefined }
            : {}),
        ...(patch.cleanupPending !== undefined ? { cleanupPending: patch.cleanupPending } : {}),
        ...(patch.endReason !== undefined ? { endReason: patch.endReason } : {}),
        ...(patch.resultRef !== undefined ? { resultRef: patch.resultRef } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : next === 'running' && cur.startedAt === undefined ? { startedAt: now } : {}),
        ...(isTerminalRunStatus(next) ? { endedAt: now } : {})
      }
      // 精确处理可选字段置空（展开 undefined 在 row mapper 中不写回的问题由这里兜底）
      const cleaned = { ...rec }
      if (next !== 'waiting') delete (cleaned as Partial<RunRecord>).waitingReason
      this.updateRunRow(cleaned)
      this.insertEvent({
        id: `ev_${cleaned.id}_${cleaned.status}_${now}_${Math.random().toString(36).slice(2, 6)}`,
        runId: cleaned.id,
        ...(cleaned.taskId ? { taskId: cleaned.taskId } : {}),
        sessionId: cleaned.sessionId,
        type: `run.${cleaned.status}`,
        payload: {
          status: cleaned.status,
          ...(cleaned.endReason ? { endReason: cleaned.endReason } : {}),
          ...(cleaned.cleanupPending ? { cleanupPending: true } : {})
        },
        occurredAt: now,
        consumers: isTerminalRunStatus(next) ? consumers : []
      })
      return { changed: true, run: cleaned }
    })
  }

  /**
   * 投影同步（B0 双写专用）：外部真源（如 ExecutionRegistryStore）已持久化后的镜像写入。
   * 规则：
   * - 首次见到已终态记录时直接落终态；若通知尚未投递，补建对应消费者的 pending outbox；
   * - 已存在的非终态 Run 按投影目标迁移；已终态 Run 绝不改状态、不改 endReason、不重复发终态事件；
   * - 只产生「发生变化」的事件，幂等重复同步不制造噪音事件。
   */
  syncProjectedRun(input: {
    id: string
    idempotencyKey: string
    sessionId: string
    kind: RunKind
    modelProfile?: string
    inputRef: string
    status: RunStatus
    endReason?: string
    resultRef?: string
    cleanupPending?: boolean
    taskId?: string
    attempt?: number
    createdAt?: number
    startedAt?: number
    endedAt?: number
    notificationConsumers?: readonly string[]
    notificationDelivered?: boolean
    eventTypePrefix?: string
    meta?: Record<string, unknown>
  }): { changed: boolean } {
    return this.tx(() => {
      const now = this.now()
      let cur = this.getRun(input.id)
      const targetTerminal = isTerminalRunStatus(input.status)
      if (!cur) {
        const rec: RunRecord = {
          id: input.id,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          sessionId: input.sessionId,
          kind: input.kind,
          status: input.status,
          attempt: input.attempt ?? 1,
          idempotencyKey: input.idempotencyKey,
          inputRef: input.inputRef,
          modelProfile: input.modelProfile ?? 'default',
          ...(input.endReason ? { endReason: input.endReason } : {}),
          ...(input.resultRef ? { resultRef: input.resultRef } : {}),
          ...(input.cleanupPending ? { cleanupPending: true } : {}),
          ...(input.meta ? { meta: input.meta } : {}),
          createdAt: input.createdAt ?? now,
          ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
          ...(targetTerminal ? { endedAt: input.endedAt ?? now } : {}),
          updatedAt: now
        }
        this.insertRunRow(rec)
        const delivered = input.notificationDelivered === true
        const consumers = targetTerminal ? input.notificationConsumers ?? [] : []
        const seq = this.insertEvent({
          id: `ev_${rec.id}_proj_init_${now}`,
          runId: rec.id,
          sessionId: rec.sessionId,
          type: `${input.eventTypePrefix ?? 'run'}.${rec.status}`,
          payload: { status: rec.status, ...(rec.endReason ? { endReason: rec.endReason } : {}), ...(rec.cleanupPending ? { cleanupPending: true } : {}) },
          occurredAt: now,
          consumers
        })
        if (delivered) {
          this.markOutboxDeliveredInternal(consumers, [seq], now)
        }
        return { changed: true }
      }

      // 已终态：绝不改终态；若仍处于 pending 通知，仅确保 outbox 行存在（不新建重复事件）
      if (isTerminalRunStatus(cur.status)) {
        if (targetTerminal && input.status === cur.status && (input.notificationConsumers?.length ?? 0) > 0) {
          const evRow = this.db
            .prepare('SELECT seq FROM events WHERE run_id = ? ORDER BY seq ASC LIMIT 1')
            .get(cur.id) as { seq: number } | undefined
          if (evRow) {
            for (const c of input.notificationConsumers ?? []) {
              if (input.notificationDelivered) {
                this.db
                  .prepare("INSERT INTO outbox(event_seq, consumer, status, delivered_at) VALUES (?, ?, 'delivered', ?) ON CONFLICT(event_seq, consumer) DO UPDATE SET status='delivered', delivered_at=excluded.delivered_at")
                  .run(evRow.seq, c, now)
              } else {
                this.db
                  .prepare("INSERT OR IGNORE INTO outbox(event_seq, consumer, status) VALUES (?, ?, 'pending')")
                  .run(evRow.seq, c)
              }
            }
          }
        }
        return { changed: false }
      }

      if (cur.status === input.status) {
        if (input.meta) {
          const mergedMeta = { ...(cur.meta ?? {}), ...input.meta }
          this.updateRunRow({ ...cur, meta: mergedMeta, updatedAt: now })
        }
        return { changed: false }
      }

      // 非终态若首次看到目标已是终态：先直接落终态行（合法边由外部真源保证），写终态事件与 Outbox
      const nextAttempt = input.attempt ?? cur.attempt
      const nextRec: RunRecord = {
        ...cur,
        status: input.status,
        attempt: nextAttempt,
        updatedAt: now,
        ...(input.endReason !== undefined ? { endReason: input.endReason } : {}),
        ...(input.resultRef !== undefined ? { resultRef: input.resultRef } : {}),
        ...(input.cleanupPending !== undefined ? { cleanupPending: input.cleanupPending } : {}),
        ...(input.meta ? { meta: { ...(cur.meta ?? {}), ...input.meta } } : {}),
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
        ...(targetTerminal ? { endedAt: input.endedAt ?? now } : {})
      }
      delete (nextRec as Partial<RunRecord>).waitingReason
      // 若终态从 waiting/cancelling 外进入但终态不可经严格边时，直接写行（投影是外部真源的镜像）
      this.updateRunRow(nextRec)
      const consumers = targetTerminal ? input.notificationConsumers ?? [] : []
      const seq = this.insertEvent({
        id: `ev_${nextRec.id}_${nextRec.status}_${now}_${Math.random().toString(36).slice(2, 6)}`,
        runId: nextRec.id,
        ...(nextRec.taskId ? { taskId: nextRec.taskId } : {}),
        sessionId: nextRec.sessionId,
        type: `${input.eventTypePrefix ?? 'run'}.${nextRec.status}`,
        payload: { status: nextRec.status, ...(nextRec.endReason ? { endReason: nextRec.endReason } : {}), ...(nextRec.cleanupPending ? { cleanupPending: true } : {}) },
        occurredAt: now,
        consumers
      })
      if (input.notificationDelivered && consumers.length > 0) {
        this.markOutboxDeliveredInternal(consumers, [seq], now)
      }
      cur = nextRec
      return { changed: true }
    })
  }

  /** 追加一次模型请求的 token 用量（累计到 Run；费用未知保持 null，不编造）。 */
  recordRunUsage(runId: string, delta: RunUsageSummary): void {
    const cur = this.getRun(runId)
    if (!cur) return
    const usage = mergeRunUsage(cur.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: null }, delta)
    this.updateRunRow({ ...cur, usage, updatedAt: this.now() })
  }

  /** 写入 Run 的 meta 合并字段（不改状态机，供投影附带 resultPreview / model 等审计信息）。 */
  updateRunMeta(runId: string, patch: Record<string, unknown>): void {
    const cur = this.getRun(runId)
    if (!cur) return
    const merged: Record<string, unknown> = { ...(cur.meta ?? {}), ...patch }
    this.updateRunRow({ ...cur, meta: merged, updatedAt: this.now() })
  }

  /** 查询指定 kind 下仍处于非终态的 Run（供启动崩溃恢复核对，不自动重跑）。 */
  listNonTerminalRuns(kind?: RunKind): RunRecord[] {
    const rows = kind
      ? this.db.prepare("SELECT * FROM runs WHERE kind = ? AND status IN ('queued','running','waiting','cancelling')").all(kind)
      : this.db.prepare("SELECT * FROM runs WHERE status IN ('queued','running','waiting','cancelling')").all()
    return rows.map((r) => rowToRun(r as Record<string, unknown>))
  }

  private markOutboxDeliveredInternal(consumers: readonly string[], seqs: readonly number[], now: number): number {
    if (consumers.length === 0 || seqs.length === 0) return 0
    let changed = 0
    const stmt = this.db.prepare(
      "UPDATE outbox SET status='delivered', delivered_at=? WHERE consumer=? AND event_seq=? AND status='pending'"
    )
    for (const seq of new Set(seqs)) {
      for (const consumer of new Set(consumers)) {
        const res = stmt.run(now, consumer, seq)
        changed += Number(res.changes)
      }
    }
    return changed
  }

  /** 标记某消费者的一批事件已确认投递（幂等：重复确认返回 0 变更）。 */
  markOutboxDelivered(consumer: string, eventSeqs: readonly number[]): number {
    if (eventSeqs.length === 0) return 0
    const now = this.now()
    return this.tx(() => this.markOutboxDeliveredInternal([consumer], eventSeqs, now))
  }

  /**
   * 按关联 runId 批量确认（供 ADR-47 `markDelivered(assignmentIds)` 桥接）：
   * 只确认这些 Run 最早一条「终态投影事件」对应的 pending outbox，避免误删后续新事件。
   */
  markOutboxDeliveredForRuns(consumer: string, runIds: readonly string[]): number {
    if (runIds.length === 0) return 0
    const now = this.now()
    return this.tx(() => {
      const seqs: number[] = []
      const stmt = this.db.prepare(
        "SELECT event_seq FROM outbox o JOIN events e ON e.seq = o.event_seq WHERE o.consumer = ? AND o.status = 'pending' AND e.run_id = ? ORDER BY o.event_seq ASC LIMIT 1"
      )
      for (const rid of new Set(runIds)) {
        const r = stmt.get(consumer, rid) as { event_seq: number } | undefined
        if (r) seqs.push(Number(r.event_seq))
      }
      return this.markOutboxDeliveredInternal([consumer], seqs, now)
    })
  }

  pendingOutbox(consumer: string, limit = 200): OutboxMessage[] {
    const cap = Math.max(1, Math.min(2000, limit))
    const rows = this.db
      .prepare(
        `SELECT o.event_seq, o.consumer, o.status AS o_status, o.delivered_at, e.*
         FROM outbox o JOIN events e ON e.seq = o.event_seq
         WHERE o.consumer = ? AND o.status = 'pending'
         ORDER BY o.event_seq ASC LIMIT ?`
      )
      .all(consumer, cap) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      event: rowToEvent(r),
      outbox: {
        eventSeq: Number(r.event_seq),
        consumer: String(r.consumer),
        status: 'pending',
        ...(r.delivered_at != null ? { deliveredAt: Number(r.delivered_at) } : {})
      }
    }))
  }

  eventsAfter(afterSeq: number, limit = 200): RuntimeEvent[] {
    const cap = Math.max(1, Math.min(2000, limit))
    const rows = this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(Math.max(0, afterSeq), cap)
    return rows.map((r) => rowToEvent(r as Record<string, unknown>))
  }

  /**
   * 原生 Run 的进程重启恢复（只处理非终态 Run；B0 投影模式用外部真源恢复即可，调用方按需选择）：
   * 非终态 → cancelled/endReason=process-restarted，并生成 pending Outbox 事件，不自动重跑。
   */
  recoverNonTerminalRuns(opts: { consumerForRun?: (run: RunRecord) => string | undefined; reason?: string } = {}): number {
    const rows = this.db.prepare("SELECT * FROM runs WHERE status IN ('queued', 'running', 'waiting', 'cancelling')").all()
    let count = 0
    for (const r of rows) {
      const run = rowToRun(r as Record<string, unknown>)
      const consumer = opts.consumerForRun?.(run)
      const now = this.now()
      this.tx(() => {
        const fresh = this.getRun(run.id)
        if (!fresh || isTerminalRunStatus(fresh.status)) return
        const next: RunRecord = { ...fresh, status: 'cancelled', endReason: opts.reason ?? 'process-restarted', endedAt: now, updatedAt: now }
        this.updateRunRow(next)
        this.insertEvent({
          id: `ev_${next.id}_recovered_${now}`,
          runId: next.id,
          ...(next.taskId ? { taskId: next.taskId } : {}),
          sessionId: next.sessionId,
          type: 'run.cancelled',
          payload: { status: 'cancelled', endReason: next.endReason },
          occurredAt: now,
          consumers: consumer ? [consumer] : []
        })
        count += 1
      })
    }
    return count
  }

  /**
   * ADR-51：追加一条非业务状态机事件（如 tool.distill 开销统计）。
   * 在事务内落库，无消费者时不产生 outbox 垃圾；提交后同样触发 onCommit 订阅。
   */
  appendEvent(
    type: string,
    payload: Record<string, unknown>,
    opts: { runId?: string; sessionId?: string; id?: string } = {}
  ): RuntimeEvent {
    return this.tx(() => {
      const occurredAt = this.now()
      const id = opts.id ?? `ev_${type}_${occurredAt}_${Math.random().toString(36).slice(2, 8)}`
      const seq = this.insertEvent({
        id,
        type,
        payload,
        occurredAt,
        ...(opts.runId ? { runId: opts.runId } : {}),
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        consumers: []
      })
      const row = this.db.prepare('SELECT * FROM events WHERE seq = ?').get(seq) as Record<string, unknown>
      return rowToEvent(row)
    })
  }

  /** 按类型查询事件（时间正序，供成本/蒸馏开销聚合；不编分数、不丢记录）。 */
  listEventsByType(type: string, limit = 5000): RuntimeEvent[] {
    const cap = Math.max(1, Math.min(20000, Math.floor(limit)))
    const rows = this.db
      .prepare('SELECT * FROM (SELECT * FROM events WHERE type = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC')
      .all(type, cap)
    return rows.map((r) => rowToEvent(r as Record<string, unknown>))
  }

  /** 写入不可变 Artifact 元数据（同 id 已存在则忽略，绝不覆盖原文记录）。 */
  putArtifactRecord(rec: ArtifactRecord): void {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO artifacts(id, sha256, char_length, byte_length, kind, source_tool, run_id, session_id, mime_type, created_at, meta_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`
        )
        .run(
          rec.id,
          rec.sha256,
          rec.charLength,
          rec.byteLength,
          rec.kind,
          rec.sourceTool ?? null,
          rec.runId ?? null,
          rec.sessionId ?? null,
          rec.mimeType,
          rec.createdAt,
          rec.meta ? JSON.stringify(rec.meta) : null
        )
    })
  }

  getArtifactRecord(id: string): ArtifactRecord | null {    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? rowToArtifact(row) : null
  }

  listArtifacts(opts: { runId?: string; sessionId?: string; kind?: ArtifactKind; limit?: number } = {}): ArtifactRecord[] {
    const cap = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 200)))
    const clauses: string[] = []
    const params: unknown[] = []
    if (opts.runId) { clauses.push('run_id = ?'); params.push(opts.runId) }
    if (opts.sessionId) { clauses.push('session_id = ?'); params.push(opts.sessionId) }
    if (opts.kind) { clauses.push('kind = ?'); params.push(opts.kind) }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM artifacts ${where} ORDER BY created_at DESC, id ASC LIMIT ?`)
      .all(...(params as never[]), cap) as Array<Record<string, unknown>>
    return rows.map(rowToArtifact)
  }

  /** 读取 Run 的持久化 Evidence（原始存储态；终态/用量实时合并由 EvidenceService.getFresh 负责）。 */
  getRunEvidence(runId: string): RunEvidence | null {
    const row = this.db.prepare('SELECT data_json FROM run_evidence WHERE run_id = ?').get(runId) as { data_json?: unknown } | undefined
    if (!row || typeof row.data_json !== 'string') return null
    try {
      return JSON.parse(row.data_json) as RunEvidence
    } catch {
      return null
    }
  }

  /** 保存/覆盖该 Run 的 Evidence（单行原子 upsert，不刷 events 表避免工具级事件洪泛）。 */
  saveRunEvidence(ev: RunEvidence): void {
    const now = ev.updatedAt || Date.now()
    this.db
      .prepare(
        `INSERT INTO run_evidence(run_id, session_id, status, data_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET session_id=excluded.session_id, status=excluded.status, data_json=excluded.data_json, updated_at=excluded.updated_at`
      )
      .run(ev.runId, ev.sessionId, ev.status, JSON.stringify(ev), now, now)
  }
}

