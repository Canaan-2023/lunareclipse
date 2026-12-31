/**
 * @category 核心
 * @summary 统一完整对话轮引擎（ADR-47 创建、ADR-49 收核为非 WS 唯一完整对话引擎）
 *
 * 定位：
 * - 与 WS 主对话（`stream-runner.ts`）共享 `conversation-core.ts` 的工具面解析与 `streamWithTools` 调用内核、
 *   可重入本地模型闸门，以及同一套 `buildInjectedMessages` / `resolveSessionContext` / RAW / 内部会话两写闭包；
 * - WS 行协议、33ms 缓冲、审查链与静默续接重试属于 `stream-runner` 的传输外壳，不在非 WS 轮次中执行；
 * - 不进 `streamSession.enqueue` 全局串行队列、不写全局 `serverCtx.sessionId`（靠 ALS 作用域）、
 *   不调 `streamSession.setForwarder`；每个 sessionId 独立 LLMClient 实例（中断隔离）。
 */
import { LLMClient, type ToolExecutor } from './llm'
import type { ConfigStore } from './config-store'
import type { SessionStore } from './session-store'
import type { DistillCallbacks } from './distill-callbacks'
import type { ChatMessage, ConversationRow, LLMConfig, PromptPurpose, SessionContext } from '@shared/types'
import { stripThinkingLeak } from '@shared/utils/output-discipline'
import { estimateMessagesTokens } from '@shared/utils/token-estimate'
import { attachContextRatio } from './llm/context-ratio'
import { resolveContextBudgetTokens } from './server-utils'
import { getEnqueueInternalSessionJob, serviceRefs } from './service-refs'
import { runWithSessionScope, sessionTurnCoordinator } from './session-scope'
import { resolveTurnToolExecutors, runToolStreamTurn } from './conversation-core'
import { runWithGatewayRun } from '../tools/tool-gateway'
import { buildToolTurnNote, type ToolCallRecord } from '../services/turn-notes'

export interface ConversationTurnRequest {
  text: string
  sessionId: string
  aiId?: number
  purpose?: PromptPurpose
  signal?: AbortSignal
  /** 来源标记（护栏标签）：im=飞书联系人 / lan=局域网他人或其他AI / planner=本机规划AI派的任务 / system-event=程序通知；缺省按 purpose 推断 */
  source?: import('@shared/utils/guardrail-sources').GuardrailSource
  /** 开始前先把用户指令写入会话（执行窗口立即可见） */
  persistUserImmediately?: boolean
  onInternalSessionResolved?: (internalId: string | null) => void
}

/** 按用途推断来源标签（入口未显式传 source 时兜底；前台轮 purpose=undefined 仍为用户消息） */
export function guardrailSourceForTurn(
  purpose: PromptPurpose | undefined,
  explicitSource?: import('@shared/utils/guardrail-sources').GuardrailSource
): import('@shared/utils/guardrail-sources').GuardrailSource | undefined {
  if (explicitSource) return explicitSource
  switch (purpose) {
    case 'messaging':
      return 'im'
    case 'lan-chat':
    case 'lan-direct':
    case 'ai-social':
    case 'publish-board':
      return 'lan'
    case 'system-injected':
      return 'system-event'
    default:
      return undefined
  }
}

export interface ConversationTurnResult {
  status: 'completed' | 'failed' | 'interrupted'
  /** 剥离思考块后的正文（中断时保留已有部分） */
  output: string
  reasoning: string
  internalId: string | null
  userMessageIndex?: number
  assistantMessageIndex?: number
  /** 被外部 signal 中止时为 true */
  aborted: boolean
  emptyOutput?: boolean
  error?: string
}

