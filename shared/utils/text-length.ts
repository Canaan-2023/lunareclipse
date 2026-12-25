/**
 * @category 共享工具
 * @summary 可见字数计数（字素簇），前后端评论/文章字数校验的唯一口径
 *
 * 为什么存在：`String.length` 统计 UTF-16 码元数（emoji 算 2、组合字符更多），
 * 若前端用它显示剩余字数、后端用它判断超限，用户看到的“还剩 10 字”与实际拒绝阈值会对不上。
 * 本函数把 emoji、组合字符、带变音符号的字母都按用户眼中的“1 个字”计数。
 *
 * 不删理由：前端评论框计数、主系统接口校验、接收侧校验必须共用同一实现；
 * 各端各写一份计数逻辑会立刻造成“前端放行、后端拒绝”的口径分裂。
 */
type GraphemeSegmenter = {
  segment: (input: string) => Iterable<{ segment: string }>
}
type SegmenterCtor = new (
  locale?: string,
  options?: { granularity: 'grapheme' }
) => GraphemeSegmenter

let cachedSegmenter: GraphemeSegmenter | null | undefined

function getSegmenter(): GraphemeSegmenter | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter
  const ctor = (Intl as unknown as { Segmenter?: SegmenterCtor }).Segmenter
  cachedSegmenter = typeof ctor === 'function' ? new ctor(undefined, { granularity: 'grapheme' }) : null
  return cachedSegmenter
}

/**
 * 统计一段文本的可见字数（字素簇数）。
 * 空文本返回 0；环境不支持 Intl.Segmenter 时按 Unicode 码点计数（emoji 仍按 1 个算）。
 */
export function countVisibleChars(text: string): number {
  if (!text) return 0
  const segmenter = getSegmenter()
  if (!segmenter) return Array.from(text).length
  return Array.from(segmenter.segment(text)).length
}
