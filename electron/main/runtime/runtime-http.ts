/**
 * @category 核心
 * @summary 运行时 HTTP 只读/机械控制路由（ADR-50）：`/api/runtime/*`
 *
 * 为什么存在：方案要求同一任务/Run 在 UI、HTTP/CLI 与 ROOM 看到同一状态。本模块只暴露只读查询与
 * 机械取消（不替 AI 选任务、不改目标）。刻意挂在 `/api/runtime` 而非 `/api/v1`：全局 `auth-middleware.ts`
 * 对 `/api/v1` 豁免 Bearer（交卫星网关自管鉴权），`/api/runtime` 则 100% 受全局 `Authorization: Bearer` 保护。
 * 不删理由：外部脚本与诊断工具通过它读 Task Center 同一份 SQLite 事实。
 */
import { join } from 'path'
import type { Express, Request, Response } from 'express'
import type { RunKind, RunStatus } from '@shared/runtime/run'
import type { ArtifactKind } from '@shared/runtime/artifact'
import { getRuntimeHub, type RuntimeHub } from './runtime-hub'
import { getArtifactStoreForDataRoot, type ArtifactStore } from './artifact-store'
import { ContextQueryFacade } from './query-facade'
import { aggregateRuntimeUsage } from './usage-ledger'
import { EvidenceService } from './evidence-store'

export interface RuntimeHttpDeps {
  getDataRoot: () => string | null
  /** 测试可注入自定义 hub 解析器 */
  resolveHub?: (dataRoot: string) => RuntimeHub
  /** ADR-51：可选 ArtifactStore 解析器（默认按 dataRoot 共享实例） */
  resolveArtifactStore?: (dataRoot: string) => ArtifactStore
  /** ADR-51：可选会话 index.db 路径解析（传 ownerSessionId；未注入时 /api/runtime/query/sessions 返回 503） */
  resolveIndexDbPath?: (ownerSessionId: string) => string | null
}

function clampLimit(raw: unknown, fallback = 200, max = 1000): number {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.floor(n))
}

