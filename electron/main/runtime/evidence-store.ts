/**
 * @category 核心
 * @summary Evidence / ChangeSet 采集与持久化（ADR-52）：每 Run 自动建骨架、工具调用与文件备份/patch、命令与测试
 *
 * 为什么存在：方案 §7.2 要求每个 Run 自动产一份 Evidence（输入/模型/用量/终态、工具调用与审批、
 * 修改文件 before/after hash 与 patch/备份引用、命令与退出码、测试汇总、结果引用），且**重启后证据完整**。
 *
 * 实现要点：
 * - 骨架由 `RuntimeStore` 在**创建 Run 的同一 SQLite 事务**里写入 `run_evidence` 表（原生与投影 Run 全覆盖）；
 * - 每次工具完成即同步读-改-写落库（同步块内无 await，单线程原子），进程中途崩溃也保留已发生步骤；
 * - 修改前文件备份与文本 patch 存为不可变 Artifact（`ArtifactStore` 自带 sha256 校验），Evidence 只存引用，
 *   数据库体积可控且内容永不丢；
 * - 读取时合并 `runs` 表最新 `status/endReason/usage/resultRef/cleanupPending`，重启后终态与费用始终准确；
 * - **绝不执行 git commit / push**，也不替用户做任何自动回滚。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { RunRecord } from '@shared/runtime/run'
import type {
  EvidenceCommand,
  EvidenceFileChange,
  EvidenceTestSummary,
  EvidenceToolCall,
  GrantSnapshot,
  GuardianMode,
  GuardianPolicyConfig,
  RunEvidence
} from '@shared/runtime/guardian'
import { createEmptyRunEvidence, parseTestSummary, resolveEffectiveMode, resolveGuardianPolicy } from '@shared/runtime/guardian'
import type { RuntimeStore } from './runtime-store'
import type { ArtifactStore } from './artifact-store'

const TEXT_DIFF_MAX_BYTES = 512 * 1024

interface PathSnapshot {
  exists: boolean
  isDir: boolean
  sha256: string | null
  bytes: number
  text: string | null
  binaryOrLarge: boolean
}

/** 只读采集路径快照（目录不读内容，仅标 isDir；文本 ≤512KB 才保留 text 用于 patch，避免内存/CPU 爆炸）。 */
export function snapshotPath(absPath: string): PathSnapshot {
  try {
    if (!existsSync(absPath)) return { exists: false, isDir: false, sha256: null, bytes: 0, text: null, binaryOrLarge: false }
    const st = statSync(absPath)
    if (st.isDirectory()) return { exists: true, isDir: true, sha256: null, bytes: 0, text: null, binaryOrLarge: true }
    if (!st.isFile()) return { exists: true, isDir: false, sha256: null, bytes: 0, text: null, binaryOrLarge: true }
    const buf = readFileSync(absPath)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    const isBinary = buf.subarray(0, 4096).includes(0)
    const isSmall = buf.length <= TEXT_DIFF_MAX_BYTES
    return {
      exists: true,
      isDir: false,
      sha256,
      bytes: buf.length,
      text: isSmall && !isBinary ? buf.toString('utf8') : null,
      binaryOrLarge: !isSmall || isBinary
    }
  } catch {
    return { exists: existsSync(absPath), isDir: false, sha256: null, bytes: 0, text: null, binaryOrLarge: true }
  }
}

/** 确定性行级 diff（公共前缀 + 公共后缀裁剪，只输出变化片段与 2 行上下文；复杂度 O(行数)）。 */
export function buildLineDiff(beforeText: string, afterText: string, label: string): string {
  const a = beforeText.split('\n')
  const b = afterText.split('\n')
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let post = 0
  while (post < a.length - pre && post < b.length - pre && a[a.length - 1 - post] === b[b.length - 1 - post]) post++
  const ctxStart = Math.max(0, pre - 2)
  const lines: string[] = [
    `--- ${label} (before)`,
    `+++ ${label} (after)`,
    `@@ -${ctxStart + 1} +${ctxStart + 1} @@ (file lines: ${a.length} -> ${b.length})`
  ]
  for (let i = ctxStart; i < pre; i++) lines.push(` ${a[i]}`)
  const remCount = Math.max(0, a.length - post - pre)
  const addCount = Math.max(0, b.length - post - pre)
  for (let i = 0; i < remCount; i++) lines.push(`-${a[pre + i]}`)
  for (let i = 0; i < addCount; i++) lines.push(`+${b[pre + i]}`)
  for (let i = 0; i < 2; i++) {
    const idx = a.length - post + i
    if (idx < a.length) lines.push(` ${a[idx]}`)
  }
  return lines.join('\n')
}

