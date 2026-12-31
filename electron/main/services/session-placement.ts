/**
 * @category 会话
 * @summary 收集「被原样继承冻结」的父会话 id 集合（供 session_select / session_delete 只读判定复用）
 *
 * 旧逆生树摆放描述（describePlacement）随每轮自动路由一并退役（ADR-53）；
 * 本文件仅保留仍被工具层引用的纯函数，不含任何路由或落点逻辑。
 */

/**
 * 收集「被继承压缩锁定」的父会话 id 集合。
 * 口径：只有原样继承子（parentId 指向父且 isNewTopic !== true）才把父会话冻结为只读底稿；
 * 新话题虚线子会话（isNewTopic=true）不构成压缩锁定。
 */
export function collectCompressedParentIds(
  sessions: Array<{ parentId?: string; isNewTopic?: boolean }>
): Set<string> {
  const ids = new Set<string>()
  for (const s of sessions) {
    if (s.parentId && s.isNewTopic !== true) ids.add(s.parentId)
  }
  return ids
}
