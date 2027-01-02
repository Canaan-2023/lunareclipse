/**
 * 同类合并、重复删除
 * - 合并入口工具（computer/browser/workflow/set_mode/mcp/backup/self）暴露；旧工具名不再出现在前端/主工具表；
 * - memory / cache_graph（前端）/ batch_tools / web_extract 从前端工具表收起；
 * - 读写/只读/幂等/计划模式放行按 action 区分；
 * - 旧权限规则（按旧工具名写的开关）继续生效；
 * - 插件合并工具 computer 的 screenshot=true 顺手截屏、browser action 路由；
 * - 提示词/工作流模板不残留旧工具名，模板声明的工具名都存在。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'
import { TOOL_MAP, TOOL_REGISTRY } from '@shared/tools/registry'
import { getFrontendTools, getWorkflowTools, isToolEnabled } from '@shared/tools/policies'
import {
  MERGED_FROM,
  ACTION_TO_LEGACY,
  legacyToolIdsForAction,
  legacyToolTarget
} from '@shared/tools/merge-map'
import {
  isReadOnlyCall,
  isWriteCall,
  isIdempotentCall,
  isModeToolCall,
  actionBehavior
} from '@shared/tools/action-classify'
import { createToolRegistry } from '../electron/main/tools/index'
import { WorkflowTool, McpTool, BackupTool, SetModeTool } from '../electron/main/tools/merged-tools'
import { exitPlanMode, isPlanModeActive, resetPlanModeState } from '../electron/main/tools/plan-mode'
import { extractToolImagePath } from '../electron/main/api/llm/wire-images'

// 以测试文件位置为锚（R-T3）：不依赖运行测试时的 cwd
const ROOT = fileURLToPath(new URL('..', import.meta.url))

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

async function loadPluginTools(rel: string): Promise<Array<Record<string, unknown>>> {
  const url = new URL(`file:///${join(ROOT, rel).replace(/\\/g, '/')}`).href
  const mod = await import(/* @vite-ignore */ url)
  return (mod.default ?? []) as Array<Record<string, unknown>>
}

