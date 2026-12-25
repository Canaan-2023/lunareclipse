/**
 * 会话查询工具（session_query）：把会话当「库 + 文件」查。
 *
 * 为什么存在（用户 2026-12-25 定稿）：AI 不需要「选择会话」——每轮对话由系统自动写入
 * 当前档案，历史是「一个外部会话一份 SQLite 索引库 + 磁盘上的会话 JSON」。此前暴露给 AI 的
 * session_select 带 select/create/release，把「换承接」变成一种上下文操作，AI 会为了
 * 「选对会话」反复路由；现在工具面只保留查询语义：
 *   - sql  ≈ 查库（只读 SELECT，archives / archives_fts；AI 知道自己要什么就自己去取）
 *   - list ≈ 列目录（库的即时镜像，含 filePath / 摘要 / 规模）
 *   - get  ≈ 分页读原文（按 internalId 读消息全文，nextOffset 续读）
 *   - search 走独立工具 session_search（跨 AI 原文检索）
 * 全部只读、无副作用，不存在「改承接」这回事。
 *
 * 为什么 list/get 内部复用 SessionSelectTool：分页、跨 AI / 跨用户会话目录、
 * 预算与 nextOffset 口径已在那一份实现里（含测试）；抄一份必然漂移。
 * 选择/建档/改摘要等**写入**动作保留在 session-select.ts（房间落点 ADR-30 仍复用），
 * 但不再注册到 AI 工具面。
 */
import type { AnyTool, ToolResult, ToolContext, ToolParameter } from './base-tool'
import { SessionSelectTool } from './session-select'
import { indexDbPath, querySessionIndex, SESSION_INDEX_SCHEMA_HINT } from '../services/session-index'

/** 本工具允许透传给底层实现的动作（只读查询） */
const READONLY_ACTIONS = new Set(['list', 'get', 'sql'])
/** sql 单次返回行数上限（默认），防一次 SELECT * 灌满上下文 */
const SQL_DEFAULT_ROWS = 50
const SQL_MAX_ROWS = 200

export class SessionQueryTool implements AnyTool {
  name = 'session_query'
  description = `按「库 + 文件」的方式查询会话档案（只读，无副作用）。每轮对话由系统自动写入「当前档案」，你不需要也不能选择或切换会话——需要历史时自己查。

动作：
- sql sql（可选 params/limit）：对当前外部会话的索引库跑只读 SELECT。表：${SESSION_INDEX_SCHEMA_HINT} 例：select id,title,total_chars from archives order by updated_at desc limit 20；全文检索：select id,title from archives_fts where archives_fts match '部署' limit 10。
- list（可选 aiId/kind）：列出当前账号所有 AI 的用户会话与内部会话，含标题、摘要、文件绝对路径、消息数/字符数；相当于查看目录。
- get internalId（或 sessionId；可选 ownerSessionId/aiId/kind/offset/limit）：分页读取某条会话的消息全文，nextOffset 续读；查看执行窗口原文用 kind=user + sessionId=执行会话id。

另有 session_search 用于在当前账号内跨 AI 搜原文（关键词证据检索）。查不到想要的，就换条件再查一次，不要猜。
`
  parameters: ToolParameter[] = [
    { name: 'action', type: 'string', description: 'sql / list / get（必填；本工具只读，不含选择、新建、改名、删除）', required: true },
    { name: 'sql', type: 'string', description: 'sql 必填：单条只读 SELECT（禁写入/PRAGMA/ATTACH；返回行数有上限）', required: false },
    { name: 'params', type: 'string', description: 'sql 可选：绑定参数，JSON 数组字符串，如 ["2026-12-25"]', required: false },
    { name: 'limit', type: 'number', description: 'sql 可选：最多返回行数（默认 50，上限 200）；get 可选：本页消息条数（默认 20，上限 100）', required: false },
    { name: 'internalId', type: 'string', description: 'get 必填：要读取的会话 id（可从 list 或 sql 查 archives.id 得到；与 sessionId 等价）', required: false },
    { name: 'sessionId', type: 'string', description: 'get 可选：external session id 别名，等价于 internalId（读执行窗口原文时传执行会话 id + kind=user）', required: false },
    { name: 'ownerSessionId', type: 'string', description: 'get 可选：读取哪个用户会话名下的档案；缺省为当前会话', required: false },
    { name: 'aiId', type: 'number', description: 'list/get 可选：限定当前账号内的某个 AI；跨 AI 只读', required: false },
    { name: 'kind', type: 'string', description: 'list/get 可选：user（用户会话）或 internal（内部会话）', required: false },
    { name: 'offset', type: 'number', description: 'get 可选：从第几条消息开始（0 起，默认 0；用 nextOffset 续读）', required: false }
  ]

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const action = typeof params.action === 'string' ? params.action : ''
    if (!READONLY_ACTIONS.has(action)) {
      return {
        ok: false,
        error: `session_query 只支持只读查询（sql / list / get），不支持 ${action || '空 action'}：会话不需要选择或切换，本轮对话会自动写入当前档案；历史直接查库或按文件读取即可。`
      }
    }
    if (action === 'sql') return this.doSql(params, ctx)
    // 只透传查询参数，避免写入动作从参数缝隙里漏到底层实现
    const forwarded: Record<string, unknown> = { action }
    for (const key of ['internalId', 'ownerSessionId', 'aiId', 'kind', 'limit', 'offset']) {
      if (params[key] !== undefined) forwarded[key] = params[key]
    }
    if (forwarded.internalId === undefined && typeof params.sessionId === 'string' && params.sessionId.trim()) {
      forwarded.internalId = params.sessionId.trim()
    }
    return new SessionSelectTool().execute(forwarded, ctx)
  }

  /** 只读 SQL：库是派生索引，原文仍在会话 JSON 里（abs_path 可直读） */
  private doSql(params: Record<string, unknown>, ctx?: ToolContext): ToolResult {
    const store = ctx?.getInternalSessionStore?.() ?? null
    if (!store) return { ok: false, error: '内部会话存储不可用（当前环境未注入 getInternalSessionStore）' }
    const owner =
      typeof params.ownerSessionId === 'string' && params.ownerSessionId.trim()
        ? params.ownerSessionId.trim()
        : ctx?.sessionId
    if (!owner) return { ok: false, error: '无法确定用户会话（ctx.sessionId 为空）' }
    const sql = typeof params.sql === 'string' ? params.sql : ''
    if (!sql.trim()) return { ok: false, error: 'sql 需要一条 SELECT 语句' }

    let bound: unknown[] = []
    if (typeof params.params === 'string' && params.params.trim()) {
      try {
        const parsed = JSON.parse(params.params)
        if (!Array.isArray(parsed)) return { ok: false, error: 'params 必须是 JSON 数组字符串' }
        bound = parsed
      } catch {
        return { ok: false, error: 'params 不是合法 JSON 数组' }
      }
    }

    const requested = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.floor(params.limit) : SQL_DEFAULT_ROWS
    const maxRows = Math.max(1, Math.min(requested, SQL_MAX_ROWS))
    const dbFile = indexDbPath(store, owner)
    const result = querySessionIndex(dbFile, sql, bound, maxRows)
    if (!result.ok) return { ok: false, error: result.error }
    return {
      ok: true,
      data: {
        dbFile,
        rowCount: result.rows.length,
        truncated: result.truncated,
        rows: result.rows,
        ...(result.rows.length === 0 ? { hint: '没有命中。可换条件/换关键词，或用 list 看有哪些档案，或 session_search 搜原文。' } : {})
      }
    }
  }
}