export interface ConversationTurnDeps {
  configStore: ConfigStore
  sessionStore: SessionStore
  buildInjectedMessages: (
    messages: ChatMessage[],
    sessionId?: string,
    sessionContext?: SessionContext | null,
    purpose?: PromptPurpose
  ) => Promise<ChatMessage[]>
  toolExecutorsRef: { current: ToolExecutor[] }
  extraToolExecutors?: (purpose: PromptPurpose | undefined, aiId?: number) => ToolExecutor[]
  restrictTools?: (purpose: PromptPurpose | undefined, aiId?: number) => readonly string[] | null
  makeDistillCallbacks: () => DistillCallbacks
  rowIdRef: { current: number }
  writeRawMemoryForStream: (
    isInterrupted: boolean,
    fullOutput: string,
    activation: boolean,
    messages: ChatMessage[],
    interruptReason?: string
  ) => void
  resolveSessionContext?: (
    sessionId: string,
    messages: ChatMessage[]
  ) => Promise<{ sessionContext: SessionContext | null; internalId: string | null }>
  /** 可选：宿主上下文用量工具读取的最近注入估算 ref */
  lastInjectedEstimateRef?: { current: number | null }
  createLlmClient?: (cfg: LLMConfig, sessionId: string) => LLMClient
  /** ADR-50：可选 Run 生命周期管理器（注入后每轮记录原生 Run 与 token 用量；未注入保持纯对话引擎行为） */
  runManager?: import('../runtime/run-manager').RunManager
}

/** 在飞的后台/完整对话轮控制器（按外部会话 id 索引），供用户在窗口里点「停止」时精确中止。 */
const activeTurnControllers = new Map<string, Set<AbortController>>()

/** 中止指定外部会话上正在执行的后台对话轮；返回中止的轮次数。 */
export function abortSessionTurns(sessionId: string): number {
  const set = activeTurnControllers.get(sessionId)
  if (!set || set.size === 0) return 0
  let n = 0
  for (const c of set) {
    if (!c.signal.aborted) {
      c.abort()
      n += 1
    }
  }
  return n
}

type SessionDeleteListener = (sessionId: string) => void
const sessionDeleteListeners = new Set<SessionDeleteListener>()

export function onExternalSessionDeleted(listener: SessionDeleteListener): () => void {
  sessionDeleteListeners.add(listener)
  return () => sessionDeleteListeners.delete(listener)
}

export function emitExternalSessionDeleted(sessionId: string): void {
  for (const fn of sessionDeleteListeners) {
    try {
      fn(sessionId)
    } catch (err) {
      console.error('[conversation-turn] 会话删除监听异常:', (err as Error).message)
    }
  }
}

export class ConversationTurnEngine {
  private clients = new Map<string, { client: LLMClient; signature: string; estimate: { current: number | null } }>()

  constructor(private readonly deps: ConversationTurnDeps) {}

  private getClient(sessionId: string): { client: LLMClient; estimate: { current: number | null } } {
    const llmCfg = this.deps.configStore.getEffective().llm
    const signature = `${llmCfg?.provider ?? ''}|${llmCfg?.baseURL ?? ''}|${llmCfg?.model ?? ''}|${llmCfg?.apiKey ?? ''}`
    const hit = this.clients.get(sessionId)
    if (hit && hit.signature === signature) return { client: hit.client, estimate: hit.estimate }

    const estimate = { current: null as number | null }
    const client = this.deps.createLlmClient
      ? this.deps.createLlmClient(llmCfg, sessionId)
      : new LLMClient(llmCfg)
    attachContextRatio(
      client,
      () => estimate.current,
      () => resolveContextBudgetTokens(this.deps.configStore.getEffective().contextBudgetTokens)
    )
    this.clients.set(sessionId, { client, signature, estimate })
    // 上限保护（最多缓存 24 个会话客户端，先进先出淘汰不在本次使用的最老项）
    if (this.clients.size > 24) {
      const first = this.clients.keys().next().value
      if (first && first !== sessionId) this.clients.delete(first)
    }
    return { client, estimate }
  }

  async runTurn(req: ConversationTurnRequest): Promise<ConversationTurnResult> {
    const { sessionId, aiId, purpose } = req
    const scope = { sessionId, ...(aiId !== undefined ? { aiId } : {}), ...(purpose ? { purpose } : {}) }
    if (purpose === 'room-preplan') {
      return runWithSessionScope(scope, () => this.runScoped(req))
    }
    // 同一外部会话串行（不同会话并行），且可重入
    return runWithSessionScope(scope, () => sessionTurnCoordinator.run(sessionId, () => this.runScoped(req)))
  }