describe('工具目录合并与隐藏', () => {
  it('新合并入口在静态目录中并标记 mergedFrom；旧工具标记 mergedInto/retired', () => {
    for (const id of ['workflow', 'mcp', 'backup', 'set_mode'] as const) {
      expect(TOOL_MAP[id], `缺少合并入口 ${id}`).toBeTruthy()
      expect(TOOL_MAP[id].mergedFrom?.length, `${id} 应有 mergedFrom`).toBeGreaterThan(0)
    }
    for (const [newId, olds] of Object.entries(MERGED_FROM) as Array<[string, readonly string[]]>) {
      for (const old of olds) {
        const meta = TOOL_MAP[old]
        if (!meta) continue // 插件旧工具（mouse_* / browser_*）不在静态目录
        expect(
          meta.mergedInto === newId || meta.retired === true || meta.frontendHidden === true,
          `${old} 应标记合并入 ${newId} 或退役/隐藏`
        ).toBe(true)
      }
    }
    expect(TOOL_MAP.batch_tools.retired).toBe(true)
    expect(TOOL_MAP.web_extract.retired).toBe(true)
    expect(TOOL_MAP.memory.frontendHidden).toBe(true)
    expect(TOOL_MAP.cache_graph.frontendHidden).toBe(true)
  })

  it('前端工具表不再出现旧名/重复工具，出现合并入口', () => {
    const ids = getFrontendTools().map((t: { id: string }) => t.id)
    for (const old of [
      'memory',
      'cache_graph',
      'batch_tools',
      'web_extract',
      'workflow_define',
      'workflow_run',
      'workflow_status',
      'workflow_modify',
      'workflow_save',
      'workflow_list',
      'workflow_edit',
      'workflow_io',
      'enter_plan_mode',
      'exit_plan_mode',
      'enter_accept_edits_mode',
      'exit_accept_edits_mode',
      'enter_auto_permission_mode',
      'exit_auto_permission_mode',
      'list_mcp_resources',
      'read_mcp_resource',
      'list_mcp_prompts',
      'get_mcp_prompt',
      'mcp_list_servers',
      'backup_file',
      'restore_file',
      'kernel_inspect',
      'module_inspect',
      'hook_list',
      'context_usage',
      'config_patch',
      'app_restart'
    ]) {
      expect(ids, `前端工具表不应再暴露旧工具 ${old}`).not.toContain(old)
    }
    for (const nid of ['workflow', 'mcp', 'backup', 'set_mode']) {
      expect(ids, `前端工具表应包含合并入口 ${nid}`).toContain(nid)
    }
  })

  it('主工具注册表默认注册合并入口，不注册已合并/退役/前端隐藏的旧内置工具', () => {
    const reg = createToolRegistry({}, { toolsPolicy: {} })
    const names = Array.from(reg.tools.keys())
    expect(names).toContain('workflow')
    expect(names).toContain('mcp')
    expect(names).toContain('backup')
    expect(names).toContain('set_mode')
    for (const old of ['workflow_define', 'workflow_run', 'kernel_inspect', 'config_patch', 'app_restart', 'backup_file', 'restore_file', 'enter_plan_mode', 'batch_tools', 'web_extract', 'memory', 'cache_graph']) {
      expect(names, `主工具表不应注册旧/隐藏工具 ${old}`).not.toContain(old)
    }
  })

  it('内置插件 computer-use / headless-browser 已合并为单入口工具', () => {
    const cp = JSON.parse(
      readFileSync(join(ROOT, 'electron/main/plugins/bundled/computer-use/plugin.json'), 'utf-8')
    ) as { tools: Array<{ id: string; defaultEnabled: boolean }> }
    expect(cp.tools.map((t) => t.id)).toEqual(['computer'])
    expect(cp.tools[0].defaultEnabled).toBe(true)
    const bp = JSON.parse(
      readFileSync(join(ROOT, 'electron/main/plugins/bundled/headless-browser/plugin.json'), 'utf-8')
    ) as { tools: Array<{ id: string }> }
    expect(bp.tools.map((t) => t.id)).toEqual(['browser'])
  })

  it('记忆工作流工具表仍保留 cache_graph/记忆写入工具（仅从前端收起）', () => {
    const wfIds = getWorkflowTools().map((t: { id: string }) => t.id)
    expect(wfIds).toContain('cache_graph')
    expect(wfIds).toContain('create_memory')
    expect(wfIds).toContain('create_nng')
    expect(wfIds).not.toContain('batch_tools')
    expect(wfIds).not.toContain('web_extract')
  })
})

