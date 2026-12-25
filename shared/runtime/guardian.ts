/**
 * @category 共享契约
 * @summary 自主守卫（Guardian）与每 Run Evidence / ChangeSet 契约（ADR-52）
 *
 * 为什么存在：方案 §7 要求把「可信交互模式」与「自主守卫模式」说清楚，并让每个 Run 自动产一份
 * 可跨进程重启审查的 Evidence。系统只机械执行用户写下的策略（deny、工作区、网络、命令、审批预授权），
 * 不替 AI 判断任务内容有没有意义，也不替 AI 决定下一步。
 * 不删理由：把两档模式与授权快照做成显式契约，才能防止后台通道悄悄绕过权限、证据随重启丢失。
 */
import type { RunKind, RunRecord, RunUsageSummary } from './run'

export type GuardianMode = 'trusted' | 'guardian'

/**
 * 用户守卫策略配置（`AppConfig.guardian`）。
 * 所有字段只能机械判定；未配置时默认 `mode: 'trusted'`（可信交互模式保持用户既有选择，不突增审批弹窗）。
 */
export interface GuardianPolicyConfig {
  /** 全局模式：trusted（默认）= 可信交互；guardian = 对无人值守 Run 启用自主守卫 */
  mode?: GuardianMode
  /** 全局 guardian 模式下，哪些 Run kind 视为无人值守默认受守卫保护（默认不含前台 `chat`） */
  unattendedKinds?: RunKind[]
  /** 守卫允许写入（及可选读取）的工作区根目录列表；为空 = 不额外限制目录（敏感文件隔离仍生效） */
  workspaceRoots?: string[]
  /** 允许越出 workspaceRoots 的额外显式路径/目录 */
  allowPaths?: string[]
  /** 是否连只读文件工具也限制在 workspaceRoots + allowPaths 内（默认 false：默认边界针对写操作与 cwd） */
  restrictReadsOutsideWorkspace?: boolean
  /** 额外拒绝路径（规范化路径包含匹配，大小写不敏感） */
  denyPaths?: string[]
  /** 敏感文件隔离（默认 true：私钥/.env/.ssh 等读写均拒绝，除非命中 allowSensitivePaths） */
  sensitiveIsolation?: boolean
  allowSensitivePaths?: string[]
  /** 网络策略：allow（默认）/ deny（网络工具或含 URL 请求拒绝）/ allowlist（URL 域名须命中白名单） */
  networkPolicy?: 'allow' | 'deny' | 'allowlist'
  /** 允许访问的域名（点后缀边界匹配：`example.com` 匹配 `a.example.com` 但不匹配 `evil-example.com`） */
  networkAllowlist?: string[]
  /**
   * 命令预授权可执行名/首词列表（大小写不敏感；链式命令 `;`/`&&`/`||`/`|` 的每一段首词都必须在内）。
   * 为空时不做首词白名单限制，改按命令只读/高危信号与 commandApprovalRequired 判定。
   */
  commandAllowlist?: string[]
  /** 额外禁止命令子串（小写包含匹配） */
  commandDeny?: string[]
  /**
   * 守卫下非只读/未在 commandAllowlist 中放行的命令是否必须审批（默认 true）。
   * 无人值守无用户弹窗 → 必须审批即机械拒绝 `guardian-command-approval-required`（绝不交给 AI 自批）；
   * 用户显式设为 false 表示放宽非只读命令审批（critical 硬线与 sed 危险原地编辑在守卫下仍始终拒绝）。
   */
  commandApprovalRequired?: boolean
  /** 守卫下直接拒绝的工具名列表 */
  denyTools?: string[]
  /** 守卫下必须用户审批（未预授权即机械拒绝）的工具名列表 */
  requireApprovalTools?: string[]
  /** 用户显式预授权（自动批准）的工具名列表 */
  autoApproveTools?: string[]
}

export interface ResolvedGuardianPolicy {
  mode: GuardianMode
  unattendedKinds: RunKind[]
  workspaceRoots: string[]
  allowPaths: string[]
  restrictReadsOutsideWorkspace: boolean
  denyPaths: string[]
  sensitiveIsolation: boolean
  allowSensitivePaths: string[]
  networkPolicy: 'allow' | 'deny' | 'allowlist'
  networkAllowlist: string[]
  commandAllowlist: string[]
  commandDeny: string[]
  commandApprovalRequired: boolean
  denyTools: string[]
  requireApprovalTools: string[]
  autoApproveTools: string[]
}

