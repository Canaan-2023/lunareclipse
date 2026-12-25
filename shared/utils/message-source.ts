/**
 * 消息来源判定：区分「真实用户/助手消息」与「系统/钩子注入消息」。
 * 为什么存在：注入消息以 role='user' + 文本前缀进入上下文，摘要、记忆、路由、RAW 提取
 * 若按 role 判断会把系统注入误当用户发言，污染长期记忆与摘要语义。
 * 约定：新注入消息应设置 source='injected'；历史数据与 activation 标记按内容前缀/标志兜底识别。
 */
import type { ChatMessage } from '../types/chat'

/** 系统注入消息的文本前缀（历史数据无 source 字段时的兜底判据） */
export const INJECTED_MESSAGE_PREFIX = '【系统注入'

export function isInjectedMessage(
  m: Pick<ChatMessage, 'activation' | 'source' | 'content'> | { activation?: boolean; source?: string; content?: unknown } | null | undefined
): boolean {
  if (!m) return false
  if (m.activation === true || m.source === 'injected') return true
  return typeof m.content === 'string' && m.content.trimStart().startsWith(INJECTED_MESSAGE_PREFIX)
}