describe('合并工具 action 路由与错误提示', () => {
  it('缺少 / 未知 action 错误列出可选值，不静默执行', async () => {
    const cases = [new WorkflowTool(), new McpTool(), new BackupTool(), new SetModeTool()]
    for (const t of cases) {
      const missing = await t.execute({}, {})
      expect(missing.ok).toBe(false)
      expect(missing.error).toContain('action')
      const bad = await t.execute({ action: 'no_such_action' }, {})
      expect(bad.ok).toBe(false)
      expect(bad.error).toContain('未知 action')
    }
  })

  it('备份入口 action=backup 委托旧工具并做路径必填校验', async () => {
    const r = await new BackupTool().execute({ action: 'backup' }, {})
    expect(r.ok).toBe(false)
    expect(r.error ?? '').toMatch(/path|路径/)
  })

  it('workflow modify 外层 action=modify 映射旧子操作（缺实例时报实例错误而非未知 action）', async () => {
    const r = await new WorkflowTool().execute({ action: 'modify', operation: 'pause', instanceId: 'nope' }, {})
    expect(r.ok).toBe(false)
    expect(r.error ?? '').not.toContain('未知 action')
  })

  it('workflow edit 通过 operation/payload 映射旧 workflow_edit 子操作，参数表覆盖 run/list/edit 关键字段', async () => {
    const tool = new WorkflowTool()
    const names = tool.parameters.map((p) => p.name)
    expect(names).toEqual(expect.arrayContaining(['wait', 'sessionId', 'tag', 'payload', 'operation']))
    let captured: Record<string, unknown> | null = null
    const fakeManager = {
      editTemplate: (p: Record<string, unknown>) => {
        captured = { ...p }
        return { id: 'tpl-1', name: '演示', nodes: [] }
      }
    }
    const ctx = { getWorkflowManager: () => fakeManager } as never
    const r = await tool.execute(
      {
        action: 'edit',
        templateId: 'tpl-1',
        operation: 'add_node',
        payload: { id: 'n1', type: 'llm', name: '节点', config: {} }
      },
      ctx
    )
    expect(r.ok).toBe(true)
    expect(captured).toMatchObject({
      templateId: 'tpl-1',
      action: 'add_node',
      payload: { id: 'n1', type: 'llm' }
    })
    expect((captured as unknown as Record<string, unknown>).operation).toBeUndefined()

    // patch 作为 payload 别名也支持
    let captured2: Record<string, unknown> | null = null
    const ctx2 = {
      getWorkflowManager: () => ({
        editTemplate: (p: Record<string, unknown>) => {
          captured2 = { ...p }
          return { id: 'tpl-1', name: '演示', nodes: [] }
        }
      })
    } as never
    const r2 = await tool.execute(
      { action: 'edit', templateId: 'tpl-1', operation: 'rename', patch: { name: '新名字' } },
      ctx2
    )
    expect(r2.ok).toBe(true)
    expect(captured2).toMatchObject({ action: 'rename', payload: { name: '新名字' } })
  })

  it('backup action=restore 保留破坏性标记；McpTool 静态声明只读（供 ROOM 只读判定）', () => {
    expect(actionBehavior('backup', { action: 'restore' }).destructive).toBe(true)
    expect(actionBehavior('backup', { action: 'backup' }).destructive).toBe(false)
    const mcp = new McpTool()
    expect(mcp.behavior).toMatchObject({ readOnly: true, concurrencySafe: true })
    expect(mcp.behaviorFor({ action: 'list_servers' })?.readOnly).toBe(true)
  })

  it('set_mode 子类可路由 enter_plan/exit_plan（计划模式状态真实切换）', async () => {
    resetPlanModeState()
    const ctx = { sessionId: 'merge-mode-sess' } as never
    const enter = await new SetModeTool().execute({ action: 'enter_plan' }, ctx)
    expect(enter.ok).toBe(true)
    expect(isPlanModeActive('merge-mode-sess')).toBe(true)
    // 退出计划模式需要用户审批通道；无通道 fail-closed 保持计划模式
    const exit = await new SetModeTool().execute({ action: 'exit_plan' }, ctx)
    expect(exit.ok).toBe(false)
    expect(isPlanModeActive('merge-mode-sess')).toBe(true)
    exitPlanMode('merge-mode-sess')
    resetPlanModeState()
  })
})

