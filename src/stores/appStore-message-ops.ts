/**
 * @category 前端状态
 * @summary 消息行协议与工具调用行的纯更新函数（从 appStore-handlers 拆出）
 */
import type { ChatMessage, RowOp, ToolCall, ToolCallSummary } from '@shared/types'
import { TOOL_MAP } from '@shared/tools/registry'

/** 行协议：把一条 row_op 应用到消息（不可变；当前流与后台流共用同一份实现） */
export function applyRowOp(message: ChatMessage, op: RowOp): ChatMessage {
  const existing = message.rows ?? []
  switch (op.op) {
    case 'row.appended': {
      if (existing.some((r) => r.rowId === op.row.rowId)) return message
      const rows = [...existing, op.row].sort((a, b) => a.rowId - b.rowId)
      return { ...message, rows }
    }
    case 'row.upserted': {
      const idx = existing.findIndex((r) => r.rowId === op.row.rowId)
      const rows = idx === -1
        ? [...existing, op.row].sort((a, b) => a.rowId - b.rowId)
        : existing.map((r, i) => (i === idx ? op.row : r))
      return { ...message, rows }
    }
    case 'row.removed':
      return { ...message, rows: existing.filter((r) => r.rowId !== op.fromRowId) }
    case 'row.delta': {
      if (op.path.length !== 1 || op.path[0] !== 'text') return message
      const rows = existing.map((r) => {
        if (r.rowId !== op.rowId) return r
        if (r.kind !== 'assistantText' && r.kind !== 'reasoning') return r
        return { ...r, text: (r.text ?? '') + op.append }
      })
      return { ...message, rows }
    }
    default:
      return message
  }
}

/** tool_start：把一次工具调用挂到消息上（不可变） */
export function applyToolStart(
  message: ChatMessage,
  msg: { toolCallId?: string; toolName?: string; toolArgs?: string }
): ChatMessage {
  if (!msg.toolCallId || !msg.toolName) return message
  let args: Record<string, unknown> = {}
  if (msg.toolArgs) {
    try { args = JSON.parse(msg.toolArgs) as Record<string, unknown> } catch (e) { console.warn('[appStore] tool_start toolArgs 解析失败:', e) }
  }
  const meta = TOOL_MAP[msg.toolName]
  const toolCall: ToolCall = {
    id: msg.toolCallId,
    toolName: msg.toolName,
    toolLabel: meta?.name ?? msg.toolName,
    category: meta?.category ?? 'mechanism',
    args,
    status: 'running',
    startedAt: Date.now()
  }
  return { ...message, toolCalls: [...(message.toolCalls ?? []), toolCall] }
}

/** tool_end：更新工具调用终态（不可变；解析失败不创建孤立条目） */
export function applyToolEnd(
  message: ChatMessage,
  msg: { toolCallId?: string; toolName?: string; toolSummary?: string; toolResult?: string }
): ChatMessage {
  if (!msg.toolCallId || !message.toolCalls) return message
  let summary: ToolCallSummary | undefined
  if (msg.toolSummary) {
    try { summary = JSON.parse(msg.toolSummary) as ToolCallSummary } catch (e) { console.warn('[appStore] tool_end toolSummary 解析失败:', e) }
  }
  let isOk = true
  let errorMsg: string | undefined
  let resultData: unknown
  if (msg.toolResult) {
    try {
      const r = JSON.parse(msg.toolResult) as { ok?: boolean; data?: unknown; error?: string }
      if (r.ok === false) { isOk = false; errorMsg = r.error }
      else if (!r.ok && r.error) { isOk = false; errorMsg = r.error }
      resultData = r.data
    } catch (e) { console.warn('[appStore] tool_end toolResult 解析失败:', e) }
  }
  const idx = message.toolCalls.findIndex((tc) => tc.id === msg.toolCallId)
  if (idx === -1) {
    console.warn('[appStore] tool_end 未找到对应 toolCallId:', msg.toolCallId)
    return message
  }
  const updated = [...message.toolCalls]
  updated[idx] = {
    ...updated[idx],
    status: isOk ? 'done' : 'error',
    endedAt: Date.now(),
    result: {
      ok: isOk,
      data: resultData,
      error: errorMsg,
      summary: summary ?? { primary: msg.toolName ?? updated[idx].toolName }
    }
  }
  return { ...message, toolCalls: updated }
}