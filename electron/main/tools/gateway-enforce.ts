/**
 * @category 核心
 * @summary executeTool 与统一 ToolGateway / Evidence 的接线层（ADR-52）：PreToolUse 改参后裁决、前后快照与落证
 *
 * 为什么独立成文件：保持 `execute-tool.ts` 主链可读且 <800 行，同时保证 PreToolUse 修订后的最终 `params`
 * 才是策略判定与写前快照的对象；被网关拦截的调用也会落 Evidence（并产生 `tool.gateway_blocked` 事件）。
 *
 * Fail-safe 约定：
 * - `policy.mode === 'trusted'`（默认）：`evaluateToolGateway` 直接放行，且不改变任何旧交互权限行为；
 *   工具调用仍记录进 Run Evidence（每个 Run 一份完整工具轨迹）。
 * - 全局开启 `guardian` 后，若调用没有匹配到已知 Run（例如未接 Run 的外部脚本直调），默认按 guardian 执行
 *   （避免「未建模旁路」在全局守卫开启时裸奔）；已建模的可信交互 `chat` Run 按其 Run 快照放行。
 * - Evidence 采集异常只记 `console.warn` 不吞工具真实结果；但策略判定函数抛错在 guardian 下 fail-closed。
 */
import type { RunRecord } from '@shared/runtime/run'
import type { ToolResult } from './base-tool'
import type { GrantSnapshot, GuardianPolicyConfig } from '@shared/runtime/guardian'
import { resolveEffectiveMode, resolveGuardianPolicy } from '@shared/runtime/guardian'
import type { ToolRegistry } from './tool-registry'
import { currentSessionId } from '../api/session-scope'
import { evaluateToolGateway, getCurrentGatewayRun } from './tool-gateway'
import {
  collectWriteTargetPaths,
  extractCwd,
  getDefaultEvidenceService,
  safeJsonPreview,
  snapshotPath,
  type EvidenceService
} from '../runtime/evidence-store'

type BeforeSnapshots = Map<string, ReturnType<typeof snapshotPath>>

export interface GatewayPreparedContext {
  toolName: string
  runRecord: RunRecord | null
  svc: EvidenceService | null
  snapshot: GrantSnapshot
  targets: string[]
  approval: string
  gatewayCode: string
  startedAt: number
}

export type GatewayPreResult =
  | { allowed: true; prep: GatewayPreparedContext }
  | { allowed: false; result: ToolResult }

function readGuardianCfg(registry: ToolRegistry): GuardianPolicyConfig | undefined {
  const cfg = registry.ctx.config as { guardian?: GuardianPolicyConfig } | undefined
  return cfg?.guardian
}

export function runGatewayBeforeExecution(
  name: string,
  params: Record<string, unknown>,
  behavior: { readOnly: boolean },
  registry: ToolRegistry,
  toolMetaCaps?: readonly string[],
  /** 合并工具本次 action 对应的旧工具 id（守卫名单按旧名写的规则一并对照） */
  toolAliases?: readonly string[]
): GatewayPreResult {
  const startedAt = Date.now()
  const svc = getDefaultEvidenceService()
  const gwRun = getCurrentGatewayRun()
  const sid = currentSessionId() ?? registry.ctx.sessionId ?? undefined

  let runRecord: RunRecord | null = null
  if (svc) {
    if (gwRun?.runId) runRecord = svc.getRun(gwRun.runId)
    if (!runRecord) runRecord = svc.findActiveRunForSession([sid, gwRun?.sessionId, registry.ctx.taskId ? `workflow:${registry.ctx.taskId}` : undefined])
  }

  const guardianCfg = readGuardianCfg(registry)
  let snapshot: GrantSnapshot
  if (svc && runRecord) {
    snapshot = svc.ensureGrantSnapshot(runRecord, guardianCfg, gwRun?.forceMode)
  } else {
    const policy = resolveGuardianPolicy(guardianCfg)
    // 全局 guardian 且未归属到 Run 的调用默认按 guardian 执行（防未建模旁路）
    const fallbackForce: 'guardian' | undefined =
      policy.mode === 'guardian' && !gwRun?.forceMode ? 'guardian' : undefined
    const eff = resolveEffectiveMode(policy, {
      runKind: undefined,
      ...(gwRun?.forceMode ? { forceMode: gwRun.forceMode } : fallbackForce ? { forceMode: fallbackForce } : {})
    })
    snapshot = {
      id: `gs_anon_${startedAt}`,
      mode: policy.mode,
      effectiveMode: eff.effectiveMode,
      capturedAt: startedAt,
      source: fallbackForce ? 'explicit-force' : eff.source,
      config: policy
    }
  }

  let decision: ReturnType<typeof evaluateToolGateway>
  try {
    decision = evaluateToolGateway({
      toolName: name,
      params,
      behaviorReadOnly: behavior.readOnly,
      snapshot,
      ...(registry.ctx.resolvePath ? { resolvePath: registry.ctx.resolvePath } : {}),
      ...(toolMetaCaps ? { caps: toolMetaCaps } : {}),
      ...(toolAliases && toolAliases.length > 0 ? { aliases: toolAliases } : {})
    })
  } catch (err) {
    // 守卫判定自身异常：守卫模式失败关闭，可信模式不阻断既有工具链
    if (snapshot.effectiveMode === 'guardian') {
      decision = { allowed: false, code: 'guardian-eval-error', reason: `守卫策略判定异常已拒绝（fail-closed）：${(err as Error).message}`, approval: 'guardian-blocked' }
    } else {
      decision = { allowed: true, code: 'trusted-eval-error-bypass', approval: 'not-needed' }
    }
  }

  if (!decision.allowed) {
    if (svc && runRecord) {
      try {
        svc.recordGatewayBlocked({ runId: runRecord.id, toolName: name, code: decision.code, reason: decision.reason, params, startedAt })
      } catch (e) {
        console.warn('[evidence] 记录网关拦截失败:', (e as Error).message)
      }
    }
    return {
      allowed: false,
      result: { ok: false, error: `[ToolGateway:${decision.code}] ${decision.reason ?? '被自主守卫策略拒绝'}` }
    }
  }

  const targets = !behavior.readOnly
    ? collectWriteTargetPaths(name, params, registry.ctx.resolvePath ? (p: string) => registry.ctx.resolvePath?.(p) ?? p : undefined)
    : []

  return {
    allowed: true,
    prep: {
      toolName: name,
      runRecord,
      svc,
      snapshot,
      targets,
      approval: decision.approval,
      gatewayCode: decision.code,
      startedAt
    }
  }
}

