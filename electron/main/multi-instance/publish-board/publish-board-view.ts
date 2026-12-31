/**
 * @category 主进程 · 多开实例
 * @summary 发布板纯视图工具：分页参数夹取、搜索片段提取
 *
 * 为什么单独一份：文章列表、搜索结果与评论分页都要用同一套 clamp 规则；
 * 放在门面里会让评论模块反过来 import 门面，形成循环依赖。
 */

import type { PublishArticle } from './publish-board-types'

/**
 * 归一化分页参数：非法/缺省回落默认值，并夹到当前生效策略的 pageSizeCap。
 * 阈值全部来自运行时策略（主系统下发/缓存），不在业务代码里写死。
 */
export function clampLimit(v: number | undefined, def: number, cap: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return def
  return Math.min(Math.floor(v), cap)
}

/** 搜索结果片段：正文命中处上下文（±60 字符），未命中正文时回落摘要截断 */
export function articleSnippet(a: PublishArticle, kw: string): string {
  const idx = a.body.toLowerCase().indexOf(kw)
  if (idx < 0) return a.summary.slice(0, 160)
  const start = Math.max(0, idx - 60)
  const end = Math.min(a.body.length, idx + kw.length + 60)
  return `${start > 0 ? '…' : ''}${a.body.slice(start, end)}${end < a.body.length ? '…' : ''}`
}
