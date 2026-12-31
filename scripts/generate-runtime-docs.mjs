#!/usr/bin/env node
/**
 * @category 工具脚本
 * @summary 从代码真源生成「工具目录 / 入口图 / 状态机」Markdown（docs/generated/）
 *
 * 为什么存在：手工维护的工具数量、IPC/HTTP 清单和状态迁移表会在代码演进后悄悄过期。
 * 本脚本只读源码与运行时纯数据：
 * - 工具目录与 Run 状态迁移/终态/Guardian 默认无人值守 kind：用 esbuild 在内存打包纯 TS 模块后执行取值；
 * - HTTP / WebSocket / IPC 入口：确定性正则扫描 electron/main 下 .ts 源码中的注册调用。
 * 产物不含时间戳，保证 `npm run docs:generate` 与测试 `--check` 完全可重现。
 *
 * 用法：
 *   node scripts/generate-runtime-docs.mjs          # 写入 docs/generated/*.md
 *   node scripts/generate-runtime-docs.mjs --check  # 只校验不写入；有漂移则退出码 1
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GENERATED_DIR = path.join(APP_ROOT, 'docs', 'generated')

function walkTsFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out.sort()
}

function escCell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim()
}

function extractStringUnion(source, typeName) {
  const re = new RegExp(`export type ${typeName}\\s*=([\\s\\S]*?)(?:\\n\\s*\\n|\\nexport\\b)`)
  const m = source.match(re)
  if (!m) throw new Error(`无法从 run.ts 提取联合类型 ${typeName}`)
  const values = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  if (values.length === 0) throw new Error(`联合类型 ${typeName} 未匹配到任何字面量`)
  return values
}

async function loadRuntimeTruth() {
  const contents = [
    `export { ALLOWED_RUN_TRANSITIONS, TERMINAL_RUN_STATUSES, isTerminalRunStatus } from './shared/runtime/run'`,
    `export { DEFAULT_UNATTENDED_KINDS } from './shared/runtime/guardian'`,
    `export { getAllToolMetas } from './shared/tools/dynamic'`
  ].join('\n')

  const bundled = await build({
    stdin: { contents, resolveDir: APP_ROOT, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    tsconfig: path.join(APP_ROOT, 'tsconfig.node.json'),
    alias: { '@shared': path.join(APP_ROOT, 'shared') },
    logLevel: 'silent'
  })
  const code = bundled.outputFiles[0].text
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

  const runSource = fs.readFileSync(path.join(APP_ROOT, 'shared', 'runtime', 'run.ts'), 'utf8')
  const runKinds = extractStringUnion(runSource, 'RunKind')
  const runStatuses = extractStringUnion(runSource, 'RunStatus')
  const runWaitingReasons = extractStringUnion(runSource, 'RunWaitingReason')

  const transitionKeys = Object.keys(mod.ALLOWED_RUN_TRANSITIONS)
  for (const s of runStatuses) {
    if (!transitionKeys.includes(s)) throw new Error(`ALLOWED_RUN_TRANSITIONS 缺少状态 ${s}`)
  }
  const computedTerminal = transitionKeys.filter((k) => mod.ALLOWED_RUN_TRANSITIONS[k].size === 0)
  const declaredTerminal = [...mod.TERMINAL_RUN_STATUSES].sort()
  if (JSON.stringify(computedTerminal.slice().sort()) !== JSON.stringify(declaredTerminal)) {
    throw new Error(`终态声明 ${declaredTerminal} 与零出边状态 ${computedTerminal} 不一致`)
  }

  const tools = mod.getAllToolMetas()
  return {
    tools: [...tools].sort((a, b) => a.id.localeCompare(b.id)),
    transitions: mod.ALLOWED_RUN_TRANSITIONS,
    terminalStatuses: declaredTerminal,
    runKinds,
    runStatuses,
    runWaitingReasons,
    unattendedKinds: [...mod.DEFAULT_UNATTENDED_KINDS]
  }
}

function scanEntrypoints() {
  const mainDir = path.join(APP_ROOT, 'electron', 'main')
  const files = walkTsFiles(mainDir)
  const http = new Map()
  const ipc = new Map()
  const wsBranches = new Set()
  const messageListenerFiles = []
  const dynamicHttpPaths = new Set()

  for (const file of files) {
    const rel = path.relative(APP_ROOT, file).replace(/\\/g, '/')
    const src = fs.readFileSync(file, 'utf8')

    const httpRe = /\b(app|router)\.(get|post|put|delete|patch|use|all)\(\s*['"`]([^'"`]+)['"`]/g
    for (const m of src.matchAll(httpRe)) {
      const [, recv, method, routePath] = m
      if (!routePath.startsWith('/')) continue
      if (routePath.includes('${')) {
        dynamicHttpPaths.add(`${recv}.${method}("${routePath}") @ ${rel}`)
        continue
      }
      const key = `${method.toUpperCase()} ${routePath} @ ${rel}`
      http.set(key, { method: method.toUpperCase(), path: routePath, receiver: recv, file: rel })
    }

    const ipcRes = [
      /\bipcMain\.handle\(\s*['"]([^'"]+)['"]/g,
      /\bsafeHandle\(\s*(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?\s*,\s*)?['"]([^'"]+)['"]/g
    ]
    for (const re of ipcRes) {
      for (const m of src.matchAll(re)) {
        const ch = m[1]
        if (!ipc.has(ch)) ipc.set(ch, new Set())
        ipc.get(ch).add(rel)
      }
    }

    if (/\.on\(\s*['"]message['"]/.test(src)) messageListenerFiles.push(rel)
    if (rel === 'electron/main/api/ws-protocol.ts') {
      for (const m of src.matchAll(/msg\.type\s*===\s*['"]([^'"]+)['"]/g)) wsBranches.add(m[1])
    }
  }

  const httpList = [...http.values()].sort((a, b) =>
    a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.file.localeCompare(b.file)
  )
  const ipcList = [...ipc.entries()]
    .map(([channel, filesSet]) => ({ channel, files: [...filesSet].sort() }))
    .sort((a, b) => a.channel.localeCompare(b.channel))
  const wsList = [...wsBranches].sort()
  return {
    http: httpList,
    ipc: ipcList,
    wsBranches: wsList,
    messageListenerFiles: messageListenerFiles.sort(),
    dynamicHttpPaths: [...dynamicHttpPaths].sort()
  }
}

function renderToolsDoc(truth) {
  const { tools } = truth
  const byCat = new Map()
  const byRisk = new Map()
  for (const t of tools) {
    byCat.set(t.category, (byCat.get(t.category) ?? 0) + 1)
    byRisk.set(t.riskLevel, (byRisk.get(t.riskLevel) ?? 0) + 1)
  }
  const enabledCount = tools.filter((t) => t.defaultEnabled).length
  const deferredCount = tools.filter((t) => t.deferred).length

  const lines = [
    '# 工具目录（代码生成，勿手改）',
    '',
    '> 由 `npm run docs:generate` 读取 `shared/tools/dynamic.ts` 的 `getAllToolMetas()` 生成；',
    '> 修改工具元数据后请重新生成。静态目录只含内置注册工具，运行期 MCP / 插件动态注册的工具见 `getAllToolMetas()` 运行态返回值。',
    '',
    `## 汇总（自动生成口径：静态内置目录 ${tools.length} 项）`,
    '',
    `- 默认启用：${enabledCount} / ${tools.length}`,
    `- 延迟披露（deferred，默认不进 system prompt 文本清单，可经 tool_search 发现）：${deferredCount}`,
    '',
    '### 按 category 统计',
    '',
    '| category | 数量 |',
    '| --- | --- |',
    ...[...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `| \`${escCell(k)}\` | ${v} |`),
    '',
    '### 按 riskLevel 统计',
    '',
    '| riskLevel | 数量 |',
    '| --- | --- |',
    ...[...byRisk.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `| \`${escCell(k)}\` | ${v} |`),
    '',
    '## 完整工具表',
    '',
    '| id | name | category | riskLevel | 默认启用 | 延迟披露 | 默认 agents | caps | 描述 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...tools.map((t) =>
      `| \`${escCell(t.id)}\` | ${escCell(t.name)} | \`${escCell(t.category)}\` | ${escCell(t.riskLevel)} | ${t.defaultEnabled ? '是' : '否'} | ${t.deferred ? '是' : '否'} | ${(t.agents ?? []).map(escCell).join(', ')} | ${(t.caps ?? []).map((c) => `\`${escCell(c)}\``).join(', ')} | ${escCell(t.description)} |`
    ),
    ''
  ]
  return lines.join('\n')
}

function renderStateMachineDoc(truth) {
  const { runStatuses, runKinds, runWaitingReasons, transitions, terminalStatuses, unattendedKinds } = truth
  const mermaid = [
    '```mermaid',
    'stateDiagram-v2',
    ...runStatuses.flatMap((s) =>
      [...transitions[s]].sort().map((next) => `  ${s} --> ${next}`)
    ),
    '```'
  ]
  return [
    '# Run 状态机（代码生成，勿手改）',
    '',
    '> 由 `npm run docs:generate` 读取 `shared/runtime/run.ts` 的 `ALLOWED_RUN_TRANSITIONS` / `TERMINAL_RUN_STATUSES` 与 `shared/runtime/guardian.ts` 的 `DEFAULT_UNATTENDED_KINDS` 生成。',
    '',
    '## 状态集合与终态',
    '',
    `- 全部 RunStatus（${runStatuses.length} 态）：${runStatuses.map((s) => `\`${s}\``).join('、')}`,
    `- 终态（${terminalStatuses.length} 个）：${terminalStatuses.map((s) => `\`${s}\``).join('、')}`,
    `- 非终态（恢复扫描 \`listNonTerminalRuns\` 与启动恢复处理的范围）：${runStatuses.filter((s) => !terminalStatuses.includes(s)).map((s) => `\`${s}\``).join('、')}`,
    `- RunWaitingReason（\`waiting\` 态等待原因）：${runWaitingReasons.map((s) => `\`${s}\``).join('、')}`,
    '',
    '## 合法状态迁移表',
    '',
    '| 当前状态 | 可迁移到 | 说明 |',
    '| --- | --- | --- |',
    ...runStatuses.map((s) => {
      const targets = [...transitions[s]]
      const note = terminalStatuses.includes(s) ? '终态；`transitionRun` 幂等返回，不再迁移' : (targets.length ? '经 `ALLOWED_RUN_TRANSITIONS` 校验，非法迁移抛错' : '无合法迁移')
      return `| \`${s}\` | ${targets.length ? targets.map((t) => `\`${t}\``).join('、') : '（无）'} | ${note} |`
    }),
    '',
    '## Mermaid 状态图',
    '',
    ...mermaid,
    '',
    '## RunKind 与 Guardian 默认模式映射',
    '',
    '| RunKind | 默认归入无人值守 Guardian 模式 |',
    '| --- | --- |',
    ...runKinds.map((k) => `| \`${k}\` | ${unattendedKinds.includes(k) ? '是（guardian）' : '否（默认 trusted，除非用户配置或 run.meta.guardianMode 指定）'} |`),
    '',
    '> 模式优先级：`forceMode` > `run.meta.guardianMode` > 全局非 guardian 则 `trusted` > `runKind` 命中 `unattendedKinds`。详见 ADR-52。',
    ''
  ].join('\n')
}

function renderEntrypointsDoc(entries) {
  const nsCounts = new Map()
  for (const item of entries.ipc) {
    const ns = item.channel.includes(':') ? item.channel.split(':')[0] : '(unscoped)'
    nsCounts.set(ns, (nsCounts.get(ns) ?? 0) + 1)
  }
  const routesByMethod = new Map()
  for (const r of entries.http) routesByMethod.set(r.method, (routesByMethod.get(r.method) ?? 0) + 1)

  return [
    '# 入口图（代码生成，勿手改）',
    '',
    '> 由 `npm run docs:generate` 确定性扫描 `electron/main/**/*.ts` 生成：',
    '> - HTTP：`app.<method>(` 与 `router.<method>(` 首个字符串参数以 `/` 开头的调用；',
    '> - IPC：`ipcMain.handle(` 与 `safeHandle(` 通道名字面量；',
    '> - WS：`electron/main/api/ws-protocol.ts` 中 `msg.type === \'...\'` 分支与含 `.on(\'message\')` 的文件。',
    '> `router.*` 路径为路由局部路径（例如 master-router 挂载于 `/api/v1` 前缀之下，见下方 `app.use` 挂载行）。',
    '',
    '## 架构入口拓扑',
    '',
    '```text',
    '外部输入面',
    '  ├─ 渲染进程 IPC invoke ──► electron/main/ipc/handlers/*.ts + bootstrap/assembly-ipc.ts（safeHandle / ipcMain.handle）',
    '  ├─ HTTP /api 请求 ──────► api/server-assembly.ts（/api/health、/api/streams/active、/api/llm/test 等）',
    '  │                         + runtime/runtime-http.ts（/api/runtime/runs、artifacts、evidence、usage、query/*）',
    '  │                         + multi-instance/master/master-router.ts（router.*，挂载于 /api/v1 经 api/master-gateway.ts）',
    '  ├─ WebSocket 消息 ──────► api/server.ts + api/ws-protocol.ts（流式主对话、mission_start、abort、takeover 等）',
    '  ├─ MCP 工具调用 ────────► mcp/expose-builtin.ts ──► executeTool 统一执行链（ADR-52 已收拢旁路）',
    '  └─ 工具执行咽喉 ────────► tools/execute-tool.ts（计划闸/能力闸/ToolGateway 守卫/权限/Hook/Evidence）',
    '',
    '重模块按需入口（ADR-53）：',
    '  ├─ 主进程分块：multi-instance-ai / health-semantic-scan / room-runtime 等独立 chunk',
    '  └─ 渲染进程 lazy：RoomView（含 PerspectiveRoom、LAN 地图子树）、SocialBrowserPanel、SettingsPanel、',
    '     DrawerPanel 内 Skill/Workflow/Workshop/TaskCenter/Friends/ChatRooms/PublishBoard 均独立分包、首屏不预载',
    '```',
    '',
    '## 汇总（由扫描结果实时计算）',
    '',
    `- HTTP 注册项：${entries.http.length} 条（按方法：${[...routesByMethod.entries()].sort().map(([k, v]) => `${k}=${v}`).join('、')}）`,
    `- IPC invoke 通道：${entries.ipc.length} 个（去重后通道数）`,
    `- ws-protocol.ts 显式 msg.type 分支：${entries.wsBranches.length} 个`,
    `- 含 \`.on('message')\` 监听的源码文件：${entries.messageListenerFiles.length} 个`,
    '',
    '### IPC 命名空间分布',
    '',
    '| 命名空间（channel 首个 `:` 前缀） | 通道数 |',
    '| --- | --- |',
    ...[...nsCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `| \`${escCell(k)}\` | ${v} |`),
    '',
    '## HTTP 路由与挂载表',
    '',
    '| 方法 | 路径 | 接收者 | 定义文件 |',
    '| --- | --- | --- | --- |',
    ...entries.http.map((r) => `| ${r.method} | \`${escCell(r.path)}\` | \`${r.receiver}\` | \`${escCell(r.file)}\` |`),
    ...(entries.dynamicHttpPaths.length
      ? ['', '### 含模板变量的动态路径（原样列出）', '', ...entries.dynamicHttpPaths.map((x) => `- \`${escCell(x)}\``)]
      : []),
    '',
    '## WebSocket 入口',
    '',
    `### ws-protocol.ts \`msg.type === ...\` 分支（${entries.wsBranches.length}）`,
    '',
    ...entries.wsBranches.map((t) => `- \`${escCell(t)}\``),
    '',
    `### 注册 \`.on('message')\` 监听的文件（${entries.messageListenerFiles.length}）`,
    '',
    ...entries.messageListenerFiles.map((f) => `- \`${escCell(f)}\``),
    '',
    '## IPC invoke 通道清单',
    '',
    '| channel | 注册文件 |',
    '| --- | --- |',
    ...entries.ipc.map((i) => `| \`${escCell(i.channel)}\` | ${i.files.map((f) => `\`${escCell(f)}\``).join('、')} |`),
    ''
  ].join('\n')
}

export async function generateRuntimeDocs() {
  const [truth, entries] = [await loadRuntimeTruth(), scanEntrypoints()]
  const files = {
    'README.md': [
      '# 代码生成文档目录',
      '',
      '本目录文件全部由 `app/scripts/generate-runtime-docs.mjs` 自动生成，**请勿手工编辑**：',
      '',
      '- [工具目录](./工具目录.md) — 静态内置工具元数据、分类/风险等级统计与完整表',
      '- [入口图](./入口图.md) — HTTP、WebSocket、IPC 入口扫描与架构拓扑',
      '- [状态机](./状态机.md) — Run 7 态迁移表、终态、Mermaid 图与 RunKind Guardian 默认映射',
      '',
      '更新方式：在 `app/` 执行 `npm run docs:generate`；',
      '防漂移测试：`test/generated-docs-sync.test.ts` 每次跑全量 vitest 校验内容与代码真源逐字一致。',
      ''
    ].join('\n'),
    '工具目录.md': renderToolsDoc(truth),
    '入口图.md': renderEntrypointsDoc(entries),
    '状态机.md': renderStateMachineDoc(truth)
  }
  return files
}

async function main() {
  const checkOnly = process.argv.includes('--check')
  const files = await generateRuntimeDocs()
  if (checkOnly) {
    const stale = []
    for (const [name, expected] of Object.entries(files)) {
      const full = path.join(GENERATED_DIR, name)
      if (!fs.existsSync(full) || fs.readFileSync(full, 'utf8') !== expected) stale.push(name)
    }
    if (stale.length > 0) {
      console.error(`[docs:generate] 以下生成文档与代码不同步：${stale.join(', ')}。请执行 npm run docs:generate`)
      process.exit(1)
    }
    console.log(`[docs:generate] ${Object.keys(files).length} 个生成文档与代码同步`)
    return
  }
  fs.mkdirSync(GENERATED_DIR, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(GENERATED_DIR, name), content, 'utf8')
  }
  console.log(`[docs:generate] 已生成 ${Object.keys(files).length} 个文件到 docs/generated/`)
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
