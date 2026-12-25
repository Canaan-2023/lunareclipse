/**
 * server 侧公共工具函数与常量：把服务端（WebSocket / 上下文预算 / 异步委托）
 * 用到的魔法数字提取为命名常量，并提供模型窗口估算等跨模块共享能力。
 * 注意：只保留「有多个消费方」的共享项；单一消费方的辅助逻辑下沉到消费模块
 * （例：countFileToolChanges 唯一使用方是流式引擎，先从 utils 迁入 stream-runner，
 * 0.34 又因「可测性」独立为 stream-file-changes.ts——单消费方且无共享诉求的逻辑不该留在这里）。
 */
import { timingSafeEqual } from 'crypto'
import { resolveModelCapability } from './model-capability'
import { RAW_MAX_CHARS } from '../services/raw-memory-writer'

// ===== 魔法数字提取为命名常量 =====
export const WS_MAX_PAYLOAD = 512 * 1024 * 1024
export const CORS_MAX_AGE = 86400
export const SOFT_BUDGET_RATIO = 0.5
export const WS_PATH = '/ws'

/**
 * 从模型名推断上下文窗口大小（token）。
 * 软预算动态化：软预算 = 模型上下文窗口 × SOFT_BUDGET_RATIO；
 * 原 SOFT_BUDGET_TOKENS 常量 16000 硬编码（注释停在 qwen 32k 时代），大窗口模型人为失忆。
 * 从 config.llm.model 推断窗口，保底 16000；tokenBudget 显式配置时优先（见各使用点三元）。
 * 窗口推断委托 model-capability 解析：registry 精确匹配 → 家族推断 → 128k 兜底。
 */
export function estimateModelWindow(model: string): number {
  return resolveModelCapability(model).contextWindow
}

/**
 * 会话上下文大小上限 = RAW 记忆字符上限（rawMaxChars，单源）。
 *
 * 用户 2026-12-25 定稿：「之前不是有 RAW 记忆这个概念吗？他本身不就是会话记录吗？
 * 上下文大小按照 RAW 统一，用户可以自定义大小，会话到了，就自动写摘要换会话。」
 * 因此取消旧「summaryBudgetChars / 模型窗口 ×1/4（保底 30000）」推导：
 * RAW 分卷大小与会话档案换档上限共用 config.rawMaxChars 一个设置，用户改一处两处同时生效。
 * 非正数 / NaN / Infinity 一律回落 RAW_MAX_CHARS（20000），防止上下文无上限膨胀。
 */
export function resolveRawUnifiedBudgetChars(rawMaxChars?: unknown): number {
  if (typeof rawMaxChars === 'number' && Number.isFinite(rawMaxChars) && rawMaxChars > 0) {
    return Math.floor(rawMaxChars)
  }
  return RAW_MAX_CHARS
}

/** 会话正文（不含摘要）字符数：换档与注入保留都按「原文多少」算，不让摘要吃掉正文预算 */
export function sessionBodyChars(messages: ReadonlyArray<{ content?: string }>): number {
  let sum = 0
  for (const m of messages) sum += (m?.content ?? '').length
  return sum
}

/**
 * 判定请求来源是否为回环地址（本机进程直连）。
 * 覆盖 IPv4 与 IPv6 的常见回环形态：127.0.0.1、::1、IPv4-mapped IPv6（::ffff:127.0.0.1）。
 * 为什么放这里而不是各模块私有：master-router.ts（/api/v1 requireLoopback）需要同一判定口径，
 * 提取单源保证「回环」语义全程一致。
 */
export function isLoopback(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/**
 * 令牌常量时间比较：访问令牌（Bearer 头 / /reports/ query / WS 握手）的统一判定口径。
 * 为什么存在：三处原本各自用 `===` 字符串比较，长度信息提前泄漏（时序侧信道），且
 * 「实现改一处、测试按旧语义断言」存在分叉风险；抽成单源后用 crypto.timingSafeEqual，
 * 长度不同直接判不相等（timingSafeEqual 本身要求等长 Buffer，不等长需先短路）。
 * 语义与旧 `===` 完全等价：只有完全一致才返回 true，undefined/null 一律 false。
 */
export function tokensEqual(actual: string | null | undefined, expected: string): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))
}