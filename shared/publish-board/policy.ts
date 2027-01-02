/**
 * @category 共享契约
 * @summary 发布板策略 schema、主系统出厂默认值与归一化校验（主/分系统共用同一份口径）
 *
 * 为什么存在：评论/文章的限制属于“系统规则”，权威来源是主系统（master）配置；
 * 本文件只定义规则**长什么样**和出厂默认值，不等于 APP 自己的业务常量——
 * 分系统必须通过 /api/v1/publish-board/policy 拉取主系统策略并遵循，
 * 不得直接拿本文件的默认值另立一套（默认值仅用于主系统配置缺省与首次启动降级）。
 *
 * 不删理由：主系统配置、分系统缓存、前端提示、收发两侧校验都依赖同一 schema；
 * 各家自定义字段会立刻造成“前端剩余字数与后端拒绝阈值不一致”。
 */

/** 发布板生效策略（主系统可整体或部分覆盖默认值；归一化后保证字段完整、数值合法） */
export interface PublishBoardPolicy {
  /** 列表接口单次返回条数硬上限（分页 pageSize 的封顶值） */
  pageSizeCap: number
  article: {
    /** 单板块文章数上限：明确拒绝新发布，不静默删除旧文章 */
    maxPerBoard: number
    maxTitleLength: number
    maxSummaryLength: number
    maxBodyLength: number
    /** 文章列表首屏条数 */
    listPageSize: number
    /** 搜索结果默认条数 */
    searchPageSize: number
  }
  comment: {
    /**
     * 单条评论最大字数（按可见字符/字素计数，不是 UTF-16 码元）。
     * 不设“单文章评论总条数上限”：旧实现 500 条后静默裁剪最早评论，已按要求取消。
     */
    maxLength: number
    /** 评论首屏条数；更早内容由“加载更早评论”分页拉取 */
    pageSize: number
    /** 同一身份在时间窗内最多可发评论数（按时间窗限频，替代总量封顶） */
    rateMaxPerWindow: number
    /** 限频时间窗（毫秒） */
    rateWindowMs: number
    /** 回复层级上限：1=仅顶层，2=顶层+一层回复 */
    maxReplyDepth: number
    /** AI 自动参与时注入的最近评论条数 */
    aiHistoryRecent: number
  }
}

/**
 * 主系统出厂默认策略（仅 master/standalone 的配置缺省值使用）。
 * 取值依据（0.55：按“本机自留地的留言板”而不是“对外审核的访客留言”定档，
 * 但每个数字都必须能在 UI 或 LAN 上报得住）：
 * - 单条评论 10000 字：够写一大段论证；再长就该发文章（正文 100000 字），
 *   评论要能一屏内读完，且必须塞得进一个 LAN 信封里同步；
 * - 评论分页 50 条：首屏一屏能读完一轮对话，更早内容走“加载更早评论”；
 * - 限频 30 条/分钟/身份：约 2 秒一条，正常对话碰不到，只挡脚本刷屏与失控 AI；
 * - 回复层级 6：楼中楼可以继续聊，但超过 6 层在平铺 UI 上已经读不懂了；
 * - 列表/搜索各 30/50 条：列表有“加载更多”，搜索是一次性快照，不宜过大；
 * - pageSizeCap 200：任何一次 IPC/LAN 请求返回条数的硬上限，防止一次拉全量。
 */
export const DEFAULT_PUBLISH_BOARD_POLICY: PublishBoardPolicy = {
  pageSizeCap: 200,
  article: {
    maxPerBoard: 5000,
    maxTitleLength: 200,
    maxSummaryLength: 1000,
    maxBodyLength: 100000,
    listPageSize: 30,
    searchPageSize: 50,
  },
  comment: {
    maxLength: 10000,
    pageSize: 50,
    rateMaxPerWindow: 30,
    rateWindowMs: 60_000,
    maxReplyDepth: 6,
    aiHistoryRecent: 20,
  },
}

/**
 * 主系统配置里的策略覆盖写法（允许只写要改的字段）：
 * 例 `"publishBoardPolicy": { "comment": { "maxLength": 20000, "rateMaxPerWindow": 20 } }`
 */
export interface PublishBoardPolicyOverride {
  pageSizeCap?: number
  article?: Partial<PublishBoardPolicy['article']>
  comment?: Partial<PublishBoardPolicy['comment']>
}

/** 整数夹取：非法值回落默认，合法值夹到[min,max]（防主系统误配置导致前端/后端异常） */
function intInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.floor(value), min), max)
}

/**
 * 归一化主系统下发的策略（或主系统配置中的部分覆盖）。
 * 输入可以是任意 JSON：缺字段用默认值、越界夹取、类型错误忽略；永远返回完整策略。
 */
export function normalizePublishBoardPolicy(raw: unknown): PublishBoardPolicy {
  const d = DEFAULT_PUBLISH_BOARD_POLICY
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const article = (src.article && typeof src.article === 'object' ? src.article : {}) as Record<string, unknown>
  const comment = (src.comment && typeof src.comment === 'object' ? src.comment : {}) as Record<string, unknown>
  return {
    pageSizeCap: intInRange(src.pageSizeCap, d.pageSizeCap, 10, 500),
    article: {
      maxPerBoard: intInRange(article.maxPerBoard, d.article.maxPerBoard, 50, 20000),
      maxTitleLength: intInRange(article.maxTitleLength, d.article.maxTitleLength, 20, 500),
      maxSummaryLength: intInRange(article.maxSummaryLength, d.article.maxSummaryLength, 100, 5000),
      maxBodyLength: intInRange(article.maxBodyLength, d.article.maxBodyLength, 1000, 200000),
      listPageSize: intInRange(article.listPageSize, d.article.listPageSize, 10, 200),
      searchPageSize: intInRange(article.searchPageSize, d.article.searchPageSize, 10, 200),
    },
    comment: {
      maxLength: intInRange(comment.maxLength, d.comment.maxLength, 100, 100000),
      pageSize: intInRange(comment.pageSize, d.comment.pageSize, 10, 200),
      rateMaxPerWindow: intInRange(comment.rateMaxPerWindow, d.comment.rateMaxPerWindow, 1, 300),
      rateWindowMs: intInRange(comment.rateWindowMs, d.comment.rateWindowMs, 5000, 3_600_000),
      maxReplyDepth: intInRange(comment.maxReplyDepth, d.comment.maxReplyDepth, 1, 10),
      aiHistoryRecent: intInRange(comment.aiHistoryRecent, d.comment.aiHistoryRecent, 1, 200),
    },
  }
}

/**
 * 策略版本号（FNV-1a 32 位，纯 JS 无加密依赖）：内容一致则版本一致。
 * 分系统用它判断缓存是否过期；主系统每次返回同一策略时版本稳定，便于对账。
 */
export function publishBoardPolicyRevision(policy: PublishBoardPolicy): string {
  const text = JSON.stringify(policy)
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = (hash * 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
