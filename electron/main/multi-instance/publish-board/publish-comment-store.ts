/**
 * @category 业务存储
 * @summary 发布板评论按文章分文件读写
 *
 * 为什么存在：评论需要独立于文章持久化，按文章分文件存储可独立读写、互不干扰。
 * 作用：按文章 id 读写评论数组（federation/news/comments/{articleId}.json），损坏时安全回退空数组。
 *
 * 不删理由：评论是用户原创内容，必须独立成文件；评论总量不设上限（见 @shared/publish-board/policy），
 * 容量由“加载更早”分页与限频控制，不再像旧实现那样达到 500 条后静默裁剪最早评论。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { renameFileWithRetry } from '../../utils/atomic-write'
import type { PublishComment } from './publish-board-types'

export class PublishCommentStore {
  private readonly dir: string

  constructor(root: string) {
    this.dir = join(root, 'federation', 'news', 'comments')
    mkdirSync(this.dir, { recursive: true })
  }

  private path(articleId: string): string {
    return join(this.dir, `${articleId}.json`)
  }

  load(articleId: string): PublishComment[] {
    try {
      const p = this.path(articleId)
      if (!existsSync(p)) return []
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as PublishComment[]
      return Array.isArray(raw) ? raw.filter((c) => typeof c.commentId === 'string') : []
    } catch {
      return []
    }
  }

  /**
   * 追加评论；同一 commentId 幂等跳过。
   * 返回 void：评论总量没有上限，不存在“写入被容量拒绝”的分支；
   * 接收侧越限（超长/空内容）由 service 在调用前丢弃，不把策略判断下沉到存储层。
   */
  append(articleId: string, comment: PublishComment): void {
    const comments = this.load(articleId)
    if (comments.some((c) => c.commentId === comment.commentId)) return
    comments.push(comment)
    this.save(articleId, comments)
  }

  private save(articleId: string, comments: PublishComment[]): void {
    const p = this.path(articleId)
    const tmp = `${p}.tmp`
    writeFileSync(tmp, JSON.stringify(comments, null, 2), 'utf-8')
    renameFileWithRetry(tmp, p)
  }

  count(articleId: string): number {
    return this.load(articleId).length
  }

  /** 删除本机自己的一条评论（仅作者本机可调用；返回是否真的删掉） */
  remove(articleId: string, commentId: string): boolean {
    const comments = this.load(articleId)
    const next = comments.filter((c) => c.commentId !== commentId)
    if (next.length === comments.length) return false
    this.save(articleId, next)
    return true
  }

  /** 本机有评论文件的全部文章 id（"我的发言"管理扫描用） */
  listArticleIds(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/, ''))
    } catch {
      return []
    }
  }

  lastTs(articleId: string): number | null {
    const cs = this.load(articleId)
    return cs.length > 0 ? cs[cs.length - 1].ts : null
  }
}