/** 每个 Run 启动/首次工具执行时捕获并落库的不可变授权快照。 */
export interface GrantSnapshot {
  id: string
  mode: GuardianMode
  effectiveMode: GuardianMode
  capturedAt: number
  source: 'run-meta' | 'default-kind' | 'global-trusted' | 'explicit-force'
  config: ResolvedGuardianPolicy
}

export interface ToolGatewayDecision {
  allowed: boolean
  code: string
  reason?: string
  approval: 'not-needed' | 'auto-allowed-by-policy' | 'guardian-blocked'
  matchedRule?: string
}

export interface EvidenceToolCall {
  id: string
  name: string
  startedAt: number
  endedAt: number
  durationMs: number
  ok: boolean
  approval: string
  gatewayCode?: string
  paramsPreview: string
  resultPreview?: string
  exitCode?: number
  error?: string
}

export interface EvidenceFileChange {
  path: string
  tool: string
  endedAt: number
  ok: boolean
  existedBefore: boolean
  existsAfter: boolean
  beforeSha256: string | null
  afterSha256: string | null
  beforeBytes: number
  afterBytes: number
  changeStatus: 'created' | 'modified' | 'deleted' | 'unchanged' | 'failed-unchanged'
  /** 写入/覆盖/删除前的原文备份 Artifact ID（可从 Artifact 读回恢复） */
  backupArtifactId?: string
  /** 文本行级 patch（unified 风格）Artifact ID */
  patchArtifactId?: string
  patchOmittedReason?: string
  note?: string
}

export interface EvidenceCommand {
  command: string
  cwd?: string
  startedAt: number
  endedAt: number
  ok: boolean
  exitCode: number | null
  error?: string
  outputArtifactId?: string
}

export interface EvidenceTestSummary {
  command: string
  exitCode: number | null
  /** 机械解析到的通过/失败数；解析不到为 null（不编造） */
  passed: number | null
  failed: number | null
  summaryText?: string
  reportArtifactId?: string
  outcome: 'passed' | 'failed' | 'unknown'
}

export interface RunEvidence {
  runId: string
  sessionId: string
  inputRef: string
  modelProfile: string
  grantSnapshot?: GrantSnapshot
  status: string
  endReason?: string
  usage?: RunUsageSummary
  startedAt: number
  endedAt?: number
  updatedAt: number
  toolCalls: EvidenceToolCall[]
  fileChanges: EvidenceFileChange[]
  commands: EvidenceCommand[]
  tests: EvidenceTestSummary[]
  artifactIds: string[]
  resultRef?: string
  cleanupPending: boolean
}

/** 默认视为无人值守的 Run kind（不含前台 `chat`；用户可用 `unattendedKinds` 覆盖） */
export const DEFAULT_UNATTENDED_KINDS: RunKind[] = [
  'executor',
  'subagent',
  'workflow-node',
  'memory-job',
  'system-job',
  'planner'
]

export function resolveGuardianPolicy(cfg?: GuardianPolicyConfig | null): ResolvedGuardianPolicy {
  const c = cfg ?? {}
  const uniq = (arr: readonly string[] | undefined, lower = true): string[] =>
    Array.isArray(arr)
      ? [...new Set(arr.filter((s) => typeof s === 'string' && s.trim()).map((s) => (lower ? s.trim().toLowerCase() : s.trim())))]
      : []
  return {
    mode: c.mode === 'guardian' ? 'guardian' : 'trusted',
    unattendedKinds: Array.isArray(c.unattendedKinds) && c.unattendedKinds.length > 0
      ? [...new Set(c.unattendedKinds)]
      : [...DEFAULT_UNATTENDED_KINDS],
    workspaceRoots: uniq(c.workspaceRoots, false),
    allowPaths: uniq(c.allowPaths, false),
    restrictReadsOutsideWorkspace: c.restrictReadsOutsideWorkspace === true,
    denyPaths: uniq(c.denyPaths, true),
    sensitiveIsolation: c.sensitiveIsolation !== false,
    allowSensitivePaths: uniq(c.allowSensitivePaths, false),
    networkPolicy: c.networkPolicy === 'deny' || c.networkPolicy === 'allowlist' ? c.networkPolicy : 'allow',
    networkAllowlist: uniq(c.networkAllowlist, true),
    commandAllowlist: uniq(c.commandAllowlist, true),
    commandDeny: uniq(c.commandDeny, true),
    commandApprovalRequired: c.commandApprovalRequired !== false,
    denyTools: uniq(c.denyTools, true),
    requireApprovalTools: uniq(c.requireApprovalTools, true),
    autoApproveTools: uniq(c.autoApproveTools, true)
  }
}

