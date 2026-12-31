/**
 * @category 核心
 * @summary 统一只读查询 façade（ADR-51）：会话索引 / Artifact 原文 / Run 同一套 `QueryHit` 返回
 *
 * 为什么存在：方案 §5.1 要求「先统一只读查询 façade……返回统一 `sourceRef + excerpt + score(可空) + locator`，
 * AI 再按需读原文；现有 session_query/session_search 在迁移期做薄适配，不要求 AI 背复杂检索路线」。
 * 本模块只做机械检索与片段裁剪（不改状态、不替 AI 决定要看哪份、不给无依据的相关度打分）。
 * 不删理由：外部工具与后续入口需要一个不依赖 `ToolContext` 的纯只读查询面，与工具层薄适配共用。
 */
import type { ArtifactKind, ArtifactReadOptions, ArtifactReadResult, QueryHit } from '@shared/runtime/artifact'
import { querySessionIndex } from '../services/session-index'
import type { ArtifactStore } from './artifact-store'
import type { RuntimeStore } from './runtime-store'

export interface ArtifactQuerySpec {
  runId?: string
  sessionId?: string
  kind?: ArtifactKind
  /** 关键字：命中 sourceTool/id/kind 元数据，或原文内容（内容检索最多检查最近 20 条候选并给出精确 offset） */
  keyword?: string
  limit?: number
}

export interface SessionSqlQuerySpec {
  /** 目标外部会话的 index.db 绝对路径 */
  indexDbPath: string
  sql: string
  params?: unknown[]
  maxRows?: number
}

export class ContextQueryFacade {
  constructor(
    private readonly runtimeStore: RuntimeStore,
    private readonly artifactStore: ArtifactStore
  ) {}

  /** 只读查询会话 index.db（底层复用 `querySessionIndex` 的 SELECT 白名单与 readOnly 连接）。 */
  querySessionsBySql(spec: SessionSqlQuerySpec): { ok: boolean; hits?: QueryHit[]; truncated?: boolean; error?: string } {
    const res = querySessionIndex(spec.indexDbPath, spec.sql, spec.params ?? [], spec.maxRows ?? 100)
    if (!res.ok) return { ok: false, error: res.error }
    const hits: QueryHit[] = res.rows.map((row) => {
      const r = row && typeof row === 'object' ? (row as Record<string, unknown>) : {}
      const id = r.id != null ? String(r.id) : ''
      const title = typeof r.title === 'string' ? r.title : ''
      const summary = typeof r.summary === 'string' ? r.summary : ''
      return {
        sourceRef: id ? `session:${id}` : 'session:row',
        excerpt: [title, summary].filter(Boolean).join(' — ').slice(0, 600),
        score: null,
        locator: {
          ...(id ? { internalId: id, sessionId: id } : {}),
          ...(typeof r.abs_path === 'string' ? { absPath: r.abs_path } : {}),
          ...(typeof r.file_path === 'string' ? { filePath: r.file_path } : {}),
          row: r
        }
      }
    })
    return { ok: true, hits, truncated: res.truncated }
  }

  /** 只读查询 Artifact：默认列目录；给 keyword 时先匹配元数据，再对未命中候选检查原文片段。 */
  queryArtifacts(spec: ArtifactQuerySpec = {}): QueryHit[] {
    const keyword = spec.keyword?.trim().toLowerCase() ?? ''
    const records = this.artifactStore.list({
      ...(spec.runId ? { runId: spec.runId } : {}),
      ...(spec.sessionId ? { sessionId: spec.sessionId } : {}),
      ...(spec.kind ? { kind: spec.kind } : {}),
      limit: keyword ? 60 : Math.max(1, Math.min(500, spec.limit ?? 100))
    })
    const hits: QueryHit[] = []
    const cap = Math.max(1, Math.min(200, spec.limit ?? 50))
    let contentChecks = 0
    for (const rec of records) {
      if (hits.length >= cap) break
      if (!keyword) {
        hits.push(this.artifactHit(rec.id, 0, rec.kind, rec.sourceTool, rec.charLength))
        continue
      }
      const metaHay = `${rec.id} ${rec.sourceTool ?? ''} ${rec.kind}`.toLowerCase()
      if (metaHay.includes(keyword)) {
        hits.push(this.artifactHit(rec.id, 0, rec.kind, rec.sourceTool, rec.charLength, `元数据命中关键字「${spec.keyword}」`))
        continue
      }
      if (contentChecks < 20) {
        contentChecks += 1
        const full = this.artifactStore.readFullTextForSearch(rec.id)
        const idx = full ? full.toLowerCase().indexOf(keyword) : -1
        if (full !== null && idx >= 0) {
          const start = Math.max(0, idx - 120)
          const end = Math.min(full.length, idx + keyword.length + 200)
          hits.push({
            sourceRef: `artifact:${rec.id}`,
            excerpt: `${start > 0 ? '…' : ''}${full.slice(start, end)}${end < full.length ? '…' : ''}`,
            score: null,
            locator: {
              artifactId: rec.id,
              matchOffset: idx,
              readOffset: start,
              totalChars: full.length,
              kind: rec.kind,
              ...(rec.sourceTool ? { sourceTool: rec.sourceTool } : {})
            }
          })
        }
      }
    }
    return hits
  }

  readArtifact(artifactId: string, opts: ArtifactReadOptions = {}): ArtifactReadResult {
    return this.artifactStore.read(artifactId, opts)
  }

  private artifactHit(
    id: string,
    offset: number,
    kind?: string,
    sourceTool?: string,
    totalChars?: number,
    note?: string
  ): QueryHit {
    return {
      sourceRef: `artifact:${id}`,
      excerpt: note ?? `${kind ?? 'artifact'}${sourceTool ? ` · 工具 ${sourceTool}` : ''} · 原文共 ${totalChars ?? 0} 字符`,
      score: null,
      locator: {
        artifactId: id,
        readOffset: offset,
        ...(totalChars !== undefined ? { totalChars } : {}),
        ...(kind ? { kind } : {}),
        ...(sourceTool ? { sourceTool } : {})
      }
    }
  }
}
