/**
 * server 侧公共工具函数与常量：把服务端（WebSocket / 上下文预算 / 异步委托）
 * 用到的魔法数字提取为命名常量，并提供模型窗口估算等跨模块共享能力。
 * 注意：只保留「有多个消费方」的共享项；单一消费方的辅助逻辑下沉到消费模块
 * （例：countFileToolChanges 唯一使用方是流式引擎，先从 utils 迁入 stream-runner，
 * 0.34 又因「可测性」独立为 stream-file-changes.ts——单消费方且无共享诉求的逻辑不该留在这里）。
 */
import { timingSafeEqual } from 'crypto'
import { resolveModelCapability } from './model-capability'
import { DEFAULT_CONFIG, DEFAULT_CONTEXT_BUDGET_TOKENS } from '@shared/types'
import type { ContextWindowConfig } from '@shared/types'
import { countMessagesTokens } from '@shared/utils/token-estimate'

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
 * system 提示词 + 工具定义等固定开销预留（Token，保守常量）。
 * 月蚀按最低 1M 上下文模型设计：96K 中约 48K 给工具 schema、48K 给系统提示词/动态段/Hook；
 * 默认 256K 历史预算下仍有大量余量。当前全部内置工具 schema 约 36K Token，
 * 由 context-budget-overhead 测试守住工具侧 48K 上限。
 */
export const CONTEXT_RESERVE_SYSTEM_TOKENS = 98304
/** 输出（回复/思考）预留（Token；未显式配置 llm.maxTokens 时的默认预留） */
export const CONTEXT_RESERVE_OUTPUT_TOKENS = 8192
/** 生效上下文预算的保底下限（模型窗口再小也至少保留这么多给正文） */
export const MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS = 1024
/** 换档在飞时注入总预算的临时放大倍率；仍受模型窗口安全上限约束 */
export const ROLLOVER_INJECTION_BUDGET_RATIO = 1.5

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
  /** 生效值（Token）：min(配置值, 模型窗口 - system/工具预留 - 输出预留) */
  effective: number
  /** 模型上下文窗口（Token） */
  modelWindow: number
  /** 预留总量（system/工具 + 输出） */
  reservedTokens: number
  /** 是否因模型窗口限制被夹小 */
  clampedByModel: boolean
}

/**
 * 解析上下文/RAW 统一预算的生效值（单位 Token）。
 * 为什么需要：配置默认 256000 Token，产品按最低 1M 上下文模型设计；读取侧仍按已登记模型窗口
 * 做防御性夹紧，不把未知窗口当成无限。预算超过「窗口 - system/工具/输出预留」时换档永不触发，
 * 一越过窗口就是整轮失败。
 */
export function resolveEffectiveContextBudget(
  configured: unknown,
  model: string | undefined | null,
  opts?: { outputReserveTokens?: number | null }
): EffectiveContextBudget {
  const configuredTokens = resolveContextBudgetTokens(configured)
  const cap = resolveModelCapability(model)
  const capOutput =
    opts?.outputReserveTokens != null &&
    Number.isFinite(opts.outputReserveTokens) &&
    opts.outputReserveTokens > 0
      ? Math.floor(opts.outputReserveTokens)
      : CONTEXT_RESERVE_OUTPUT_TOKENS
  const outputReserve = Math.min(Math.max(capOutput, 0), Math.max(0, cap.contextWindow))
  const reservedTokens = CONTEXT_RESERVE_SYSTEM_TOKENS + outputReserve
  const maxAllowed = Math.max(MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS, cap.contextWindow - reservedTokens)
  const effective = Math.max(MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS, Math.min(configuredTokens, maxAllowed))
  return {
    configured: configuredTokens,
    effective,
    modelWindow: cap.contextWindow,
    reservedTokens,
    clampedByModel: configuredTokens > maxAllowed
  }
}

/**
 * 由统一预算派生「上下文窗口」（config.contextWindow）。
 *
 * 为什么存在：上下文窗口、RAW 封口与内部会话换档本来就是同一个数字（config.contextBudgetTokens），
 * 历史上它们被拆成三个配置项，用户能在设置页看到三个互相覆盖的预算输入。现在预算只有一个来源，
 * contextWindow 降级为**派生投影**：`mode='chars'`、`chars=生效预算`，仅供
 * shared/utils/context-window.ts 的截断使用（线性回退路径 + TodoPanel 文件引用统计）。
 *
 * 写入点只有 ConfigStore（load / save / getEffective），任何调用方都不得单独配置它。
 * chars 用**生效值**而不是配置值：线性回退路径不扣 system/工具/输出预留，用配置值会越过模型窗口。
 * pairs 保留出厂默认值只为 `resolveToolResultKeepRecent` 的工具结果清理视野（pairs × 2 条），
 * 不再参与历史截断（mode 不是 pairs）。
 */
export function deriveContextWindowFromBudget(
  configured: unknown,
  model: string | undefined | null,
  opts?: { outputReserveTokens?: number | null }
): ContextWindowConfig {
  const budget = resolveEffectiveContextBudget(configured, model, opts)
  return {
    mode: 'chars',
    chars: budget.effective,
    pairs: DEFAULT_CONFIG.contextWindow.pairs,
    tokensMode: true
  }
}

/**
 * 本轮内部会话注入总预算（正文 + 锚点/继承摘要 + 父档尾巴 + 缓存索引）。
 * 换档在飞时可临时放大到 1.5 倍避免裁头，但绝不能越过「模型窗口 - system/工具/输出预留」。
 * 注意：这是消息历史预算，system/工具 schema 不占它；最终请求还需加上 reservedTokens。
 */
export function resolveSessionInjectionBudget(
  budget: EffectiveContextBudget,
  rolloverInProgress: boolean
): number {
  const modelSafeBudget = Math.max(
    MIN_EFFECTIVE_CONTEXT_BUDGET_TOKENS,
    budget.modelWindow - budget.reservedTokens
  )
  if (!rolloverInProgress) return Math.min(budget.effective, modelSafeBudget)
  return Math.min(
    Math.floor(budget.effective * ROLLOVER_INJECTION_BUDGET_RATIO),
    modelSafeBudget
  )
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