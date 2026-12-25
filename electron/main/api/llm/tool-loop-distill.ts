/**
 * @category API
 * @summary 工具结果视图统一管线（ADR-51）：Artifact 原文保底 → 蒸馏摘要附索引 / 有界预览回退
 *
 * 为什么存在：原本工具结果蒸馏逻辑有三份实现（`tool-loop` 批处理记账器、`autonomous-runner`
 * 内联两次重试循环、工作流 `build-engine-deps` 非流式内联两次重试循环），失败兜底和护栏口径各自演化；
 * 且蒸馏直接用摘要覆盖 `conversation` 中的原文、原文从未落盘——同轮后续 LLM 迭代若发现摘要漏了细节，
 * 原文已永久无法找回（违反用户红线：原文不可被摘要替代或丢失）。
 *
 * 统一规则（本模块为唯一实现）：
 * 1. 裁装前先把完整原文写入 Artifact（`artifactize` 回调）；**只有落盘成功拿到 ref 才允许裁装视图**，
 *    落盘失败一律保留原文，绝不拿「未落盘的预览/摘要」赌数据不丢；
 * 2. 蒸馏成功 → 摘要 + 原文 Artifact 索引尾注（明确标注派生视图与 artifact_read 读回方式）；
 * 3. 蒸馏关闭/跳过/重试仍失败 → 若原文长度超过 `maxPreviewChars` 且已落盘，返回头尾有界预览 + 读回说明；
 *    否则保留原文逐字不变（`resultMode='full'` 的显式原文保留请求也永不裁切）；
 * 4. 未注入 `artifactize` 的旧调用方/测试：行为与旧版逐字节一致（蒸馏替换摘要、失败留原文）。
 */
import { DEFAULT_TOOL_RESULT_DISTILL } from '@shared/types'
import type { ArtifactRefInfo } from '@shared/runtime/artifact'
import type { WireMessage } from '../llm-types'
import { classifyToolSource, wrapGuardrail } from '../message-guardrail'
import { buildTurnPairsIntent } from './turn-pairs'
import { buildArtifactPreview, buildArtifactRefFooter, DEFAULT_ARTIFACT_PREVIEW_CHARS } from '../../runtime/artifact-store'

export type DistillToolResultFn = (
  toolName: string,
  toolCallId: string,
  result: string,
  intent?: string
) => Promise<string | undefined>

export type ArtifactizeFn = (toolName: string, toolCallId: string, result: string) => ArtifactRefInfo | undefined

/** 调用 artifactize 并吞掉一切异常返回 undefined（落盘失败绝不打断工具轮，也绝不裁切未落盘原文）。 */
export function safeArtifactize(
  fn: ArtifactizeFn | undefined,
  toolName: string,
  toolCallId: string,
  result: string
): ArtifactRefInfo | undefined {
  if (!fn || !result) return undefined
  try {
    return fn(toolName, toolCallId, result)
  } catch {
    return undefined
  }
}

/** 一条待蒸馏的 tool 消息记录（对应 conversation 中一个下标） */
export interface DistillEntry {
  /** 该 tool 消息在 conversation 中的下标（写回时按下标就地替换） */
  index: number
  toolName: string
  toolCallId: string
  result: string
  /** LLM 在工具参数中声明的结果处理方式：full = 原文保留（跳过蒸馏与预览裁切）；distill = 走统一视图管线 */
  resultMode: 'full' | 'distill'
}

export interface DistillBookkeeper {
  readonly entries: readonly DistillEntry[]
  record(entry: DistillEntry): void
  flush(): Promise<void>
}

export interface DistillDeps {
  conversation: WireMessage[]
  guardrailKey?: string
  distillToolResult?: DistillToolResultFn
  distillIntentTurnPairs?: number
  /** ADR-51：原文 Artifact 落盘器（可选；提供后裁装视图始终附带原文读回引用） */
  artifactize?: ArtifactizeFn
  /** ADR-51：未蒸馏时的有界预览阈值（默认 16000 字符） */
  artifactPreviewChars?: number
}