describe('读写/只读/幂等/计划模式按 action 区分', () => {
  it('computer：截屏/屏幕信息/列窗口只读，鼠标键盘写；browser：snapshot/status 只读，navigate/click 写', () => {
    expect(isReadOnlyCall('computer', { action: 'screen_capture' })).toBe(true)
    expect(isReadOnlyCall('computer', { action: 'screen_info' })).toBe(true)
    expect(isReadOnlyCall('computer', { action: 'app_list' })).toBe(true)
    expect(isReadOnlyCall('computer', { action: 'mouse_click' })).toBe(false)
    expect(isWriteCall('computer', { action: 'mouse_click' })).toBe(true)
    expect(isWriteCall('computer', { action: 'type_text' })).toBe(true)
    expect(isWriteCall('computer', { action: 'screen_capture' })).toBe(false)

    expect(isReadOnlyCall('browser', { action: 'snapshot' })).toBe(true)
    expect(isReadOnlyCall('browser', { action: 'status' })).toBe(true)
    expect(isReadOnlyCall('browser', { action: 'navigate' })).toBe(false)
    expect(isWriteCall('browser', { action: 'navigate' })).toBe(true)
    expect(isWriteCall('browser', { action: 'snapshot' })).toBe(false)
    expect(isIdempotentCall('browser', { action: 'snapshot' })).toBe(true)
    expect(isIdempotentCall('browser', { action: 'navigate' })).toBe(false)
  })

  it('workflow / mcp / backup / self / set_mode 的 action 读写分类', () => {
    expect(isReadOnlyCall('workflow', { action: 'status' })).toBe(true)
    expect(isReadOnlyCall('workflow', { action: 'list' })).toBe(true)
    expect(isReadOnlyCall('workflow', { action: 'run' })).toBe(false)
    expect(isWriteCall('workflow', { action: 'define' })).toBe(true)
    expect(isWriteCall('workflow', { action: 'edit' })).toBe(true)
    expect(isWriteCall('workflow', { action: 'status' })).toBe(false)
    expect(isIdempotentCall('workflow', { action: 'list' })).toBe(true)

    expect(isReadOnlyCall('mcp', { action: 'list_resources' })).toBe(true)
    expect(isReadOnlyCall('mcp', { action: 'get_prompt' })).toBe(true)
    expect(isWriteCall('mcp', { action: 'read_resource' })).toBe(false)
    expect(isIdempotentCall('mcp', { action: 'list_servers' })).toBe(true)

    expect(isReadOnlyCall('backup', { action: 'backup' })).toBe(false)
    expect(isReadOnlyCall('backup', { action: 'restore' })).toBe(false)
    expect(isWriteCall('backup', { action: 'restore' })).toBe(true)

    expect(isReadOnlyCall('self', { action: 'status' })).toBe(true)
    expect(isReadOnlyCall('self', { action: 'set' })).toBe(false)
    expect(isWriteCall('self', { action: 'set' })).toBe(true)
    expect(isWriteCall('self', { action: 'restart' })).toBe(true)
    expect(isIdempotentCall('self', { action: 'status' })).toBe(true)

    expect(isReadOnlyCall('set_mode', { action: 'enter_plan' })).toBe(false)
    expect(isWriteCall('set_mode', { action: 'enter_plan' })).toBe(false)
    expect(isModeToolCall('set_mode', { action: 'enter_plan' })).toBe(true)
    expect(isModeToolCall('set_mode', { action: 'exit_auto_permission' })).toBe(true)
    expect(isModeToolCall('set_mode', { action: 'bogus' })).toBe(false)
    expect(isModeToolCall('computer', { action: 'mouse_click' })).toBe(false)
  })

  it('behaviorFor 动态声明与 actionBehavior 一致', () => {
    const wf = new WorkflowTool()
    expect(wf.behaviorFor({ action: 'status' })).toMatchObject({ readOnly: true, concurrencySafe: true })
    expect(wf.behaviorFor({ action: 'run' })).toMatchObject({ readOnly: false, concurrencySafe: false })
    expect(actionBehavior('computer', { action: 'screen_info' })).toEqual({
      readOnly: true,
      destructive: false,
      concurrencySafe: true
    })
    expect(actionBehavior('computer', { action: 'mouse_click' }).readOnly).toBe(false)
  })
})

