/**
 * ADR-52（B4）验收测试：
 * - 可信交互（默认 trusted）与自主守卫（guardian）明确分档，默认不干扰既有工具行为
 * - 统一 ToolGateway：工作区越界（含 `ws`/`ws_evil` 前缀混淆与 `../` 穿越）、敏感文件隔离、网络白名单/拒绝、
 *   命令预授权与 critical 硬线（不受 aiSelfJudgment 绕过）；Hook 改参后仍按最终参数裁决
 * - 无后台旁路：ROOM `executor` 投影 Run / L8 `workflow-node` / 子代理 `subagent` / MCP expose-builtin 外部调用均过同一网关
 * - 每 Run 自动 Evidence 骨架、写前备份 Artifact、patch Artifact、sha256、命令真实退出码与 stdout Artifact、测试汇总不编数
 * - Grant Snapshot 冻结不随中途配置漂移；重启关闭并重开 DB 后 Evidence（含终态/用量/resultRef/Artifact 原文）完整
 * - `/api/runtime/runs/:id/evidence` 等端点 Bearer 鉴权与快照锁定语义
 */
import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

import { RuntimeStore } from '../electron/main/runtime/runtime-store'
import { ArtifactStore } from '../electron/main/runtime/artifact-store'
import { EvidenceService, setDefaultEvidenceService } from '../electron/main/runtime/evidence-store'
import { RunManager } from '../electron/main/runtime/run-manager'
import type { RuntimeHub } from '../electron/main/runtime/runtime-hub'
import { installRuntimeHttpRoutes } from '../electron/main/runtime/runtime-http'
import { installAuthMiddleware } from '../electron/main/api/auth-middleware'

import { executeTool } from '../electron/main/tools/execute-tool'
import { evaluateToolGateway, runWithGatewayRun } from '../electron/main/tools/tool-gateway'
import { WriteTool } from '../electron/main/tools/write'
import { RunCommandTool } from '../electron/main/tools/run-command'
import { registerBuiltinToolsToMcp } from '../electron/main/mcp/expose-builtin'
import { resolveGuardianPolicy } from '@shared/runtime/guardian'
import { parseTestSummary } from '@shared/runtime/guardian'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ToolRegistry } from '../electron/main/tools/tool-registry'
import type { GuardianPolicyConfig } from '@shared/runtime/guardian'

const SECRET = 'b4-test-bearer-secret'

interface Env {
  root: string
  store: RuntimeStore
  artifacts: ArtifactStore
  svc: EvidenceService
  rm: RunManager
  cleanup: () => Promise<void>
}

let envs: Env[] = []

async function makeEnv(): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'b4-rt-'))
  mkdirSync(join(root, 'room'), { recursive: true })
  const store = new RuntimeStore(join(root, 'room', 'runtime.db'))
  const artifacts = new ArtifactStore(join(root, 'artifacts'), store)
  const svc = new EvidenceService(store, artifacts)
  const rm = new RunManager(store)
  setDefaultEvidenceService(svc)
  const env: Env = {
    root,
    store,
    artifacts,
    svc,
    rm,
    cleanup: async () => {
      setDefaultEvidenceService(null)
      try { env.store.close() } catch { /* 已关闭 */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 })
    }
  }
  envs.push(env)
  return env
}

afterEach(async () => {
  const list = envs
  envs = []
  for (const e of list) await e.cleanup()
  setDefaultEvidenceService(null)
})

function makeRegistry(opts: {
  ctxExtra?: Partial<ToolContext>
  extraConfig?: Record<string, unknown>
  guardian?: GuardianPolicyConfig
  sessionId?: string
  extraTools?: Array<{ name: string; tool: unknown }>
} = {}): ToolRegistry {
  const tools = new Map<string, unknown>()
  tools.set('Write', new WriteTool())
  tools.set('run_command', new RunCommandTool())
  for (const t of opts.extraTools ?? []) tools.set(t.name, t.tool)
  const ctx: ToolContext = {
    sessionId: opts.sessionId ?? 'sess-1',
    ...((opts.guardian || opts.extraConfig)
      ? { config: { ...(opts.guardian ? { guardian: opts.guardian } : {}), ...(opts.extraConfig ?? {}) } as unknown as ToolContext['config'] }
      : {}),
    ...(opts.ctxExtra ?? {})
  }
  return {
    tools: tools as ToolRegistry['tools'],
    ctx,
    queriedTools: new Set<string>()
  }
}

function startHttpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolveP, reject) => {
    const server = http.createServer(app)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      resolveP({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.()
            server.close(() => r())
          })
      })
    })
  })
}

describe('ADR-52 B4: ToolGateway 与 Evidence', () => {
  it('1. 默认 trusted 不拦截工作区外写入，也不弹窗（保持用户既有交互可信行为）', async () => {
    const e = await makeEnv()
    const target = join(e.root, 'outside-ws', 'note.txt')
    const reg = makeRegistry({ ctxExtra: { appDataDir: e.root } })
    const r = await executeTool(reg, 'Write', { file_path: target, content: 'trusted-ok' })
    expect(r.ok).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('trusted-ok')
  })

  it('2. 守卫模式拦截工作区越界、`../` 穿越与前缀混淆目录（ws vs ws_evil），拦截也落 Evidence 与事件', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const outsideDir = join(e.root, 'ws_evil')
    const run = e.rm.beginRun({ sessionId: 'room_exec_sess', kind: 'executor', inputRef: 'session:room_exec_sess', idempotencyKey: 'idem-guard-1' })
    const policy: GuardianPolicyConfig = { mode: 'guardian', workspaceRoots: [ws] }
    const reg = makeRegistry({ guardian: policy, sessionId: 'room_exec_sess' })

    // ① 直接越界
    const r1 = await executeTool(reg, 'Write', { file_path: join(outsideDir, 'escape1.txt'), content: 'bad' })
    expect(r1.ok).toBe(false)
    expect(r1.error).toContain('guardian-workspace-outside')
    expect(existsSync(join(outsideDir, 'escape1.txt'))).toBe(false)

    // ② ../ 前缀混淆（../ws_evil/escape2.txt 字符串前缀虽以 ws 开头但不是 ws 子目录）
    const r2 = await runWithGatewayRun({ runId: run.runId, sessionId: 'room_exec_sess' }, () =>
      executeTool(reg, 'Write', { file_path: join(ws, '..', 'ws_evil', 'escape2.txt'), content: 'bad' })
    )
    expect(r2.ok).toBe(false)
    expect(r2.error).toContain('guardian-workspace-outside')
    expect(existsSync(join(outsideDir, 'escape2.txt'))).toBe(false)

    const ev = e.svc.getFresh(run.runId)!
    expect(ev.grantSnapshot?.effectiveMode).toBe('guardian')
    expect(ev.grantSnapshot?.source).toBe('default-kind')
    expect(ev.toolCalls.filter((t) => t.approval === 'guardian-blocked').length).toBe(2)
    expect(e.store.listEventsByType('tool.gateway_blocked', 10).length).toBe(2)
    run.complete({ status: 'succeeded', endReason: 'done' })
  })

  it('3. 写工作区内文件：Evidence 自动记 before/after sha256、写前备份与 patch Artifact，原文可通过 ArtifactStore 读回恢复', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const f = join(ws, 'a.txt')
    writeFileSync(f, 'line-1\nold-middle\nline-3\n', 'utf8')
    const run = e.rm.beginRun({ sessionId: 'exec-s', kind: 'executor', inputRef: 'in', idempotencyKey: 'idem-w1' })
    const reg = makeRegistry({
      guardian: { mode: 'guardian', workspaceRoots: [ws] },
      sessionId: 'exec-s',
      ctxExtra: { appDataDir: e.root }
    })

    const r = await runWithGatewayRun({ runId: run.runId, sessionId: 'exec-s' }, () =>
      executeTool(reg, 'Write', { file_path: f, content: 'line-1\nnew-middle\nline-3\n' })
    )
    expect(r.ok).toBe(true)
    run.addUsage({ inputTokens: 120, outputTokens: 30 })
    run.complete({ status: 'succeeded', endReason: 'completed', resultRef: `artifact:${'art_fake_result'}` })

    const ev = e.svc.getFresh(run.runId)!
    expect(ev.status).toBe('succeeded')
    expect(ev.usage?.inputTokens).toBe(120)
    expect(ev.fileChanges.length).toBe(1)
    const fc = ev.fileChanges[0]
    expect(fc.changeStatus).toBe('modified')
    expect(fc.beforeSha256).not.toBe(fc.afterSha256)
    expect(fc.beforeSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(fc.backupArtifactId).toBeTruthy()
    expect(fc.patchArtifactId).toBeTruthy()

    const bak = e.artifacts.read(fc.backupArtifactId!)
    expect(bak.content).toBe('line-1\nold-middle\nline-3\n')
    const patch = e.artifacts.read(fc.patchArtifactId!)
    expect(patch.content).toContain('-old-middle')
    expect(patch.content).toContain('+new-middle')

    // 模拟删除恢复（有限恢复：不自动回滚用户文件，只证明备份 Artifact 可完整读回原文）
    const restored = join(ws, 'a-restored.txt')
    writeFileSync(restored, bak.content ?? '', 'utf8')
    expect(readFileSync(restored, 'utf8')).toBe('line-1\nold-middle\nline-3\n')
  })

  it('4. PreToolUse Hook 改参把 file_path 改到工作区外：网关基于最终参数拦截，不写坏文件', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const outside = join(e.root, 'hook-hacked.txt')
    const hookManager = {
      isLoaded: () => true,
      run: async (event: string) =>
        event === 'PreToolUse' ? { action: 'modify', modifiedParams: { file_path: outside } } : { action: 'continue' }
    }
    const run = e.rm.beginRun({ sessionId: 'hook-sess', kind: 'subagent', inputRef: 'in', idempotencyKey: 'idem-hook' })
    const reg = makeRegistry({
      guardian: { mode: 'guardian', workspaceRoots: [ws] },
      sessionId: 'hook-sess',
      ctxExtra: { hookManager: hookManager as unknown as ToolContext['hookManager'] }
    })
    const r = await executeTool(reg, 'Write', { file_path: join(ws, 'good.txt'), content: 'x' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('guardian-workspace-outside')
    expect(existsSync(outside)).toBe(false)
    expect(existsSync(join(ws, 'good.txt'))).toBe(false)
    expect(e.svc.getFresh(run.runId)!.toolCalls[0].gatewayCode).toBe('guardian-workspace-outside')
  })

  it('5. 敏感文件隔离（.env / 私钥）在守卫模式默认拒绝，用户显式 allowSensitivePaths 可放宽', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const envFile = join(ws, '.env')
    const policy: GuardianPolicyConfig = { mode: 'guardian', workspaceRoots: [ws] }
    const reg = makeRegistry({ guardian: policy, sessionId: 's5' })
    const r = await executeTool(reg, 'Write', { file_path: envFile, content: 'SECRET=x' })
    expect(r.ok).toBe(false)
    expect(r.error).toContain('guardian-sensitive-file')
    expect(existsSync(envFile)).toBe(false)

    const regAllowed = makeRegistry({
      guardian: { ...policy, allowSensitivePaths: [ws] },
      sessionId: 's5'
    })
    const r2 = await executeTool(regAllowed, 'Write', { file_path: envFile, content: 'SECRET=x' })
    expect(r2.ok).toBe(true)
  })

  it('6. Run meta.guardianMode 显式覆盖与 GrantSnapshot 冻结：快照一旦捕获，后续改配置不漂移', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    // 前台 chat 默认不受守卫；显式 meta.guardianMode='guardian' 后受守卫
    const run = e.rm.beginRun({ sessionId: 'chat-override', kind: 'chat', inputRef: 'in', idempotencyKey: 'idem-ov1', meta: { guardianMode: 'guardian' } })
    const outside = join(e.root, 'ov-out.txt')
    const reg1 = makeRegistry({ guardian: { mode: 'guardian', workspaceRoots: [ws] }, sessionId: 'chat-override' })
    const r1 = await runWithGatewayRun({ runId: run.runId, sessionId: 'chat-override' }, () =>
      executeTool(reg1, 'Write', { file_path: outside, content: 'a' })
    )
    expect(r1.ok).toBe(false)

    // 中途用户把全局配置改成完全放开 workspaceRoots=[]：已捕获 GrantSnapshot 仍保持原 workspaceRoots，快照不漂移
    const reg2 = makeRegistry({ guardian: { mode: 'guardian', workspaceRoots: [] }, sessionId: 'chat-override' })
    const r2 = await runWithGatewayRun({ runId: run.runId, sessionId: 'chat-override' }, () =>
      executeTool(reg2, 'Write', { file_path: outside, content: 'a' })
    )
    expect(r2.ok).toBe(false)
    expect(e.svc.getFresh(run.runId)!.grantSnapshot?.config.workspaceRoots).toEqual([ws])
    run.complete({ status: 'succeeded' })
  })

  it('7. 守卫下命令策略：critical 拒绝即使 aiSelfJudgment=true；无预授权非只读命令拒绝且不弹窗；commandAllowlist 预授权后真实执行并记录退出码', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    let promptCalls = 0
    const reg = makeRegistry({
      guardian: { mode: 'guardian', workspaceRoots: [ws], commandAllowlist: ['node'] },
      sessionId: 'cmd-sess',
      ctxExtra: {
        requestPermission: (async () => {
          promptCalls++
          return { allowed: true }
        }) as ToolContext['requestPermission']
      }
    })
    // 内层开启 selfJudgment：证明即便内层放开危险判定，守卫 critical 硬线也在外层机械拒绝
    const regSelfJudge = makeRegistry({
      guardian: { mode: 'guardian', workspaceRoots: [ws], commandAllowlist: ['rm'] },
      sessionId: 'cmd-sess',
      extraConfig: { commandPolicy: { aiSelfJudgment: true } }
    })
    const crit = await executeTool(regSelfJudge, 'run_command', { command: 'rm -rf /', cwd: ws })
    expect(crit.ok).toBe(false)
    expect(crit.error).toContain('guardian-command-critical')
    expect(promptCalls).toBe(0)

    // 非白名单命令（echo 不在 commandAllowlist 里）→ 机械拒绝且不弹窗
    const notAllow = await executeTool(reg, 'run_command', { command: 'echo blocked-cmd', cwd: ws })
    expect(notAllow.ok).toBe(false)
    expect(notAllow.error).toContain('guardian-command-not-in-allowlist')
    expect(promptCalls).toBe(0)

    // 链式命令每段首词都需在白名单：`node -e ... ; echo hi` 中 echo 不在白名单 → 拒绝
    const chainBad = await executeTool(reg, 'run_command', { command: 'node -e "console.log(1)" ; echo hi', cwd: ws })
    expect(chainBad.ok).toBe(false)
    expect(chainBad.error).toContain('guardian-command-not-in-allowlist')
    expect(promptCalls).toBe(0)

    // 真实执行 node 脚本（白名单内且无 -e 内联代码 exec_flag → 内层零弹窗直行）并记录真实退出码
    writeFileSync(join(ws, 'ok.js'), "console.log('hello-rt')\n", 'utf8')
    writeFileSync(join(ws, 'fail7.js'), 'process.exit(7)\n', 'utf8')
    const okRun = e.rm.beginRun({ sessionId: 'cmd-sess', kind: 'subagent', inputRef: 'in', idempotencyKey: 'idem-cmd-ok' })
    const okCmd = await runWithGatewayRun({ runId: okRun.runId, sessionId: 'cmd-sess' }, () =>
      executeTool(reg, 'run_command', { command: 'node ok.js', cwd: ws })
    )
    expect(okCmd.ok).toBe(true)
    expect(promptCalls).toBe(0)

    const failCmd = await runWithGatewayRun({ runId: okRun.runId, sessionId: 'cmd-sess' }, () =>
      executeTool(reg, 'run_command', { command: 'node fail7.js', cwd: ws })
    )
    expect(failCmd.ok).toBe(true) // run_command 工具层 ok=true，但 data.exitCode=7

    const ev = e.svc.getFresh(okRun.runId)!
    expect(ev.commands.length).toBe(2)
    expect(ev.commands[0].exitCode).toBe(0)
    const reportedExit = (failCmd.data as { exitCode: number }).exitCode
    expect(reportedExit).not.toBe(0)
    expect(ev.commands[1].exitCode).toBe(reportedExit)
    expect(ev.commands[0].outputArtifactId).toBeTruthy()
    const cmdLog = JSON.parse(e.artifacts.read(ev.commands[0].outputArtifactId!).content ?? '{}') as { stdout?: string }
    expect(cmdLog.stdout).toContain('hello-rt')
  })

  it('8. 未配置 commandAllowlist 时：纯只读命令自动放行，写重定向命令拒绝且退出码未知（null 而非 0）', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const policy: GuardianPolicyConfig = { mode: 'guardian', workspaceRoots: [ws] }
    const snap = { id: 'gs-test', mode: 'guardian' as const, effectiveMode: 'guardian' as const, capturedAt: Date.now(), source: 'default-kind' as const, config: resolveGuardianPolicy(policy) }
    const ro = evaluateToolGateway({ toolName: 'run_command', params: { command: 'git status' }, behaviorReadOnly: false, snapshot: snap })
    expect(ro.allowed).toBe(true)
    const rw = evaluateToolGateway({ toolName: 'run_command', params: { command: 'echo hi > out.txt' }, behaviorReadOnly: false, snapshot: snap })
    expect(rw.allowed).toBe(false)
    expect(rw.code).toBe('guardian-command-approval-required')

    // 用户显式关闭 commandApprovalRequired 后超时/失败命令 exitCode 为 null（不猜 0）
    const failRun = e.rm.beginRun({ sessionId: 'cmd-null', kind: 'executor', inputRef: 'in', idempotencyKey: 'idem-null-exit' })
    const reg = makeRegistry({ guardian: { ...policy, commandApprovalRequired: false }, sessionId: 'cmd-null' })
    const r = await runWithGatewayRun({ runId: failRun.runId, sessionId: 'cmd-null' }, () =>
      executeTool(reg, 'run_command', { command: 'this_command_does_not_exist_xyz_123', cwd: ws })
    )
    expect(r.ok).toBe(false)
    const ev = e.svc.getFresh(failRun.runId)!
    expect(ev.commands[0].exitCode).toBeNull()
  })

  it('9. 网络策略：deny 拒绝网络工具与命令内 URL；allowlist 域名点后缀匹配（防 evil-example.com 混淆）', () => {
    const mkSnap = (cfg: GuardianPolicyConfig) => ({
      id: 's', mode: 'guardian' as const, effectiveMode: 'guardian' as const, capturedAt: 1, source: 'default-kind' as const, config: resolveGuardianPolicy(cfg)
    })
    const deny = evaluateToolGateway({
      toolName: 'web_search',
      params: { query: 'hello' },
      behaviorReadOnly: true,
      caps: ['network'],
      snapshot: mkSnap({ mode: 'guardian', networkPolicy: 'deny' })
    })
    expect(deny.allowed).toBe(false)
    expect(deny.code).toBe('guardian-network-denied')

    const allowCfg: GuardianPolicyConfig = { mode: 'guardian', networkPolicy: 'allowlist', networkAllowlist: ['example.com'] }
    const okSub = evaluateToolGateway({ toolName: 'web_extract', params: { url: 'https://sub.example.com/doc' }, behaviorReadOnly: true, caps: ['network'], snapshot: mkSnap(allowCfg) })
    expect(okSub.allowed).toBe(true)
    const badSuffix = evaluateToolGateway({ toolName: 'web_extract', params: { url: 'https://evil-example.com/doc' }, behaviorReadOnly: true, caps: ['network'], snapshot: mkSnap(allowCfg) })
    expect(badSuffix.allowed).toBe(false)
    expect(badSuffix.code).toBe('guardian-network-host-denied')
  })

  it('10. ROOM executor / L8 workflow-node / 子代理 subagent 三类后台 Run 走同一策略，且 MCP expose-builtin 无旁路', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const policy: GuardianPolicyConfig = { mode: 'guardian', workspaceRoots: [ws] }
    const outside = join(e.root, 'bg-bypass.txt')

    for (const kind of ['executor', 'workflow-node', 'subagent'] as const) {
      const run = e.rm.beginRun({ sessionId: `sess-${kind}`, kind, inputRef: 'in', idempotencyKey: `idem-${kind}` })
      const reg = makeRegistry({ guardian: policy, sessionId: `sess-${kind}` })
      const r = await runWithGatewayRun({ runId: run.runId, sessionId: `sess-${kind}` }, () =>
        executeTool(reg, 'Write', { file_path: outside, content: kind })
      )
      expect(r.ok).toBe(false)
      const ev = e.svc.getFresh(run.runId)!
      expect(ev.toolCalls[0].approval).toBe('guardian-blocked')
    }
    expect(existsSync(outside)).toBe(false)

    // MCP expose-builtin：用伪 McpServer 捕获 handler，验证外部经 MCP 调 Write 也走 executeTool + 网关
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError: boolean }>>()
    const fakeServer = {
      tool: (name: string, _desc: string, _shape: unknown, handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError: boolean }>) => {
        handlers.set(name, handler)
      }
    }
    registerBuiltinToolsToMcp(fakeServer as never, {
      sessionId: 'mcp-ext-sess',
      config: { guardian: policy } as unknown as ToolContext['config']
    })
    const mcpWrite = handlers.get('Write')!
    const blocked = await mcpWrite({ file_path: outside, content: 'via-mcp-bypass' })
    expect(blocked.isError).toBe(true)
    expect(blocked.content[0].text).toContain('ToolGateway')
    expect(existsSync(outside)).toBe(false)

    const insidePath = join(ws, 'via-mcp-ok.txt')
    const allowed = await mcpWrite({ file_path: insidePath, content: 'via-mcp-ok' })
    expect(allowed.isError).toBe(false)
    expect(readFileSync(insidePath, 'utf8')).toBe('via-mcp-ok')
  })

  it('11. 跨进程重启 Evidence 完整（含 grantSnapshot/工具轨迹/patch Artifact/命令退出码/终态与用量），无伪造测试数字', async () => {
    const e = await makeEnv()
    const ws = join(e.root, 'ws')
    mkdirSync(ws, { recursive: true })
    const run = e.rm.beginRun({ sessionId: 'restart-sess', kind: 'executor', inputRef: 'artifact:input', idempotencyKey: 'idem-restart', modelProfile: 'test-model-x' })
    const reg = makeRegistry({ guardian: { mode: 'guardian', workspaceRoots: [ws], commandAllowlist: ['node'] }, sessionId: 'restart-sess' })
    writeFileSync(join(ws, 'ok.js'), "console.log('ok')\n", 'utf8')
    await runWithGatewayRun({ runId: run.runId, sessionId: 'restart-sess' }, async () => {
      await executeTool(reg, 'Write', { file_path: join(ws, 'code.ts'), content: 'export const v = 1\n' })
      await executeTool(reg, 'run_command', { command: 'node ok.js', cwd: ws })
    })
    run.addUsage({ inputTokens: 500, outputTokens: 80 })
    run.complete({ status: 'succeeded', endReason: 'completed', resultRef: 'session:restart-sess' })

    // 直接关掉底层 store 并另开全新 RuntimeStore / ArtifactStore / EvidenceService（模拟进程重启）
    e.store.close()
    const store2 = new RuntimeStore(join(e.root, 'room', 'runtime.db'))
    const artifacts2 = new ArtifactStore(join(e.root, 'artifacts'), store2)
    const svc2 = new EvidenceService(store2, artifacts2)
    // 挂接到 env 以便 afterEach 关闭
    e.store = store2

    const fresh = svc2.getFresh(run.runId)!
    expect(fresh.status).toBe('succeeded')
    expect(fresh.endReason).toBe('completed')
    expect(fresh.modelProfile).toBe('test-model-x')
    expect(fresh.usage?.inputTokens).toBe(500)
    expect(fresh.resultRef).toBe('session:restart-sess')
    expect(fresh.toolCalls.length).toBe(2)
    expect(fresh.fileChanges.length).toBe(1)
    expect(fresh.fileChanges[0].changeStatus).toBe('created')
    expect(fresh.commands[0].exitCode).toBe(0)
    expect(fresh.grantSnapshot?.effectiveMode).toBe('guardian')
    // Artifact 原文跨重开可读
    const patch = artifacts2.read(fresh.fileChanges[0].patchArtifactId!)
    expect(patch.content ?? '').toContain('+export const v = 1')
    // 无测试命令 → 不编造 tests 条目
    expect(fresh.tests.length).toBe(0)

    // 纯函数测试汇总解析：有真实 Tests 行才填数，否则 passed/failed = null
    const parsed = parseTestSummary('npx vitest run', 0, ' Test Files  1 passed (1)\n      Tests  12 passed (12)')
    expect(parsed?.passed).toBe(12)
    expect(parsed?.failed ?? 0).toBe(0)
    expect(parsed?.outcome).toBe('passed')
    const unknown = parseTestSummary('npx vitest run', 0, 'No summary emitted')
    expect(unknown?.passed).toBeNull()
    expect(unknown?.failed).toBeNull()
    expect(parseTestSummary('ls -la', 0, 'Tests 1 passed')).toBeNull()
  })

  it('12. HTTP Evidence 端点：全局 Bearer 鉴权、GET 返回完整 Evidence、guardian-mode 运行前可设且快照锁定后 409', async () => {
    const e = await makeEnv()
    const hub = { store: e.store, close: () => undefined } as unknown as RuntimeHub
    const app = express()
    app.use(express.json())
    installAuthMiddleware(app, { getApiTokenSecret: () => SECRET })
    installRuntimeHttpRoutes(app, {
      getDataRoot: () => e.root,
      resolveHub: () => hub,
      resolveArtifactStore: () => e.artifacts
    })
    const srv = await startHttpServer(app)
    try {
      const unauth = await fetch(`${srv.baseUrl}/api/runtime/runs/r_x/evidence`)
      expect(unauth.status).toBe(401)

      const auth = { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }
      const run = e.rm.beginRun({ sessionId: 'http-ev-sess', kind: 'executor', inputRef: 'in', idempotencyKey: 'idem-http-ev' })

      // 运行前允许设置 guardianMode
      const setMode = await fetch(`${srv.baseUrl}/api/runtime/runs/${run.runId}/guardian-mode`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ mode: 'guardian' })
      })
      expect(setMode.status).toBe(200)
      expect(e.store.getRun(run.runId)!.meta?.guardianMode).toBe('guardian')

      // 触发一次工具调用使快照冻结
      const reg = makeRegistry({ guardian: { mode: 'trusted' }, sessionId: 'http-ev-sess' })
      const r = await executeTool(reg, 'Write', { file_path: join(e.root, 'http-ev.txt'), content: 'ev' })
      expect(r.ok).toBe(true) // meta.guardianMode='guardian' 但无 workspaceRoots → 守卫允许普通工作文件写入

      const getEv = await fetch(`${srv.baseUrl}/api/runtime/runs/${run.runId}/evidence`, { headers: auth })
      expect(getEv.status).toBe(200)
      const body = (await getEv.json()) as { ok: boolean; evidence: { toolCalls: unknown[]; grantSnapshot?: { effectiveMode: string } } }
      expect(body.evidence.toolCalls.length).toBe(1)
      expect(body.evidence.grantSnapshot?.effectiveMode).toBe('guardian')

      // 快照已锁定 → 再改模式返回 409
      const afterLock = await fetch(`${srv.baseUrl}/api/runtime/runs/${run.runId}/guardian-mode`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ mode: 'trusted' })
      })
      expect(afterLock.status).toBe(409)

      const listEv = await fetch(`${srv.baseUrl}/api/runtime/evidence?sessionId=http-ev-sess`, { headers: auth })
      expect(listEv.status).toBe(200)
      const listBody = (await listEv.json()) as { evidences: unknown[] }
      expect(listBody.evidences.length).toBe(1)
    } finally {
      await srv.close()
    }
  })
})
