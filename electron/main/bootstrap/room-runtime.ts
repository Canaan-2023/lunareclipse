/**
 * @category 核心
 * @summary ROOM 自主运行时装配（B8）：把已就绪的采集 / 规划 / 记忆 / 执行接到自主循环
 *
 * 为什么存在：ADR-18 的 `room/loop.ts` 与 `room/runtime.ts` 全是注入依赖，需要一个**组合根**把
 * 真实子系统接上（采集器 / 无头对话链路 / 内部会话 / 执行器 → 工具注册表）。
 * 依 CODE-RULES §3.4，跨域装配只许在 `bootstrap/`。
 *
 * 不删理由：删掉即 ROOM 永远是空壳（各子系统就绪但无人编排）。
 *
 * 接线口径：
 * - **每个 AI 一个房间**（ADR-25 L3）：运行时按 (uid, aiId) 分实例，会话 id 含 AI
 *   （`room-autonomous-U{uid}-AI{aiId}`），规划调 `runner(prompt, sessionId, aiId)`——
 *   自主行为计入**该 AI** 的会话与 RAW，不再一律计入 AI1。
 * - **采集**：**两层缺一不可**（ADR-16 §3.2）——用户层总开关 `config.collector.enabled`，
 *   且每次采集都要过 AI 层授予 `t1.collector`（唯一检查点 `evaluatePolicy`，见 `evaluateRoomCollectGate`）。
 *   为什么两层都要：用户层开关只表达「允许采集」的意愿，不等于把采集权授予 AI；
 *   自主循环每轮自动采集，若只看开关就等于「开了开关即授予」，与 ADR-11 分级语义相悖
 *   （2026-10-18 工程保障团队 P0-1）。
 * - **规划**：`getConversationTurnRunner()`（完整月蚀链路：会话 + 工具 + RAW，ADR-49）——AI 用自己的工具
 *   查记忆系统，因此**不需要**在主进程造记忆检索 API（主进程本就没有，见 ADR-20）。
 * - **记忆区第二跳**：`InternalSessionStore.list(owner)` 取最近内部管理会话摘要注入提示词。
 * - **执行**：B5 执行器 → `executeTool(workflowToolRegistry, ...)`；权限由执行器自身裁决。
 * - **状态推送**：运行时状态**变了才推**（`room:state-changed` → 主窗口），渲染端不再定时轮询
 *   （与「采集器是条件激活、不是定时器」同源：没事发生时不产生任何流量）。
 * - **下线 AI 不运行**：`ai-registry.json` 中 `deactivated === true` 的 AI 不建运行时（数据保留）。
 */
import type { AppState } from './app-state'
import type { BootstrapDeps } from './deps'
import type { InternalSessionStore } from '../services/internal-session-store'
import { indexDbPath } from '../services/session-index'
import { EMPTY_GRANTS, evaluatePolicy } from '../tools/security-engine/policy-gate'
import { createToolReadOnlyResolver } from '../room/tool-risk'
import { ExecutionRegistryStore } from '../room/execution-store'
import { ExecutionManager } from '../room/execution-manager'
import { RuntimeStore } from '../runtime/runtime-store'
import { RoomRunShadow, type RuntimeShadowHealth } from '../runtime/room-run-shadow'
import { closeAllRuntimeHubs, getRuntimeHub } from '../runtime/runtime-hub'
import { L8RunProjector } from '../runtime/l8-run-projector'
import { addRoomStopHook } from '../room/runtime-registry'
import { createRoomLoopSupervisor, setRoomLoopSupervisor, getRoomLoopSupervisor } from '../room/loop-supervisor'
import { getGlobalTimerRegistry } from '../monitor/timer-registry'
import {
  createRoomRuntime,
  setRoomRuntime,
  setRoomAllowedTools,
  setRoomRuntimeFactory,
  getRoomRuntime,
  ensureRoomRuntime,
  stopAllRoomRuntimes,
  roomSessionId,
  type TreeIndex
} from '../room/runtime'
import { ToolZoneStore } from '../room/tool-zone'
import {
  buildRoomNoteExecutor,
  createRoomZoneTrees,
  getRoomExtraToolExecutors,
  setRoomZoneToolProvider,
  type RoomZoneTrees
} from '../room/zone-tools'
import { AvatarStore } from '../room/avatar-store'
import { defaultCollectorView, viewIncludes, type CollectorView } from '../room/collector-view'
import { createWakeArbiter, registerWakeArbiter, reportRoomWake } from '../room/wake'
import type { RoomSensorSnapshot } from '../room/sensor'
import { SensorPolicyStore } from '../room/sensor-policy-store'
import { PreplanStore, setPreplanAccess } from '../room/preplan-store'
import type { RoomSensorPolicy, SensorSignal } from '@shared/room/sensor-policy'
import { RoomEventLog } from '../room/event-log'
import { readAiRegistry } from '../models/ai-registry'
import { setModelSwitchSink } from '../api/llm/model-switch-log'
import { createFileAuditSink, defaultAuditFilePath } from '../tools/security-engine/audit-log'
import { join } from 'path'
import {
  collectEnvironment,
  collectComputerStatus,
  collectSystem,
  getCollectorAppTransfers,
  setCollectorAppTransfers,
  evaluateCollectorSwitch
} from '../tools/collect-environment'
import type { ProcessInfo } from '../room/process-scan'
import type { CollectorConfig } from '@shared/types/collector'
import type { SecurityGrants, AuditSink } from '@shared/types/permission'
import type { AppConfig, ChatMessage } from '@shared/types'
import { DEFAULT_AI_ID } from '@shared/types'
import { validateAvatarSpec } from '@shared/room/avatar-spec'
import {
  getConversationTurnRunner,
  getFrontendToolRegistry,
  serviceRefs,
  getEnqueueInternalSessionJob
} from '../api/service-refs'
import { safeSend } from '../services/crash-logger'
import type { WorkflowManager } from '../workflow/manager'