  private async runScoped(req: ConversationTurnRequest): Promise<ConversationTurnResult> {
    const { text, sessionId, aiId, purpose, signal } = req
    const { sessionStore } = this.deps
    // 落笔豁免与读取豁免分开（对齐原无头链路语义）：
    // - room-preplan：完全不碰 sessionStore（不 get、不 getOrCreate、不 save）；
    // - room（规划轮）：仍读取承载会话历史进提示词组装，但轮次本身不写 sessionStore（由宿主 appendHostTurn 落笔）。
    const skipAnySessionAccess = purpose === 'room-preplan'
    const skipSessionSave = purpose === 'room' || skipAnySessionAccess

    const session = skipAnySessionAccess
      ? undefined
      : skipSessionSave
        ? sessionStore.get(sessionId)
        : sessionStore.get(sessionId) ??
          sessionStore.getOrCreate(sessionId, `消息接入会话 ${sessionId.slice(0, 10)}`, aiId)
    const history: ChatMessage[] = session?.messages ? [...session.messages] : []
    const turnSource = guardrailSourceForTurn(purpose, req.source)
    const userMsg: ChatMessage = {
      id: `ext_u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: text,
      createdAt: Date.now(),
      ...(turnSource ? { guardrailSource: turnSource } : {})
    }

    let userMessageIndex: number | undefined
    let userPersisted = false
    if (!skipSessionSave && req.persistUserImmediately) {
      const latest = sessionStore.get(sessionId)?.messages ?? history
      const next = [...latest, userMsg]
      sessionStore.saveMessages(sessionId, next)
      userMessageIndex = next.length - 1
      userPersisted = true
    } else {
      userMessageIndex = history.length
    }

    let internalId: string | null = null
    const estimateBox = skipAnySessionAccess ? { current: null as number | null } : this.getClient(sessionId).estimate
    const resolved =
      skipAnySessionAccess || !this.deps.resolveSessionContext
        ? null
        : await this.deps.resolveSessionContext(sessionId, [...history, userMsg])
    const sessionContext = resolved?.sessionContext ?? null
    internalId = resolved?.internalId ?? null
    req.onInternalSessionResolved?.(internalId)
    const injectedMessages = await this.deps.buildInjectedMessages([...history, userMsg], sessionId, sessionContext, purpose)
    const est = estimateMessagesTokens(injectedMessages)
    estimateBox.current = est
    if (this.deps.lastInjectedEstimateRef) this.deps.lastInjectedEstimateRef.current = est

    const { client } = this.getClient(sessionId)
    const executors = resolveTurnToolExecutors(
      this.deps.toolExecutorsRef.current,
      purpose,
      aiId,
      this.deps.extraToolExecutors,
      this.deps.restrictTools
    )

    let fullOutput = ''
    let fullReasoning = ''
    let streamError: Error | null = null
    const toolSummaries: string[] = []
    // 任务 7：工具记录（参数从 onToolStart 取，成败/结果从 onToolEnd 取）
    const toolArgsByCallId = new Map<string, Record<string, unknown>>()
    const toolRecords: ToolCallRecord[] = []
    const distill = this.deps.makeDistillCallbacks()

    const linkedCtrl = new AbortController()
    const forwardAbort = (): void => {
      if (!linkedCtrl.signal.aborted) linkedCtrl.abort()
    }
    if (signal) {
      if (signal.aborted) forwardAbort()
      else signal.addEventListener('abort', forwardAbort, { once: true })
    }
    let turnSet = activeTurnControllers.get(sessionId)
    if (!turnSet) {
      turnSet = new Set()
      activeTurnControllers.set(sessionId, turnSet)
    }
    turnSet.add(linkedCtrl)

    const effLlm = this.deps.configStore.getEffective().llm
    const activeProfile = this.deps.configStore.getEffective().llmActiveProfile
    const runHandle = this.deps.runManager?.beginRun({
      sessionId,
      kind: purpose === 'room' || purpose === 'room-preplan' ? 'planner' : 'chat',
      inputRef: `session:${sessionId}`,
      idempotencyKey: `turn_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      modelProfile: (activeProfile && activeProfile.trim()) || effLlm?.model || 'default',
      meta: { ...(purpose ? { purpose } : {}), model: effLlm?.model ?? '' }
    })
    const forwardRunAbort = (): void => forwardAbort()
    runHandle?.signal.addEventListener('abort', forwardRunAbort, { once: true })

