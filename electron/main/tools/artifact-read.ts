/**
 * @category 工具
 * @summary `artifact_read`：按 artifactId 只读分页/分段查回完整工具结果原文（ADR-51）
 *
 * 为什么存在：大工具结果在上下文里只展示有界预览或蒸馏摘要时，模型必须有一个稳定、只读、
 * 无需猜测文件路径的入口查回任意偏移的原文。原文不可变存储在 Artifact 库（sha256 校验），
 * 本工具只读不改，绝不替 AI 决定「该看哪一段」（由 AI 自己传 offset/maxChars 或 tail）。
 * 不删理由：没有它，预览省略与摘要省略就无法被模型自主查回，违背「原文不可被替代/丢失」红线。
 */
import type { AnyTool, ToolResult, ToolParameter } from './base-tool'
import { getDefaultArtifactStore, type ArtifactStore } from '../runtime/artifact-store'

export class ArtifactReadTool implements AnyTool {
  name = 'artifact_read'
  description = `按 artifactId 只读查回工具结果的完整原文（Artifact），分页或按区间精确读取，只读无副作用。
当工具结果上方显示「派生预览」「蒸馏摘要」或「Artifact 索引」时，这里能读到未被省略/压缩的原文。
用法：offset（默认 0）+ maxChars（默认 12000，上限 50000）分页读取，返回的 nextOffset 可直接用于下一次调用，直到 eof=true；也可用 tail 直接读末尾 N 字符。`

  parameters: ToolParameter[] = [
    { name: 'artifactId', type: 'string', description: '要读取的 Artifact ID（形如 art_<hex>，来自工具结果预览或摘要下方的 Artifact 索引）', required: true },
    { name: 'offset', type: 'number', description: '起始字符偏移（0 起，默认 0；传 tail 时忽略）', required: false },
    { name: 'maxChars', type: 'number', description: '本次最多返回多少字符（默认 12000，上限 50000）', required: false },
    { name: 'tail', type: 'number', description: '可选：只读末尾 N 个字符（日志尾部报错定位常用；设置后忽略 offset）', required: false }
  ]

  constructor(private readonly storeOverride?: ArtifactStore) {}

  async execute(params: Record<string, unknown>): Promise<ToolResult> {
    const artifactId = typeof params.artifactId === 'string' ? params.artifactId.trim() : ''
    if (!artifactId) return { ok: false, error: 'artifactId 不能为空' }
    const store = this.storeOverride ?? getDefaultArtifactStore()
    if (!store) return { ok: false, error: 'Artifact 原文库尚未初始化' }

    const offset = typeof params.offset === 'number' && Number.isFinite(params.offset) ? Math.max(0, Math.floor(params.offset)) : 0
    const maxChars = typeof params.maxChars === 'number' && Number.isFinite(params.maxChars) ? params.maxChars : 12_000
    const tail = typeof params.tail === 'number' && Number.isFinite(params.tail) ? params.tail : undefined

    const res = store.read(artifactId, {
      offset,
      maxChars,
      ...(tail !== undefined ? { tail } : {})
    })
    if (!res.ok) {
      const hint =
        res.error === 'artifact-not-found'
          ? '未找到该 Artifact（请核对 Artifact ID 是否完整复制，形如 art_ 加 32 位十六进制）'
          : res.error === 'artifact-content-missing' || res.error === 'artifact-checksum-mismatch'
            ? 'Artifact 原文文件缺失或校验不一致（如实报告，不以摘要冒充原文）'
            : '读取 Artifact 失败'
      return { ok: false, error: `${hint}（${res.error}）` }
    }
    return {
      ok: true,
      data: {
        artifactId: res.artifactId,
        kind: res.kind,
        ...(res.sourceTool ? { sourceTool: res.sourceTool } : {}),
        content: res.content,
        offset: res.offset,
        returnedChars: res.returnedChars,
        totalChars: res.totalChars,
        nextOffset: res.nextOffset,
        eof: res.eof,
        truncated: res.truncated,
        sha256: res.sha256,
        hint: res.eof
          ? '已读到原文末尾（eof=true）'
          : `原文尚未读完：继续调用 artifact_read 传 {"artifactId":"${res.artifactId}","offset":${res.nextOffset},"maxChars":${typeof maxChars === 'number' ? maxChars : 12000}}`
      }
    }
  }
}