/**
 * 自主循环的接续方式（2026-10-31 用户裁决）：**不要节拍器**。
 * 一轮结束后没有显式 standbyMs / 没有 llmFailed / 没被关停时，运行时立刻接下一轮
 * （前置规划 → 主AI 交替）；唯一让房间等一等的是 AI 自己声明的 standbyMs。
 * 历史：0.54 曾用 60s 固定心跳，用户明确否掉——「主AI停止，规划就开始规划接下来要做什么，
 * 这么循环下去」是即时交替，不是按间隔叫醒。
 */

export interface RoomRuntimeWiringDeps {
  internalSessionStore: InternalSessionStore
  /** 工具区持久化目录（`{dataPaths.root}/room`） */
  toolZoneDir: string
  /** AI 注册表路径（`{dataPaths.root}/ai-registry.json`）：判定该 AI 是否可运行（未下线） */
  aiRegistryJson: string
  /**
   * 工作流管理器（可选）：其事件作为「**监控看到了**」唤醒源。**只上报**，不自己唤醒——
   * 是否真的唤醒由 `room/wake.ts` 的仲裁器去抖后决定（主进程单 owner）。
   */
  workflowManager?: WorkflowManager | null
}

/**
 * 自主采集的闸门（纯函数，不触发任何采集）。
 * 两层缺一不可：用户层开关（`collector.enabled`）+ AI 层授予（`t1.collector`，唯一检查点 `evaluatePolicy`）。
 * 为什么单独抽出来：闸门必须在**任何采集动作之前**生效，且要能被单测直接覆盖（不必起 PowerShell/tasklist 子进程）。
 * 返回 error 时调用方必须**立即返回**——不得先采集再判权限。
 */
export function evaluateRoomCollectGate(
  collector: CollectorConfig | undefined,
  grants: SecurityGrants,
  audit?: AuditSink
): { ok: true } | { ok: false; error: string } {
  // 用户层开关：与工具侧**同一份**判定（`evaluateCollectorSwitch`），避免两处语义漂移
  const sw = evaluateCollectorSwitch(collector, 'env')
  if (!sw.ok) return sw
  const decision = evaluatePolicy(
    { capability: 't1.collector', action: 'collect.room', actor: 'ai' },
    { getGrants: () => grants, now: () => Date.now(), ...(audit ? { audit } : {}) }
  )
  if (!decision.allowed) {
    const hint = decision.grantHint ? `；${decision.grantHint}` : ''
    return { ok: false, error: `自主采集被拒：${decision.reason}${hint}` }
  }
  return { ok: true }
}

/**
 * 采集输入：**只取采集视图选中的字段**（AI 决定采集什么，诉求 10）。未开启或未授予则返回原因，循环据此 idle。
 * 两层不变：用户侧开关 + `t1.collector` 授予（`evaluateRoomCollectGate`）；视图只**收窄**范围，不放大权限。
 */
export async function buildRoomCollectInput(
  collector: CollectorConfig | undefined,
  grants: SecurityGrants,
  view: CollectorView = defaultCollectorView(),
  audit?: AuditSink
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const gate = evaluateRoomCollectGate(collector, grants, audit)
  if (!gate.ok) return { ok: false, error: gate.error }
  const s = collectEnvironment()
  const parts: string[] = []
  if (viewIncludes(view, 'platform')) parts.push(`平台 ${s.platform}`)
  if (viewIncludes(view, 'cpu')) parts.push(`CPU ${s.cpuUsagePct}%`)
  if (viewIncludes(view, 'memory')) parts.push(`内存 ${s.freeMemGB}/${s.totalMemGB} GB`)
  if (viewIncludes(view, 'cores')) parts.push(`逻辑核 ${s.logicalCores}`)
  const needDisks = viewIncludes(view, 'disks')
  const needGpus = viewIncludes(view, 'gpus')
  if (needDisks || needGpus) {
    try {
      const st = await collectComputerStatus()
      const low = st.disks.filter((d) => d.usedPercent >= 90)
      if (needDisks && st.disks.length > 0) {
        parts.push(
          `磁盘 ${st.disks.map((d) => `${d.drive}${d.freeGB}/${d.totalGB}GB`).join(' ')}${low.length > 0 ? `（${low.map((d) => d.drive).join('')} 已用 ${low[0].usedPercent}%+）` : ''}`
        )
      }
      if (needGpus && st.gpus.length > 0) {
        parts.push(`GPU ${st.gpus.map((g) => g.name).join('、')}`)
      }
    } catch (err) {
      // **不静默**（0.52.70 用户裁决「报错比兜底好」）：磁盘/GPU 读不到时，
      // AI 至少要知道「这段视觉缺了以及为什么」，而不是拿到一段看似完整的输入。
      parts.push(`电脑状态读取失败：${(err as Error).message}`)
    }
  }
  if (viewIncludes(view, 'processes') || viewIncludes(view, 'network')) {
    try {
      const sys = await collectSystem(collector)
      const procs = sys.processes as ProcessInfo[] | undefined
      if (viewIncludes(view, 'processes') && procs && procs.length > 0) {
        parts.push(`进程 Top${procs.length}：${procs.slice(0, 5).map((p) => `${p.name}(${p.memMB}MB)`).join('、')}`)
      }
      if (viewIncludes(view, 'network') && sys.network) {
        const rate = (v: number | null): string => (v == null ? '?' : `${Math.round(v / 1024)}KB/s`)
        parts.push(`网络 ↓${rate(sys.network.rxBytesPerSec)} ↑${rate(sys.network.txBytesPerSec)}`)
      }
    } catch (err) {
      parts.push(`系统信息读取失败：${(err as Error).message}`)
    }
  }
  // 视图把字段全关掉 → 本轮没有「视觉」，按无输入处理（而不是给 AI 一段空文本）
  if (parts.length === 0) return { ok: false, error: `采集视图「${view.name}」未选中任何字段（无输入）` }
  return { ok: true, text: parts.join(' · ') }
}

