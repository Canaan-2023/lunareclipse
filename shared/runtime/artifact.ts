/**
 * @category 共享契约
 * @summary Artifact 事实层原文库与统一只读查询 façade 契约（ADR-51）
 *
 * 为什么存在：工具结果蒸馏/预览裁装只能裁当前给模型看的「派生视图」，绝不能把原文丢弃。
 * 原文落盘为不可变 Artifact（sha256 寻址），模型拿到有界预览或摘要 + 精确 locator，
 * 按需用 `artifact_read` 工具或 `/api/runtime/artifacts/:id` 分页读回任意片段。
 * 不删理由：摘要永远可能漏细节；只有可追溯的原文 locator 才能保证「省略不等于失忆」。
 */

/** Artifact 内容类别（工具输出/日志/检索结果/报告/文件导出）。 */
export type ArtifactKind = 'tool-output' | 'log' | 'search' | 'report' | 'file'

/** Artifact 元数据记录（存于统一运行时库 runtime.db 的 artifacts 表；正文存不可变文件）。 */
export interface ArtifactRecord {
  id: string
  sha256: string
  charLength: number
  byteLength: number
  kind: ArtifactKind
  sourceTool?: string
  runId?: string
  sessionId?: string
  mimeType: string
  createdAt: number
  meta?: Record<string, unknown>
}

/** `artifact_read` / HTTP 读取参数：支持 offset+maxChars 分页或 tail 尾部读取。 */
export interface ArtifactReadOptions {
  /** 起始字符偏移（0 起，默认 0；传 tail 时忽略） */
  offset?: number
  /** 本次最多返回字符数（默认 12000，上限 50000） */
  maxChars?: number
  /** 读取末尾 N 个字符（设置后覆盖 offset） */
  tail?: number
}

export interface ArtifactReadResult {
  ok: boolean
  artifactId?: string
  content?: string
  offset?: number
  returnedChars?: number
  totalChars?: number
  nextOffset?: number
  eof?: boolean
  truncated?: boolean
  sha256?: string
  kind?: ArtifactKind
  sourceTool?: string
  createdAt?: number
  error?: string
}

/** 工具循环内用于给模型附加原文回取入口的轻量引用。 */
export interface ArtifactRefInfo {
  artifactId: string
  totalChars: number
  sha256?: string
}

/**
 * 统一只读查询 façade 返回项（方案 §5.1）。
 * 返回 `sourceRef + excerpt + score(可空) + locator`：摘要/片段只是索引线索，AI 凭 locator 自行读原文。
 */
export interface QueryHit {
  sourceRef: string
  excerpt: string
  /** 检索相关度；未做打分或关键词位置筛选时为 null（不编分数） */
  score: number | null
  locator: Record<string, unknown>
}
