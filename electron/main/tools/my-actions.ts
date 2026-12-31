/**
 * my_actions（记性）：只读查询动作记录（data/userdata/activity/<日期>.jsonl）。
 * 重启应用后也能回答“你刚才改过哪些文件”，并给出备份编号。
 */
import type { Tool, ToolResult, ToolContext } from './base-tool'
import { readActivity } from './activity-log'
import { currentSessionId } from '../api/session-scope'

export interface MyActionsParams {
  sessionId?: string
  since?: string | number
  until?: string | number
  filePath?: string
  tool?: string
  limit?: number
}

export class MyActionsTool implements Tool<MyActionsParams> {
  name = 'my_actions'
  description =
    '查询自己做过的动作记录（只读，跨重启持久）：每次非只读工具调用（改文件、跑命令、删除、移动等）都会落一行，含时间、会话、工具、关键参数、成败、退出码与备份编号。参数均可选：sessionId（默认当前会话）、since/until（起始/结束时间，日期 YYYY-MM-DD 或 ISO 时间）、filePath（按文件路径筛选）、tool（工具名）、limit（最多返回条数，默认 50，最大 500）。用于回答“你刚才改过哪些文件/跑过什么命令/哪次改动对应哪个备份”。'
  parameters = [
    { name: 'sessionId', type: 'string' as const, description: '会话 id（默认当前会话）', required: false },
    { name: 'since', type: 'string' as const, description: '起始时间（YYYY-MM-DD 或 ISO 时间）', required: false },
    { name: 'until', type: 'string' as const, description: '结束时间（YYYY-MM-DD 或 ISO 时间）', required: false },
    { name: 'filePath', type: 'string' as const, description: '按文件路径筛选（包含匹配）', required: false },
    { name: 'tool', type: 'string' as const, description: '按工具名筛选', required: false },
    { name: 'limit', type: 'number' as const, description: '最多返回条数（默认 50，最大 500）', required: false }
  ]

  behavior = { readOnly: true, concurrencySafe: true }

  async execute(params: MyActionsParams, ctx?: ToolContext): Promise<ToolResult> {
    try {
      const sessionId =
        typeof params.sessionId === 'string' && params.sessionId.trim()
          ? params.sessionId.trim()
          : (currentSessionId() ?? ctx?.sessionId ?? undefined)
      const rawLimit = Number(params.limit ?? 50)
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.round(rawLimit), 1), 500) : 50
      const actions = readActivity({
        ...(sessionId ? { sessionId } : {}),
        ...(params.since !== undefined ? { since: params.since } : {}),
        ...(params.until !== undefined ? { until: params.until } : {}),
        ...(typeof params.filePath === 'string' && params.filePath.trim() ? { filePath: params.filePath.trim() } : {}),
        ...(typeof params.tool === 'string' && params.tool.trim() ? { tool: params.tool.trim() } : {}),
        limit
      })
      return {
        ok: true,
        data: {
          count: actions.length,
          sessionId: sessionId ?? null,
          actions: actions.map((a) => ({
            time: a.time,
            tool: a.tool,
            ok: a.ok,
            ...(a.error ? { error: a.error } : {}),
            ...(a.exitCode !== undefined ? { exitCode: a.exitCode } : {}),
            ...(a.backupId ? { backupId: a.backupId } : {}),
            ...(a.backups && a.backups.length > 0 ? { backups: a.backups } : {}),
            ...(a.filePath ? { filePath: a.filePath } : {}),
            params: a.params,
            ...(a.edit ? { edit: { op: a.edit.op, addedLines: a.edit.addedLines, removedLines: a.edit.removedLines, bytes: a.edit.bytes } } : {})
          }))
        }
      }
    } catch (err) {
      return { ok: false, error: `读取动作记录失败: ${(err as Error).message}` }
    }
  }
}