describe('旧权限规则按旧名映射/聚合', () => {
  const policy = (entries: Record<string, boolean>): Record<string, { enabled: boolean }> =>
    Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, { enabled: v }]))

  it('legacyToolIdsForAction / legacyToolTarget 映射表', () => {
    expect(legacyToolIdsForAction('self', 'status')).toEqual([
      'kernel_inspect',
      'module_inspect',
      'hook_list',
      'context_usage'
    ])
    expect(legacyToolIdsForAction('self', 'set')).toEqual(['config_patch'])
    expect(legacyToolIdsForAction('self', 'restart')).toEqual(['app_restart'])
    expect(legacyToolIdsForAction('backup', 'restore')).toEqual(['restore_file'])
    expect(legacyToolTarget('workflow_run')).toEqual({ newTool: 'workflow', action: 'run' })
    expect(legacyToolTarget('screen_capture')).toEqual({ newTool: 'computer', action: 'screen_capture' })
    expect(legacyToolTarget('mouse_click')).toEqual({ newTool: 'computer', action: 'mouse_click' })
    expect(legacyToolTarget('browser_navigate')).toEqual({ newTool: 'browser', action: 'navigate' })
  })

  it('旧名全关闭 → 新合并工具禁用；旧名有开启 → 启用；新键显式配置优先', () => {
    expect(isToolEnabled('backup', policy({ backup_file: false, restore_file: false }))).toBe(false)
    expect(isToolEnabled('backup', policy({ backup_file: true, restore_file: false }))).toBe(true)
    expect(isToolEnabled('backup', policy({ backup_file: false, restore_file: true }))).toBe(true)
    // 新键显式关闭优先于旧键开启
    expect(isToolEnabled('backup', policy({ backup: false, backup_file: true }))).toBe(false)
    expect(isToolEnabled('backup', policy({ backup: true, backup_file: false }))).toBe(true)
    // 未配置任何新旧规则 → 默认启用
    expect(isToolEnabled('backup', {})).toBe(true)

    expect(
      isToolEnabled(
        'self',
        policy({
          kernel_inspect: false,
          module_inspect: false,
          hook_list: false,
          context_usage: false,
          config_patch: false,
          app_restart: false
        })
      )
    ).toBe(false)
    expect(isToolEnabled('self', policy({ config_patch: true }))).toBe(true)
    // 只关了一个旧动作，不应把整个 self 关掉
    expect(isToolEnabled('self', policy({ config_patch: false }))).toBe(true)

    // 插件工具旧权限聚合（computer 全部旧动作显式关闭 → 禁用；任一开启 → 启用）
    expect(
      isToolEnabled(
        'computer',
        policy({
          mouse_move: false,
          mouse_click: false,
          mouse_double_click: false,
          mouse_drag: false,
          mouse_scroll: false,
          key_press: false,
          type_text: false,
          screen_capture: false,
          screen_info: false,
          app_list: false,
          app_focus: false
        })
      )
    ).toBe(false)
    expect(isToolEnabled('computer', policy({ mouse_click: true }))).toBe(true)
  })

  it('旧工具 id 本身在策略中仍然可读（保留兼容），但目录标记合并后前端不显示', () => {
    expect(TOOL_MAP.backup_file.mergedInto).toBe('backup')
    expect(TOOL_MAP.restore_file.mergedInto).toBe('backup')
    expect(TOOL_MAP.kernel_inspect.mergedInto).toBe('self')
    expect(TOOL_MAP.config_patch.mergedInto).toBe('self')
    expect(TOOL_MAP.app_restart.mergedInto).toBe('self')
    for (const k of Object.keys(ACTION_TO_LEGACY)) {
      expect(MERGED_FROM[k], `${k} 的 ACTION_TO_LEGACY 与 MERGED_FROM 应互相覆盖`).toBeTruthy()
    }
  })

  it('合并映射三份真源一致：MERGED_FROM ↔ ACTION_TO_LEGACY ↔ 目录 mergedFrom', () => {
    // self 的只读自省旧工具聚合在 status（不在 ACTION_TO_LEGACY 单值表里）
    const statusOnly = new Set([
      'kernel_inspect',
      'module_inspect',
      'hook_list',
      'context_usage'
    ])
    for (const [newId, olds] of Object.entries(MERGED_FROM) as Array<[string, readonly string[]]>) {
      // 1) ACTION_TO_LEGACY 每个 action 的旧 id 必须落在 MERGED_FROM，且并集覆盖 MERGED_FROM
      const actionLegacy = Object.values(ACTION_TO_LEGACY[newId] ?? {})
      const actionSet = new Set(actionLegacy)
      for (const oldId of actionLegacy) {
        expect(olds, `${newId}: ACTION_TO_LEGACY 含 MERGED_FROM 未列的 ${oldId}`).toContain(oldId)
      }
      const missingFromAction = olds.filter(
        (o) => !actionSet.has(o) && !(newId === 'self' && statusOnly.has(o))
      )
      expect(
        missingFromAction,
        `${newId}: MERGED_FROM 中旧名未映射到 ACTION_TO_LEGACY/status 聚合`
      ).toEqual([])
      // 2) 静态目录若登记了 mergedFrom，必须与 MERGED_FROM 同集合
      const meta = TOOL_MAP[newId] as { mergedFrom?: readonly string[] } | undefined
      if (meta?.mergedFrom) {
        expect([...meta.mergedFrom].sort(), `${newId}: 目录 mergedFrom 与 MERGED_FROM 不一致`).toEqual(
          [...olds].sort()
        )
      }
    }
  })
})

