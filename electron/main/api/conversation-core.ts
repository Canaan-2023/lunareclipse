/**
 * @category 核心
 * @summary 对话与模型调用共享内核（ADR-49）：工具面合并/收窄、可重入本地模型闸门、统一工具流调用
 *
 * 为什么存在：WS 主对话（`stream-runner.ts`）与非 WS 完整对话（`conversation-turn.ts`）、
 * 子代理执行（`sub-agent-exec.ts`）、工作流 LLM 节点（`build-engine-deps.ts`）此前各自拼工具执行器、
 * 各自调 `streamWithTools`；本地模型并发闸门只挂在其中一个引擎里，跨入口并发仍会同时打本地显存。
 * 本模块把**不涉及 WS 行协议与 UI 重试/审查链外壳**的对话核心收敛到一处：
 * 1. `resolveTurnToolExecutors`：基础工具 + 用途专属追加 + 用途收窄的唯一计算点；
 * 2. `withLocalModelGate`：进程级本地模型推理串行队列，用 ALS 标记当前上下文实现**可重入**
 *    （父工具循环内调用子代理/嵌套工具链时直接复用外层已持有的闸门，绝不自死锁）；
 * 3. `runToolStreamTurn`：合并蒸馏回调、护栏键、外部 signal、tag 等参数后统一调 `client.streamWithTools`。
 *
 * 不删理由：删了各入口又会各写一套工具过滤和流调用参数拼装，本地模型也会再次出现多入口并发打爆。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { LLMClient, ToolExecutor } from './llm'
import type { StreamCallbacks } from './llm-types'
import type { ChatMessage, PromptPurpose } from '@shared/types'
import type { DistillCallbacks } from './distill-callbacks'

export interface RunToolStreamInput {
  client: LLMClient
  messages: ChatMessage[]
  tools: ToolExecutor[]
  distill: DistillCallbacks
  callbacks: StreamCallbacks
  options?: {
    modelOverride?: string
    temperature?: number
    maxRounds?: number
    signal?: AbortSignal
    tag?: string
    guardrailSessionId?: string
  }
}

/** 合并基础工具与用途工具并按白名单收窄（收窄在合并之后执行，专属追加也不能绕过收窄）。 */
export function resolveTurnToolExecutors(
  baseTools: ToolExecutor[],
  purpose?: PromptPurpose,
  aiId?: number,
  extraToolExecutors?: (purpose: PromptPurpose | undefined, aiId?: number) => ToolExecutor[],
  restrictTools?: (purpose: PromptPurpose | undefined, aiId?: number) => readonly string[] | null
): ToolExecutor[] {
  const extra = extraToolExecutors?.(purpose, aiId) ?? []
  const combined = extra.length > 0 ? [...baseTools, ...extra] : baseTools
  const restrict = restrictTools?.(purpose, aiId) ?? null
  return restrict ? combined.filter((t) => restrict.includes(t.name)) : combined
}

const localGateChain: { tail: Promise<unknown> } = { tail: Promise.resolve() }
const localGateHeld = new AsyncLocalStorage<boolean>()

/** 当前调用链是否已持有本地模型串行闸门（供诊断与测试）。 */
export function isInsideLocalModelGate(): boolean {
  return localGateHeld.getStore() === true
}

/**
 * 本地模型推理串行闸门：本地 provider 的请求按进入顺序逐个执行；非本地 provider 直接透传。
 * 可重入：已在闸门上下文内（如父轮次工具循环里触发子代理）直接执行，不重复排队。
 */
export function withLocalModelGate<T>(client: Pick<LLMClient, 'isLocalProvider'> | null | undefined, fn: () => Promise<T>): Promise<T> {
  let isLocal = false
  try {
    isLocal = typeof client?.isLocalProvider === 'function' && client.isLocalProvider()
  } catch {
    isLocal = false
  }
  if (!isLocal) return fn()
  if (localGateHeld.getStore()) return fn()
  const run = localGateChain.tail.then(() => localGateHeld.run(true, fn))
  localGateChain.tail = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** 统一调用 `LLMClient.streamWithTools`：合并蒸馏参数、过共享本地模型闸门，不改变调用方回调语义。 */
export function runToolStreamTurn(input: RunToolStreamInput): Promise<void> {
  const { client, messages, tools, distill, callbacks, options } = input
  return withLocalModelGate(client, () =>
    client.streamWithTools(
      messages,
      tools,
      { ...distill, ...callbacks },
      {
        ...(options?.modelOverride !== undefined ? { modelOverride: options.modelOverride } : {}),
        ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options?.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.tag ? { tag: options.tag } : {}),
        ...(options?.guardrailSessionId !== undefined ? { guardrailSessionId: options.guardrailSessionId } : {})
      }
    )
  )
}
