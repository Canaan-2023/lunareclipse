/**
 * 统一 Token 计数/估算入口（shared，前后端共用）。
 * 为什么存在：上下文组装、预算裁剪、换档触发、RAW 累计与封口必须使用同一计数口径；
 * 此前不同模块各自用字符数或不同换算，导致“预算 256K Token”在不同链路上含义不一致。
 *
 * 计数口径（明确、稳定、偏保守）：
 * - 项目现有依赖没有随模型分发的精确 tokenizer，这里采用偏保守的确定性估算：
 *   · ASCII 字母/数字/空白：约 4 字符 ≈ 1 token
 *   · ASCII 标点/代码符号：约 2 字符 ≈ 1 token
 *   · 非 ASCII（中文等）字符：1 字符 ≈ 1 token（对主流中文 tokenizer 偏高，宁高勿低）
 *   · 非 BMP 字符（emoji 等）：1 字符 ≈ 2 token
 * - 计消息时每条附加 4 token 结构开销；工具调用参数、附件元数据（名称/路径/类型/大小）按文本计；
 *   多模态二进制内容（图片 base64、音频等）不按字节计入，只给固定占位 token。
 * - 估算值仅用于预算/裁剪/换档判断，不代表供应商账单的实际 token。
 *
 * 作用：导出 countTokens / countTextTokens / countMessageTokens / countMessagesTokens 以及
 * 兼容别名 estimateTokens / estimateMessagesTokens / estimateTokensByLength 与 FIFO 截断 truncateByFifo。
 */
const ASCII_PLAIN_PER_TOKEN = 4
const ASCII_DENSE_PER_TOKEN = 2
const NON_ASCII_TOKENS_PER_CHAR = 1
const ASTRAL_TOKENS_PER_CHAR = 2
/** 每条消息的角色/分隔等结构开销（保守常量） */
export const MESSAGE_OVERHEAD_TOKENS = 4

function isPlainAscii(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09
  )
}

/**
 * 统计文本的估算 token 数（统一计数入口）。
 * 接受 string | null | undefined——null/空串返回 0（ApiMessage.content 可为 null）。
 */
export function countTokens(text: string | null | undefined): number {
  if (!text) return 0
  let plainAscii = 0
  let denseAscii = 0
  let nonAscii = 0
  let astral = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number
    if (cp < 0x80) {
      if (isPlainAscii(cp)) plainAscii += 1
      else denseAscii += 1
    } else if (cp > 0xffff) {
      astral += 1
    } else {
      nonAscii += 1
    }
  }
  return Math.ceil(
    plainAscii / ASCII_PLAIN_PER_TOKEN +
      denseAscii / ASCII_DENSE_PER_TOKEN +
      nonAscii * NON_ASCII_TOKENS_PER_CHAR +
      astral * ASTRAL_TOKENS_PER_CHAR
  )
}

/** countTokens 的显式别名（语义强调文本） */
export const countTextTokens = countTokens

/** 兼容别名：旧调用点全部走同一计数实现 */
export const estimateTokens = countTokens

/**
 * 兼容别名（旧“按长度快速估算”）：不再另写一套混合换算，直接走统一计数入口。
 */
export function estimateTokensByLength(text: string | null | undefined): number {
  return countTokens(text)
}

/** 把消息 content 规整为可计数的文本（不把二进制内容误当文本计） */
function contentToCountableText(content: unknown): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
        continue
      }
      if (!part || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      const type = typeof p.type === 'string' ? p.type : ''
      if (typeof p.text === 'string') {
        parts.push(p.text)
      } else if (typeof p.content === 'string') {
        parts.push(p.content)
      } else if (type === 'image_url' || type === 'image' || type === 'input_image') {
        // 图片二进制/base64 不计入文本 token，只给固定占位
        parts.push('[image]')
      } else if (type === 'input_audio' || type === 'audio') {
        parts.push('[audio]')
      } else if (type === 'file' || type === 'input_file') {
        parts.push('[file]')
      }
    }
    return parts.join('\n')
  }
  try {
    return JSON.stringify(content) ?? ''
  } catch {
    return ''
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

export interface TokenCountableMessage {
  role?: string
  content?: unknown
  toolCalls?: unknown
  attachments?: unknown
}

/**
 * 单条消息的估算 token 数：正文 + 结构开销 + 工具调用参数 + 附件元数据。
 * 附件只计元数据（名称/路径/类型/大小），绝不计入二进制内容。
 */
export function countMessageTokens(message: TokenCountableMessage | null | undefined): number {
  if (!message || typeof message !== 'object') return 0
  let tokens = MESSAGE_OVERHEAD_TOKENS + countTokens(contentToCountableText(message.content))
  if (message.toolCalls) {
    tokens += countTokens(safeJson(message.toolCalls))
  }
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    const meta = message.attachments.map((a) => {
      if (!a || typeof a !== 'object') return a
      const att = a as Record<string, unknown>
      return {
        name: att.name,
        path: att.path,
        type: att.mimeType ?? att.type,
        size: att.size
      }
    })
    tokens += countTokens(safeJson(meta))
  }
  return tokens
}