describe('插件合并工具的行为（computer screenshot / browser action）', () => {
  it('computer：截屏结果可被 wire 识别为图片；点击带 screenshot=true 顺手截屏返回新图', async () => {
    const tools = await loadPluginTools('electron/main/plugins/bundled/computer-use/tools.js')
    const computer = tools[0] as {
      name: string
      execute(params: Record<string, unknown>, ctx?: unknown): Promise<Record<string, unknown>>
    }
    expect(computer.name).toBe('computer')
    const calls: string[] = []
    const fakeSi = {
      captureScreen: async () => {
        calls.push('capture')
        return { ok: true, imagePath: 'C:/tmp/shot1.png', data: { width: 800, height: 600 } }
      },
      mouseClick: (x: number, y: number) => {
        calls.push(`click:${x},${y}`)
        return { ok: true, data: { clicked: true } }
      }
    }
    const ctx = { getSystemInput: () => fakeSi }

    const shot = await computer.execute({ action: 'screen_capture' }, ctx)
    expect(shot.ok).toBe(true)
    expect(
      extractToolImagePath('computer', JSON.stringify(shot))
    ).toBe('C:/tmp/shot1.png')

    const click = await computer.execute(
      { action: 'mouse_click', x: 10, y: 20, screenshot: true },
      ctx
    )
    expect(click.ok).toBe(true)
    expect(calls).toContain('click:10,20')
    expect((click as { imagePath?: string }).imagePath).toBe('C:/tmp/shot1.png')
    const nested = (click.data as { screenshot?: { imagePath?: string } }).screenshot
    expect(nested?.imagePath).toBe('C:/tmp/shot1.png')
    expect(extractToolImagePath('computer', JSON.stringify(click))).toBe('C:/tmp/shot1.png')

    const bad = await computer.execute({ action: 'no_such' }, ctx)
    expect(bad.ok).toBe(false)
  })

  it('browser：action=navigate/click/snapshot 路由到旧实现', async () => {
    const tools = await loadPluginTools('electron/main/plugins/bundled/headless-browser/tools.js')
    const browser = tools[0] as {
      name: string
      execute(params: Record<string, unknown>, ctx?: unknown): Promise<Record<string, unknown>>
    }
    expect(browser.name).toBe('browser')
    const calls: string[] = []
    const bm = {
      navigateHeadless: async (url: string) => {
        calls.push(`nav:${url}`)
        return { title: 'T', url }
      },
      getState: async () => ({ title: 'T', url: 'https://example.com', snapshot: 'root' }),
      snapshot: async () => 'root',
      click: async (sel: string) => {
        calls.push(`click:${sel}`)
      }
    }
    const ctx = { getBrowserManager: () => bm }
    const nav = await browser.execute({ action: 'navigate', url: 'https://example.com' }, ctx)
    expect(nav.ok).toBe(true)
    expect(calls).toEqual(['nav:https://example.com'])
    const snap = await browser.execute({ action: 'snapshot' }, ctx)
    expect(snap.ok).toBe(true)
    expect((snap.data as { snapshot?: string }).snapshot).toBe('root')
    const click = await browser.execute({ action: 'click', selector: '#a' }, ctx)
    expect(click.ok).toBe(true)
    expect(calls).toContain('click:#a')
    const bad = await browser.execute({ action: 'oops' }, ctx)
    expect(bad.ok).toBe(false)
  })

  it('web_search 保留 web_extract 的 max_chars 参数与截断能力', async () => {
    const { WebSearchTool } = await import('../electron/main/tools/web-search-tool')
    const tool = new WebSearchTool()
    expect(tool.parameters.some((p) => p.name === 'max_chars')).toBe(true)
    expect(tool.description).toContain('max_chars')
    expect(TOOL_MAP.web_extract.retired).toBe(true)
  })
})

