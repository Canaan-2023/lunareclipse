/**
 * @category API
 * @summary 工具循环引擎：流式请求 → 工具派发 → 结果蒸馏 → 护栏裁决 → 下一轮，直到收尾
 *
 * 为什么独立成模块：这是 `LLMClient.streamWithTools` 的原方法体（约 1205 行），
 * 是「provider 差异屏蔽 + 流式 + 工具循环 + 并发控制器 + 复读护栏」五职责里最重的一环。
 * 拆出后 `LLMClient` 只留 provider 壳与配置，引擎通过 `ToolLoopHost` 反向取壳能力。
 *
 * 什么作用：`runToolLoop(host, messages, tools, callbacks, options)` 跑完一次完整的多轮工具对话，
 * 全程只经 `callbacks` 与壳交互；单轮内的流解析/派发/护栏/收尾分别委托 `tool-loop-*` 子模块。
 *
 * 不删理由：删掉即 `LLMClient.streamWithTools` 失去实现（月蚀唯一的工具调用通道）。
 *
 * ⚠️ 拆分时不得改变的行为（ADR-03 §8）：
 * 1. 护栏判定顺序（由 `evaluateToolGuardrails` 内部保证）；
 * 2. 软超时托管的 `MANAGED_TIMEOUT_TOOLS` 判定 + `registerManagedRun` 登记点（在 `tool-loop-dispatch`）；
 * 3. `reasoning_content` 的读取与回传口径（在 `tool-loop-stream` 与 `tool-loop-dispatch`）；
 * 4. 超时计时器只覆盖流阶段（2026-10-31 修正：`runTurnStream` 在流消费结束时自行清理；
 *    工具阶段由外墙 / `MANAGED_TIMEOUT_TOOLS` 托管协议负责，流计时器不得跨阶段误杀）。
 * 判据：`test/llm-guardrail-wire.test.ts` / `llm-failure-halt` / `llm-concurrency` /
 * `llm-reasoning-wire` / `llm-reasoning-effort` / `build-turn-pairs-intent` 全绿。
 */
import type OpenAI from 'openai'
import type { ChatMessage, LLMConfig, TokenUsage } from '@shared/types'
import { logInfo } from '../../services/crash-logger'
import type { StreamCallbacks, ToolExecutor, WireMessage } from '../llm-types'
import { buildGuardrailProtocolPrompt } from '../message-guardrail'
import { setScreenCoordinateMap } from '../screen-coords'
import {
  HISTORY_IMAGE_LIMIT,
  assembleToolImagesMessage,
  buildVisionFallbackNotice,
  buildWireConversation,
  isImageUnsupportedError,
  isVisionKnownUnsupported,
  markVisionUnsupported,
  prepareConversationImageAttachments,
  stripImagesFromConversation,
  trimImageRefs,
  visionInterfaceKey,
  wireContentHasImage,
  type WireImageRef
} from './wire-images'
import {
  buildOpenaiTools,
  getSessionUnlockedDeferred,
  unlockDeferredFromSearch
} from './tool-loop-deferred'
import { createTurnGuardrailState } from './session-state'
import { createDistillBookkeeper } from './tool-loop-distill'
import { dispatchToolCalls } from './tool-loop-dispatch'
import {
  finalizeNoToolCalls,
  trackCrossRoundRepetition,
  type RepetitionBaseline
} from './tool-loop-finalize'
import {
  countToolFailures,
  evaluateToolGuardrails,
  type ToolExecResult
} from './tool-loop-guards'
import { resolveRoundModel } from './model-switch'
import { recordModelSwitch } from './model-switch-log'
import { runTurnStream, type TurnTimers } from './tool-loop-stream'

/**
 * 工具循环引擎反向依赖的壳能力（由 `LLMClient` 实现）。
 * 设计取向：**只暴露引擎真正需要的最小面**，壳的其余部分（listModels / stream / chatWithTools /
 * abort / isStreaming）与引擎无关。`getRepetitionBaseline()` 返回壳持有的可变基准对象
 * （跨请求复读检测状态属实例级，见 ADR-03 §2.3），引擎就地读写。
 */