/**
 * 感知器的一次**廉价**采样（0.53.1）：只读进程内 / os 模块数据，**不起子进程**。
 *
 * 为什么不用 `buildRoomCollectInput`：那是「AI 主动采集」，会跑 PowerShell 取磁盘/GPU/进程/网卡；
 * 感知器按 AI 策略低频跑，绝不能有那种代价。
 *
 * **字段由 AI 的感知策略决定**（0.53.3）：被 `sensor.mute` 屏蔽的信号不采（也就不会产生唤醒）；
 * 未被屏蔽的信号即使不在采集视图里也采——否则 AI 为了省 token 收窄视图，会把唤醒源关掉，
 * 而它只有醒着时才有机会改回来（0.53.1 架构评审 P1）。LAN / 中继只在 AI 没有屏蔽它们时读取。
 * 未传策略（旧调用 / 单测）时保持 0.53.1 行为：CPU / 内存恒采，LAN 跟随 `network` 视图。
 */
export function buildRoomSensorSample(
  view: CollectorView,
  policy?: RoomSensorPolicy
): RoomSensorSnapshot | null {
  const at = Date.now()
  const env = collectEnvironment()
  const sample: RoomSensorSnapshot = { at }
  const muted = new Set<SensorSignal>(policy?.mute ?? [])
  if (!muted.has('cpu')) sample.cpuPct = env.cpuUsagePct
  if (!muted.has('memory')) sample.freeMemGB = env.freeMemGB
  // 无策略 = 旧行为（视图含 network 才看）；有策略 = AI 没屏蔽就看
  const watchTransfers = policy ? !muted.has('lan') || !muted.has('relay') : viewIncludes(view, 'network')
  if (watchTransfers) {
    const app = getCollectorAppTransfers()
    if (!muted.has('lan')) sample.lanStreams = app.activeLanStreams
    if (!muted.has('relay')) sample.relayPending = app.relayPending
  }
  return sample
}

/**
 * 把**承载会话的树**渲染成**索引**（ADR-30）：只给 id / 标题 / 摘要 / 代际 / 可写与否 / 当前落点，
 * **不给正文**——正文由 AI 按需回翻（读会话文件，或用 `landing` 承接该节点）。
 * 可写尾端判定与 `session_select` 同口径：无时间下级（`timeBranchId`）且无继承子（未被 `parentId` 引用）。
 *
 * 0.53.18：自主模式不再有独立房间树，`sessionId` 就是开启自主的那个会话。
 *
 * 为什么抽成纯函数：它是「AI 看到什么」的唯一构造点，必须能脱离 electron 装配被单测。
 */
export function describeTreeIndex(
  store: InternalSessionStore,
  sessionId: string
): TreeIndex | null {
  try {
    const all = store.list(sessionId)
    return {
      sessionId,
      activeId: store.getActive(sessionId),
      indexFile: indexDbPath(store, sessionId),
      // 仅用于识别当前承接；旧 parentId/gen/timeBranchId 不再派生只读状态。
      sessions: all.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt }))
    }
  } catch (err) {
    console.error('[room] 会话目录读取失败:', (err as Error).message)
    return null
  }
}

// ===== ADR-48/50 运行时投影与共享 RuntimeHub（ROOM 台账仍是执行真源，状态经事件与台账同步）=====
const roomRunShadows = new Map<string, RoomRunShadow>()
const l8Projectors = new Map<string, L8RunProjector>()
const roomExecManagersByKey = new Map<string, ExecutionManager>()
const roomHubDirs = new Set<string>()
const roomExternalCancelDirs = new Set<string>()
let roomStopHookRegistered = false

function openSharedRuntimeStore(toolZoneDir: string): RuntimeStore {
  roomHubDirs.add(toolZoneDir)
  return getRuntimeHub(toolZoneDir).store
}

function attachRoomRunShadow(toolZoneDir: string, plannerKey: string, execStore: ExecutionRegistryStore): void {
  const mapKey = `${toolZoneDir}|${plannerKey}`
  roomRunShadows.get(mapKey)?.detach()
  const shadow = new RoomRunShadow(execStore, openSharedRuntimeStore(toolZoneDir))
  shadow.attach()
  roomRunShadows.set(mapKey, shadow)
}

function closeRoomRuntimeStores(): void {
  for (const s of roomRunShadows.values()) s.detach()
  roomRunShadows.clear()
  for (const p of l8Projectors.values()) p.detach()
  l8Projectors.clear()
  roomExecManagersByKey.clear()
  closeAllRuntimeHubs()
  roomHubDirs.clear()
  roomExternalCancelDirs.clear()
}

/** 读取当前双写账本健康状态（供诊断与测试，不改变任何行为）。 */
export function getRoomRuntimeShadowHealth(): RuntimeShadowHealth[] {
  return [...roomRunShadows.values()].map((s) => s.health())
}

