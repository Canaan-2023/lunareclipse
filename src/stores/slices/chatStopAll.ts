/**
 * 为什么存在：「全部停止」要同时叫停本会话在飞的回复与后台任务（服务端按 sessionId 取消），
 * 这段动作独立于 chatSlice 其余逻辑；单独成文件也让 chatSlice 留在 800 行体量红线之下。
 * 作用：通知服务端 stop_all → 把在飞回复标记为 aborted 并落盘。
 */
import { wsState, safeSave } from '../appStore-handlers'
import type { SliceGet, SliceSet } from './appStore-shared'

/** 停止当前会话：发 stop_all 指令；若本会话有在飞回复则立即收敛为已中止并保存 */
export function stopAllInSession(set: SliceSet, get: SliceGet): void {
  const { ws, streamingMessageId, currentSessionId, currentMessages } = get()
  if (!ws) return
  wsState.lastUserAbortTs = Date.now()
  ws.send(JSON.stringify({ type: 'stop_all', sessionId: currentSessionId ?? undefined }))
  if (streamingMessageId) {
    set({
      status: 'idle',
      streamingMessageId: null,
      currentMessages: currentMessages.map((m) =>
        m.id === streamingMessageId ? { ...m, aborted: true } : m
      )
    })
    if (currentSessionId) safeSave(currentSessionId, get().currentMessages)
  }
}
