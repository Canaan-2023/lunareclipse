/**
 * @category 核心
 * @summary Artifact 原文库（ADR-51）：内容寻址不可变落盘 + sha256 校验分页读回
 *
 * 为什么存在：工具结果在蒸馏或预览裁装后，摘要只是「派生视图」——漏掉的细节必须仍能从原文找回。
 * 原文先写 `{dataRoot}/artifacts/art_{sha256前32位}.txt`（原子 tmp+rename），元数据写统一 `RuntimeStore`。
 * 读回时校验 sha256，损坏/丢失如实报错，绝不编造内容；本模块不删任何原文（不提供删除 API）。
 * 不删理由：没有不可变原文落盘，蒸馏摘要与上下文截断就是单向失忆。
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import type {
  ArtifactKind,
  ArtifactReadOptions,
  ArtifactReadResult,
  ArtifactRecord,
  ArtifactRefInfo
} from '@shared/runtime/artifact'
import type { RuntimeStore } from './runtime-store'
import { getRuntimeHub } from './runtime-hub'

export const DEFAULT_ARTIFACT_MAX_READ_CHARS = 12_000
export const ARTIFACT_READ_HARD_CAP = 50_000
export const DEFAULT_ARTIFACT_PREVIEW_CHARS = 16_000

export function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 构造给模型看的「头尾派生预览 + 原文 Artifact 读回说明」。
 * 仅在原文已成功写入 Artifact 后调用（调用方契约保证）。预览长度预算 = maxPreviewChars（默认 16000）。
 */
export function buildArtifactPreview(
  text: string,
  ref: ArtifactRefInfo,
  toolName: string,
  maxPreviewChars = DEFAULT_ARTIFACT_PREVIEW_CHARS
): string {
  const budget = Math.max(600, Math.floor(maxPreviewChars))
  const headerBudget = Math.min(700, Math.floor(budget * 0.12))
  const contentBudget = Math.max(400, budget - headerBudget)
  const headLen = Math.floor(contentBudget * 0.7)
  const tailLen = contentBudget - headLen
  const omitted = Math.max(0, text.length - headLen - tailLen)
  const header =
    `[派生预览 · 非完整原文] 工具=${toolName} | Artifact ID=${ref.artifactId} | 原文共 ${text.length} 字符（sha256 前16=${ref.sha256?.slice(0, 16) ?? '未知'}）\n` +
    `原文已完整落盘保存，下面只是头 ${headLen} 字符 + 尾 ${tailLen} 字符预览（中间省略 ${omitted} 字符），不会替代或删除原文。`
  const body = `${text.slice(0, headLen)}\n\n…（中间省略 ${omitted} 字符，未带入本轮上下文；可无缝续读 offset=${headLen}）…\n\n${text.slice(text.length - tailLen)}`
  const footer =
    `\n\n[查回原文方式] 调用工具 artifact_read，参数 {"artifactId":"${ref.artifactId}","offset":${headLen},"maxChars":12000}；` +
    `或先 {"artifactId":"${ref.artifactId}","offset":0,"maxChars":12000} 从头读，按返回的 nextOffset 续读直到 eof=true。也可用 session_query 查会话记录。`
  return `${header}\n${body}${footer}`
}

/** 蒸馏摘要后附加的原文索引尾注（标记派生视图，给精确 artifactId 供查回）。 */
export function buildArtifactRefFooter(ref: ArtifactRefInfo): string {
  return (
    `\n\n[原文 Artifact 索引 · 上方为派生摘要/视图，不替代原文] Artifact ID=${ref.artifactId}，原文共 ${ref.totalChars} 字符。` +
    `若摘要漏了需要的细节，用工具 artifact_read 读回原文：{"artifactId":"${ref.artifactId}","offset":0,"maxChars":12000}（按 nextOffset 续读直到 eof=true）。`
  )
}

export class ArtifactStore {
  constructor(
    private readonly artifactsDir: string,
    private readonly store: RuntimeStore
  ) {}

  private fileOf(id: string): string {
    // id 固定由本模块生成 art_<hex32>；外部传入 id 也做字符白名单校验防目录穿越
    if (!/^art_[a-f0-9]{16,64}$/.test(id)) throw new Error('非法 artifact id')
    return join(this.artifactsDir, `${id}.txt`)
  }

