/**
 * mission-store.ts（ADR-50 B2：写路径迁入 RuntimeStore `tasks` 表）
 * 长期任务（Mission）持久化层 —— 对外接口与 MissionRecord 形状保持不变。
 *
 * 变更说明：
 * - 原实现为每个 mission 写一个 `{root}/mission/{id}.json`（独立文件写路径）；B2 起统一写入
 *   `RuntimeStore`（`tasks` 表，任务专有字段存 `meta_json`），使 Task Center、CLI/HTTP 与 WS 任务面板读同一份状态。
 * - 旧 `{root}/mission/*.json` 仅在打开时**只读导入**（不修改、不删除用户原始文件），已有 DB 行优先。
 * - 公共方法 `create/get/list/completeSegment/retry/block/remainingBudget` 语义逐字保留。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import type { TaskStatus } from '@shared/runtime/run'
import { RuntimeStore } from '../../runtime/runtime-store'

/** 阻塞类型（kanban 任务板语义） */
export type MissionBlockKind = 'dependency' | 'needs_input' | 'capability' | 'transient'

/** Mission 持久化记录 */
export interface MissionRecord {
  id: string
  /** 长期目标（任务描述，供后续续接/回顾） */
  goal: string
  status: 'active' | 'paused' | 'done' | 'blocked'
  createdAt: number
  updatedAt: number
  /** 跨 dispatch 累计已用迭代（② 长期目标跨段累计的核心） */
  iterationsUsed: number
  /** 迭代预算上限（2026-10-02 起默认 MAX_SAFE_INTEGER=不限制） */
  maxIterations: number
  /** 已派发段数（每 dispatch 一段） */
  segments: number
  /** 失败重试计数（④，对齐 failure_limit） */
  attemptCount: number
  /** 失败重试上限（对齐 DEFAULT_FAILURE_LIMIT=2） */
  failureLimit: number
  /** 最近一次失败原因 */
  lastError?: string
  /** 阻塞类型（truly-blocked 时填） */
  blockKind?: MissionBlockKind
  /** 最近一次成功产物摘要 */
  lastResult?: string
}

export interface MissionStoreOptions {
  /** 共享运行时库；缺省时在 `{root}/mission/mission-runtime.db` 自开一份（测试/独立调用）。 */
  runtime?: RuntimeStore
}

function missionRoot(projectRoot: string): string {
  return join(projectRoot, 'mission')
}

function missionStatusToTask(s: MissionRecord['status']): TaskStatus {
  switch (s) {
    case 'active':
      return 'active'
    case 'paused':
      return 'waiting'
    case 'done':
      return 'done'
    case 'blocked':
      return 'blocked'
  }
}

function rowToMission(row: { title: string; createdAt: number; updatedAt: number; status: string; meta?: Record<string, unknown> }, id: string): MissionRecord | null {
  const m = row.meta ?? {}
  if (m.source !== 'mission') return null
  const status = (typeof m.missionStatus === 'string' ? m.missionStatus : row.status === 'done' ? 'done' : row.status === 'blocked' ? 'blocked' : row.status === 'waiting' ? 'paused' : 'active') as MissionRecord['status']
  return {
    id,
    goal: typeof m.goal === 'string' ? m.goal : row.title,
    status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    iterationsUsed: Number(m.iterationsUsed ?? 0),
    maxIterations: Number(m.maxIterations ?? Number.MAX_SAFE_INTEGER),
    segments: Number(m.segments ?? 0),
    attemptCount: Number(m.attemptCount ?? 0),
    failureLimit: Number(m.failureLimit ?? 2),
    ...(typeof m.lastError === 'string' ? { lastError: m.lastError } : {}),
    ...(typeof m.blockKind === 'string' ? { blockKind: m.blockKind as MissionBlockKind } : {}),
    ...(typeof m.lastResult === 'string' ? { lastResult: m.lastResult } : {})
  }
}

export class MissionStore {
  private readonly runtime: RuntimeStore
  private readonly ownsRuntime: boolean
  private readonly legacyDir: string
  private readonly cache = new Map<string, MissionRecord>()
  private closed = false

  constructor(private root: string, opts: MissionStoreOptions = {}) {
    this.legacyDir = missionRoot(root)
    mkdirSync(this.legacyDir, { recursive: true })
    this.runtime = opts.runtime ?? new RuntimeStore(join(this.legacyDir, 'mission-runtime.db'))
    this.ownsRuntime = !opts.runtime

    for (const t of this.runtime.listTasks({ limit: 10000 })) {
      const rec = rowToMission(t, t.id)
      if (rec) this.cache.set(rec.id, rec)
    }
    this.importLegacyJsonReadOnly()
  }