function safeJsonPreview(value: unknown, maxChars: number): string {
  try {
    const s = JSON.stringify(value)
    return s.length > maxChars ? s.slice(0, maxChars) + `…(共${s.length}字符)` : s
  } catch {
    return String(value).slice(0, maxChars)
  }
}

export { safeJsonPreview }

export class EvidenceService {
  constructor(
    private readonly store: RuntimeStore,
    private readonly artifacts: ArtifactStore
  ) {}

  getRun(runId: string): RunRecord | null {
    return this.store.getRun(runId)
  }

  /** 兜底按会话/委托归属查找当前非终态 Run（无 ALS 显式 runId 的后台入口用）。 */
  findActiveRunForSession(sessionCandidates: Array<string | undefined>): RunRecord | null {
    const keys = sessionCandidates.filter((s): s is string => Boolean(s && s.trim()))
    if (keys.length === 0) return null
    const nonTerminal = this.store.listNonTerminalRuns()
    for (const k of keys) {
      const exact = nonTerminal.filter((r) => r.sessionId === k).sort((a, b) => b.createdAt - a.createdAt)[0]
      if (exact) return exact
      const byMeta = nonTerminal
        .filter((r) => r.meta?.delegationId === k || r.meta?.assignmentId === k)
        .sort((a, b) => b.createdAt - a.createdAt)[0]
      if (byMeta) return byMeta
    }
    return null
  }

  /** 读取（必要时补建骨架）并固定该 Run 的授权快照（一旦写入永不改写，保证快照与审计事实一致）。 */
  ensureGrantSnapshot(run: RunRecord, cfg?: GuardianPolicyConfig, forceMode?: GuardianMode): GrantSnapshot {
    const existing = this.store.getRunEvidence(run.id)
    if (existing?.grantSnapshot) return existing.grantSnapshot
    const policy = resolveGuardianPolicy(cfg)
    const eff = resolveEffectiveMode(policy, { runKind: run.kind, meta: run.meta, ...(forceMode ? { forceMode } : {}) })
    const snap: GrantSnapshot = {
      id: `gs_${run.id}_${Date.now()}`,
      mode: policy.mode,
      effectiveMode: eff.effectiveMode,
      capturedAt: Date.now(),
      source: eff.source,
      config: policy
    }
    const base = existing ?? createEmptyRunEvidence(run)
    this.store.saveRunEvidence({ ...base, grantSnapshot: snap, updatedAt: Date.now() })
    return snap
  }

  /** 同步追加一次工具执行结果到 Evidence（内部无 await，单线程原子读改写）。 */
  recordToolOutcome(input: {
    runId: string
    toolCall: EvidenceToolCall
    fileChanges?: EvidenceFileChange[]
    command?: EvidenceCommand
    test?: EvidenceTestSummary
    artifactIds?: string[]
  }): void {
    const run = this.store.getRun(input.runId)
    if (!run) return
    const cur = this.store.getRunEvidence(input.runId) ?? createEmptyRunEvidence(run)
    const arts = new Set(cur.artifactIds)
    for (const a of input.artifactIds ?? []) arts.add(a)
    if (input.toolCall && input.toolCall.id) cur.toolCalls.push(input.toolCall)
    for (const fc of input.fileChanges ?? []) cur.fileChanges.push(fc)
    if (input.command) cur.commands.push(input.command)
    if (input.test) cur.tests.push(input.test)
    cur.artifactIds = [...arts]
    cur.updatedAt = Date.now()
    this.store.saveRunEvidence(cur)
  }