export interface ToolLoopHost {
  getClient(): OpenAI | null
  getConfig(): LLMConfig
  isLocalProvider(): boolean
  isDeepSeekProvider(): boolean
  buildReasoningParams(): Record<string, unknown>
  buildSamplingParams(): Record<string, unknown>
  /** 生成请求 id（`${prefix}_${Date.now()}_${seq}`，同毫秒并发不冲突） */
  nextReqId(prefix: string): string
  /** 登记活跃请求（`abort()` / `isStreaming()` 依赖此表） */
  registerController(
    reqId: string,
    entry: { ctrl: AbortController; abortReason: string | null; tag: string }
  ): void
  /** 注销活跃请求（轮次结束/异常退出时必调，否则 isStreaming 恒 true） */
  deleteController(reqId: string): void
  getRepetitionBaseline(): RepetitionBaseline
  /**
   * 上下文 token 占比 0~1（AUTO 模型热切换的判定特征之一，§8.3）。
   * 可选：未实现返回 undefined → 该特征不参与判定（当前 server 侧未穿透，见 ADR-15）。
   */
  getContextRatio?: () => number | null
}

export interface ToolLoopOptions {
  modelOverride?: string
  maxRounds?: number
  temperature?: number
  signal?: AbortSignal
  // 请求分组标签：abort(tag) 只中止同 tag 请求。独立流/工具流与主会话
  // 分 tag 后可被精准分别中止（如停止某个侧栏流的生成不打断主会话）
  tag?: string
  // 消息来源护栏作用域键：传入即启用护栏（会话 id 或子 agent 固定键）。
  // 护栏在注入层动态包裹每条非 system 消息的来源声明，对用户不可见、对 AI 可读。
  guardrailSessionId?: string
}

/**
 * 流式带工具调用循环：LLM stream → 若返回 tool_calls 则执行 → 把结果加入上下文 → 继续 stream
 * maxRounds 轮次上限已取消（2026-10-02 按用户要求）：不再因轮次上限中断 LLM，
 * 防死循环由 llm-guardrails 护栏承担（failure/idempotent/loop_caps 检测），
 * maxRounds 仅保留显式传参以兼容工作流节点等需要自定边界的调用方。
 */