describe('提示词/工作流模板旧工具名清扫', () => {
  const staleIds = new Set<string>([
    ...(Object.values(MERGED_FROM) as string[][]).flat(),
    'batch_tools',
    'web_extract'
  ])

  it('prompts/**、workflow/templates/** 与内核注入提示不再出现旧合并/退役工具名', () => {
    const files = [
      ...walk(join(ROOT, 'electron/main/prompts')).filter((f) => /\.(md|ts)$/.test(f)),
      ...walk(join(ROOT, 'electron/main/workflow/templates')).filter((f) => f.endsWith('.ts')),
      // 治理 hook 注入 AI 的收尾反思提示（非静态 md，但在 AI 上下文中出现）
      join(ROOT, 'electron/main/kernel/governance.ts')
    ]
    const hits: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf-8')
      for (const id of staleIds) {
        // memory 是常用英文词，且不在合并/退役列表；这里仅整词匹配工具 id
        const re = new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        if (re.test(text)) hits.push(`${file.replace(ROOT, '.')}: ${id}`)
      }
    }
    expect(hits, `残留旧工具名:\n${hits.join('\n')}`).toEqual([])
  })

  it('AI 可见的工具说明（静态目录 + 随包插件）不再出现旧工具名', () => {
    // computer 的旧工具名同时是 computer 工具的合法 action 名（action=screen_capture 等），
    // 说明文本里作为 action 列出不算旧工具名残留，扫描时豁免这组同名 action。
    const oldComputerIds = new Set<string>(MERGED_FROM.computer)
    const scanIds = new Set<string>([...staleIds].filter((id) => !oldComputerIds.has(id)))
    const texts: Array<{ label: string; text: string }> = []
    for (const meta of TOOL_REGISTRY as readonly {
      id: string
      retired?: boolean
      mergedInto?: string
      name?: string
      description?: string
    }[]) {
      if (meta.retired || meta.mergedInto) continue
      texts.push({ label: `catalog:${meta.id}`, text: `${meta.name ?? ''}\n${meta.description ?? ''}` })
    }
    for (const rel of [
      'electron/main/plugins/bundled/computer-use/plugin.json',
      'electron/main/plugins/bundled/headless-browser/plugin.json'
    ]) {
      const json = JSON.parse(readFileSync(join(ROOT, rel), 'utf-8')) as {
        tools?: Array<{ id: string; name?: string; description?: string }>
      }
      for (const t of json.tools ?? []) {
        texts.push({ label: `plugin:${t.id}`, text: `${t.name ?? ''}\n${t.description ?? ''}` })
      }
    }
    const hits: string[] = []
    for (const { label, text } of texts) {
      for (const id of scanIds) {
        const re = new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        if (re.test(text)) hits.push(`${label}: ${id}`)
      }
    }
    expect(hits, `AI 可见工具说明残留旧工具名:\n${hits.join('\n')}`).toEqual([])
  })

  it('工具速查表、维护指南与随包技能不再出现旧合并/退役工具名', () => {
    // 与工具说明扫描同理由：computer 的旧工具名同时是合法 action 名（如 action=screen_capture），
    // 速查表/技能里作为 action 列出不算旧工具名残留，仅豁免这组同名 action。
    const oldComputerIds = new Set<string>(MERGED_FROM.computer)
    const scanIds = [...staleIds].filter((id) => !oldComputerIds.has(id))
    const files = [
      join(ROOT, 'electron/main/api/tool-bridge.ts'),
      join(ROOT, 'electron/main/monitor/maintenance-guides.ts'),
      ...walk(join(ROOT, 'electron/main/skills')).filter((f) => f.endsWith('.md'))
    ]
    const hits: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf-8')
      for (const id of scanIds) {
        const re = new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
        if (re.test(text)) hits.push(`${file.replace(ROOT, '.')}: ${id}`)
      }
    }
    expect(hits, `残留旧工具名:\n${hits.join('\n')}`).toEqual([])
  })

  it('工作流模板 tools 数组声明的工具名都存在于可用工具集（含插件合并入口）', () => {
    const active = new Set<string>(
      (TOOL_REGISTRY as readonly { id: string; retired?: boolean; mergedInto?: string }[])
        .filter((t) => !t.retired && !t.mergedInto)
        .map((t): string => t.id)
    )
    // 动态注册的插件合并入口
    active.add('computer')
    active.add('browser')
    const dir = join(ROOT, 'electron/main/workflow/templates')
    const unknown: string[] = []
    for (const file of walk(dir).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(file, 'utf-8')
      const re = /tools:\s*\[([^\]]*)\]/g
      let m: RegExpExecArray | null
      while ((m = re.exec(text))) {
        const names = Array.from(m[1].matchAll(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)).map((x) => x[1])
        for (const n of names) {
          if (!active.has(n)) unknown.push(`${file.replace(ROOT, '.')}: ${n}`)
        }
      }
    }
    expect(unknown, `模板使用了不存在/已合并的工具名:\n${unknown.join('\n')}`).toEqual([])
  })
})