export function resolveEffectiveMode(
  policy: ResolvedGuardianPolicy,
  opts: { runKind?: RunKind | string; meta?: Record<string, unknown>; forceMode?: GuardianMode }
): { effectiveMode: GuardianMode; source: GrantSnapshot['source'] } {
  if (opts.forceMode) return { effectiveMode: opts.forceMode, source: 'explicit-force' }
  const m = opts.meta?.guardianMode
  if (m === 'guardian' || m === 'trusted') return { effectiveMode: m, source: 'run-meta' }
  if (policy.mode !== 'guardian') return { effectiveMode: 'trusted', source: 'global-trusted' }
  const kinds = policy.unattendedKinds as string[]
  if (opts.runKind && kinds.includes(opts.runKind)) return { effectiveMode: 'guardian', source: 'default-kind' }
  return { effectiveMode: 'trusted', source: 'default-kind' }
}

/** 建 Run 同一事务里自动生成的 Evidence 初始骨架（保证「每个 Run 自动产一份 Evidence」且重启不丢）。 */
export function createEmptyRunEvidence(run: RunRecord, grantSnapshot?: GrantSnapshot): RunEvidence {
  return {
    runId: run.id,
    sessionId: run.sessionId,
    inputRef: run.inputRef,
    modelProfile: run.modelProfile,
    ...(grantSnapshot ? { grantSnapshot } : {}),
    status: run.status,
    ...(run.endReason ? { endReason: run.endReason } : {}),
    ...(run.usage ? { usage: run.usage } : {}),
    startedAt: run.startedAt ?? run.createdAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    updatedAt: run.updatedAt,
    toolCalls: [],
    fileChanges: [],
    commands: [],
    tests: [],
    artifactIds: [],
    ...(run.resultRef ? { resultRef: run.resultRef } : {}),
    cleanupPending: run.cleanupPending === true
  }
}

/**
 * 机械识别常见测试命令并解析终端测试汇总（不编造数字）。
 * 只有命令像测试命令且输出里真实匹配到 `Tests ... passed/failed` 行时才填具体数；否则为 null。
 */
export function parseTestSummary(command: string, exitCode: number | null, outputText: string): Omit<EvidenceTestSummary, 'reportArtifactId'> | null {
  const isTest =
    /\b(?:vitest|jest|pytest|mocha|ava|playwright)\b/i.test(command) ||
    /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test(?:\s|:|$)/i.test(command) ||
    /\bcargo\s+test\b/i.test(command) ||
    /\bgo\s+test\b/i.test(command)
  if (!isTest) return null

  // 优先取最后一个 Tests 汇总行（vitest 会输出多行汇总时以最后为准）
  const lines = outputText.split(/\r?\n/).filter((l) => /\bTests\b/.test(l) && /\d+/.test(l))
  const line = lines.length > 0 ? lines[lines.length - 1] : undefined
  let passed: number | null = null
  let failed: number | null = null
  if (line) {
    const fp = line.match(/(\d+)\s+failed/i)
    const pp = line.match(/(\d+)\s+passed/i)
    if (fp) failed = Number(fp[1])
    if (pp) passed = Number(pp[1])
  }
  const outcome: EvidenceTestSummary['outcome'] =
    exitCode === 0 && (failed ?? 0) === 0
      ? 'passed'
      : (exitCode !== null && exitCode !== 0) || (failed !== null && failed > 0)
        ? 'failed'
        : 'unknown'
  return {
    command,
    exitCode,
    passed,
    failed,
    ...(line ? { summaryText: line.trim().slice(0, 300) } : {}),
    outcome
  }
}