  /**
   * 对非只读文件写操作计算执行后快照与 ChangeSet（写前备份与 patch 写入不可变 Artifact）。
   * 返回产生的 fileChanges 与涉及 artifactId 列表。
   */
  buildFileChanges(input: {
    runId: string
    toolName: string
    endedAt: number
    ok: boolean
    before: Map<string, PathSnapshot>
    targets: string[]
  }): { changes: EvidenceFileChange[]; artifactIds: string[] } {
    const changes: EvidenceFileChange[] = []
    const artifactIds: string[] = []
    for (const p of input.targets) {
      const prev = input.before.get(p)
      if (!prev) continue
      const after = snapshotPath(p)
      const existedBefore = prev.exists && !prev.isDir
      const existsAfter = after.exists && !after.isDir
      const beforeSha = prev.sha256
      const afterSha = after.sha256
      if (beforeSha !== afterSha || existedBefore !== existsAfter || prev.isDir !== after.isDir) {
        const changeStatus: EvidenceFileChange['changeStatus'] =
          !input.ok
            ? 'failed-unchanged'
            : !existedBefore && existsAfter
              ? 'created'
              : existedBefore && !existsAfter
                ? 'deleted'
                : beforeSha !== afterSha
                  ? 'modified'
                  : 'unchanged'
        const item: EvidenceFileChange = {
          path: p,
          tool: input.toolName,
          endedAt: input.endedAt,
          ok: input.ok,
          existedBefore,
          existsAfter,
          beforeSha256: beforeSha,
          afterSha256: afterSha,
          beforeBytes: prev.bytes,
          afterBytes: after.bytes,
          changeStatus
        }
        if (prev.isDir || after.isDir) {
          item.note = '涉及目录变更（不读取目录字节；记录状态变化）'
        } else {
          // 原文存在且文本可用 → 写前备份进不可变 Artifact（可据此有限恢复）
          if (existedBefore && prev.text !== null) {
            const bak = this.artifacts.save(prev.text, {
              kind: 'file',
              runId: input.runId,
              sourceTool: input.toolName,
              meta: { role: 'before-backup', path: p, sha256: prev.sha256 ?? '' }
            })
            item.backupArtifactId = bak.id
            artifactIds.push(bak.id)
          }
          if (beforeSha !== afterSha) {
            if (prev.binaryOrLarge || after.binaryOrLarge || (existedBefore && prev.text === null) || (existsAfter && after.text === null)) {
              item.patchOmittedReason = existedBefore && existsAfter ? 'binary-or-over-512KB' : (existedBefore ? 'file-exists-after-deleted-or-binary' : 'patch-generated-for-text-change')
            }
            // 有前后文本则生成行级 patch
            if (prev.text !== null || after.text !== null) {
              const diff = buildLineDiff(prev.text ?? '', after.text ?? '', p)
              const pArt = this.artifacts.save(diff, {
                kind: 'file',
                runId: input.runId,
                sourceTool: input.toolName,
                meta: { role: 'patch', path: p, beforeSha256: prev.sha256 ?? null, afterSha256: after.sha256 ?? null }
              })
              item.patchArtifactId = pArt.id
              artifactIds.push(pArt.id)
            }
          }
        }
        changes.push(item)
      }
    }
    return { changes, artifactIds }
  }

  /** 采集命令结果与测试摘要（完整 stdout/stderr 存 Artifact，Evidence 只存引用与真实退出码）。 */
  buildCommandAndTest(input: {
    runId: string
    command: string
    cwd?: string
    startedAt: number
    endedAt: number
    toolResult: { ok: boolean; data?: unknown; error?: string }
  }): { command: EvidenceCommand; test?: EvidenceTestSummary; artifactIds: string[] } {
    const d = (input.toolResult.data && typeof input.toolResult.data === 'object')
      ? (input.toolResult.data as Record<string, unknown>)
      : {}
    // run_command 失败/超时时 error 内嵌部分输出；成功时 data.stdout / data.stderr
    const stdout = typeof d.stdout === 'string' ? d.stdout : ''
    const stderr = typeof d.stderr === 'string' ? d.stderr : ''
    const exitCode = typeof d.exitCode === 'number' && Number.isFinite(d.exitCode) && input.toolResult.ok ? d.exitCode : null
    const outArt = this.artifacts.save(
      JSON.stringify({ command: input.command, ok: input.toolResult.ok, exitCode, stdout, stderr, error: input.toolResult.error ?? null }, null, 2),
      { kind: 'log', runId: input.runId, sourceTool: 'run_command', meta: { role: 'command-output', exitCode } }
    )
    const artifactIds = [outArt.id]
    const cmd: EvidenceCommand = {
      command: input.command.slice(0, 2000),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      ok: input.toolResult.ok,
      exitCode,
      ...(!input.toolResult.ok && input.toolResult.error ? { error: input.toolResult.error.slice(0, 1000) } : {}),
      outputArtifactId: outArt.id
    }
    const parsed = parseTestSummary(input.command, exitCode, `${stdout}\n${stderr}`)
    const test = parsed
      ? { ...parsed, reportArtifactId: outArt.id }
      : undefined
    return { command: cmd, ...(test ? { test } : {}), artifactIds }
  }