export interface DistillResultTextInput {
  toolName: string
  toolCallId: string
  result: string
  intent?: string
  distillToolResult?: DistillToolResultFn
  artifactRef?: ArtifactRefInfo
  maxPreviewChars?: number
}

/**
 * 单条工具结果视图的唯一计算点（供批处理记账器、AutonomousRunner、工作流非流式循环三处共用）。
 * 内部最多 2 次蒸馏尝试；返回的字符串是「本轮给模型看的派生视图」，原文已在 Artifact 中不可变保存。
 */
export async function distillResultText(input: DistillResultTextInput): Promise<string> {
  const { toolName, toolCallId, result, intent, distillToolResult, artifactRef } = input
  if (result && distillToolResult) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let distilled: string | undefined
      try {
        distilled = await distillToolResult(toolName, toolCallId, result, intent)
      } catch {
        distilled = undefined
      }
      if (distilled) {
        return artifactRef ? `${distilled}${buildArtifactRefFooter(artifactRef)}` : distilled
      }
    }
  }
  const previewCap = input.maxPreviewChars ?? DEFAULT_ARTIFACT_PREVIEW_CHARS
  // 只有 artifactRef 存在（即原文已成功落盘）才允许用有界预览替换超长原文
  if (artifactRef && previewCap > 0 && result.length > previewCap) {
    return buildArtifactPreview(result, artifactRef, toolName, previewCap)
  }
  return result
}

/**
 * 创建蒸馏记账器。
 *
 * 时机（不可移位）：`conversation` 是每次 `streamWithTools` 内部的 wire 副本，不进 session 历史；
 * 在**工具轮执行完、下一轮请求发出之前**计算视图并写回。原文已由 `artifactize` 先行落盘到
 * Artifact 库，本替换只作用于本轮 wire 视图，绝不删改会话磁盘记录与 Artifact 原文。
 */
export function createDistillBookkeeper(deps: DistillDeps): DistillBookkeeper {
  const entries: DistillEntry[] = []

  const flush = async (): Promise<void> => {
    const intentPairs = deps.distillIntentTurnPairs ?? DEFAULT_TOOL_RESULT_DISTILL.intentTurnPairs
    // 意图必须基于「该工具调用前的原始 wire 副本」组装（先全部快照，避免前一条摘要替换污染后一条意图）；
    // 原文 Artifact 落盘也在替换前完成，保证落盘的是原始 result 而非摘要。
    const todo = entries
      .filter((tm) => tm.resultMode !== 'full')
      .map((tm) => ({
        tm,
        intent: buildTurnPairsIntent(deps.conversation, tm.index, intentPairs),
        artifactRef: safeArtifactize(deps.artifactize, tm.toolName, tm.toolCallId, tm.result)
      }))

    const settled = await Promise.allSettled(
      todo.map(async ({ tm, intent, artifactRef }) => ({
        tm,
        viewText: await distillResultText({
          toolName: tm.toolName,
          toolCallId: tm.toolCallId,
          result: tm.result,
          intent,
          distillToolResult: deps.distillToolResult,
          artifactRef,
          ...(deps.artifactPreviewChars !== undefined ? { maxPreviewChars: deps.artifactPreviewChars } : {})
        })
      }))
    )

    for (const r of settled) {
      if (r.status !== 'fulfilled') continue
      const { tm, viewText } = r.value
      if (viewText === tm.result) continue // 未裁装：原消息（含原护栏包裹）保持原引用不动
      const toolSource = deps.guardrailKey ? classifyToolSource(tm.toolName) : null
      deps.conversation[tm.index].content =
        toolSource && deps.guardrailKey
          ? wrapGuardrail(viewText, toolSource, deps.guardrailKey)
          : viewText
    }
  }

  return {
    entries,
    record: (entry: DistillEntry): void => {
      entries.push(entry)
    },
    flush
  }
}
