/**
 * @category 核心
 * @summary 工具结果蒸馏与 Artifact 回调工厂（ADR-51：主会话流式 / ConversationTurn / 子 agent / 工作流统一）
 *
 * 为什么存在：蒸馏口径（重试、护栏、摘要附原文索引）与原文 Artifact 落盘必须在所有链路共用一套工厂，
 * 不能主会话一套、工作流/记忆工作流又手写一套回调闭包（B3 已删除 assembly-kernel / assembly-backend 中
 * 重复内联的 `workflowDistillCallbacks` 闭包，统一调 `buildDistillCallbacks`）。
 * 同时把蒸馏每次真实 LLM 调用的 token/字符/耗时开销写入统一 RuntimeStore `tool.distill` 事件供成本账本汇总。
 * 不删理由：没有统一回调工厂，蒸馏开销与原文保底就会在边缘链路悄悄缺失。
 */
import type { ConfigStore } from './config-store'
import type { LLMClient } from './llm'
import {
  ToolResultDistiller,
  DEFAULT_DISTILL_CONFIG,
  type DistillConfig,
  type DistillLlmCallStat
} from '../services/tool-result-distiller'
import { getDefaultArtifactStore, type ArtifactStore } from '../runtime/artifact-store'
import type { RuntimeStore } from '../runtime/runtime-store'
import { safeArtifactize, type ArtifactizeFn } from './llm/tool-loop-distill'

/** 蒸馏与原文保底回调（注入 streamWithTools / DistillBookkeeper） */
export interface DistillCallbacks {
  distillToolResult?: (
    toolName: string,
    toolCallId: string,
    result: string,
    intent?: string
  ) => Promise<string | undefined>
  distillIntentTurnPairs?: number
  /** ADR-51：原文 Artifact 落盘器（存在时裁装结果带 artifactId 读回索引） */
  toolArtifactize?: ArtifactizeFn
  artifactPreviewChars?: number
}

export interface DistillCallbacksDeps {
  llmClientRef: { current: LLMClient }
  configStore: ConfigStore
  artifactStore?: ArtifactStore
  runtimeStore?: RuntimeStore
}

/** 蒸馏开销事件写入器：只记录事实（usage 未报告则 usageReported=false），写库失败静默降级绝不影响主链。 */
export function createDistillStatWriter(runtimeStore: RuntimeStore | undefined): (stat: DistillLlmCallStat) => void {
  return (stat) => {
    if (!runtimeStore) return
    try {
      runtimeStore.appendEvent('tool.distill', stat as unknown as Record<string, unknown>)
    } catch (err) {
      console.error('[distill] 开销事件落库失败（不影响蒸馏）:', (err as Error).message)
    }
  }
}

/** 统一构造一组 DistillCallbacks（主会话、L8 工作流、记忆工作流共用，消除重复闭包）。 */
export function buildDistillCallbacks(
  distiller: ToolResultDistiller,
  configStore: ConfigStore,
  opts: { artifactStore?: ArtifactStore; runtimeStore?: RuntimeStore } = {}
): DistillCallbacks {
  const readCfg = (): DistillConfig => ({ ...DEFAULT_DISTILL_CONFIG, ...(configStore.get().toolResultDistill ?? {}) })
  return {
    distillToolResult: async (toolName: string, _toolCallId: string, result: string, intent?: string) =>
      (await distiller.distill(toolName, result, intent)) ?? undefined,
    get distillIntentTurnPairs() {
      return readCfg().intentTurnPairs
    },
    toolArtifactize: (toolName, toolCallId, result) => {
      // 未显式注入时延迟读默认实例：允许 server.ts 先建工厂、后完成默认 ArtifactStore 绑定
      const store = opts.artifactStore ?? getDefaultArtifactStore()
      if (!store) return undefined
      return safeArtifactize(store.createToolArtifactizer(), toolName, toolCallId, result)
    },
    get artifactPreviewChars() {
      const v = readCfg().artifactPreviewChars
      return typeof v === 'number' && Number.isFinite(v) ? v : 16_000
    }
  }
}

/**
 * 构造蒸馏回调工厂。
 * distillIntentTurnPairs：意图上下文「对话对数量」随配置注入 —— 依此组装
 * 该工具调用前最近 N 对历史会话作为蒸馏 LLM 的相关性判定上下文（0 = 不携带）。
 */
export function createDistillCallbacksFactory(deps: DistillCallbacksDeps): () => DistillCallbacks {
  const { llmClientRef, configStore, runtimeStore } = deps
  const writeStat = createDistillStatWriter(runtimeStore)
  const toolResultDistiller = new ToolResultDistiller(
    () => llmClientRef.current,
    (): DistillConfig => ({ ...DEFAULT_DISTILL_CONFIG, ...(configStore.get().toolResultDistill ?? {}) }),
    false,
    {
      onStat: writeStat,
      resolveModel: () => {
        try {
          return llmClientRef.current.getConfig().model
        } catch {
          return configStore.getEffective().llm?.model
        }
      }
    }
  )

  return (): DistillCallbacks =>
    buildDistillCallbacks(toolResultDistiller, configStore, {
      ...(deps.artifactStore ? { artifactStore: deps.artifactStore } : {}),
      ...(runtimeStore ? { runtimeStore } : {})
    })
}