  /** 网关机械拦截也记入 Evidence（被拒的工具调用同样属于可审计事实）并写一条事件日志。 */
  recordGatewayBlocked(input: { runId: string; toolName: string; code: string; reason?: string; params: Record<string, unknown>; startedAt: number }): void {
    this.recordToolOutcome({
      runId: input.runId,
      toolCall: {
        id: `tc_${input.runId}_${input.startedAt}_${Math.random().toString(36).slice(2, 8)}`,
        name: input.toolName,
        startedAt: input.startedAt,
        endedAt: Date.now(),
        durationMs: Math.max(0, Date.now() - input.startedAt),
        ok: false,
        approval: 'guardian-blocked',
        gatewayCode: input.code,
        paramsPreview: safeJsonPreview(input.params, 800),
        error: `${input.code}: ${(input.reason ?? '').slice(0, 300)}`
      }
    })
    try {
      this.store.appendEvent('tool.gateway_blocked', { runId: input.runId, tool: input.toolName, code: input.code }, { runId: input.runId })
    } catch { /* 事件日志失败不影响已落库的 Evidence */ }
  }

  /** 读取与当前 Run 状态实时合并后的完整 Evidence（重启后 status/endReason/usage/resultRef 依然精确）。 */
  getFresh(runId: string): RunEvidence | null {
    const run = this.store.getRun(runId)
    if (!run) return null
    const ev = this.store.getRunEvidence(runId) ?? createEmptyRunEvidence(run)
    if (!this.store.getRunEvidence(runId)) this.store.saveRunEvidence(ev)
    return {
      ...ev,
      sessionId: run.sessionId,
      inputRef: run.inputRef,
      modelProfile: run.modelProfile || ev.modelProfile,
      status: run.status,
      ...(run.endReason ? { endReason: run.endReason } : {}),
      ...(run.usage ? { usage: run.usage } : {}),
      startedAt: run.startedAt ?? ev.startedAt,
      ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
      ...(run.resultRef ? { resultRef: run.resultRef } : {}),
      cleanupPending: run.cleanupPending === true
    }
  }

  listFresh(opts: { sessionId?: string; limit?: number } = {}): RunEvidence[] {
    const runs = this.store.listRuns({
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      limit: Math.max(1, Math.min(200, opts.limit ?? 50))
    })
    const out: RunEvidence[] = []
    for (const r of runs) {
      const ev = this.getFresh(r.id)
      if (ev) out.push(ev)
    }
    return out
  }
}

// ===== 进程内默认实例绑定（server.ts 启动时注入；未注入时 executeTool 静默跳过证据落盘但仍执行策略） =====
let defaultEvidenceService: EvidenceService | null = null

export function setDefaultEvidenceService(svc: EvidenceService | null): void {
  defaultEvidenceService = svc
}

export function getDefaultEvidenceService(): EvidenceService | null {
  return defaultEvidenceService
}

/** 收集写工具的真实目标路径（与工具 `resolveToolPath` 同源；用于写前快照与写后 hash/patch）。 */
export function collectWriteTargetPaths(toolName: string, params: Record<string, unknown>, ctxResolvePath?: (p: string) => string): string[] {
  const res = (raw: string): string => (ctxResolvePath ? ctxResolvePath(raw) : resolve(raw))
  const set = new Set<string>()
  for (const k of ['file_path', 'target_path', 'notebook_path']) {
    const v = params[k]
    if (typeof v === 'string' && v.trim()) set.add(res(v))
  }
  if (Array.isArray(params.file_paths)) {
    for (const v of params.file_paths) if (typeof v === 'string' && v.trim()) set.add(res(v))
  }
  if (toolName === 'MoveFile' && typeof params.source_path === 'string' && params.source_path.trim()) {
    set.add(res(params.source_path))
  }
  return [...set]
}

/** 命令的工作目录参数提取（只读字段名 `cwd`） */
export function extractCwd(params: Record<string, unknown>): string | undefined {
  return typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : undefined
}