export async function runToolLoop(
  host: ToolLoopHost,
  messages: ChatMessage[],
  tools: ToolExecutor[],
  callbacks: StreamCallbacks,
  options?: ToolLoopOptions
): Promise<void> {
  const client = host.getClient()
  if (!client) {
    callbacks.onError(new Error('LLM 未配置：请在设置中填写 API Key'))
    return
  }
  const config = host.getConfig()
  // 2026-08-16 并发化：每请求独立 controller（存 controllers map，value 含 ctrl + abortReason）
  const reqId = host.nextReqId('swt')
  const ctrl = new AbortController()
  // 2026-08-17 外部中断联动：子 agent 超时等场景传入外部 signal，
  // 外部 abort 时只终止本请求（controllers map 里其它并发请求不动，父对话不受影响）。
  // tag 优先级：外部 signal > 显式 tag > 'main'（显式 tag 使写作流独立于主会话分组）
  const externalSignal = options?.signal
  const entry = {
    ctrl,
    abortReason: null as string | null,
    tag: externalSignal ? 'subagent' : (options?.tag ?? 'main')
  }
  if (externalSignal) {
    externalSignal.addEventListener(
      'abort',
      () => {
        entry.abortReason = '外部中断（子 agent 超时）'
        ctrl.abort()
      },
      { once: true }
    )
  }
  host.registerController(reqId, entry)
  try {
    // 本轮 abort 状态不设独立标志：entry.abortReason + ctrl.signal.aborted 已随请求级
    // controller 跨轮次持久（存 controllers map），下方轮次/工具段检查直接读 signal。
    // （原有 const abortRequested = false 恒 false，为 2026-08-16 并发化重构残留，已删除）

    // 默认不限制轮次（2026-10-02 取消上限）；显式传参仍生效，护栏兜底防死循环
    const maxRounds = options?.maxRounds ?? Number.POSITIVE_INFINITY
    const useModel =
      options?.modelOverride && options.modelOverride.trim()
        ? options.modelOverride.trim()
        : config.model

    const guardrailKey = options?.guardrailSessionId?.trim()
    // 模型支持看图开关（默认开）；接口报不支持图片时本轮回退为纯文字，并记住该接口/模型后续直接纯文字
    const visionKey = visionInterfaceKey(config.baseURL, useModel)
    let visionActive = config.visionEnabled !== false && !isVisionKnownUnsupported(visionKey)
    // 只给最近几张历史图片准备像素（更早的本来就只保留路径；避免每条消息全量同步读图/解码）
    const attachmentImages = visionActive
      ? prepareConversationImageAttachments(messages, HISTORY_IMAGE_LIMIT)
      : new Map()
    // 装配历史消息：图片多段内容、来源护栏包裹、DeepSeek reasoning_content 回传、护栏协议置顶
    const built = buildWireConversation({
      messages,
      guardrailKey,
      isDeepSeekProvider: host.isDeepSeekProvider(),
      attachmentImages,
      guardrailProtocolPrompt: guardrailKey ? buildGuardrailProtocolPrompt(guardrailKey) : undefined
    })
    const conversation: WireMessage[] = built.conversation
    let activeImageRefs: WireImageRef[] = built.activeImageRefs
    // 延迟披露：deferred 工具默认不进请求工具表；tool_search 命中后从下一轮起解锁加入（本会话保留）
    const unlockedDeferred = getSessionUnlockedDeferred(guardrailKey)
    const requestToolList = (): ToolExecutor[] =>
      tools.filter((t) => !t.deferred || unlockedDeferred.has(t.name))

    let rounds = 0
    // ===== AUTO 模型热切换（§8）：决策点 = 每轮建流前 =====
    // 粒度只能是「轮间」——SSE 流一旦开始就不能换模型（§8.2①）。dwellRounds 记「当前模型已连续驻留轮数」，
    // 用于最小驻留约束（换模型打断前缀缓存，§8.2②）。首轮给足驻留值以允许立即决策。
    const routerConfig = (config as { modelRouter?: import('@shared/types/model-router').ModelRouterConfig }).modelRouter
    let activeModel = useModel
    let dwellRounds = 99
    let prevToolCalls = 0
    let prevToolFailures = 0

    // 2026-08-26：跨轮输出重复检测状态已提升为实例字段（lastFinalOutput/crossRequestHits）——
    // 原 roundOutputs 是请求内局部数组，续接轮每轮都是新请求 → prev 恒空 → 请求间复读漏网。
    // 检测逻辑见流完成处的跨请求比较（比较基准 = 上一条最终输出，请求内/请求间统一）。
    // 2026-08-15：多轮工具调用累计 usage（每轮 stream 末尾都有 usage chunk）
    const totalUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: 0
    }
    let hasUsage = false
    // 2026-09-12 观测：记录本轮次流结束原因（stop/length/tool_calls），断流时用于定位
    let finishReason: string | null = null

    // 单次调用的护栏状态簇（工厂：每次 runToolLoop 调用新建，见 session-state.ts 警示）
    const state = createTurnGuardrailState()
    // 工具结果蒸馏记账：本轮 tool 消息在下一轮请求构建前批量蒸馏（时机见 tool-loop-distill.ts）
    const bookkeeper = createDistillBookkeeper({
      conversation,
      guardrailKey,
      distillToolResult: callbacks.distillToolResult,
      distillIntentTurnPairs: callbacks.distillIntentTurnPairs,
      ...(callbacks.toolArtifactize ? { artifactize: callbacks.toolArtifactize } : {}),
      ...(callbacks.artifactPreviewChars !== undefined ? { artifactPreviewChars: callbacks.artifactPreviewChars } : {})
    })

    /**
     * 工具返回图片在当轮所有 tool 消息之后追加一条带来源护栏的图片消息
     * （具体读图/缩放/标题拼装在 wire-images；tool 角色消息保持文字，不写会话/Raw）。
     */
    const appendToolImages = (execResults: ToolExecResult[]): void => {
      const assembled = assembleToolImagesMessage({
        execResults: execResults.map((r) => ({
          toolName: r.toolName,
          toolCallId: r.toolCallId,
          result: r.result
        })),
        visionActive,
        guardrailKey
      })
      if (!assembled) return
      if (assembled.screenshotMap) setScreenCoordinateMap(assembled.screenshotMap)
      conversation.push(assembled.msg)
      assembled.paths.forEach((p, i) => {
        activeImageRefs.push({ message: assembled.msg, partIndex: i + 1, path: p })
      })
      activeImageRefs = trimImageRefs(activeImageRefs, HISTORY_IMAGE_LIMIT)
    }

    while (rounds <= maxRounds) {
      if (ctrl.signal.aborted) {
        logInfo('stream-abort', { reason: entry.abortReason ?? 'aborted', round: rounds })
        callbacks.onError(new Error(entry.abortReason ?? 'aborted'))
        return
      }

      // 超时计时器句柄：runTurnStream 在流消费结束即自行清理（只覆盖流阶段）；
      // 此处保留 finally dispose 仅作异常路径兜底（幂等）。工具阶段由外墙/托管协议负责。
      let turnTimers: TurnTimers | null = null
      try {
        // AUTO 决策点（唯一入口）：每轮建流前解析本轮模型。不切时 activeModel 不变。
        const modelDecision = resolveRoundModel({
          baseURL: config.baseURL,
          currentModel: activeModel,
          router: routerConfig,
          dwellRounds,
          features: {
            round: rounds + 1,
            prevToolCalls,
            prevToolFailures,
            guardrailActive: state.hardHalted === true,
            userMessageLength: messages.reduce((n, m) => n + (m.content?.length ?? 0), 0),
            contextRatio: host.getContextRatio?.() ?? null
          }
        })
        if (modelDecision.switched) {
          logInfo('model-switch', {
            from: activeModel,
            to: modelDecision.model,
            tier: modelDecision.targetTier,
            reason: modelDecision.reason,
            round: rounds + 1
          })
          // 可查询的切换审计（ROOM 模型配置区读它；logInfo 只进崩溃日志，不可查）
          recordModelSwitch({
            ts: Date.now(),
            round: rounds + 1,
            from: activeModel,
            to: modelDecision.model,
            tier: modelDecision.targetTier,
            reason: modelDecision.reason
          })
          activeModel = modelDecision.model
          dwellRounds = 0
        } else {
          dwellRounds++
        }

        const openaiTools = buildOpenaiTools(requestToolList())
        let turn: Awaited<ReturnType<typeof runTurnStream>>
        try {
          turn = await runTurnStream({
            client,
            conversation,
            useModel: activeModel,
            temperature: options?.temperature,
            config,
            buildReasoningParams: () => host.buildReasoningParams(),
            buildSamplingParams: () => host.buildSamplingParams(),
            isLocalProvider: host.isLocalProvider(),
            ctrl,
            entry,
            callbacks,
            round: rounds,
            tools: openaiTools.length > 0 ? openaiTools : undefined
          })
        } catch (err) {
          // 接口报不支持图片 → 自动退回纯文字重发一次，并告知 AI 本次看不到图
          if (
            visionActive &&
            !ctrl.signal.aborted &&
            isImageUnsupportedError(err) &&
            conversation.some((m) => wireContentHasImage(m.content))
          ) {
            visionActive = false
            markVisionUnsupported(visionKey)
            const removed = stripImagesFromConversation(conversation)
            activeImageRefs = []
            conversation.push({ role: 'system', content: buildVisionFallbackNotice(removed) })
            logInfo('vision-fallback', { round: rounds, removed })
            continue
          }
          throw err
        }
        turnTimers = turn.timers
        const { contentBuf, reasoningBuf, toolCallMap, tokenCount, repetitionDetected } = turn
        if (turn.usageDelta) {
          hasUsage = true
          totalUsage.inputTokens += turn.usageDelta.inputTokens
          totalUsage.outputTokens += turn.usageDelta.outputTokens
          totalUsage.cacheReadTokens =
            (totalUsage.cacheReadTokens ?? 0) + (turn.usageDelta.cacheReadTokens ?? 0)
          totalUsage.reasoningTokens =
            (totalUsage.reasoningTokens ?? 0) + (turn.usageDelta.reasoningTokens ?? 0)
        }
        if (turn.finishReason) finishReason = turn.finishReason

        if (ctrl.signal.aborted) {
          // 2026-08-24：重复检测触发的 abort 走特殊处理——
          // 不直接 onError（那会丢失已生成内容），而是注入打断指令续一轮让 AI 换策略。
          // 只续一轮，防重复-打断-再重复的死循环。
          if (repetitionDetected && !state.haltInjected) {
            state.haltInjected = true
            // 判断重复发生在思考流还是正文：reasoningBuf 有内容且 contentBuf 为空 = 思考阶段重复
            const isReasoningLoop = reasoningBuf.length > 0 && contentBuf.length === 0
            console.warn(
              `[llm] 🔁 重复检测打断（${isReasoningLoop ? '思考流' : '正文'}重复），注入换策略指令 round=${rounds}`
            )
            // 2026-08-26（系统级治本）：打断时【不回灌复读原文】。
            // 原实现把复读的 reasoning/content 原文作为 assistant 消息
            // 塞回 conversation——模型下一轮又看到自己刚复读的文本 → 继续复读。
            // 打断机制 = 复读放大器。治本：只给占位（不含任何复读文本），
            // 模型不再接触复读种子，只能基于新指令换方向。
            conversation.push({
              role: 'assistant',
              content: isReasoningLoop
                ? '（系统已截断陷入重复的思考过程）'
                : '（系统已截断陷入重复的输出）'
            })
            conversation.push({
              role: 'user',
              content: isReasoningLoop
                ? '（系统检测：你的思考过程陷入重复循环——同一段思考内容已连续重复多遍。' +
                  '立即停止重复思考。重新审视当前目标：如果当前思路走不通，换一种方法，' +
                  '或直接基于已有结论输出正式回复/执行下一步操作。不要重新思考已经想过的问题。' +
                  '如果任务卡住，向用户说明卡点并请求指示。）'
                : '（系统检测：你的输出陷入重复循环——同一句话或同一段话已连续重复多遍。' +
                  '立即停止重复。重新审视当前目标：如果当前方法/思路走不通，换一种方法，' +
                  '或向用户说明卡点并请求指示。不要继续用旧方法重复尝试，不要重复之前说过的任何内容。' +
                  '如果你已经回答完毕，直接结束。）'
            })
            rounds++
            continue
          }
          callbacks.onError(new Error(entry.abortReason ?? 'aborted'))
          return
        }

        console.log(
          `[llm] stream 完成 tokens=${tokenCount} 总耗时=${Date.now() - turn.requestStart}ms` +
            (turn.lastUsage
              ? ` input=${turn.lastUsage.inputTokens} output=${turn.lastUsage.outputTokens} cacheHit=${turn.lastUsage.cacheReadTokens ?? 0}`
              : '')
        )

        // 2026-08-26 跨轮输出重复检测（cross-round loop breaker，请求内+请求间统一）
        if (
          trackCrossRoundRepetition(
            host.getRepetitionBaseline(),
            state,
            conversation,
            contentBuf,
            reasoningBuf,
            rounds
          )
        ) {
          rounds++
          continue
        }

        // 无工具调用：本轮 stream 完成，走收尾判定（承诺/编造/runaway 补检 或 正常收尾）
        if (toolCallMap.size === 0) {
          const verdict = await finalizeNoToolCalls({
            conversation,
            state,
            tools,
            callbacks,
            contentBuf,
            reasoningBuf,
            tokenCount,
            isDeepSeekProvider: host.isDeepSeekProvider(),
            round: rounds,
            finishReason,
            toolResultCount: bookkeeper.entries.length,
            hasUsage,
            totalUsage
          })
          if (verdict === 'done') return
          rounds++
          continue
        }

        // 有工具调用：派发执行（含 assistant tool_calls 回写、分段并行/串行、结果写回）
        const dispatch = await dispatchToolCalls(toolCallMap, contentBuf, reasoningBuf, {
          conversation,
          guardrailKey,
          tools,
          callbacks,
          ctrl,
          bookkeeper,
          isDeepSeekProvider: host.isDeepSeekProvider()
        })
        // AUTO 判定特征：记录本轮的调用数与失败数，供下一轮决策使用
        prevToolCalls = toolCallMap.size
        prevToolFailures = countToolFailures(dispatch.execResults)
        // 工具返回的图片在本轮所有 tool 消息之后追加图片消息（带来源护栏）
        appendToolImages(dispatch.execResults)
        // tool_search 命中 deferred 工具后，从下一轮起加入本会话请求工具表
        unlockDeferredFromSearch(dispatch.execResults, tools, unlockedDeferred)

        // 工具结果蒸馏（轮间时机）：本轮工具结果已全部写回 conversation，在下一轮请求
        // 构建前批量蒸馏——成功则摘要替换原文并重包护栏，失败重试一次仍失败保留原文。
        // 只有放在这里蒸馏才真正生效（conversation 是内部 wire 副本，不进 session 历史，
        // 流结束后的替换对任何后续请求都不可观测）。
        await bookkeeper.flush()

        // ===== 工具循环护栏 =====
        // 四类检测：exact_failure（同工具+同参数失败）/ same_tool_failure（同工具失败，参数可不同）/
        // idempotent_no_progress（读类工具结果 hash 相同=无进展）/ loop_caps（runaway 上限）。
        // 软 warn（注入提示，AI 可据此换策略）→ 硬 halt（注入打断指令后收尾）。
        // 判定顺序敏感，红线见 tool-loop-guards.ts 文件头。
        const verdict = evaluateToolGuardrails(state, dispatch.execResults, {
          conversation,
          timedOutTools: dispatch.timedOutTools,
          managedHandoffs: dispatch.managedHandoffs,
          round: rounds
        })
        rounds++
        if (verdict === 'continue') continue
        if (verdict === 'break') break
      } catch (err) {
        logInfo('stream-error', {
          reason: ctrl.signal.aborted ? (entry.abortReason ?? 'aborted') : 'exception',
          round: rounds,
          error: (err as Error)?.message ?? String(err)
        })
        if (ctrl.signal.aborted) {
          callbacks.onError(new Error(entry.abortReason ?? 'aborted'))
        } else {
          callbacks.onError(err as Error)
        }
        return
      } finally {
        // 清理所有定时器，避免泄漏。原代码只清理 ttftTimer，idleTimer 未清理，
        // 导致每次 stream 结束后 idleTimer 仍挂在事件循环中，长时间运行后定时器堆积
        turnTimers?.dispose()
      }
    }

    // 达到最大轮数仍有工具调用（收尾：蒸馏已在各工具轮结束后完成，此处不再重复）
    logInfo('stream-end', {
      reason: state.hardHalted ? 'loop_halt' : 'max_rounds_reached',
      round: rounds,
      finishReason,
      toolResults: bookkeeper.entries.length
    })
    if (hasUsage) callbacks.onUsage?.(totalUsage)
    callbacks.onDone()
  } finally {
    host.deleteController(reqId)
  }
}
