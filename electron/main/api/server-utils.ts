/**
 * server 侧公共工具函数与常量：把服务端（WebSocket / 上下文预算 / 异步委托）
 * 用到的魔法数字提取为命名常量，并提供上下文预算解析等跨模块共享能力。
 * 注意：只保留「有多个消费方」的共享项；单一消费方的辅助逻辑下沉到消费模块
 * （例：countFileToolChanges 唯一使用方是流式引擎，先从 utils 迁入 stream-runner，
 * 0.34 又因「可测性」独立为 stream-file-changes.ts——单消费方且无共享诉求的逻辑不该留在这里）。
 */
import { timingSafeEqual } from 'crypto'
import { DEFAULT_CONFIG, DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import type { ContextWindowConfig } from '@shared/types'
import { countMessagesTokens } from '@shared/utils/token-estimate'

// ===== 魔法数字提取为命名常量 =====
export const WS_MAX_PAYLOAD = 512 * 1024 * 1024
export const CORS_MAX_AGE = 86400
export const WS_PATH = '/ws'

/**
 * system 提示词 + 工具定义等固定开销（Token，保守常量），只用于向用户说明预算不含什么。
 * 月蚀按最低 1M 上下文模型设计：96K 中约 48K 给工具 schema、48K 给系统提示词/动态段/Hook；
 * 默认 256K 历史预算下仍有大量余量。当前全部内置工具 schema 约 36K Token，
 * 由 context-budget-overhead 测试守住工具侧 48K 上限。
 */
export const CONTEXT_RESERVE_SYSTEM_TOKENS = 98304
/** 注入总量裁剪阈值倍率：总量超过预算 1.5 倍才从最旧处裁（正常情况由换档先接管） */
export const INJECTION_TRIM_RATIO = 1.5
/** 换档最小正文占比：本档正文不足预算的 30% 就不换档，避免固定部分偏大时连环换档 */
export const ROLLOVER_MIN_BODY_RATIO = 0.3

/** 配置值 → 合法预算 Token（非正/NaN/Infinity 一律回落默认 256000） */
export function resolveContextBudgetTokens(configured?: unknown): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured)
  }
  return DEFAULT_CONTEXT_BUDGET_TOKENS
}

export interface EffectiveContextBudget {
  /** 配置值（已回落默认） */
  configured: number
  /** 生效值（Token）：等于配置值，不按模型窗口夹取 */
  effective: number
}

/**
 * 解析上下文/RAW 统一预算的生效值（单位 Token）。
 * 预算只有一个来源：用户设置的 contextBudgetTokens。程序不按模型名推算窗口，
 * 也不从预算里扣 system/工具/输出预留——用户配多少，会话正文就用多少。
 */
export function resolveEffectiveContextBudget(configured: unknown): EffectiveContextBudget {
  const configuredTokens = resolveContextBudgetTokens(configured)
  return { configured: configuredTokens, effective: configuredTokens }
}

/**
 * 由统一预算派生「上下文窗口」（config.contextWindow）。
 *
 * 为什么存在：上下文窗口、RAW 封口与内部会话换档本来就是同一个数字（config.contextBudgetTokens），
 * 历史上它们被拆成三个配置项，用户能在设置页看到三个互相覆盖的预算输入。现在预算只有一个来源，
 * contextWindow 降级为**派生投影**：`mode='chars'`、`chars=预算`，仅供
 * shared/utils/context-window.ts 的截断使用（线性回退路径 + TodoPanel 文件引用统计）。
 *
 * 写入点只有 ConfigStore（load / save / getEffective），任何调用方都不得单独配置它。
 * pairs 保留出厂默认值只为 `resolveToolResultKeepRecent` 的工具结果清理视野（pairs × 2 条），
 * 不再参与历史截断（mode 不是 pairs）。
 */
export function deriveContextWindowFromBudget(configured: unknown): ContextWindowConfig {
  return {
    mode: 'chars',
    chars: resolveContextBudgetTokens(configured),
    pairs: DEFAULT_CONFIG.contextWindow.pairs,
    tokensMode: true
  }
}

/**
 * 本轮内部会话注入总量的裁剪阈值（正文 + 锚点/继承摘要 + 父档尾巴 + 缓存索引）。
 * 为什么是 1.5 倍：换档按总量在 1 倍预算时触发，切档后固定部分随新摘要缩小；
 * 只有换档来不及（例如摘要还在生成、父档尾巴持续增长）才会摸到 1.5 倍，那时才裁头并明说。
 */
export function resolveSessionInjectionBudget(budgetTokens: number): number {
  return Math.floor(budgetTokens * INJECTION_TRIM_RATIO)
}

/** 会话正文 Token 数（统一计数口径；只统计 messages，不含摘要）：换档与注入保留都按它算 */
export function sessionBodyTokens(messages: ReadonlyArray<{ content?: unknown; role?: string; toolCalls?: unknown; attachments?: unknown }>): number {
  return countMessagesTokens(messages)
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