export function captureGatewayBeforeSnapshots(prep: GatewayPreparedContext | undefined): BeforeSnapshots | undefined {
  if (!prep || prep.targets.length === 0 || !prep.svc) return undefined
  const map: BeforeSnapshots = new Map()
  for (const t of prep.targets) map.set(t, snapshotPath(t))
  return map
}

export function recordGatewayAfterExecution(
  prep: GatewayPreparedContext | undefined,
  params: Record<string, unknown>,
  result: ToolResult,
  beforeSnaps: BeforeSnapshots | undefined,
  executionStartedAt: number
): void {
  if (!prep || !prep.svc || !prep.runRecord) return
  const svc = prep.svc
  const runId = prep.runRecord.id
  const endedAt = Date.now()
  try {
    const artifactIds: string[] = []
    let fileChanges: ReturnType<EvidenceService['buildFileChanges']>['changes'] = []
    if (beforeSnaps && beforeSnaps.size > 0) {
      const built = svc.buildFileChanges({
        runId,
        toolName: prep.toolName,
        endedAt,
        ok: result.ok,
        before: beforeSnaps,
        targets: [...beforeSnaps.keys()]
      })
      fileChanges = built.changes
      artifactIds.push(...built.artifactIds)
    }
    let command: Parameters<EvidenceService['recordToolOutcome']>[0]['command']
    let test: Parameters<EvidenceService['recordToolOutcome']>[0]['test']
    let exitCode: number | undefined
    if (prep.toolName === 'run_command' && typeof params.command === 'string') {
      const built = svc.buildCommandAndTest({
        runId,
        command: params.command,
        ...(extractCwd(params) ? { cwd: extractCwd(params) } : {}),
        startedAt: executionStartedAt,
        endedAt,
        toolResult: result
      })
      command = built.command
      test = built.test
      artifactIds.push(...built.artifactIds)
      if (built.command.exitCode !== null) exitCode = built.command.exitCode
    }
    svc.recordToolOutcome({
      runId,
      toolCall: {
        id: `tc_${runId}_${prep.startedAt}_${Math.random().toString(36).slice(2, 8)}`,
        name: prep.toolName,
        startedAt: prep.startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - prep.startedAt),
        ok: result.ok,
        approval: prep.approval,
        gatewayCode: prep.gatewayCode,
        paramsPreview: safeJsonPreview(params, 800),
        ...(result.ok && result.data !== undefined ? { resultPreview: safeJsonPreview(result.data, 600) } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(!result.ok && result.error ? { error: result.error.slice(0, 600) } : {})
      },
      ...(fileChanges.length > 0 ? { fileChanges } : {}),
      ...(command ? { command } : {}),
      ...(test ? { test } : {}),
      artifactIds
    })
  } catch (e) {
    console.warn('[evidence] 记录工具 Evidence 失败（不影响工具结果）:', (e as Error).message)
  }
}
