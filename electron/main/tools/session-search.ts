/** 当前账号的跨 AI 会话全文检索；统一读取用户会话与内部会话，只读且不改承接。 */
import { existsSync } from 'fs'
import type { AnyTool, ToolResult, ToolContext } from './base-tool'
import { createSessionCatalog } from '../services/session-catalog'

interface SessionHit {
  sessionId: string
  ownerSessionId: string
  sessionTitle: string
  kind: 'user' | 'internal'
  aiId: number
  role: string
  snippet: string
  time?: number
  filePath: string
  indexFile: string
}

interface SessionSearchParams {
  query: string
  limit?: number
  sessionId?: string
  scanRecent?: number
}

const SNIPPET_LEN = 300
const MAX_SCAN_FILES = 30
const MAX_SESSION_CHARS = 50 * 1024 * 1024

function messageToSearchableText(content: unknown, toolCalls?: unknown): string {
  const parts: string[] = []
  if (typeof content === 'string') parts.push(content)
  else if (content && typeof content === 'object') {
    try { parts.push(JSON.stringify(content)) } catch { /* 忽略不可序列化内容 */ }
  }
  if (toolCalls) {
    try {
      for (const call of Array.isArray(toolCalls) ? toolCalls : [toolCalls]) {
        if (!call || typeof call !== 'object') continue
        const record = call as Record<string, unknown>
        const args = record.arguments ?? record.args
        if (typeof args === 'string') parts.push(args)
        else if (args) parts.push(JSON.stringify(args))
        if (typeof record.name === 'string') parts.push(record.name)
      }
    } catch { /* 单条异常消息不参与命中 */ }
  }
  return parts.join('\n')
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.6)
  return `${text.slice(0, head)}...[截断，全长 ${text.length} 字符]...${text.slice(text.length - (max - head))}`
}

export class SessionSearchTool implements AnyTool {
  name = 'session_search'
  description = '在当前账号内跨全部 AI 检索用户会话与内部会话原文。可按 sessionId 限定用户会话或其内部会话；返回 AI、归属、文件位置和命中片段。只读调查，不改变任何会话的当前承接。query 必填，limit 默认 10，scanRecent 默认 30。'
  parameters = [
    { name: 'query', type: 'string' as const, description: '搜索关键词（必填，大小写不敏感）', required: true },
    { name: 'limit', type: 'number' as const, description: '最多返回条数（默认 10，上限 30）', required: false },
    { name: 'sessionId', type: 'string' as const, description: '限定用户会话 id；同时覆盖它的内部会话', required: false },
    { name: 'scanRecent', type: 'number' as const, description: '扫描最近多少个会话文件（默认 30，上限 100）', required: false }
  ]

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const p = params as unknown as SessionSearchParams
    const query = (p.query ?? '').trim()
    if (!query) return { ok: false, error: 'query 参数必填（搜索关键词）' }
    if (!ctx?.paths?.sessions) return { ok: false, error: '会话目录不可用（paths.sessions 未初始化）' }
    if (!existsSync(ctx.paths.sessions)) return { ok: false, error: `会话目录不存在: ${ctx.paths.sessions}` }

    const catalog = createSessionCatalog(ctx.paths.sessions)
    const limit = Math.min(Math.max(p.limit ?? 10, 1), 30)
    const scanRecent = Math.min(Math.max(p.scanRecent ?? MAX_SCAN_FILES, 1), 100)
    let sources = catalog.list()
    if (p.sessionId) {
      sources = sources.filter((entry) => entry.id === p.sessionId || entry.ownerSessionId === p.sessionId)
      if (sources.length === 0) return { ok: false, error: `会话不存在: ${p.sessionId}` }
    }
    sources = sources.slice(0, scanRecent)
    const needle = query.toLowerCase()
    const hits: SessionHit[] = []
    let scanned = 0
    let skippedLarge = 0

    for (const entry of sources) {
      if (hits.length >= limit) break
      if (entry.totalChars > MAX_SESSION_CHARS) { skippedLarge++; continue }
      let offset = 0
      let loaded = false
      while (offset >= 0 && hits.length < limit) {
        const page = catalog.read(entry, offset, 100)
        if (!page) break
        if (!loaded) { scanned++; loaded = true }
        for (const message of page.messages) {
          const text = messageToSearchableText(message.content, message.toolCalls)
          const index = text.toLowerCase().indexOf(needle)
          if (index < 0) continue
          const start = Math.max(0, index - 60)
          hits.push({
            sessionId: entry.id,
            ownerSessionId: entry.ownerSessionId,
            sessionTitle: entry.title,
            kind: entry.kind,
            aiId: entry.aiId,
            role: message.role ?? 'unknown',
            snippet: truncateMiddle(text.slice(start, start + SNIPPET_LEN), SNIPPET_LEN),
            time: message.createdAt,
            filePath: entry.filePath,
            indexFile: entry.indexFile
          })
          if (hits.length >= limit) break
        }
        offset = page.nextOffset ?? -1
      }
    }

    return {
      ok: true,
      data: {
        hits,
        scanned,
        skippedLarge,
        query,
        accountRoot: catalog.accountRoot.replace(/\\/g, '/'),
        message: hits.length
          ? `命中 ${hits.length} 条（扫描当前账号 ${scanned} 个会话文件；检索只读，不改任何状态）`
          : `未命中“${query}”。可换关键词、增大 scanRecent，或用 session_query action=sql 查索引库（archives 表）/ action=get 分页读原文`
      }
    }
  }
}
