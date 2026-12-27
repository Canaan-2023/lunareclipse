/**
 * 任务 7：工具调用记录与附件元数据进内部会话上下文。
 *
 * 工具记录格式：每条「工具名 + 关键参数 + 成败 + 简短结果」约 200 字，每轮合计约 1500 字，
 * 写入内部会话时作为紧跟 assistant 的 role:'note' 消息（注入时是 system 附注，不拼进 assistant 正文）。
 * 附件只记录「附件名 + 路径」，不保存附件二进制/内容。
 */
import type { Attachment } from '@shared/types'
import { redactSecrets } from './redact'

export const TOOL_RECORD_ITEM_MAX_CHARS = 200
export const TOOL_RECORD_TURN_MAX_CHARS = 1500
const TOOL_RECORD_MAX_ITEMS = 30

export interface ToolCallRecord {
  name: string
  args?: Record<string, unknown>
  /** 行协议 status 或由结果判定 */
  ok?: boolean
  result?: string
}

/** 关键参数白名单（路径/命令/查询词优先） */
const KEY_ARG_NAMES = [
  'path', 'file_path', 'filePath', 'file', 'dir', 'cwd', 'directory',
  'command', 'cmd', 'query', 'q', 'keyword', 'pattern', 'url', 'uri', 'target', 'name', 'id'
]

function stringifyArg(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return ''
  }
}

/** 从工具参数提取关键参数文本（path=... / command=... 等）；无白名单键时退回精简 JSON */
export function formatToolKeyArgs(args: Record<string, unknown> | undefined): string {
  if (!args || typeof args !== 'object') return ''
  const picked: string[] = []
  for (const key of KEY_ARG_NAMES) {
    if (!(key in args)) continue
    const val = stringifyArg(args[key]).replace(/\s+/g, ' ').trim()
    if (!val) continue
    picked.push(`${key}=${val.slice(0, 120)}`)
    if (picked.length >= 3) break
  }
  if (picked.length === 0) {
    for (const [key, v] of Object.entries(args).slice(0, 3)) {
      const val = stringifyArg(v).replace(/\s+/g, ' ').trim()
      if (val) picked.push(`${key}=${val.slice(0, 80)}`)
    }
  }
  return redactSecrets(picked.join('；'))
}

/** 判定工具结果成败并抽取简短结果文本 */
export function classifyToolResult(
  resultText: string,
  statusOk?: boolean
): { ok: boolean; summary: string } {
  const raw = (resultText ?? '').replace(/\s+/g, ' ').trim()
  let ok = statusOk ?? true
  let text = raw
  try {
    const parsed = JSON.parse(resultText) as Record<string, unknown>
    if (parsed && typeof parsed === 'object') {
      const failed = parsed.ok === false || typeof parsed.error === 'string' || statusOk === false
      if (failed) {
        ok = false
        const err = parsed.error ?? parsed.message
        text = typeof err === 'string' ? err : raw
      } else {
        ok = true
        const out = parsed.output ?? parsed.result ?? parsed.data ?? parsed.message ?? parsed.content
        if (typeof out === 'string') text = out
        else if (out !== undefined) text = stringifyArg(out)
      }
    }
  } catch {
    // 非 JSON 结果：按 statusOk 判定
  }
  return { ok, summary: redactSecrets(text) }
}

/** 组装本轮工具调用记录附注文本（不含则返回空串） */
export function buildToolTurnNote(records: readonly ToolCallRecord[]): string {
  if (!records || records.length === 0) return ''
  const header = '【工具调用记录】'
  const lines: string[] = []
  let used = header.length
  for (const r of records.slice(0, TOOL_RECORD_MAX_ITEMS)) {
    const name = (r.name || 'unknown').slice(0, 60)
    const { ok, summary } = classifyToolResult(r.result ?? '', r.ok)
    const argsText = formatToolKeyArgs(r.args)
    const prefix = `- ${name} ${ok ? '成功' : '失败'}${argsText ? `｜参数：${argsText}` : ''}｜结果：`
    const room = Math.max(0, TOOL_RECORD_ITEM_MAX_CHARS - prefix.length)
    let line = (prefix + summary.slice(0, room)).slice(0, TOOL_RECORD_ITEM_MAX_CHARS)
    if (summary.length > room && line.length >= TOOL_RECORD_ITEM_MAX_CHARS) {
      line = line.slice(0, TOOL_RECORD_ITEM_MAX_CHARS - 1) + '…'
    }
    if (used + 1 + line.length > TOOL_RECORD_TURN_MAX_CHARS) break
    lines.push(line)
    used += 1 + line.length
  }
  if (lines.length === 0) return ''
  return redactSecrets([header, ...lines].join('\n'))
}

/** 带附件的用户消息入档文本：原文 + 附件名/路径（不存附件内容） */
export function userContentWithAttachments(
  content: string,
  attachments: readonly Attachment[] | undefined
): string {
  if (!attachments || attachments.length === 0) return content
  const lines: string[] = []
  for (const a of attachments) {
    const name = typeof a?.name === 'string' && a.name.trim() ? a.name.trim() : '未命名附件'
    const path = typeof a?.path === 'string' && a.path.trim() ? a.path.trim() : ''
    lines.push(path ? `- ${name}（${path}）` : `- ${name}`)
  }
  if (lines.length === 0) return content
  const block = `【附件】\n${redactSecrets(lines.join('\n'))}`
  return content.trim() ? `${content}\n${block}` : block
}