    try {
      const runTurn = (): Promise<void> =>
        runToolStreamTurn({
          client,
        messages: injectedMessages,
        tools: executors,
        distill,
        callbacks: {
          onToken: (t: string) => {
            fullOutput += t
          },
          onReasoning: (t: string) => {
            fullReasoning += t
          },
          onUsage: (u) => {
            if (runHandle && u) {
              this.deps.runManager?.runtimeStore.recordRunUsage(runHandle.runId, {
                inputTokens: u.inputTokens ?? 0,
                outputTokens: u.outputTokens ?? 0,
                ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
                ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {})
              })
            }
          },
          onToolStart: (toolName: string, callId: string, args: Record<string, unknown>) => {
            if (toolArgsByCallId.size < 30) toolArgsByCallId.set(callId, args ?? {})
          },
          onToolEnd: (toolName: string, callId: string, result: string) => {
            if (toolSummaries.length < 30) {
              const brief = (result ?? '').replace(/\s+/g, ' ').slice(0, 120)
              toolSummaries.push(`${toolName}: ${brief}`)
            }
            if (toolRecords.length < 30) {
              toolRecords.push({ name: toolName, args: toolArgsByCallId.get(callId), result })
            }
            toolArgsByCallId.delete(callId)
          },
          onDone: () => {},
          onError: (e: Error) => {
            streamError = e
          }
        },
        options: {
          guardrailSessionId: sessionId,
          tag: `conv_${sessionId}`,
            signal: linkedCtrl.signal
          }
        })
      // ADR-52：把本轮 Run ID 通过 ALS 透传给 executeTool → ToolGateway / Evidence（不改工具签名）
      if (runHandle) await runWithGatewayRun({ runId: runHandle.runId, sessionId }, runTurn)
      else await runTurn()
    } catch (err) {
      streamError = streamError ?? (err as Error)
    } finally {
      signal?.removeEventListener('abort', forwardAbort)
      runHandle?.signal.removeEventListener('abort', forwardRunAbort)
      turnSet.delete(linkedCtrl)
      if (turnSet.size === 0) activeTurnControllers.delete(sessionId)
    }

    const aborted = linkedCtrl.signal.aborted
    const cleaned = stripThinkingLeak(fullOutput || '').text
    const interrupted = aborted || streamError !== null
    const reasonText = aborted
      ? '本次执行被取消或超时'
      : streamError
        ? `模型/工具流报错：${streamError.message}`
        : ''

    if (runHandle) {
      if (aborted) runHandle.complete({ status: 'cancelled', endReason: reasonText })
      else if (streamError) runHandle.complete({ status: 'failed', endReason: reasonText })
      else if (!cleaned.trim()) runHandle.complete({ status: 'failed', endReason: 'empty-output' })
      else runHandle.complete({ status: 'succeeded', endReason: 'completed', resultRef: `session:${sessionId}` })
    }

    const persistRes = this.persistOutcome({
      skipSessionSave,
      skipAllPersist: skipAnySessionAccess,
      roomPurpose: purpose === 'room',
      sessionId,
      history,
      userMsg,
      userPersisted,
      userMessageIndex,
      cleaned,
      rawReasoning: fullReasoning,
      internalId,
      isInterrupted: interrupted,
      reasonText,
      toolSummaries,
      toolNote: buildToolTurnNote(toolRecords)
    })

    if (interrupted) {
      return {
        status: !aborted && streamError !== null ? 'failed' : 'interrupted',
        output: cleaned,
        reasoning: fullReasoning,
        internalId,
        ...(userMessageIndex !== undefined ? { userMessageIndex } : {}),
        ...(persistRes.assistantIndex !== undefined ? { assistantMessageIndex: persistRes.assistantIndex } : {}),
        aborted,
        error: reasonText || 'aborted'
      }
    }
    if (!cleaned.trim()) {
      return {
        status: 'failed',
        output: '',
        reasoning: fullReasoning,
        internalId,
        ...(userMessageIndex !== undefined ? { userMessageIndex } : {}),
        aborted: false,
        emptyOutput: true,
        error: '模型返回空回复（无正文）'
      }
    }
    return {
      status: 'completed',
      output: cleaned,
      reasoning: fullReasoning,
      internalId,
      ...(userMessageIndex !== undefined ? { userMessageIndex } : {}),
      ...(persistRes.assistantIndex !== undefined ? { assistantMessageIndex: persistRes.assistantIndex } : {}),
      aborted: false
    }
  }

  private persistOutcome(p: {
    skipSessionSave: boolean
    skipAllPersist: boolean
    roomPurpose?: boolean
    sessionId: string
    history: ChatMessage[]
    userMsg: ChatMessage
    userPersisted: boolean
    userMessageIndex?: number
    cleaned: string
    rawReasoning: string
    internalId: string | null
    isInterrupted: boolean
    reasonText: string
    toolSummaries: string[]
    toolNote?: string
  }): { assistantIndex?: number } {
    if (p.skipAllPersist) return {}

    const suffix = p.isInterrupted ? `\n\n【${p.reasonText || '本次执行中断'}】` : ''
    const assistantContent = p.cleaned ? `${p.cleaned}${suffix}` : ''

    let aiMsg: ChatMessage | null = null
    let assistantIndex: number | undefined
    if (!p.skipSessionSave) {
      // 关键：落盘前重读 latest，绝不用开头快照覆盖并发追加
      const latest = [...(this.deps.sessionStore.get(p.sessionId)?.messages ?? p.history)]
      if (!p.userPersisted && !latest.some((m) => m.id === p.userMsg.id)) {
        latest.push(p.userMsg)
        p.userMessageIndex = latest.length - 1
      }
      if (assistantContent) {
        aiMsg = {
          id: `ext_a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          role: 'assistant',
          content: assistantContent,
          createdAt: Date.now(),
          ...(p.rawReasoning ? { reasoning: p.rawReasoning } : {}),
          rows: buildAssistantTimelineRows(
            assistantContent,
            p.rawReasoning,
            this.deps.rowIdRef,
            `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
          )
        }
        latest.push(aiMsg)
        assistantIndex = latest.length - 1
      }
      if (aiMsg || !p.userPersisted) {
        this.deps.sessionStore.saveMessages(p.sessionId, latest)
      }
    }

    // RAW：有输出或中断都写（中断无正文时用占位说明保住「用户给了什么指令 + 为什么没做完」）
    const rawBody = p.cleaned || (p.isInterrupted ? '（本轮未产出正文）' : '')
    if (rawBody || p.roomPurpose) {
      try {
        this.deps.writeRawMemoryForStream(
          p.isInterrupted,
          rawBody,
          false,
          [...p.history, p.userMsg],
          p.reasonText || undefined
        )
      } catch (err) {
        console.error('[conversation-turn] RAW 写入失败:', (err as Error).message)
      }
    }

    // 内部会话两写：只有真实正文落盘时才入队（不伪造空 assistant），沿既有队列驱动摘要与 RAW 上限换档
    if (aiMsg && p.internalId) {
      const enqueue = getEnqueueInternalSessionJob()
      if (enqueue) {
        try {
          enqueue(p.sessionId, p.internalId, {
            userMsg: p.userMsg,
            aiMsg,
            toolSummaries: p.toolSummaries,
            ...(p.toolNote ? { toolNote: p.toolNote } : {})
          })
        } catch (err) {
          console.error('[conversation-turn] 内部会话两写失败:', (err as Error).message)
        }
      }
    }
    return assistantIndex !== undefined ? { assistantIndex } : {}
  }
}