/** 消息数组的估算 token 总数（统一入口） */
export function countMessagesTokens(messages: ReadonlyArray<TokenCountableMessage>): number {
  let sum = 0
  for (const m of messages) sum += countMessageTokens(m)
  return sum
}

/** 兼容别名：旧调用点（estimateMessagesTokens）与 countMessagesTokens 同口径 */
export function estimateMessagesTokens(messages: ReadonlyArray<TokenCountableMessage>): number {
  return countMessagesTokens(messages)
}

/**
 * 旧字符预算 → 新 Token 预算的兼容换算（仅用于配置迁移，保留用户原有预算意图）。
 * 对一段代表性中英混排样本使用同一 countTokens 口径计数，按「token / 字符」比例换算。
 */
const LEGACY_CHAR_BUDGET_SAMPLE =
  '用户的提问与助手的回复：请检查 D:\\work\\app\\src\\index.ts 的配置，并给出修改建议。\nAssistant: 已读取文件，准备更新 contextBudgetTokens 配置项并复验结果。\n'

export function legacyCharBudgetToTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  const sampleTokens = countTokens(LEGACY_CHAR_BUDGET_SAMPLE)
  const ratio = sampleTokens / LEGACY_CHAR_BUDGET_SAMPLE.length
  return Math.max(1, Math.ceil(Math.floor(chars) * ratio))
}

/**
 * FIFO 截断结果
 * - messages: 保留的消息（system + 部分 non-system，正序）
 * - droppedCount: 被截断的消息数
 * - droppedMessages: 被截断的消息列表（扫描这些消息的折叠标记，递归删除 detail 文件）
 *
 * content 类型为 string | null，对齐 ApiMessage（LLM 返回的 assistant 消息 content 可为 null）。
 */
export interface TruncateResult {
  messages: { role: string; content: string | null }[]
  droppedCount: number
  droppedMessages: { role: string; content: string | null }[]
}

export function truncateByFifo(
  messages: { role: string; content: string | null }[],
  budgetTokens: number,
  reservedForReply = 1024
): TruncateResult {
  if (budgetTokens <= 0) return { messages, droppedCount: 0, droppedMessages: [] }
  const available = budgetTokens - reservedForReply
  if (available <= 0) return { messages: [], droppedCount: messages.length, droppedMessages: messages }

  const systemMsgs: { role: string; content: string | null }[] = []
  const nonSystem: { role: string; content: string | null }[] = []
  for (const m of messages) {
    if (m.role === 'system') systemMsgs.push(m)
    else nonSystem.push(m)
  }

  const systemTokens = systemMsgs.reduce((s, m) => s + countTokens(m.content), 0)
  let remaining = available - systemTokens

  const keptNonSystem: { role: string; content: string | null }[] = []
  const droppedMsgs: { role: string; content: string | null }[] = []
  let budgetExceeded = false

  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i]
    const t = countTokens(msg.content)
    if (remaining - t < 0) {
      budgetExceeded = true
      for (let j = i; j >= 0; j--) {
        droppedMsgs.unshift(nonSystem[j])
      }
      break
    }
    remaining -= t
    keptNonSystem.unshift(msg)
  }

  const ordered = [...systemMsgs, ...keptNonSystem]
  return {
    messages: ordered,
    droppedCount: budgetExceeded ? droppedMsgs.length : 0,
    droppedMessages: droppedMsgs
  }
}