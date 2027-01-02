/**
 * @category 核心
 * @summary 统一 ToolGateway 策略（ADR-52）：可信交互 / 自主守卫两档纯机械裁决 + Run ALS 上下文
 *
 * 为什么存在：方案 §7.1 要求「MCP、插件、L8、ROOM、子代理和外部 API 全部走同一个 ToolGateway，不能再有
 * 后台通道绕过审批」。本模块是策略判定的唯一纯函数入口，挂在 `executeTool` 的 PreToolUse 参数修订之后、
 * 实际执行之前（因此 Hook 改参也无法绕过；所有走 `executeTool` 与 MCP 暴露入口共享同一策略）。
 *
 * 红线纪律：
 * - `trusted`（默认）一律放行本层策略，完全保留用户既有交互权限选择，不弹新窗、不加暗闸；
 * - `guardian` 只机械执行用户在 `GuardianPolicyConfig` 中写下的规则与底线；
 * - 危险命令与只读判定直接复用 `security-engine` 的 `detect_dangerous_command` / `parseSedEditCommand` /
 *   `isReadonlyCommand` 单源函数，**不另建第二份正则表**；
 * - 系统只判定权限与边界，绝不判断 AI 任务内容「有没有意义」。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  GrantSnapshot,
  ToolGatewayDecision,
  ResolvedGuardianPolicy
} from '@shared/runtime/guardian'
import { detect_dangerous_command } from './security-engine/approval'
import { parseSedEditCommand } from './security-engine/sed-edit-parser'
import { isReadonlyCommand, isRedirectWriteIntent } from './security-engine/command-readonly'

export interface GatewayRunContext {
  runId: string
  sessionId: string
  /** 显式指定该 Run 的守卫模式（优先于全局默认 kind 推断） */
  forceMode?: 'trusted' | 'guardian'
}

const gatewayRunAls = new AsyncLocalStorage<GatewayRunContext>()

export function runWithGatewayRun<T>(ctx: GatewayRunContext, fn: () => T): T {
  return gatewayRunAls.run(ctx, fn)
}

export function getCurrentGatewayRun(): GatewayRunContext | undefined {
  return gatewayRunAls.getStore()
}

// ===== 机械判定小工具（纯函数、无 IO、无模型调用） =====

function normCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function isPathWithin(root: string, target: string): boolean {
  const r = normCase(resolve(root))
  const t = normCase(resolve(target))
  const rel = relative(r, t)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function isSensitivePath(absPath: string): boolean {
  const norm = absPath.replace(/\\/g, '/').toLowerCase()
  return (
    /(?:^|\/)\.env(?:\.[^/]+)?$/.test(norm) ||
    /(?:^|\/)(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(norm) ||
    /\.(?:pem|key|p12|pfx)$/.test(norm) ||
    /(?:^|\/)\.ssh\//.test(norm) ||
    /(?:^|\/)\.gnupg\//.test(norm) ||
    /(?:^|\/)(?:secrets?|credentials)\.(?:json|ya?ml|toml|env)$/.test(norm)
  )
}

function hostAllowed(host: string, allowlist: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return allowlist.some((raw) => {
    const d = raw.toLowerCase().trim().replace(/^\./, '')
    return d === '*' || h === d || h.endsWith('.' + d)
  })
}

/** 从工具参数与命令字符串中提取 URL 域名列表（提取失败不猜、不报错）。 */
function extractHosts(params: Record<string, unknown>, command: string | undefined): string[] {
  const urls: string[] = []
  const addUrl = (v: unknown): void => {
    if (typeof v !== 'string') return
    if (/^https?:\/\//i.test(v)) urls.push(v)
  }
  for (const k of ['url', 'uri', 'endpoint']) addUrl(params[k])
  if (Array.isArray(params.urls)) for (const u of params.urls) addUrl(u)
  if (typeof params.host === 'string' && params.host.trim()) {
    const raw = params.host.trim()
    try {
      return hostFromUrls([...urls, raw.includes('://') ? raw : `https://${raw}`])
    } catch {
      return []
    }
  }
  const cmdText = command ?? ''
  if (cmdText) {
    const matches = cmdText.match(/https?:\/\/[^\s'"`<>()]+/gi) ?? []
    urls.push(...matches)
  }
  return hostFromUrls(urls)
}

function hostFromUrls(urls: string[]): string[] {
  const hosts: string[] = []
  for (const u of urls) {
    try {
      hosts.push(new URL(u).hostname)
    } catch { /* 忽略无法解析的 URL 字符串 */ }
  }
  return hosts
}

/** 网络类工具：已知内置网络工具名或 caps 含 network。 */
const NETWORK_TOOL_NAMES = new Set([
  'web_search', 'web_extract', 'http_request', 'fetch_url', 'browser', 'Browser', 'download_file', 'web_fetch'
])

function collectPathTargets(toolName: string, params: Record<string, unknown>): Array<{ key: string; raw: string }> {
  const out: Array<{ key: string; raw: string }> = []
  for (const k of ['file_path', 'target_path', 'source_path', 'notebook_path', 'cwd']) {
    const v = params[k]
    if (typeof v === 'string' && v.trim()) out.push({ key: k, raw: v })
  }
  if (Array.isArray(params.file_paths)) {
    for (const v of params.file_paths) if (typeof v === 'string' && v.trim()) out.push({ key: 'file_paths', raw: v })
  }
  if (typeof params.path === 'string' && params.path.trim()) {
    const v = params.path.trim()
    const fileish = /^(Read|Write|Edit|Glob|Grep|LS|MoveFile|CopyFile|DeleteFile|code_intel)$/i.test(toolName)
    if (fileish || /[\\/]/.test(v) || /^[A-Za-z]:/.test(v)) out.push({ key: 'path', raw: v })
  }
  return out
}

/** 命令分段（`;` / `&&` / `||` / `|` / 换行）：拆段只用于白名单首词校验，拆严不拆松（失败关闭方向安全）。 */
function commandSegmentHeads(command: string): string[] {
  return command
    .split(/\s*(?:&&|\|\||[;|]|[\r\n]+)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      let first = s.replace(/^&\s+/, '').split(/\s+/)[0] ?? ''
      first = first.replace(/^['"]|['"]$/g, '')
      // 提取可执行名（允许 D:\tools\git.exe 或 /usr/bin/python 形式）
      const base = first.replace(/\\/g, '/').split('/').pop() ?? first
      return base.toLowerCase()
    })
}

export interface EvaluateToolGatewayInput {
  toolName: string
  params: Record<string, unknown>
  behaviorReadOnly: boolean
  snapshot: GrantSnapshot
  /** 工具真实路径解析器（`registry.ctx.resolvePath`），保证网关判定的路径与工具实际读写路径一致 */
  resolvePath?: (p: string) => string
  caps?: readonly string[]
  /** 本次调用对照工具名单时一并匹配的名字（合并工具的 action 对应的旧工具 id，见 merge-map mergedCallRules） */
  aliases?: readonly string[]
}

/**
 * 统一 ToolGateway 纯策略裁决（同步、无副作用、不弹窗、不调用任何模型）。
 * 结果决定「是否放行」以及 Evidence 中的 `approval` 标注。
 */
export function evaluateToolGateway(input: EvaluateToolGatewayInput): ToolGatewayDecision {
  const { toolName, params, behaviorReadOnly, snapshot, caps } = input
  const policy: ResolvedGuardianPolicy = snapshot.config
  const toolLower = toolName.toLowerCase()
  // 合并工具：新旧名一起对照用户名单（按旧名写的 deny/require-approval 不能因合并而失效）
  const toolNames = [toolLower, ...(input.aliases ?? []).map((a) => a.toLowerCase())]

  if (snapshot.effectiveMode !== 'guardian') {
    return { allowed: true, code: 'trusted-mode', approval: 'not-needed' }
  }

  // 1. 用户显式 deny 工具名单（最高优先，autoApproveTools 不能放宽显式 deny）
  if (toolNames.some((n) => policy.denyTools.includes(n))) {
    return { allowed: false, code: 'guardian-tool-denied', reason: `工具 ${toolName} 在用户守卫 denyTools 名单中`, approval: 'guardian-blocked', matchedRule: 'denyTools' }
  }

  const resolveP = (raw: string): string => {
    try {
      return input.resolvePath ? input.resolvePath(raw) : resolve(raw)
    } catch {
      return resolve(raw)
    }
  }

  // 2. 文件路径边界：敏感文件隔离 → denyPaths → workspaceRoots 工作区边界
  const pathTargets = collectPathTargets(toolName, params)
  for (const { raw } of pathTargets) {
    const abs = resolveP(raw)
    if (policy.sensitiveIsolation && isSensitivePath(abs)) {
      const allowedByUser = policy.allowSensitivePaths.some((p) => {
        const a = normCase(abs)
        const al = normCase(resolveP(p))
        return a.includes(normCase(p)) || isPathWithin(al, a) || a === al
      })
      if (!allowedByUser) {
        return { allowed: false, code: 'guardian-sensitive-file', reason: `敏感文件隔离拦截（.env/私钥/.ssh 等）：${abs}；如确需访问请在 guardian.allowSensitivePaths 中显式放宽`, approval: 'guardian-blocked', matchedRule: 'sensitiveIsolation' }
      }
    }
    const absLower = normCase(abs)
    if (policy.denyPaths.some((dp) => absLower.includes(dp) || isPathWithin(resolveP(dp), abs))) {
      return { allowed: false, code: 'guardian-path-denied', reason: `路径命中用户守卫 denyPaths：${abs}`, approval: 'guardian-blocked', matchedRule: 'denyPaths' }
    }
    const isWriteTarget = !behaviorReadOnly && (pathTargets.length === 0 || raw !== params.cwd)
    const mustCheckRoot = isWriteTarget || policy.restrictReadsOutsideWorkspace
    if (mustCheckRoot && policy.workspaceRoots.length > 0) {
      const inWorkspace = policy.workspaceRoots.some((root) => isPathWithin(resolveP(root), abs))
      const inAllowExtra = policy.allowPaths.some((root) => isPathWithin(resolveP(root), abs))
      if (!inWorkspace && !inAllowExtra) {
        return {
          allowed: false,
          code: 'guardian-workspace-outside',
          reason: `目标路径不在守卫工作区范围内：${abs}（允许根：${policy.workspaceRoots.join(', ')}）；如确需写入请在 guardian.allowPaths 或 workspaceRoots 中配置`,
          approval: 'guardian-blocked',
          matchedRule: 'workspaceRoots'
        }
      }
    }
  }

  // 3. 网络策略
  const commandStr = typeof params.command === 'string' ? params.command : undefined
  const isNetworkTool = (caps && caps.includes('network')) || NETWORK_TOOL_NAMES.has(toolName)
  if (policy.networkPolicy !== 'allow') {
    const hosts = extractHosts(params, commandStr)
    if (policy.networkPolicy === 'deny') {
      if (isNetworkTool || hosts.length > 0) {
        return { allowed: false, code: 'guardian-network-denied', reason: `用户守卫网络策略为 deny，拒绝网络工具/请求 ${toolName}`, approval: 'guardian-blocked', matchedRule: 'networkPolicy:deny' }
      }
    } else if (hosts.length > 0) {
      for (const h of hosts) {
        if (!hostAllowed(h, policy.networkAllowlist)) {
          return { allowed: false, code: 'guardian-network-host-denied', reason: `目标域名 ${h} 不在守卫 networkAllowlist 白名单中`, approval: 'guardian-blocked', matchedRule: 'networkAllowlist' }
        }
      }
    }
  }

  // 4. 命令策略（复用 security-engine 单源危险检测，不重复维护命令正则）
  if (commandStr && (toolName === 'run_command' || toolName === 'command' || params.command !== undefined)) {
    const cmd = commandStr
    const cmdLower = cmd.toLowerCase()
    if (policy.commandDeny.some((d) => cmdLower.includes(d))) {
      return { allowed: false, code: 'guardian-command-denied', reason: `命令包含用户守卫 commandDeny 禁止子串`, approval: 'guardian-blocked', matchedRule: 'commandDeny' }
    }
    const findings = detect_dangerous_command(cmd)
    const critical = findings.find((f) => f.severity === 'critical')
    if (critical) {
      // 守卫模式下即使 tool config 开启了 aiSelfJudgment 也绝不放行 critical 硬线
      return { allowed: false, code: 'guardian-command-critical', reason: `命令命中 critical 危险硬线（${critical.message}），守卫模式拒绝执行`, approval: 'guardian-blocked', matchedRule: 'critical' }
    }
    const sed = parseSedEditCommand(cmd)
    if (sed.inPlace && sed.dangerous) {
      return { allowed: false, code: 'guardian-command-sed-dangerous', reason: `sed 原地危险编辑（${sed.reason ?? '未知'}），守卫模式拒绝执行`, approval: 'guardian-blocked', matchedRule: 'sedDangerous' }
    }

    const allowSet = new Set(policy.commandAllowlist)
    if (allowSet.size > 0) {
      const heads = commandSegmentHeads(cmd)
      const allAllowed = heads.length > 0 && heads.every((h) => allowSet.has(h))
      // 用户显式将可执行名写入 commandAllowlist 即视为预授权（critical 与 sed 危险硬线已在上方提前拦截）
      if (!allAllowed) {
        return {
          allowed: false,
          code: 'guardian-command-not-in-allowlist',
          reason: `命令段可执行名未全部命中守卫 commandAllowlist（${heads.join(', ')} 不在 ${policy.commandAllowlist.join(', ')} 内）。请在 guardian.commandAllowlist 预授权后重试`,
          approval: 'guardian-blocked',
          matchedRule: 'commandAllowlist'
        }
      }
      return { allowed: true, code: 'guardian-command-allowlisted', approval: 'auto-allowed-by-policy', matchedRule: 'commandAllowlist' }
    }

    // 无 commandAllowlist 时的策略模式
    const redirectWrite = isRedirectWriteIntent(cmd)
    const highHits = findings.filter((f) => f.severity === 'high' || f.type === 'exec_flag').length
    const readonlySafe = isReadonlyCommand(cmd).readonly && !redirectWrite && highHits === 0
    if (readonlySafe) {
      return { allowed: true, code: 'guardian-command-readonly', approval: 'auto-allowed-by-policy', matchedRule: 'readonly' }
    }
    if (policy.commandApprovalRequired) {
      return {
        allowed: false,
        code: 'guardian-command-approval-required',
        reason: `无人值守守卫模式下该命令需要用户预授权（非纯只读命令或含高危/写重定向参数）。请在 guardian.commandAllowlist 加入所需命令名、或将 guardian.commandApprovalRequired 设为 false 后重试`,
        approval: 'guardian-blocked',
        matchedRule: 'commandApprovalRequired'
      }
    }
    return { allowed: true, code: 'guardian-command-policy-pass', approval: 'not-needed' }
  }

  // 5. 工具级审批要求（用户显式配置）：新旧名任一命中即需审批；任一名字被预授权即视为已授权（deny 已在上方优先）
  if (toolNames.some((n) => policy.requireApprovalTools.includes(n)) && !toolNames.some((n) => policy.autoApproveTools.includes(n))) {
    return {
      allowed: false,
      code: 'guardian-tool-approval-required',
      reason: `工具 ${toolName} 被配置为守卫模式需用户审批，当前 Run 未获用户预授权（可将工具名加入 guardian.autoApproveTools 预授权）`,
      approval: 'guardian-blocked',
      matchedRule: 'requireApprovalTools'
    }
  }

  return { allowed: true, code: 'guardian-allowed', approval: 'not-needed' }
}
