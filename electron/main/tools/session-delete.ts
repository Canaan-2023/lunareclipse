/**
 * 会话删除工具（session_delete）：让 AI 自己清理不再需要的内部会话档案文件。
 * 为什么独立成一个工具而不并入查询工具：session_query 是只读查询，删除是不可恢复的
 * 数据操作；风险分层必须按动作切，否则要么把日常查询拖成高风险（denyHighRisk 时整条
 * 路都被拦），要么让删除混在低风险里绕过策略。这里是 medium + 标题二次确认。
 * 安全约束（为什么）：内部会话节点即磁盘文件，删掉就无法回翻。所以只允许删「叶子」——
 * 有原样继承子（会留下悬空 parentId）、被别人的时间线指为源（timeSourceId 会断），
 * 都要求先处理结构；标题必须逐字匹配，避免 id 记错删错线。
 */
import type { AnyTool, ToolResult, ToolContext, ToolParameter } from './base-tool'
import { collectCompressedParentIds } from '../services/session-placement'
import { writeSessionIndex } from '../services/session-index'

export class SessionDeleteTool implements AnyTool {
  name = 'session_delete'
  description = `删除一个内部会话（不可恢复）。

内部会话节点就是一个磁盘文件，删除后内容无法回翻。删不删由你自己判断：合并后的源会话、误建的空会话、废弃的试错分支都是合适的删除对象。

约束（都是数据一致性要求，不是替你做危险裁决）：
- 目标必须是叶子：有原样继承子（会留下悬空父指针）或被别的会话当作时间分叉源（timeSourceId 会断）时拒绝，并列出挡路的会话——先 reparent 改挂/合并，再删；
- confirmTitle 选填：填了就必须与目标标题逐字一致（防 id 记错删错线），不填也能删；
- 正被承接的会话可以删：承接指针会被一并清除（下一轮会新建空白会话承接）；
- 只删内部会话（AI 上下文池），不涉及用户会话/记忆库/技能。`
  parameters: ToolParameter[] = [
    { name: 'internalId', type: 'string', description: '要删除的内部会话 id（必填）', required: true },
    { name: 'confirmTitle', type: 'string', description: '选填：抄一遍目标标题作为防误删校验（填了就必须逐字一致）', required: false }
  ]

  async execute(params: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
    const store = ctx?.getInternalSessionStore?.() ?? null
    if (!store) {
      return { ok: false, error: '内部会话存储不可用（当前环境未注入 getInternalSessionStore）' }
    }
    const ownerSessionId = ctx?.sessionId
    if (!ownerSessionId) {
      return { ok: false, error: '无法确定用户会话（ctx.sessionId 为空，内部会话按用户会话归属）' }
    }
    const internalId = typeof params.internalId === 'string' ? params.internalId.trim() : ''
    const confirmTitle = typeof params.confirmTitle === 'string' ? params.confirmTitle.trim() : ''
    if (!internalId) return { ok: false, error: 'session_delete 需要 internalId' }

    const all = store.list(ownerSessionId)
    const target = all.find((s) => s.id === internalId)
    if (!target) {
      return { ok: false, error: `内部会话 ${internalId} 不存在（请先 tree/list 取最新清单）` }
    }
    // confirmTitle 只是"随手核对"的可选校验：填了就逐字比（防 id 记错删错线），不填不拦
    if (confirmTitle && target.title.trim() !== confirmTitle) {
      return {
        ok: false,
        error: `confirmTitle 与目标标题不一致：「${target.title}」≠「${confirmTitle}」——标题抄错说明多半记错了 id，请先 get ${internalId} 核对`
      }
    }

    // 叶子判定：有原样继承子 → 子会话的 parentId 会悬空，压缩链断掉
    const children = all.filter((s) => s.parentId === internalId)
    if (children.length > 0) {
      return {
        ok: false,
        error: `「${target.title}」还有 ${children.length} 个继承子（${children.map((c) => `「${c.title}」`).join('、')}），删除会留下悬空父指针。先 reparent 把它们挂到别处，再删。`
      }
    }
    // 被时间线引用 → 其它副本的 timeSourceId 会指向不存在的节点，回溯断链
    const forks = all.filter((s) => s.timeSourceId === internalId)
    if (forks.length > 0) {
      return {
        ok: false,
        error: `「${target.title}」是 ${forks.length} 个时间副本的上游源（${forks.map((f) => `「${f.title}」`).join('、')}），删除会断掉时间线回溯。保留它作为回溯锚点，或一并清理那些副本后再删。`
      }
    }
    const compressed = collectCompressedParentIds(all)
    const wasActive = store.getActive(ownerSessionId) === internalId
    const note = target.timeBranchId
      ? '（它时间线已延续，本身只是只读底稿）'
      : compressed.has(internalId)
        ? ''
        : '（原本是可写尾端）'

    await store.delete(ownerSessionId, internalId)
    // 删除后立即刷新索引（索引是 AI 选择会话的唯一目录）
    writeSessionIndex(store, ownerSessionId)
    return {
      ok: true,
      data: {
        action: 'delete',
        internalId,
        title: target.title,
        deletedMessages: target.messageCount,
        releasedActive: wasActive,
        message: `已删除内部会话「${target.title}」（${internalId}，${target.messageCount} 条消息${note}）。${wasActive ? '它原是当前承接会话，承接指针已清除；下一轮会新建一条空白会话承接。' : ''}`
      }
    }
  }
}