export function initRoomRuntime(state: AppState, deps: BootstrapDeps, opts: RoomRuntimeWiringDeps): void {
  const { configStore } = deps
  const getGrants = (): typeof EMPTY_GRANTS => configStore.get().securityGrants ?? EMPTY_GRANTS

  const zoneStore = new ToolZoneStore(opts.toolZoneDir)
  /** 事件落盘（B-D 可观测）：`<data>/room/room-events.jsonl`，有界（超 512KB 滚一代） */
  const eventLog = new RoomEventLog(opts.toolZoneDir)
  /** AI 感知策略（0.53.3）：每房间一份，启动恢复 / 变更落盘 */
  const sensorPolicyStore = new SensorPolicyStore(join(opts.toolZoneDir, 'sensor-policy'))
  /** 前置规划配置与滚动历史（2026-10-31 前置规划功能）：每房间一份 `{enabled, history[]}`，区自持存储 */
  const preplanStore = new PreplanStore(opts.toolZoneDir)
  // 注册进程级访问点（IPC `room:preplan-*` 经此读写；uid 解析器来自当前登录态）
  setPreplanAccess(preplanStore, () => state.userStore?.getCurrentUser()?.UID ?? null)
  /** room 侧 `evaluatePolicy` 的审计落点（B-D）：采集闸门与形象门控共用同一 sink（懒建） */
  let auditRef: AuditSink | null = null
  const roomAudit = (): AuditSink => (auditRef ??= createFileAuditSink(defaultAuditFilePath()))

  // 「监控看到了」唤醒源（ADR-29 裁决3）：工作流事件 → **只上报**，去抖与真正激活在 wake 仲裁器里。
  // 订阅是进程级（initRoomRuntime 只装配一次），故不保存退订函数——随进程退出释放。
  opts.workflowManager?.onEvent(() => {
    reportRoomWake('monitor', undefined, undefined, '工作流事件')
  })
  // 系统级环境事件（0.53.1）：睡眠恢复是**真的外部变化**（时间跳变、网络/进程重连），
  // 不采样也能判定。**不订阅 unlock-screen**：解锁时渲染进程本来就会上报「用户来了」，
  // 再广播一次只会让所有房间各跑一轮（SRE 评审 P1：惊群）。
  // 用动态 import 避免把 electron 顶层依赖带进纯 Node 单测（bootstrap 被 test 直接 import）。
  void import('electron')
    .then(({ powerMonitor }) => {
      powerMonitor.on('resume', () => reportRoomWake('collector', undefined, undefined, '系统从睡眠恢复'))
    })
    .catch(() => undefined)
  const enabledZoneEntries = (): ReturnType<ToolZoneStore['load']> => zoneStore.load().filter((e) => e.enabled)
  /**
   * 工具名清单 = **前端工具注册表**（与无头链路实际执行的那份同源）。
   * 为什么不再用记忆工作流注册表（0.54 修复）：那是 `agent:'dmn'` 的池，前端专属工具
   * （Agent / team_* / use_skill / ui_snapshot / code_run…）根本不在里面——计划白名单把它们
   * 全部丢掉，执行器也找不到，于是「AI 拿不到全部工具、什么也做不了」。
   */
  const registryToolNames = (): string[] => [...(getFrontendToolRegistry()?.tools.keys() ?? [])]

  // 只读判定器（执行器门控与前置规划工具面**共用同一份判定**，见下方 preplanReadonlyTools 与
  // 文件尾部 restrictToolsRef）：真源 = 注册表元数据 `behavior.readOnly`（P0-2），AI 自述无效。
  const EMPTY_TOOL_MAP = new Map()
  const toolReadOnly = createToolReadOnlyResolver(
    () => getFrontendToolRegistry()?.tools ?? EMPTY_TOOL_MAP
  )

  // ADR-47：规划 AI 不直接调工具；具体干活全部交给执行窗口里的完整对话链路。

  // 运行时工厂（ADR-25 L3）：**按 (uid, aiId) 分实例**——每个 AI 有自己的房间、自己的自主会话
  // （会话 id 含 AI）、自己的规划链路（`runner(prompt, sessionId, aiId)`，行为计入该 AI 的 RAW）。
  // 不可用时返回 null（未登录 / 该 AI 已下线 / 未装配）——调用方据此报错，不静默借用别的 AI。
  const aiRunnable = (aiId: number): boolean => {
    try {
      const rec = readAiRegistry(opts.aiRegistryJson).ais.find((a) => a.id === aiId)
      return !!rec && rec.deactivated !== true
    } catch {
      return false
    }
  }
  setRoomRuntimeFactory((aiId) => {
    const uid = state.userStore?.getCurrentUser()?.UID
    if (!uid || !aiRunnable(aiId)) return null
    const scope = { uid, aiId }
    const existing = getRoomRuntime(scope)
    if (existing) return existing
    // ===== 房间轮 → 内部会话两写（0.54.2）=====
    // 为什么需要：房间轮此前只写展示层会话，路由每轮建/承接的内部会话**永远收不到消息**，
    // 摘要与超限继承也就永不推进（用户问「自主模式为什么无法落盘内部会话」即此）。
    // 两半来自不同回调：user 在规划前（`onUserMessage`）、assistant 在解析出 reply 后；
    // 内部会话 id 只在规划轮里由路由落定（经 `onInternalSessionResolved` 钩子带回，
    // （ADR-47 起经 `ConversationTurnRequest.onInternalSessionResolved` 回调返回）。故在房间闭包里缓存 user，
    // 等 assistant 到达时一次入队——与普通轮次**同一队列**（同 500ms 合并、同会话串行、
    // 同摘要/超限继承），不是第二套写链。闭包随 (uid, aiId) 房间存续，天然按房间隔离。
    let pendingRoomUser: { content: string; at: number } | null = null
    let roundInternalId: string | null = null
    const plannerKey = roomSessionId(scope)
    // 执行窗口注册表与执行管理器：每个房间（uid+aiId）一份独立台账与调度器
    const execStore = new ExecutionRegistryStore(
      join(opts.toolZoneDir, 'execution', `${plannerKey}.json`)
    )
    // ADR-48：落盘成功后同步投影到 runtime.db（双写失败只显式记错，不影响主台账）
    attachRoomRunShadow(opts.toolZoneDir, plannerKey, execStore)
    const execManager = new ExecutionManager({
      store: execStore,
      sessionStore: deps.sessionStore,      aiId,
      plannerSessionId: plannerKey,
      getRunner: () => getConversationTurnRunner(),
      getHostSessionId: () => {
        try {
          return getRoomRuntime(scope)?.getState().hostSessionId ?? null
        } catch {
          return null
        }
      },
      onStateChanged: () => {
        const cur = getRoomRuntime(scope)
        if (cur) safeSend(state.mainWindow, 'room:state-changed', { aiId, state: cur.getState() })
      },
      onExecutionSettled: (item) => {
        getRoomRuntime(scope)?.onExecutionEvent?.(
          `窗口 ${item.windowSessionId} 指令${item.status}（${item.endReason ?? '-'}）`
        )
      }
    })
    roomExecManagersByKey.set(`${opts.toolZoneDir}|${plannerKey}`, execManager)
    const rt = createRoomRuntime({
      /**
       * 采集（0.54.1 用户裁决）：**采集器不再决定「这一轮跑不跑」**。
       * 以前采集没数据且没有用户消息 → loop 直接判 `no-input` 结束，不调模型；于是循环实际
       * 由采集器/感知器驱动，规划与主AI的交替停在「有没有新视觉」上。
       * 现在没有采集输入时补一段**如实说明**（`synthetic`，不进上一轮对比），让本轮照常走
       * 「前置规划 → 主AI」；采集器退化为可选输入源之一，循环由节拍与规划链驱动。
       */
      collect: async (view) => {
        const r = await buildRoomCollectInput(configStore.get().collector, getGrants(), view, roomAudit())
        if (r.ok && r.text?.trim()) return r
        return {
          ok: true,
          synthetic: true,
          text: `【本轮没有新的环境输入】${r.error ? `采集未完成：${r.error}` : '采集没有返回内容'}。这不等于无事可做——结合【上一轮】与你自己的计划，判断接下来做什么、要不要做。`
        }
      },
      // ADR-47：等待还是继续由规划 AI 的 control 自决，不再由系统无动作紧循环
      autoChain: () => false,
      /**
       * 房间轮的可读记录落回**承载会话**（0.54 修复）。
       * 为什么需要：room 轮此前只写 RAW，内置会话里什么都看不到——用户问的「自主模式竟然不落盘，
       * 到底放在哪里去了」实际是「落进了 RAW 记忆 + room-events.jsonl + preplan.json + 区树」，
       * 会话本身却一片空白。这里只写人类可读的两种内容（用户发言、AI 的 reply），
       * **不写规划提示词、不写 JSON 计划**（否则会把契约文本混进用户正常聊天）。
       */
      appendHostTurn: (sessionId, entry) => {
        try {
          const store = deps.sessionStore
          const session = store.getOrCreate(sessionId)
          const messages = [...(session.messages ?? [])]
          messages.push({
            id: `${entry.role === 'user' ? 'u' : 'a'}_room_${entry.at}_${Math.random().toString(36).slice(2, 6)}`,
            role: entry.role,
            content: entry.content,
            createdAt: entry.at
          })
          store.saveMessages(sessionId, messages)
        } catch (err) {
          // 落盘失败不该打崩自主循环，但必须留痕（用户裁决：报错比兜底好）
          console.error('[room] 承载会话落盘失败:', (err as Error).message)
        }
        // ===== 内部会话层两写（0.54.2）=====
        // 上一段只写**展示层**（用户在会话列表里看到的）；AI 的内部会话层（摘要/逆生树）
        // 此前一条都没有——路由每轮建/承接节点，但没有任何写入口，摘要与超限继承永不推进。
        // 这里补上：user 先缓存（规划前到达，此时还没有内部会话 id），assistant 到达时
        // 连同 reply 一次入队。与普通轮次共用同一队列（500ms 合并 / per-会话串行 / 摘要继承）。
        try {
          if (entry.role === 'user') {
            // 多条未回复的用户消息合成一条（与 loop 的 `consumeUserInput` 同口径：'\n' 拼接，
            // AI 本轮看到的就是合并后的那段话，两写内容与它一致）。
            // 有界：内部会话未启用时这堆缓存不会被消费，按尾部截断防无界增长。
            const merged = pendingRoomUser ? `${pendingRoomUser.content}\n${entry.content}` : entry.content
            pendingRoomUser = { content: merged.slice(-8000), at: entry.at }
            return
          }
          const enqueue = getEnqueueInternalSessionJob()
          const internalId = roundInternalId
          if (!enqueue || !internalId) {
            // 未启用内部会话（monitor 配置关闭 / 本轮无路由）= 合法状态，不写也不报错。
            // 缓存不清：这句话还没落进内部会话，等下一次成功路由的轮次再补（不该凭空消失）。
            return
          }
          const userMsg: ChatMessage | null = pendingRoomUser
            ? {
                id: `int_room_u_${pendingRoomUser.at}_${Math.random().toString(36).slice(2, 6)}`,
                role: 'user',
                content: pendingRoomUser.content,
                createdAt: pendingRoomUser.at
              }
            : null
          enqueue(sessionId, internalId, {
            ...(userMsg ? { userMsg } : {}),
            aiMsg: {
              id: `int_room_a_${entry.at}_${Math.random().toString(36).slice(2, 6)}`,
              role: 'assistant',
              content: entry.content,
              createdAt: entry.at
            },
            // 房间轮的工具摘要不进两写：规划轮的工具调用摘要没有按轮次收集，
            // 传空数组 = 摘要器只用 user/assistant 正文（与无头链路现状一致，不伪造内容）。
            toolSummaries: []
          })
          pendingRoomUser = null
        } catch (err) {
          console.error('[room] 内部会话两写失败:', (err as Error).message)
        }
      },
      // 感知器（0.53.1）：AI 静默后的廉价采样。两层闸门与采集同源（用户开关 + t1.collector）——
      // 未授予时采样返回 null，房间静默（不假装在感知）；授权后下一次采样自动恢复。
      // 0.53.3：字段由 AI 的感知策略裁剪（被屏蔽的信号不采），策略本身持久化到本房间。
      sense: async (view, policy) => buildRoomSensorSample(view, policy),
      // 感知闸门**不落审计**：它每 5–15s 判一次，写 audit 会变成刷盘噪声；
      // 真正的拒绝原因已经在事件流 / 感知页可见（`sensing=false` + blocked 文案）。
      senseAllowed: () => evaluateRoomCollectGate(configStore.get().collector, getGrants()).ok,
      loadSensorPolicy: () => sensorPolicyStore.load(roomSessionId(scope)),
      saveSensorPolicy: (policy) => sensorPolicyStore.save(roomSessionId(scope), policy),
      // 规划者路由（前置规划功能）：读 preplan.json——启用 = 先跑前置规划轮；缺省/未启用 = 主AI自规划
      plannerRoute: () => (preplanStore.load(scope.uid, scope.aiId).enabled ? { kind: 'preplan' } : { kind: 'self' }),
      // 前置规划轮（两段式第一段）：前置规划会话挂在独立 sessionId（`room-preplan-U{uid}-AI{aiId}`）上，
      // purpose='room-preplan' = **全跳过落盘**（不写会话历史、不写 RAW——前置规划永不进记忆工作流）。
      // 链路未就绪返回空串：runtime 据此回落主AI自规划（不传播 llmFailed）。
      runPreplan: async (prompt) => {
        const runner = getConversationTurnRunner()
        if (!runner) return ''
        const res = await runner({
          text: prompt,
          sessionId: `room-preplan-U${scope.uid}-AI${scope.aiId}`,
          aiId,
          purpose: 'room-preplan'
        })
        // 模型/工具流真错误抛给 preplan-turn.ts 捕获并记录「回落自规划」；空正文按原口径返回空串回落
        if (res.status === 'failed' && !res.emptyOutput) throw new Error(res.error || '前置规划模型调用失败')
        return res.output
      },
      // 前置规划滚动历史环（自管理：append 时超环长自动砍头，见 preplan-store.ts）
      loadPreplanHistory: () => preplanStore.load(scope.uid, scope.aiId).history,
      appendPreplanHistory: (entry) => preplanStore.appendHistory(scope.uid, scope.aiId, entry),
      // 前置规划提示词 identity 段「你是 X 的前置规划」；注册表读不到时用兜底名（不该打崩本轮）
      preplanAiName: (() => {
        try {
          return readAiRegistry(opts.aiRegistryJson).ais.find((a) => a.id === aiId)?.name ?? `AI${aiId}`
        } catch {
          return `AI${aiId}`
        }
      })(),
      // 前置规划本轮可用来查证的只读工具清单：与执行器门控**同一份只读判定**（上方 toolReadOnly）。
      // 这份名单同时是文件尾部 restrictToolsRef 对 room-preplan 用途的收窄名单——提示词
      // 【查证】段列的与无头链路实际收窄的读同一份，口径不漂移（名单外工具物理不可见）。
      preplanReadonlyTools: () => registryToolNames().filter((n) => toolReadOnly(n)),
      // 唤醒必须走主进程单 owner：感知器只上报，去抖 / 相位判断在仲裁器与 runtime.wake
      reportWake: (source, detail) => reportRoomWake(source, aiId, undefined, detail),
      plan: async (prompt, sessionId) => {
        // ADR-47：规划轮走不占用全局串行队列的完整对话引擎（执行 AI 在跑时规划 AI 仍可继续规划/查询）
        const runner = getConversationTurnRunner()
        if (!runner) return ''
        roundInternalId = null
        const res = await runner({
          text: prompt,
          sessionId,
          aiId,
          purpose: 'room',
          onInternalSessionResolved: (id) => {
            roundInternalId = id
          }
        })
        return res.output && res.output.trim() ? res.output : null
      },
      // 承载会话的树索引（供提示词【会话树】参考；AI 用 session_query 查询，landing 已退役）
      listTreeSessions: (sid) => describeTreeIndex(opts.internalSessionStore, sid),
      // 执行窗口派活与视图（ADR-47）
      dispatchAssignments: (specs) => execManager.dispatch(specs),
      getExecutionSnapshot: () => ({
        windows: execManager.listWindowsView(),
        events: execManager.pendingEvents(),
        titles: execManager.windowTitles()
      }),
      hasPendingExecutionEvents: () => execManager.hasPendingEvents(),
      markExecutionEventsDelivered: (ids) => execManager.markDelivered(ids),
      onRoomStopped: () => execManager.stopPlanner(),
      // 计划可引用：保留契约兼容（提示词允许只读查询 + 执行窗口 assignments）
      allowedTools: () => [...registryToolNames(), ...enabledZoneEntries().map((e) => e.name)],
      // 定时器**只服务 AI 自设的待机到期**（采集本身不轮询，见 room/loop.ts 头注释）；
      // 走统一注册表 → 退出时 before-quit 可清、「无残留定时器」可机械验证
      timers: getGlobalTimerRegistry(),
      // AI 重画自身像素形象（P3）：「AI 决定像素点怎么摆放」的落点。
      // 顺序 = 门控（`t2.room-avatar`，T2 默认开但仍走唯一检查点）→ 校验（fail-closed）→ 原子落盘。
      // 任何一步失败只回传原因（不抛）——重画失败不该把自主循环打崩。
      applyAvatar: (raw) => {
        const decision = evaluatePolicy(
          { capability: 't2.room-avatar', action: 'room.draw', actor: 'ai' },
          { getGrants, now: () => Date.now(), audit: roomAudit() }
        )
        if (!decision.allowed) return { ok: false, error: `绘制被拒：${decision.reason}` }
        const v = validateAvatarSpec(raw)
        if (!v.ok) return { ok: false, error: v.error }
        // 按 AI 分层：AI{aiId} 写入优先；读取时 AvatarStore 会回落全局（兼容旧数据）
        new AvatarStore(join(opts.toolZoneDir, `AI${aiId}`), opts.toolZoneDir).save(v.spec)
        return { ok: true }
      },
      // 事件落盘（B-D 可观测）：启停 / 相位序列 / 唤醒源 / 重画 / 采集视图变更都进 JSONL
      onEvent: (ev) =>
        eventLog.append({
          ts: ev.ts,
          phase: ev.phase,
          // 全房间共用一个 JSONL：没有 room 字段时，多 AI 事故无法回答「是哪个房间醒的」（SRE P1）
          room: roomSessionId(scope),
          ...(ev.detail ? { detail: ev.detail } : {}),
          ...(ev.mode ? { mode: ev.mode } : {})
        }),
      // 状态推送（**取代渲染端 3s 轮询**）：状态变了才发，安静期一个包都不发。
      // 目标只有主窗口——原位视图 `RoomView` 在里面；`safeSend` 自带「窗口/webContents
      // 已销毁」守卫（渲染进程崩溃时推送回调可能仍在飞）。
      // （B-F 后不再有第二路：独立窗口分支已物理删除。）
      onStateChange: (s) => safeSend(state.mainWindow, 'room:state-changed', { aiId, state: s })
    })
    setRoomRuntime(scope, rt)
    // 唤醒仲裁（ADR-29 裁决3）：每个房间一个仲裁器，**唯一触发点**就是这里——
    // 渲染进程（用户到达）/ 监控（工作流事件）/ 感知器（环境变化）只 `reportRoomWake`，
    // 不得各自调 `rt.wake`。
    registerWakeArbiter(aiId, createWakeArbiter((source, detail) => rt.wake(source, detail)))
    return rt
  })
  // 循环生命周期 owner（P0-3）：主进程单例，按 (uid, aiId) 引用计数；
  // 渲染进程只表达「要 / 不要」，窗口关闭 / 渲染崩溃由 room-window 侧调 stopAll()。
  setRoomLoopSupervisor(
    createRoomLoopSupervisor({
      ensureRuntime: (aiId) => ensureRoomRuntime(aiId),
      getCurrentUid: () => state.userStore?.getCurrentUser()?.UID ?? null
    })
  )
  // api/ 不得直连房间域（§3.4）：self 自主模式经 serviceRefs 间接读管理器单例
  serviceRefs.roomLoopRef = () => getRoomLoopSupervisor()
  // 模型切换审计落盘（原本只有内存环，重启即清）：写 <data>/room/model-switch.jsonl
  // 复用 audit-log 的 JSONL 追加实现（两者条目形状不同，但落盘语义一致：一行一条、失败吞掉）
  setModelSwitchSink(
    createFileAuditSink(join(opts.toolZoneDir, 'model-switch.jsonl')) as unknown as (entry: unknown) => void
  )
  // 工具区步骤工具的可用集合 = 当前注册表工具名（校验与执行共用同一集合，口径单源）
  setRoomAllowedTools(() => registryToolNames())

  // ===== 区树（ADR-30）：区 = AI 写给自己用的一叠纸（逆生树结构，**不是会话**）=====
  // 存储 `<data>/room/zones/{zone}/{room-autonomous-U{uid}-AI{aiId}}/ai/*.json`——
  // 不在 sessions/ 下，所以既不会出现在用户会话列表，也不会进普通对话的路由候选。
  // 按 (uid, aiId) 缓存实例：换用户 / 换 AI 各一堆纸（换会话不动——纸属于房间，不属于会话）。
  const zonesRoot = join(opts.toolZoneDir, 'zones')
  const zoneTreesByRoom = new Map<string, RoomZoneTrees>()
  const zoneTreesFor = (aiId: number): RoomZoneTrees | null => {
    const uid = state.userStore?.getCurrentUser()?.UID
    if (!uid || !aiRunnable(aiId)) return null
    const key = `${uid}_${aiId}`
    let trees = zoneTreesByRoom.get(key)
    if (!trees) {
      trees = createRoomZoneTrees({ zonesRoot, ownerSessionId: roomSessionId({ uid, aiId }) })
      zoneTreesByRoom.set(key, trees)
    }
    return trees
  }
  setRoomZoneToolProvider((_purpose, aiId) => {
    const id = typeof aiId === 'number' && Number.isInteger(aiId) && aiId >= 1 ? aiId : DEFAULT_AI_ID
    const trees = zoneTreesFor(id)
    return trees ? [buildRoomNoteExecutor(trees)] : []
  })
  // 无头链路经 serviceRefs 读它（§3.4：api/ 不得直连房间域，装配只在 bootstrap/）。
  // `getRoomExtraToolExecutors` 对非 'room' 用途返回空数组 → 普通对话工具面零变化。
  serviceRefs.extraToolExecutorsRef = getRoomExtraToolExecutors
  // 用途收窄（前置规划轮只读工具面，2026-10-31 前置规划功能）：room-preplan 用途把无头链路的工具集
  // 按名收窄到只读名单——写入/高危工具对前置规划**物理不可见**（不是门控拒绝，是清单里根本没有）。
  // 收窄名单与提示词【查证】段同源（上方 preplanReadonlyTools 的同一份名单）。
  // 按名过滤是 fail-closed 的交集语义：名单里但不在链路执行器集合中的名字自动失效
  // （两侧注册表实例不同——本侧 dmn 池 / 链路侧前端池——时安全方向不反），
  // 链路里但不在名单的工具被移除。其余用途返回 null = 工具面与引入前逐字一致。
  // 用途收窄：
  // - room-preplan：只读工具名单（前置规划只查证给方向）；
  // - room（规划 AI）：**只读工具 + room_note**——规划 AI 物理上不能直接调写入/命令工具，
  //   干活必须派给执行窗口；session_query/session_search 等只读工具仍可查证与读执行窗口原文。
  // - 其余（含执行窗口 purpose=undefined）：返回 null = 完整普通对话工具面，自由调用。
  const readonlyNames = (): string[] => registryToolNames().filter((n) => toolReadOnly(n))
  serviceRefs.restrictToolsRef = (purpose) => {
    if (purpose === 'room-preplan') return readonlyNames()
    if (purpose === 'room') return [...new Set([...readonlyNames(), 'room_note'])]
    return null
  }

  // 上传下载监控的「本应用传输」段：中继待取件数来自多实例服务（局域网未启动时如实说明）
  if (!roomStopHookRegistered) {
    roomStopHookRegistered = true
    addRoomStopHook(closeRoomRuntimeStores)
  }
  // ADR-50：共享 RuntimeHub 挂 L8 Run 投影器，并把 ROOM 外部真源 Run 的取消请求路由回 ExecutionManager.stopAssignment。
  {
    const hub = getRuntimeHub(opts.toolZoneDir)
    roomHubDirs.add(opts.toolZoneDir)
    if (opts.workflowManager && !l8Projectors.has(opts.toolZoneDir)) {
      const proj = new L8RunProjector(hub.store)
      proj.attach(opts.workflowManager)
      l8Projectors.set(opts.toolZoneDir, proj)
    }
    if (!roomExternalCancelDirs.has(opts.toolZoneDir)) {
      const prefix = `${opts.toolZoneDir}|`
      hub.runManager.registerExternalCanceller((run, reason) => {
        const aid = typeof run.meta?.assignmentId === 'string' ? run.meta.assignmentId : run.id
        for (const [k, mgr] of roomExecManagersByKey) {
          if (!k.startsWith(prefix)) continue
          if (mgr.stopAssignment(aid, reason === 'timeout' ? 'timeout' : 'user-stopped')) return true
        }
        return false
      })
      roomExternalCancelDirs.add(opts.toolZoneDir)
    }
  }
  setCollectorAppTransfers(() => {
    try {
      const lan = state.multiInstance?.getLanStatus?.()
      return {
        activeLanStreams: lan?.activeStreams ?? 0,
        relayPending: lan?.pendingCount ?? 0,
        ...(lan ? {} : { note: '局域网未启动' })
      }
    } catch {
      return { activeLanStreams: 0, relayPending: 0 }
    }
  })
  // 主窗口关闭 / 退出时不留下常驻定时器（与其它启动原子的清理口径一致）
  // 走 supervisor 而非直接 stopAllRoomRuntimes：supervisor 会同时清引用计数，避免残留「已持有」状态
  state.mainWindow?.on('closed', () => {
    const supervisor = getRoomLoopSupervisor()
    if (supervisor) supervisor.stopAll()
    else stopAllRoomRuntimes()
  })

  // 启动期对账（B-D1）：**状态以运行时为准 + 不自动拉起**。
  // 进程刚起时没有任何运行时在跑，故持久化的 `room.enabled === true` 一定是陈旧值
  // （上一次崩溃/强杀留下的，P1-5）→ 写回 false，避免 UI 显示「已开启」而实际没跑。
  try {
    const cfg = configStore.get()
    if (cfg.room?.enabled === true) {
      configStore.save({ ...cfg, room: { ...(cfg.room ?? {}), enabled: false } } as AppConfig)
    }
  } catch (err) {
    // 不静默：对账失败要看得见（不阻断启动，但不装作没发生）
    console.error('[room] 启动期对账失败（config.room.enabled 可能残留 true）:', (err as Error).message)
  }
}