  /** 原子写入原文并登记不可变元数据；内容相同幂等复用，绝不覆盖已有内容。 */
  save(
    content: string,
    opts: { kind?: ArtifactKind; sourceTool?: string; runId?: string; sessionId?: string; mimeType?: string; meta?: Record<string, unknown> } = {}
  ): ArtifactRecord {
    const text = typeof content === 'string' ? content : String(content ?? '')
    const sha256 = sha256Of(text)
    const id = `art_${sha256.slice(0, 32)}`
    const filePath = this.fileOf(id)
    mkdirSync(this.artifactsDir, { recursive: true })
    if (!existsSync(filePath)) {
      const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
      try {
        writeFileSync(tmpPath, text, { encoding: 'utf8' })
        try {
          renameSync(tmpPath, filePath)
        } catch (err) {
          // 并发同内容写入时目标可能已被另一线程 rename 落盘；此时删除临时副本即可
          if (!existsSync(filePath)) throw err
          try { unlinkSync(tmpPath) } catch { /* 忽略临时文件清理失败 */ }
        }
      } catch (err) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch { /* 忽略 */ }
        throw err
      }
    }
    const rec: ArtifactRecord = {
      id,
      sha256,
      charLength: text.length,
      byteLength: Buffer.byteLength(text, 'utf8'),
      kind: opts.kind ?? 'tool-output',
      ...(opts.sourceTool ? { sourceTool: opts.sourceTool } : {}),
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      mimeType: opts.mimeType ?? 'text/plain; charset=utf-8',
      createdAt: this.storeNow(),
      ...(opts.meta ? { meta: opts.meta } : {})
    }
    this.store.putArtifactRecord(rec)
    return this.store.getArtifactRecord(id) ?? rec
  }

  private storeNow(): number {
    return Date.now()
  }

  get(id: string): ArtifactRecord | null {
    try {
      return this.store.getArtifactRecord(id)
    } catch {
      return null
    }
  }

  list(opts: { runId?: string; sessionId?: string; kind?: ArtifactKind; limit?: number } = {}): ArtifactRecord[] {
    return this.store.listArtifacts(opts)
  }

  /** 读取不可变原文全文（校验 sha256）；损坏/缺失返回 null 并抛可读错误（内部使用）。 */
  private readVerifiedFull(rec: ArtifactRecord): string {
    const filePath = this.fileOf(rec.id)
    if (!existsSync(filePath)) throw new Error('artifact-content-missing')
    const text = readFileSync(filePath, 'utf8')
    if (text.length !== rec.charLength || sha256Of(text) !== rec.sha256) {
      throw new Error('artifact-checksum-mismatch')
    }
    return text
  }

  read(id: string, opts: ArtifactReadOptions = {}): ArtifactReadResult {
    let rec: ArtifactRecord | null = null
    try {
      rec = this.store.getArtifactRecord(id)
    } catch {
      return { ok: false, error: 'artifact-store-closed' }
    }
    if (!rec) return { ok: false, error: 'artifact-not-found' }
    let text: string
    try {
      text = this.readVerifiedFull(rec)
    } catch (err) {
      return { ok: false, artifactId: id, error: (err as Error).message }
    }
    const total = text.length
    const maxCharsRaw = Number(opts.maxChars)
    const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0
      ? Math.min(ARTIFACT_READ_HARD_CAP, Math.floor(maxCharsRaw))
      : DEFAULT_ARTIFACT_MAX_READ_CHARS
    let offset: number
    if (opts.tail !== undefined && Number.isFinite(Number(opts.tail))) {
      const tail = Math.max(0, Math.min(ARTIFACT_READ_HARD_CAP, Math.floor(Number(opts.tail))))
      offset = Math.max(0, total - tail)
    } else {
      const offRaw = Number(opts.offset)
      offset = Number.isFinite(offRaw) && offRaw > 0 ? Math.min(total, Math.floor(offRaw)) : 0
    }
    const content = text.slice(offset, offset + maxChars)
    const nextOffset = offset + content.length
    const eof = nextOffset >= total
    return {
      ok: true,
      artifactId: rec.id,
      content,
      offset,
      returnedChars: content.length,
      totalChars: total,
      nextOffset,
      eof,
      truncated: !eof,
      sha256: rec.sha256,
      kind: rec.kind,
      ...(rec.sourceTool ? { sourceTool: rec.sourceTool } : {}),
      createdAt: rec.createdAt
    }
  }

  /** 内部全文校验读取（供查询 façade 在有限条候选里做关键词定位 excerpt；限制调用方数量）。 */
  readFullTextForSearch(id: string): string | null {
    const rec = this.store.getArtifactRecord(id)
    if (!rec) return null
    try {
      return this.readVerifiedFull(rec)
    } catch {
      return null
    }
  }

  /** 构造工具循环钩子用的 artifactize 函数：保存失败返回 undefined（上游绝不裁装未保存原文）。 */
  createToolArtifactizer(): (toolName: string, _toolCallId: string, result: string) => ArtifactRefInfo | undefined {
    return (toolName, _toolCallId, result) => {
      try {
        const rec = this.save(result, { kind: 'tool-output', sourceTool: toolName })
        return { artifactId: rec.id, totalChars: rec.charLength, sha256: rec.sha256 }
      } catch (err) {
        console.error('[artifact-store] 工具结果原文落盘失败（保留原行为，不裁切）:', (err as Error).message)
        return undefined
      }
    }
  }
}

// ===== 进程内共享实例注册（统一绑定同一 RuntimeHub.store，避免多套索引分裂） =====
const sharedByDir = new Map<string, ArtifactStore>()
let defaultArtifactStore: ArtifactStore | null = null

export function getArtifactStoreForDataRoot(dataRoot: string): ArtifactStore {
  const dir = resolve(join(dataRoot, 'artifacts'))
  const existing = sharedByDir.get(dir)
  if (existing) return existing
  const store = getRuntimeHub(join(resolve(dataRoot), 'room')).store
  const created = new ArtifactStore(dir, store)
  sharedByDir.set(dir, created)
  return created
}

export function setDefaultArtifactStore(store: ArtifactStore | null): void {
  defaultArtifactStore = store
}

export function getDefaultArtifactStore(): ArtifactStore | null {
  return defaultArtifactStore
}