  /** 旧 `{root}/mission/{id}.json` 只读导入：绝不修改或删除原文件。 */
  private importLegacyJsonReadOnly(): void {
    if (!existsSync(this.legacyDir)) return
    for (const f of readdirSync(this.legacyDir)) {
      if (!f.endsWith('.json')) continue
      try {
        const raw = JSON.parse(readFileSync(join(this.legacyDir, f), 'utf-8')) as MissionRecord
        if (!raw || typeof raw.id !== 'string' || !raw.id) continue
        if (this.cache.has(raw.id)) continue
        this.write(raw)
      } catch (err) {
        console.error(`[mission-store] 旧 JSON 只读导入跳过损坏文件 ${f}:`, (err as Error).message)
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.cache.clear()
    if (this.ownsRuntime) this.runtime.close()
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 创建 mission（不存在时）。返回该 mission */
  create(id: string, goal: string, opts?: { maxIterations?: number; failureLimit?: number }): MissionRecord {
    const now = Date.now()
    const rec: MissionRecord = {
      id,
      goal,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      iterationsUsed: 0,
      maxIterations: opts?.maxIterations ?? Number.MAX_SAFE_INTEGER,
      segments: 0,
      attemptCount: 0,
      failureLimit: opts?.failureLimit ?? 2,
    }
    this.write(rec)
    return rec
  }

  get(id: string): MissionRecord | null {
    return this.cache.get(id) ?? null
  }

  list(): MissionRecord[] {
    return [...this.cache.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }

  completeSegment(
    id: string,
    info: {
      usedThisSegment: number
      ok: boolean
      error?: string
      blockKind?: MissionBlockKind
      done?: boolean
      result?: string
    },
  ): MissionRecord | null {
    const rec = this.get(id)
    if (!rec) return null
    rec.segments += 1
    rec.iterationsUsed += info.usedThisSegment
    rec.updatedAt = Date.now()
    if (info.result) rec.lastResult = info.result

    if (info.ok) {
      rec.lastError = undefined
      if (info.done) {
        rec.status = 'done'
      } else {
        rec.status = 'active'
        rec.blockKind = undefined
      }
    } else {
      rec.lastError = info.error
      const kind = info.blockKind ?? 'transient'
      if (kind === 'transient') {
        rec.attemptCount += 1
        if (rec.attemptCount >= rec.failureLimit) {
          rec.status = 'blocked'
          rec.blockKind = kind
        } else {
          rec.status = 'active'
        }
      } else {
        rec.status = 'blocked'
        rec.blockKind = kind
      }
    }
    this.write(rec)
    return rec
  }

  retry(id: string): MissionRecord | null {
    const rec = this.get(id)
    if (!rec) return null
    if (rec.status === 'blocked') return null
    rec.attemptCount = 0
    rec.status = 'active'
    rec.updatedAt = Date.now()
    this.write(rec)
    return rec
  }

  block(id: string, kind: MissionBlockKind, reason: string): MissionRecord | null {
    const rec = this.get(id)
    if (!rec) return null
    rec.status = 'blocked'
    rec.blockKind = kind
    rec.lastError = reason
    rec.updatedAt = Date.now()
    this.write(rec)
    return rec
  }

  remainingBudget(id: string): number {
    const rec = this.get(id)
    if (!rec) return 0
    return Math.max(0, rec.maxIterations - rec.iterationsUsed)
  }

  private write(rec: MissionRecord): void {
    const copy: MissionRecord = { ...rec }
    this.cache.set(copy.id, copy)
    this.runtime.upsertTask({
      id: copy.id,
      ownerSessionId: 'mission',
      title: copy.goal.slice(0, 120),
      goalRef: `mission:${copy.id}`,
      status: missionStatusToTask(copy.status),
      createdAt: copy.createdAt,
      updatedAt: copy.updatedAt,
      meta: {
        source: 'mission',
        missionStatus: copy.status,
        goal: copy.goal,
        iterationsUsed: copy.iterationsUsed,
        maxIterations: copy.maxIterations,
        segments: copy.segments,
        attemptCount: copy.attemptCount,
        failureLimit: copy.failureLimit,
        ...(copy.lastError !== undefined ? { lastError: copy.lastError } : {}),
        ...(copy.blockKind !== undefined ? { blockKind: copy.blockKind } : {}),
        ...(copy.lastResult !== undefined ? { lastResult: copy.lastResult } : {})
      }
    })
  }
}
