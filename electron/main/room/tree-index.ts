/**
 * ROOM 会话目录提示段。保留旧 buildTreeIndexBlock/TreeIndex 名称以兼容调用，
 * 但逆生树渲染已停用：每轮只注入索引库路径和当前档案，不再列全部摘要、代际或只读标记。
 *
 * 用户 2026-12-25：目录从 INDEX.md 换成每个外部会话一份 SQLite 索引库，
 * 规划 AI 需要背景时自己查库（session_query action=sql），不再整份读目录文件。
 */

export interface TreeSessionLine {
  id: string
  title: string
  updatedAt: number
}

export interface TreeIndex {
  sessionId: string
  activeId: string | null
  /** 索引库绝对路径（旧名 indexFile 保留，避免调用方大面积改名） */
  indexFile: string
  sessions: TreeSessionLine[]
}

/** @deprecated 旧逆生树最多列 5 条；平铺机制不列摘要，仅保留导出兼容。 */
export const TREE_INDEX_MAX = 5

export function buildTreeIndexBlock(tree: TreeIndex | null | undefined): string {
  if (!tree) return ''
  const active = tree.sessions.find((session) => session.id === tree.activeId)
  const empty = tree.sessions.length === 0 ? '\n  （库是空的——后续对话会自动建立第一份档案）' : ''
  return `\n【会话索引库】\n  库文件：${tree.indexFile}（SQLite；archives 表存 id/标题/摘要/绝对路径/规模，archives_fts 可全文检索）\n  当前档案：${active ? `${active.title}（${active.id}）` : '（无）'}${empty}\n  需要背景时自己查库（session_query action=sql 只读 SELECT），或按 abs_path 读原文；不要默认切换档案。`
}
