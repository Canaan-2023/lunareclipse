/**
 * @category 核心
 * @summary RuntimeStore 的表结构、输入类型与行映射（从 runtime-store 拆出，保持原导出路径兼容）
 */
import type {
  RunKind,
  RunRecord,
  RunStatus,
  RunUsageSummary,
  RunWaitingReason,
  RuntimeEvent,
  TaskRecord,
  TaskStatus
} from '@shared/runtime/run'
import type { ArtifactKind, ArtifactRecord } from '@shared/runtime/artifact'

export const SCHEMA_VERSION = 4

export const RUN_EVIDENCE_DDL = `
CREATE TABLE IF NOT EXISTS run_evidence (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_evidence_session ON run_evidence(session_id, updated_at DESC);
`

export const ARTIFACTS_DDL = `
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  char_length INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  kind TEXT NOT NULL,
  source_tool TEXT,
  run_id TEXT,
  session_id TEXT,
  mime_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifacts_created ON artifacts(created_at DESC);
`

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  goal_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  meta_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_session_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT NOT NULL,
  parent_run_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL UNIQUE,
  input_ref TEXT NOT NULL,
  model_profile TEXT NOT NULL,
  waiting_reason TEXT,
  end_reason TEXT,
  result_ref TEXT,
  cleanup_pending INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT,
  usage_json TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  run_id TEXT,
  task_id TEXT,
  session_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, seq);
CREATE TABLE IF NOT EXISTS outbox (
  event_seq INTEGER NOT NULL,
  consumer TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  delivered_at INTEGER,
  PRIMARY KEY (event_seq, consumer),
  FOREIGN KEY (event_seq) REFERENCES events(seq)
);
CREATE INDEX IF NOT EXISTS idx_outbox_consumer ON outbox(consumer, status, event_seq);
`

export interface CreateRunInput {
  id?: string
  taskId?: string
  sessionId: string
  parentRunId?: string
  kind: RunKind
  idempotencyKey: string
  inputRef: string
  modelProfile?: string
  now?: number
}

export interface TransitionRunPatch {
  endReason?: string
  resultRef?: string
  waitingReason?: RunWaitingReason
  cleanupPending?: boolean
  startedAt?: number
}

export interface OutboxMessage {
  event: RuntimeEvent
  outbox: { eventSeq: number; consumer: string; status: 'pending' | 'delivered'; deliveredAt?: number }
}

export interface RuntimeStoreOptions {
  now?: () => number
}

export function parseJsonObj(v: unknown): Record<string, unknown> | undefined {
  if (typeof v !== 'string' || !v) return undefined
  try {
    const parsed = JSON.parse(v)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

export function rowToRun(r: Record<string, unknown>): RunRecord {
  const usage = parseJsonObj(r.usage_json)
  const meta = parseJsonObj(r.meta_json)
  return {
    id: String(r.id),
    ...(r.task_id != null ? { taskId: String(r.task_id) } : {}),
    sessionId: String(r.session_id),
    ...(r.parent_run_id != null ? { parentRunId: String(r.parent_run_id) } : {}),
    kind: String(r.kind) as RunKind,
    status: String(r.status) as RunStatus,
    attempt: Number(r.attempt),
    idempotencyKey: String(r.idempotency_key),
    inputRef: String(r.input_ref),
    modelProfile: String(r.model_profile),
    ...(r.waiting_reason != null ? { waitingReason: String(r.waiting_reason) as RunWaitingReason } : {}),
    ...(r.end_reason != null ? { endReason: String(r.end_reason) } : {}),
    ...(r.result_ref != null ? { resultRef: String(r.result_ref) } : {}),
    ...(Number(r.cleanup_pending) === 1 ? { cleanupPending: true } : {}),
    ...(usage ? { usage: usage as unknown as RunUsageSummary } : {}),
    ...(meta ? { meta } : {}),
    createdAt: Number(r.created_at),
    ...(r.started_at != null ? { startedAt: Number(r.started_at) } : {}),
    ...(r.ended_at != null ? { endedAt: Number(r.ended_at) } : {}),
    updatedAt: Number(r.updated_at)
  }
}

export function rowToEvent(r: Record<string, unknown>): RuntimeEvent {
  let payload: Record<string, unknown> = {}
  try {
    payload = JSON.parse(String(r.payload_json)) as Record<string, unknown>
  } catch {
    payload = {}
  }
  return {
    seq: Number(r.seq),
    id: String(r.id),
    ...(r.run_id != null ? { runId: String(r.run_id) } : {}),
    ...(r.task_id != null ? { taskId: String(r.task_id) } : {}),
    ...(r.session_id != null ? { sessionId: String(r.session_id) } : {}),
    type: String(r.type),
    payload,
    occurredAt: Number(r.occurred_at)
  }
}

export function rowToTask(r: Record<string, unknown>): TaskRecord {
  const meta = parseJsonObj(r.meta_json)
  return {
    id: String(r.id),
    ownerSessionId: String(r.owner_session_id),
    title: String(r.title),
    goalRef: String(r.goal_ref),
    status: String(r.status) as TaskStatus,
    ...(meta ? { meta } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at)
  }
}

export function rowToArtifact(r: Record<string, unknown>): ArtifactRecord {
  const meta = parseJsonObj(r.meta_json)
  return {
    id: String(r.id),
    sha256: String(r.sha256),
    charLength: Number(r.char_length),
    byteLength: Number(r.byte_length),
    kind: String(r.kind) as ArtifactKind,
    ...(r.source_tool != null ? { sourceTool: String(r.source_tool) } : {}),
    ...(r.run_id != null ? { runId: String(r.run_id) } : {}),
    ...(r.session_id != null ? { sessionId: String(r.session_id) } : {}),
    mimeType: String(r.mime_type),
    createdAt: Number(r.created_at),
    ...(meta ? { meta } : {})
  }
}

/** 合并一次模型请求的 token 用量（费用未知保持 null，不编造）。 */
export function mergeRunUsage(prev: RunUsageSummary, delta: RunUsageSummary): RunUsageSummary {
  const costKnown = typeof prev.costUsd === 'number' || typeof delta.costUsd === 'number'
  return {
    inputTokens: prev.inputTokens + delta.inputTokens,
    outputTokens: prev.outputTokens + delta.outputTokens,
    ...(prev.cacheReadTokens !== undefined || delta.cacheReadTokens !== undefined
      ? { cacheReadTokens: (prev.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0) }
      : {}),
    ...(prev.reasoningTokens !== undefined || delta.reasoningTokens !== undefined
      ? { reasoningTokens: (prev.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0) }
      : {}),
    costUsd: costKnown ? (prev.costUsd ?? 0) + (delta.costUsd ?? 0) : null
  }
}