export function installRuntimeHttpRoutes(app: Express, deps: RuntimeHttpDeps): void {
  const hubOf = (req: Request, res: Response): RuntimeHub | null => {
    const root = deps.getDataRoot()
    if (!root) {
      res.status(503).json({ ok: false, error: 'data-root-unavailable' })
      return null
    }
    return deps.resolveHub ? deps.resolveHub(root) : getRuntimeHub(join(root, 'room'))
  }

  app.get('/api/runtime/tasks', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const ownerSessionId = typeof req.query.ownerSessionId === 'string' ? req.query.ownerSessionId : undefined
    const limit = clampLimit(req.query.limit)
    res.json({ ok: true, tasks: hub.store.listTasks({ ...(ownerSessionId ? { ownerSessionId } : {}), limit }) })
  })

  app.get('/api/runtime/runs', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : undefined
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined
    const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined
    const kindRaw = typeof req.query.kind === 'string' ? (req.query.kind as RunKind) : undefined
    const limit = clampLimit(req.query.limit)
    const base = {
      ...(taskId ? { taskId } : {}),
      ...(kindRaw ? { kind: kindRaw } : {}),
      ...(sessionId ? { sessionId } : {}),
      limit: statusRaw && statusRaw.includes(',') ? 2000 : limit
    }
    let runs = hub.store.listRuns(base)
    if (statusRaw) {
      const set = new Set(statusRaw.split(',').map((s) => s.trim()) as RunStatus[])
      runs = runs.filter((r) => set.has(r.status)).slice(0, limit)
    }
    res.json({ ok: true, runs })
  })

  app.get('/api/runtime/runs/:id', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const run = hub.store.getRun(req.params.id)
    if (!run) {
      res.status(404).json({ ok: false, error: 'run-not-found' })
      return
    }
    const task = run.taskId ? hub.store.getTask(run.taskId) : null
    res.json({ ok: true, run, task })
  })

  // ADR-52：每 Run Evidence 查询（重启后仍完整；读取时合并 runs 最新 status/endReason/usage/resultRef）
  const evidenceServiceOf = (root: string, hub: RuntimeHub): EvidenceService =>
    new EvidenceService(hub.store, deps.resolveArtifactStore ? deps.resolveArtifactStore(root) : getArtifactStoreForDataRoot(root))

  app.get('/api/runtime/runs/:id/evidence', (req, res) => {
    const root = deps.getDataRoot()
    const hub = root ? (deps.resolveHub ? deps.resolveHub(root) : getRuntimeHub(join(root, 'room'))) : null
    if (!root || !hub) {
      res.status(503).json({ ok: false, error: 'data-root-unavailable' })
      return
    }
    const ev = evidenceServiceOf(root, hub).getFresh(req.params.id)
    if (!ev) {
      res.status(404).json({ ok: false, error: 'run-not-found' })
      return
    }
    res.json({ ok: true, evidence: ev })
  })

  app.get('/api/runtime/evidence', (req, res) => {
    const root = deps.getDataRoot()
    const hub = root ? (deps.resolveHub ? deps.resolveHub(root) : getRuntimeHub(join(root, 'room'))) : null
    if (!root || !hub) {
      res.status(503).json({ ok: false, error: 'data-root-unavailable' })
      return
    }
    const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim() ? req.query.sessionId : undefined
    const limit = typeof req.query.limit === 'string' && Number.isFinite(Number(req.query.limit)) ? Number(req.query.limit) : 50
    res.json({ ok: true, evidences: evidenceServiceOf(root, hub).listFresh({ ...(sessionId ? { sessionId } : {}), limit }) })
  })

  /** Run 启动前可显式指定/修改该 Run 的守卫模式（meta.guardianMode）；快照一旦落库即拒绝改写（不篡改已用授权快照）。 */
  app.post('/api/runtime/runs/:id/guardian-mode', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const mode = req.body?.mode
    if (mode !== 'guardian' && mode !== 'trusted') {
      res.status(400).json({ ok: false, error: 'invalid-mode（须为 trusted 或 guardian）' })
      return
    }
    const run = hub.store.getRun(req.params.id)
    if (!run) {
      res.status(404).json({ ok: false, error: 'run-not-found' })
      return
    }
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') {
      res.status(409).json({ ok: false, error: 'run-already-terminal' })
      return
    }
    const curEv = hub.store.getRunEvidence(run.id)
    if (curEv?.grantSnapshot) {
      res.status(409).json({ ok: false, error: 'grant-snapshot-already-locked（该 Run 授权快照已固定，不可中途改写）' })
      return
    }
    hub.store.updateRunMeta(run.id, { guardianMode: mode })
    res.json({ ok: true, run: hub.store.getRun(run.id) })
  })

  app.get('/api/runtime/events', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const afterSeq = Math.max(0, Number(req.query.afterSeq ?? 0) || 0)
    const limit = clampLimit(req.query.limit)
    res.json({ ok: true, events: hub.store.eventsAfter(afterSeq, limit) })
  })

  app.post('/api/runtime/runs/:id/cancel', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.slice(0, 120) : 'user-stopped'
    const out = hub.runManager.cancelRun(req.params.id, reason)
    if (!out.run) {
      res.status(404).json({ ok: false, error: 'run-not-found' })
      return
    }
    res.json({ ok: out.requested, run: out.run })
  })

  // ===== ADR-51：Artifact 原文读取、成本/蒸馏开销账本与统一只读查询 façade =====

  const storeOf = (res: Response): ArtifactStore | null => {
    const root = deps.getDataRoot()
    if (!root) {
      res.status(503).json({ ok: false, error: 'data-root-unavailable' })
      return null
    }
    return deps.resolveArtifactStore ? deps.resolveArtifactStore(root) : getArtifactStoreForDataRoot(root)
  }

  app.get('/api/runtime/artifacts', (req, res) => {
    const store = storeOf(res)
    if (!store) return
    const runId = typeof req.query.runId === 'string' ? req.query.runId : undefined
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined
    const kind = typeof req.query.kind === 'string' ? (req.query.kind as ArtifactKind) : undefined
    res.json({
      ok: true,
      artifacts: store.list({
        ...(runId ? { runId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(kind ? { kind } : {}),
        limit: clampLimit(req.query.limit)
      })
    })
  })

  app.get('/api/runtime/artifacts/:id', (req, res) => {
    const store = storeOf(res)
    if (!store) return
    const numOrUndef = (v: unknown): number | undefined => (typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : undefined)
    const out = store.read(req.params.id, {
      ...(numOrUndef(req.query.offset) !== undefined ? { offset: numOrUndef(req.query.offset)! } : {}),
      ...(numOrUndef(req.query.maxChars) !== undefined ? { maxChars: numOrUndef(req.query.maxChars)! } : {}),
      ...(numOrUndef(req.query.tail) !== undefined ? { tail: numOrUndef(req.query.tail)! } : {})
    })
    if (!out.ok) {
      res.status(out.error === 'artifact-not-found' ? 404 : 500).json({ ok: false, error: out.error })
      return
    }
    res.json(out)
  })

  app.get('/api/runtime/usage', (req, res) => {
    const hub = hubOf(req, res)
    if (!hub) return
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined
    const kind = typeof req.query.kind === 'string' ? (req.query.kind as RunKind) : undefined
    const runs = hub.store.listRuns({
      ...(sessionId ? { sessionId } : {}),
      ...(kind ? { kind } : {}),
      limit: clampLimit(req.query.limit, 2000, 10000)
    })
    const events = hub.store.listEventsByType('tool.distill', 20_000)
    res.json({ ok: true, usage: aggregateRuntimeUsage(runs, events) })
  })

  app.get('/api/runtime/query/artifacts', (req, res) => {
    const store = storeOf(res)
    const root = deps.getDataRoot()
    if (!store || !root) return
    const hub = deps.resolveHub ? deps.resolveHub(root) : getRuntimeHub(join(root, 'room'))
    const facade = new ContextQueryFacade(hub.store, store)
    const str = (k: string): string | undefined => (typeof req.query[k] === 'string' && (req.query[k] as string).trim() ? (req.query[k] as string) : undefined)
    const hits = facade.queryArtifacts({
      ...(str('keyword') ? { keyword: str('keyword')! } : {}),
      ...(str('runId') ? { runId: str('runId')! } : {}),
      ...(str('sessionId') ? { sessionId: str('sessionId')! } : {}),
      ...(str('kind') ? { kind: str('kind')! as ArtifactKind } : {}),
      limit: clampLimit(req.query.limit, 50, 200)
    })
    res.json({ ok: true, hits })
  })

  app.get('/api/runtime/query/sessions', (req, res) => {
    const root = deps.getDataRoot()
    const hub = root ? (deps.resolveHub ? deps.resolveHub(root) : getRuntimeHub(join(root, 'room'))) : null
    if (!hub) {
      res.status(503).json({ ok: false, error: 'data-root-unavailable' })
      return
    }
    if (!deps.resolveIndexDbPath) {
      res.status(503).json({ ok: false, error: 'session-index-resolver-unavailable' })
      return
    }
    const ownerSessionId = typeof req.query.ownerSessionId === 'string' && req.query.ownerSessionId.trim()
      ? req.query.ownerSessionId.trim()
      : 'default'
    const indexDbPath = deps.resolveIndexDbPath(ownerSessionId)
    if (!indexDbPath) {
      res.status(503).json({ ok: false, error: 'session-index-unavailable' })
      return
    }
    const sql = typeof req.query.sql === 'string' && req.query.sql.trim()
      ? req.query.sql
      : 'SELECT id, title, file_path, abs_path, updated_at, total_chars, summary FROM archives ORDER BY updated_at DESC LIMIT 50'
    let params: unknown[] = []
    if (typeof req.query.params === 'string' && req.query.params.trim()) {
      try {
        const parsed = JSON.parse(req.query.params)
        if (!Array.isArray(parsed)) throw new Error('not array')
        params = parsed
      } catch {
        res.status(400).json({ ok: false, error: 'params-must-be-json-array' })
        return
      }
    }
    const artStore = storeOf(res)
    if (!artStore) return
    const facade = new ContextQueryFacade(hub.store, artStore)
    const out = facade.querySessionsBySql({ indexDbPath, sql, params, maxRows: clampLimit(req.query.limit, 100, 200) })
    if (!out.ok) {
      res.status(400).json({ ok: false, error: out.error })
      return
    }
    res.json({ ok: true, hits: out.hits, truncated: out.truncated })
  })
}
