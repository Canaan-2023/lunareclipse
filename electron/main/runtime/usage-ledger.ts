/**
 * @category 核心
 * @summary 成本与用量账本（ADR-51）：Run token/费用 + 工具蒸馏额外 LLM 调用开销聚合
 *
 * 为什么存在：方案要求「每次请求记录 tokens/延迟/费用（价格未知就显示未知，不编费用）」以及
 * 「先记录蒸馏的额外模型开销真实数据，再决定默认策略」。本模块把 `runs.usage_json` 与
 * `tool.distill` 事件聚合成可解释账本：费用价格表未配置时一律 costUsd=null（另给 knownCostUsd 与未知笔数）。
 * 不删理由：把未知费用当 0 会把贵模型/额外蒸馏开销伪装成免费。
 */
import type { RunRecord } from '@shared/runtime/run'
import type { RuntimeEvent } from '@shared/runtime/run'

export interface ModelUsageBucket {
  model: string
  runs: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
  /** 仅汇总已知费用的部分（可能为 0）；必须配合 costUnknownRuns 解读 */
  knownCostUsd: number
  /** 未给出 costUsd 的运行笔数 */
  costUnknownRuns: number
  /** 全部运行都有价格时等于 knownCostUsd；否则为 null（费用未知，绝不拿部分和冒充总价） */
  costUsd: number | null
}

export interface DistillOverheadSummary {
  /** 实际发起的蒸馏 LLM 请求次数（含失败/超时重试，不含缓存命中与跳过项） */
  llmCalls: number
  /** 蒸馏失败或超时未产出内容的次数 */
  failedCalls: number
  /** 原始工具结果总字符数 */
  rawResultChars: number
  /** 实际送进蒸馏模型的字符数（含 truncateMiddle 截断后的输入） */
  sentInputChars: number
  /** 蒸馏模型返回正文总字符数 */
  outputChars: number
  /** provider 报告了 usage 的调用次数（未报告时不把 0 当作真实 0） */
  usageReportedCalls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
  /** 蒸馏请求耗时合计（毫秒） */
  durationMsTotal: number
  /** 未配置蒸馏价格表，恒为 null（未知） */
  costUsd: null
}

export interface RuntimeUsageLedger {
  totals: Omit<ModelUsageBucket, 'model'>
  byModel: ModelUsageBucket[]
  distill: DistillOverheadSummary
  note: string
}

function makeBucketTotals() {
  return { runs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, knownCostUsd: 0, costUnknownRuns: 0, costUsd: null as number | null }
}

function addRunToBucket(b: ReturnType<typeof makeBucketTotals>, r: RunRecord): void {
  b.runs += 1
  const u = r.usage
  b.inputTokens += u?.inputTokens ?? 0
  b.outputTokens += u?.outputTokens ?? 0
  b.cacheReadTokens += u?.cacheReadTokens ?? 0
  b.reasoningTokens += u?.reasoningTokens ?? 0
  if (typeof u?.costUsd === 'number' && Number.isFinite(u.costUsd)) {
    b.knownCostUsd = Math.round((b.knownCostUsd + u.costUsd) * 1e8) / 1e8
  } else {
    b.costUnknownRuns += 1
  }
}

function finalizeBucket<T extends ReturnType<typeof makeBucketTotals>>(b: T): T & { costUsd: number | null } {
  return { ...b, costUsd: b.costUnknownRuns === 0 ? b.knownCostUsd : null }
}

export function aggregateRuntimeUsage(runs: readonly RunRecord[], events: readonly RuntimeEvent[]): RuntimeUsageLedger {
  const totals = makeBucketTotals()
  const byModelMap = new Map<string, ReturnType<typeof makeBucketTotals>>()
  for (const r of runs) {
    addRunToBucket(totals, r)
    const key = r.modelProfile || (typeof r.meta?.model === 'string' && r.meta.model ? r.meta.model : 'default')
    let b = byModelMap.get(key)
    if (!b) {
      b = makeBucketTotals()
      byModelMap.set(key, b)
    }
    addRunToBucket(b, r)
  }
  const byModel: ModelUsageBucket[] = [...byModelMap.entries()]
    .map(([model, b]) => ({ model, ...finalizeBucket(b) }))
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model))

  const distill: DistillOverheadSummary = {
    llmCalls: 0,
    failedCalls: 0,
    rawResultChars: 0,
    sentInputChars: 0,
    outputChars: 0,
    usageReportedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: 0,
    durationMsTotal: 0,
    costUsd: null
  }
  for (const ev of events) {
    if (ev.type !== 'tool.distill') continue
    const p = ev.payload
    distill.llmCalls += 1
    if (p.ok === false) distill.failedCalls += 1
    distill.rawResultChars += typeof p.rawResultChars === 'number' ? p.rawResultChars : 0
    distill.sentInputChars += typeof p.sentInputChars === 'number' ? p.sentInputChars : 0
    distill.outputChars += typeof p.outputChars === 'number' ? p.outputChars : 0
    distill.durationMsTotal += typeof p.durationMs === 'number' ? p.durationMs : 0
    if (p.usageReported === true) {
      distill.usageReportedCalls += 1
      distill.inputTokens += typeof p.inputTokens === 'number' ? p.inputTokens : 0
      distill.outputTokens += typeof p.outputTokens === 'number' ? p.outputTokens : 0
      distill.cacheReadTokens += typeof p.cacheReadTokens === 'number' ? p.cacheReadTokens : 0
      distill.reasoningTokens += typeof p.reasoningTokens === 'number' ? p.reasoningTokens : 0
    }
  }

  return {
    totals: finalizeBucket(totals),
    byModel,
    distill,
    note: 'costUsd 为 null 表示存在未配置价格/未知费用的请求（knownCostUsd 只是已知部分之和，非总价）；distill token 仅累加 provider 实际报告了 usage 的调用。'
  }
}
