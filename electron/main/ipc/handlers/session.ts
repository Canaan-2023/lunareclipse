/**
 * 会话管理 IPC：渲染进程对会话（月蚀对话 + 内部会话）的
 * 列表/读取/创建/改名/删除/清空等操作在这里注册通道，
 * 参数经校验后转发给 SessionStore，是聊天与设置界面的数据出入口。
 */
import type { ipcMain as ipcMainType } from 'electron'
import type { SessionStore } from '../../api/session-store'
import type { ConfigStore } from '../../api/config-store'
import type { InternalSessionStore } from '../../services/internal-session-store'
import { DEFAULT_INTERNAL_SESSION_TITLE } from '../../services/internal-session-store'
import type { ChatMessage, Session, InternalSession, InternalSessionSummary, InternalSessionPage } from '@shared/types'
import { safeHandle } from './safe-handle'
import { clearPreviewFile } from '../../services/workspace-state'
import { emitExternalSessionDeleted } from '../../api/conversation-turn'
import { getInternalSessionRemoveMessages, getInternalSessionRewind } from '../../api/service-refs'

export function registerSessionHandlers(
  ipc: typeof ipcMainType,
  sessionStore: SessionStore,
  configStore: ConfigStore,
  getInternalSessionStore: () => InternalSessionStore | null,
  onSessionDeleted?: (id: string) => void
): void {
  ipc.handle('session:list', () => sessionStore.list())

  ipc.handle('session:get', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return null
    return sessionStore.get(id)
  })

  // 多 AI：新建会话可指定所属 AI 编号（aiId；旧调用不传 = 月蚀 AI1）
  ipc.handle('session:create', (_event, aiId: unknown) => {
    const n = typeof aiId === 'number' && Number.isInteger(aiId) && aiId >= 1 ? aiId : undefined
    return sessionStore.create(n)
  })

  safeHandle<Session | null>(
    ipc, 'session:rename',
    (_event, id: unknown, title: unknown) => {
      if (typeof id !== 'string' || !id) return null
      sessionStore.rename(id, typeof title === 'string' ? title : '')
      return sessionStore.get(id)
    },
    null
  )

  ipc.handle('session:delete', async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return false
    /**
     * 0.53.17：自主域保护已整体撤销——删除会话没有例外分支。
     * 之前 ADR-25 为「自主数据不随删会话清空」留了入口拒绝与级联跳过，
     * 结果只是让 `room-autonomous-*` 越积越多、用户点名删除也删不掉。
     */
    await sessionStore.delete(id)
    // 级联：清掉该会话名下内部会话的在飞写链（文件已随会话文件夹删除）
    getInternalSessionStore()?.deleteByOwner(id)
    clearPreviewFile()
    emitExternalSessionDeleted(id)
    onSessionDeleted?.(id)
    return true
  })

  safeHandle<boolean>(
    ipc, 'session:saveMessages',
    (_event, id: unknown, messages: unknown) => {
      if (typeof id !== 'string' || !id) return false
      if (!Array.isArray(messages)) return false
      sessionStore.saveMessages(id, messages as ChatMessage[])
      return true
    },
    false // 校验失败返回 false；保存异常直接抛出由渲染进程捕获
  )

  safeHandle<Session | null>(
    ipc, 'session:setModel',
    (_event, id: unknown, model: unknown) => {
      if (typeof id !== 'string' || !id) return null
      sessionStore.setModel(id, typeof model === 'string' ? model : null)
      return sessionStore.get(id)
    },
    null
  )

  // ===== 内部会话 CRUD：前端树块挂载位原位替换为内部会话列表/详情=====
  // 读 2：列表（不含消息正文）+ 单条详情

  ipc.handle('session:listInternalSessions', (_event, sessionId: unknown): InternalSessionSummary[] => {
    if (typeof sessionId !== 'string' || !sessionId) return []
    const store = getInternalSessionStore()
    if (!store) return []
    return store.list(sessionId)
  })

  // 当前承接指针（显式选择或自动路由落定）：前端树用它标出「正在承接」的那条会话。
  // 与 activeInternalSession（用户点开的详情）无关——前者是 AI 的写入目标，后者是 UI 预览。
  ipc.handle('session:getActiveInternalSession', (_event, sessionId: unknown): string | null => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    const store = getInternalSessionStore()
    if (!store) return null
    return store.getActive(sessionId)
  })

  ipc.handle('session:setActiveInternalSession', (_event, sessionId: unknown, internalId: unknown): boolean => {
    if (typeof sessionId !== 'string' || !sessionId || typeof internalId !== 'string' || !internalId) return false
    const store = getInternalSessionStore()
    if (!store) return false
    return store.setActive(sessionId, internalId)
  })

  ipc.handle('session:getInternalSession', (_event, sessionId: unknown, internalId: unknown): InternalSession | null => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    if (typeof internalId !== 'string' || !internalId) return null
    const store = getInternalSessionStore()
    if (!store) return null
    return store.get(sessionId, internalId)
  })

  // 分页读取（详情页用）：只返回一页消息，长会话不会一次性跨 IPC / 渲染全部内容
  ipc.handle('session:getInternalSessionPage', (_event, sessionId: unknown, internalId: unknown, opts: unknown): InternalSessionPage | null => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    if (typeof internalId !== 'string' || !internalId) return null
    const store = getInternalSessionStore()
    if (!store) return null
    const o = opts && typeof opts === 'object' ? (opts as { offset?: unknown; limit?: unknown }) : {}
    return store.getPage(sessionId, internalId, {
      offset: typeof o.offset === 'number' ? o.offset : undefined,
      limit: typeof o.limit === 'number' ? o.limit : undefined,
    })
  })

  // 写 3：创建 / 更新（title/summary/messages 就地编辑）/ 删除

  // 前端手动「新建会话」：保持独立根语义（不挂 parentId、不向下展开）。
  // 为什么：向下展开只发生在 AI 新建链路（自动路由/session_select 工具按候选尾端挂父）；
  // 用户手动新建是显式开启一张与既有会话无关的白纸，挂父会错误地把已有工作线压缩冻结。
  // 若未来前端要「在该会话下新建子会话」（手动分叉），需另行传入 parentId 并复用 store.create 的继承参数。
  // 建即承接：create 成功后写入 active 指针（与 session_select 工具 create 路径、自动路由
  // createAndActivate 建即承接语义对齐）。为什么必须：主回复轮是「显式选择优先」——active
  // 指针残留指向老承接时，新建分支永远收不到新消息注入（0.31 线上缺陷）；用户手动新建就是
  // 显式宣告「接下来写这张新白纸」，必须覆盖旧指针。
  ipc.handle('session:createInternalSession', (_event, sessionId: unknown, title: unknown, content: unknown): InternalSession | null => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    const store = getInternalSessionStore()
    if (!store) return null
    const created = store.create(sessionId, {
      title: typeof title === 'string' ? title : DEFAULT_INTERNAL_SESSION_TITLE,
      content: typeof content === 'string' && content.length > 0 ? content : undefined
    })
    if (created) store.setActive(sessionId, created.id)
    return created
  })

  ipc.handle('session:updateInternalSession', async (_event, sessionId: unknown, internalId: unknown, patch: unknown): Promise<InternalSession | null> => {
    if (typeof sessionId !== 'string' || !sessionId) return null
    if (typeof internalId !== 'string' || !internalId) return null
    const store = getInternalSessionStore()
    if (!store) return null
    if (!patch || typeof patch !== 'object') return null
    const p = patch as Partial<Pick<InternalSession, 'title' | 'summary' | 'messages' | 'cacheLocations'>>
    // 只允许白名单字段写入；messages 必须是数组
    if (p.title !== undefined && typeof p.title !== 'string') return null
    if (p.summary !== undefined && typeof p.summary !== 'string') return null
    if (p.messages !== undefined && !Array.isArray(p.messages)) return null
    if (p.cacheLocations !== undefined && !Array.isArray(p.cacheLocations)) return null
    await store.update(sessionId, internalId, {
      title: p.title,
      summary: p.summary,
      messages: p.messages,
      cacheLocations: p.cacheLocations
    })
    return store.get(sessionId, internalId)
  })

  ipc.handle('session:deleteInternalSession', async (_event, sessionId: unknown, internalId: unknown): Promise<boolean> => {
    if (typeof sessionId !== 'string' || !sessionId) return false
    if (typeof internalId !== 'string' || !internalId) return false
    const store = getInternalSessionStore()
    if (!store) return false
    await store.delete(sessionId, internalId)
    return true
  })

  // 撤回/删除消息同步：从该用户会话名下所有内部会话中剔除对应消息原文
  // （展示层撤回只置 recalled 不清 content；内部会话若留原文，下一轮注入仍会带上 → 泄漏）
  safeHandle<number>(
    ipc, 'session:removeInternalMessages',
    async (_event, sessionId: unknown, messageIds: unknown) => {
      if (typeof sessionId !== 'string' || !sessionId) return 0
      if (!Array.isArray(messageIds)) return 0
      const ids = messageIds.filter((m): m is string => typeof m === 'string')
      if (ids.length === 0) return 0
      // 任务 6：优先走内部会话层（等维护队列 → 作废换档 → 删除 → 重算受影响摘要 → 刷新索引）
      const removeViaLayer = getInternalSessionRemoveMessages()
      if (removeViaLayer) return removeViaLayer(sessionId, ids)
      const store = getInternalSessionStore()
      if (!store) return 0
      return store.removeMessagesByOwner(sessionId, ids)
    },
    0
  )

  // REWIND：回退到目标消息（含）为止——目标之后的全部消息从用户展示层（SessionStore）
  // 与 AI 上下文层（InternalSessionStore）同步删除，回到「这条消息之后」的时间点。
  // 破坏性操作（无回收站）：由渲染进程确认后调用；流式期间前端操作栏隐藏不会触发，
  // 这里不额外做流式拦截（REWIND 时后端若无活跃流即可安全截断）。
  safeHandle<Session | null>(
    ipc, 'session:rewind',
    async (_event, id: unknown, messageId: unknown) => {
      if (typeof id !== 'string' || !id) return null
      if (typeof messageId !== 'string' || !messageId) return null
      const session = sessionStore.get(id)
      if (!session) return null
      const msgs = session.messages ?? []
      const idx = msgs.findIndex((m) => m.id === messageId)
      if (idx < 0) return null
      const futureIds = msgs.slice(idx + 1).map((m) => m.id)
      // 用户层：内存缓存同步更新 + 异步合并写盘；get 读缓存，截断后立即可见
      sessionStore.saveMessages(id, msgs.slice(0, idx + 1))
      // AI 层：任务 6 优先走内部会话层（等队列 → 作废换档 → 截断/删后代续档/指针指回目标 → 刷新索引）
      const rewindViaLayer = getInternalSessionRewind()
      if (rewindViaLayer) {
        await rewindViaLayer(id, messageId, futureIds)
      } else {
        const store = getInternalSessionStore()
        if (store) {
          await store.truncateMessagesByOwner(id, messageId, futureIds)
        }
      }
      return sessionStore.get(id)
    },
    null
  )
}