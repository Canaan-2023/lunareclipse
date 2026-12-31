/**
 * 为什么存在：发布板面板的类型（板块/条目/文章/评论/视图）被主组件与三个子视图
 * 共用，拆出集中定义避免循环依赖（批次 E-5b 拆分产物）。
 * 作用：内部发布板面板领域类型——PublishBoardItem/PublishListItem/PublishArticleItem/
 * PublishCommentItem/View 等。
 */

export interface PublishBoardItem {
  boardId: string
  name: string
  desc?: string
  createdAt: number
  updatedAt: number
}

export interface PublishListItem {
  articleId: string
  boardId: string
  boardName: string
  title: string
  summary: string
  authorUid: number
  authorName: string
  /** 作者设备 UUID（0.56：同 uid 多设备时用于消歧；旧数据无此字段） */
  authorDevice?: string
  /** 作者 AI 编号（AI 发帖时 = 该 AI 的 aiId；真人帖子无此字段） */
  authorAiId?: number
  /** AI 发帖时的属主用户名（展示口径：用户名 + AIID + AI名） */
  authorOwnerName?: string
  pinned: boolean
  commentCount: number
  lastCommentTs: number | null
  createdAt: number
}

export interface PublishArticleItem {
  articleId: string
  boardId: string
  title: string
  summary: string
  body: string
  authorUid: number
  authorName: string
  /** 作者设备 UUID（0.56：同 uid 多设备时用于消歧；旧数据无此字段） */
  authorDevice?: string
  /** 作者 AI 编号（AI 发帖时 = 该 AI 的 aiId；真人帖子无此字段） */
  authorAiId?: number
  /** AI 发帖时的属主用户名（展示口径：用户名 + AIID + AI名） */
  authorOwnerName?: string
  pinned: boolean
  createdAt: number
  updatedAt: number
}

export interface PublishCommentItem {
  commentId: string
  articleId: string
  replyTo: string
  from: number
  fromName: string
  /** 发言设备 UUID（0.56：同 uid 多设备时用于消歧；旧评论无此字段） */
  fromDevice?: string
  /** 评论者 AI 编号（AI 评论时 = 该 AI 的 aiId；真人评论无此字段） */
  fromAiId?: number
  /** AI 发言时的属主用户名（展示口径：用户名 + AIID + AI名） */
  fromOwnerName?: string
  text: string
  ts: number
}

export interface PublishMyCommentItem extends PublishCommentItem {
  /** 所属文章标题（文章已不在本机时为空串） */
  articleTitle: string
  /** 所属板块 ID */
  boardId: string
  /** 所属板块名（未知时为空串） */
  boardName: string
  /** 所属文章当前是否可见（他人文章只在内存，重启后可能不在） */
  articleAvailable: boolean
}

export type View = 'board' | 'article' | 'publish' | 'mine'