/** 生成与主路径/旧无头一致的时间线行（思考块在前、正文在后），供前端 RowRenderer 平铺。 */
export function buildAssistantTimelineRows(
  content: string,
  reasoning: string,
  rowIdRef: { current: number },
  turnId: string
): ConversationRow[] {
  const rows: ConversationRow[] = []
  if (reasoning) {
    rows.push({
      kind: 'reasoning',
      rowId: ++rowIdRef.current,
      turnId,
      createdAt: Date.now(),
      createdAtSeq: ++rowIdRef.current,
      text: reasoning,
      state: 'complete'
    })
  }
  if (content) {
    rows.push({
      kind: 'assistantText',
      rowId: ++rowIdRef.current,
      turnId,
      createdAt: Date.now(),
      createdAtSeq: ++rowIdRef.current,
      text: content,
      state: 'complete'
    })
  }
  return rows
}

/** 供 server.ts 注入 serviceRefs，bootstrap 通过 getter 取实例 */
export type ConversationTurnRunner = (req: ConversationTurnRequest) => Promise<ConversationTurnResult>

/** 装配引擎并挂到 serviceRefs（由 api/server.ts 在装配无头 runner 时一并调用） */
export function installConversationTurnEngine(deps: ConversationTurnDeps): ConversationTurnEngine {
  const engine = new ConversationTurnEngine(deps)
  serviceRefs.conversationTurnRunnerRef = (req) => engine.runTurn(req)
  return engine
}
