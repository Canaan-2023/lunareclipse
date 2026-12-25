/**
 * @category ROOM
 * @summary ROOM 运行时的**公共类型**（deps / phase / state / 接口）
 *
 * 为什么拆出来（0.53.3）：`runtime.ts` 已接近 800 行硬红线，而其中近 180 行是
 * 「调用方与渲染侧共同依赖的形状」。形状与编排分开后：
 * - `runtime.ts` 只保留装配与状态机；
 * - `sensor.ts` / 测试 / bootstrap 可以只依赖类型，不把运行时实现拖进来；
 * - 消费方 import 路径不变（`runtime.ts` 再导出这些类型）。
 *
 * 不删理由：删掉即类型重新堆回运行时文件，体量红线再次失守，且类型变更会牵动整个运行时的加载。
 */
import type { LoopEvent, LoopTickResult, PlanDecision, DispatchItemResult } from './loop'
import type { AssignmentSpec, ExecutionAssignment } from '@shared/room/execution'
import type { ExecutionWindowPromptInfo } from './plan-prompt'
import type { CollectorView } from './collector-view'
import type { WakeSource } from './wake'
import type { RoomSensorSnapshot } from './sensor'
import type { TreeIndex } from './tree-index'
import type { RoomSceneDirective } from '@shared/room/room-scene'
import type { RoomSensorPolicy } from '@shared/room/sensor-policy'
import type { PreplanHistoryEntry } from './preplan-store'

/**
 * 规划者路由（前置规划功能，2026-10-31）：
 * - `self`：主AI自规划（缺省，行为与引入前置规划前逐字一致）；
 * - `preplan`：先跑前置规划轮——主AI的专属影子给方向性指令，注入主AI规划轮的
 *   【前置规划】段，主AI仍产出完整计划协议并承担全部执行副作用。
 * 前置规划不占 aiId、不写 RAW、不进记忆工作流（裁决：防与主AI记忆重复）。
 */
export type PlannerRoute = { kind: 'self' } | { kind: 'preplan' }

/**
 * 房间事件（LoopEvent + 可选规划者标记）。
 * 为什么加 `planner`（M5 可追溯）：前置规划轮产生的事件条目带 `planner: 'preplan'`，
 * 随事件环落进 room-events.jsonl 后可逐条追溯「这条出自前置规划」——文本前缀「前置规划：」
 * 是给人看的，结构化字段是给排障与回放用的。`loop.ts` 的 `LoopEvent` 不动
 * （红线：不动结构），扩展以交叉类型落在本文件。
 */
export type RoomEvent = LoopEvent & { planner?: 'preplan' }

/** 定时器接口：**只用于 AI 自设的待机到期**（采集本身不轮询，见 `loop.ts` 头注释）。 */
export interface RoomTimers {
  setTimeout: (callback: () => void, delayMs: number, label?: string) => string
  clearTimeout: (handle: string) => void
}

export interface RoomRuntimeDeps {
  /**
   * 采集本轮输入（B4）；未启用/未授予时返回 ok=false 且带原因。
   * 入参 = **当前采集视图**（AI 声明，见 `./collector-view`）——采集实现据此只取被选中的字段。
   *
   * `synthetic`（0.54.1）：这段文本**不是真的看到了什么**，而是装配层在「本轮没有采集输入」时
   * 补的说明（让规划↔主AI的交替循环不因采集缺席而断掉）。运行时据此不把它滚存进
   * `prevCollect` —— 否则【上一轮】段会反复显示「本轮没有新环境输入」，污染对比。
   */
  collect: (view: CollectorView) => Promise<{ ok: boolean; text?: string; error?: string; synthetic?: boolean }>
  /** 规划：把提示词交给 AI，返回其文本回复（`getConversationTurnRunner`）；空串/null = LLM 未回复 */
  plan: (prompt: string, sessionId: string) => Promise<string | null>
  /**
   * 取**承载会话**的内部会话树索引（ADR-30；0.53.18 起只有这一棵）。
   * 为什么不再用「最近内部会话摘要」（原 `listInternalSessions`）：那是**宿主替 AI 列全部**；
   * 现在索引作为参考上下文进入提示词；历史原文由 AI 用 session_query / Read 自行查询。
   * 未绑定承载会话 / 该树不存在 → null（不注入，不报错）。
   */
  listTreeSessions?: (sessionId: string) => TreeIndex | null
  /** 派活给执行管理器（只入队，不等待执行窗口跑完） */
  dispatchAssignments?: (specs: readonly AssignmentSpec[]) => Promise<DispatchItemResult[]> | DispatchItemResult[]
  /** 本轮执行窗口列表、待投递终态事件与窗口标题（规划提示词与 UI 状态快照共用） */
  getExecutionSnapshot?: () => {
    windows: ExecutionWindowPromptInfo[]
    events: ExecutionAssignment[]
    titles: Map<string, string>
  }
  /** 是否有尚未投递给规划 AI 的执行终态事件（廉价判断，驱动 tick 结束补轮用） */
  hasPendingExecutionEvents?: () => boolean
  /** 规划 LLM 成功返回且 JSON 解析成功后，确认这批事件已投递 */
  markExecutionEventsDelivered?: (ids: readonly string[]) => void
  /** 用户停止 ROOM 时触发：取消本房间在跑/排队的执行指令（原因 room-stopped） */
  onRoomStopped?: () => void
  /** 计划里允许出现的工具名（白名单；`parsePlan` 据此过滤） */
  allowedTools: () => readonly string[]
  /**
   * 规划者路由（前置规划功能）：每轮规划前读一次——配置即时生效（不缓存），
   * 与 sensorPolicy 的「授权变化即时生效」同口径。缺省 / 返回 self = 主AI自规划。
   */
  plannerRoute?: () => PlannerRoute
  /**
   * 前置规划轮调用（前置规划功能）：把前置规划提示词交给前置规划会话（`room-preplan` purpose，
   * 不落盘、不写 RAW——前置规划永不进记忆工作流）。返回指令文本；空串/null = 前置规划未回复
   * （调用方回落主AI自规划，**不传播 llmFailed**——前置规划挂了不该把主AI的循环停掉）。
   * 缺省 = 前置规划能力未接线，`preplan` 路由直接回落 self。
   */
  runPreplan?: (prompt: string) => Promise<string | null>
  /** 读前置规划滚动历史环（旧→新；自管理，超环长自动删减——见 preplan-store.ts） */
  loadPreplanHistory?: () => PreplanHistoryEntry[]
  /** 追加一条前置规划历史（指令 + 执行结果摘要） */
  appendPreplanHistory?: (entry: PreplanHistoryEntry) => void
  /** 主AI名字（前置规划提示词 identity 段「你是 X 的前置规划」用） */
  preplanAiName?: string
  /**
   * 前置规划本轮可用来查证的**只读工具**名清单（M3 前可返回空 = 提示词不列工具）。
   * 真源与执行器同源（注册表元数据 `behavior.readOnly`），不采信 AI 自述。
   */
  preplanReadonlyTools?: () => readonly string[]
  /** 定时器（**仅供待机到期**；缺省用原生 setTimeout） */
  timers?: RoomTimers
  /**
   * AI 重画自身像素形象（P3）：计划输出带 `avatar` 时调用。**调用方负责门控 + 校验 + 落盘**
   * （见 `bootstrap/room-runtime.ts` 的 `applyAvatar`）——本层只做编排与状态回传。
   */
  applyAvatar?: (raw: unknown) => { ok: boolean; error?: string }
  /**
   * 事件落盘钩子（B-D 可观测）：每次事件入环时同步调用（**不抛**——落盘失败不该打崩循环）。
   * 由组合根接到 `<data>/room/room-events.jsonl`（有界追加）。
   */
  onEvent?: (ev: LoopEvent) => void
  /**
   * 状态变化推送钩子（**取代渲染端 3s 轮询**）。
   *
   * 为什么必须推送而不是轮询：自主模式大部分时间是安静的（待机 / 空闲），
   * 轮询在「什么都没发生」时也在消耗——这与用户对采集器的裁决同源
   * （「采集器只能是条件激活，不能是定时激活…其余时间都是浪费」）。
   * 状态**变了才推**：安静期零开销，有事时**立即**到界面（轮询还有最多一个周期的延迟）。
   *
   * 调用点覆盖全部状态字段：`pushEvent` / `onPhase` / `onResult` / 规划产物落定 / `tick` 收尾。
   */
  onStateChange?: (state: RoomRuntimeState) => void
  /**
   * **廉价环境采样**（0.53.1 感知器）：只在 `idle` / `standby`（驱动已 park）时调用，
   * 不调用模型、不跑 PowerShell；返回 null = 当前不可感知（未授权 / 视图没有可采样字段）。
   * `policy` 是 AI 当前声明的感知策略：实现方据此只取未被屏蔽的字段。
   */
  sense?: (view: CollectorView, policy: RoomSensorPolicy) => Promise<RoomSensorSnapshot | null>
  /** 感知是否被允许（用户开关 + `t1.collector`）；每次采样前判一次，授权变化即时生效 */
  senseAllowed?: () => boolean
  /**
   * 读取 AI 上一次保存的感知策略（可选）。策略属于这个房间（per uid + aiId），
   * 启动时恢复；读不到 / 非法 → 默认策略（全部感知）。
   */
  loadSensorPolicy?: () => unknown
  /** 保存 AI 的感知策略（可选）。落盘失败只留痕，不影响本轮流策略。 */
  saveSensorPolicy?: (policy: RoomSensorPolicy) => void
  /**
   * 唤醒上报（**必须走仲裁器**）：感知器发现变化时调用。
   * **返回值 = 是否被接受**（仲裁器去抖 / 相位拦下时为 false）；感知器据此决定是否重试。
   * 缺省 = 直接 `wake`（单测 / 未接仲裁器时的兜底）。
   */
  reportWake?: (source: WakeSource, detail?: string) => boolean | void
  /**
   * 无动作的轮次是否**立刻**接下一轮（0.54.1 用户裁决：规划 ↔ 主AI 交替循环，**不要节拍器**）。
   * 生产由 bootstrap 传 `() => true`：一轮跑完没有显式 `standbyMs` 就马上进入下一轮，
   * 唯一的等待来源是 AI 自己声明的待机时长。
   * 缺省 false = 保留「无动作即 park」语义（手动单步 / 单测的不变量；与引入前逐字一致）。
   */
  autoChain?: () => boolean
  /**
   * 把房间轮的人类可读记录写回**承载会话**（0.54 落盘修复）。
   * 只传 `user`（用户在房间里说的话）与 `assistant`（AI 的 reply）——规划提示词与 JSON 计划
   * 不进会话历史（那是契约文本，混进正常聊天只会污染上下文）。
   * 落盘失败由实现方吞掉并留痕，不得反向阻断自主循环。
   */
  appendHostTurn?: (
    sessionId: string,
    entry: { role: 'user' | 'assistant'; content: string; at: number }
  ) => void
  now?: () => number
}

/**
 * 房间相位（采集器的「激活条件」就是它）：
 * - `stopped`：用户关停 / LLM 出问题被停 → 采集器不返回；
 * - `standby`：AI 主动声明待机（有到期时间）→ 不主动做事；**感知器仍可看**（除非 AI 关掉它）；
 * - `idle`：自主开 + 非待机 + 无在跑轮次 → **采集器睁眼**（激活）；
 * - `running`：正在处理一轮 → 采集器不返回。
 */
export type RoomPhase = 'stopped' | 'standby' | 'idle' | 'running'

export interface RoomRuntimeState {
  /** 兼容既有消费者：phase !== 'stopped' 即为「在跑」 */
  running: boolean
  phase: RoomPhase
  /**
   * **承载会话**：自主模式是在哪个会话窗口里开启的（0.53.18）。
   * 逆生树、规划轮、落点全部落在它身上——与普通对话共用同一棵树，不再另开房间树。
   * 未绑定（还没在会话里开启过）→ 不带该字段。
   */
  hostSessionId?: string
  /** 待机到期时间戳（phase==='standby' 时有值） */
  standbyUntil?: number
  /** 最近一次 tick 结果 */
  lastTick?: LoopTickResult
  /** 最近一次规划（结构化） */
  lastPlan?: PlanDecision
  /** 事件环（最近 N 条；前置规划轮条目带 `planner: 'preplan'`，见 RoomEvent） */
  events: RoomEvent[]
  /**
   * 像素形象修订号：每次 AI 成功重画 +1（P3）。渲染侧据此**只在变化时**重取规格
   * （`room:avatar-get`），避免无谓轮询。
   */
  avatarRev: number
  /** 当前生效的采集视图（AI 声明；诉求 10「采集什么由 AI 决定」）。可选：假体/旧状态可不带 */
  collectorView?: CollectorView
  /**
   * 当前生效的**感知策略**（AI 自己配置，0.53.3）：是否感知 / 屏蔽哪些信号 / 间隔 / 阈值。
   * 界面「感知」页据此显示「它选择看什么、忽略了什么」。
   */
  sensorPolicy?: RoomSensorPolicy
  /** 当前执行窗口概览（真实外部会话 id + 标题 + 运行/排队状态；ADR-47） */
  executions?: ExecutionWindowPromptInfo[]
  /** AI 直接声明的房间动作（直播镜头里「去哪 / 做什么」） */
  scene?: RoomSceneDirective
  /** AI 最近一次对用户/镜头的回应（直播字幕；也会由渲染侧落回会话历史） */
  lastReply?: string
  /** 回应时刻（幂等追加用） */
  lastReplyAt?: number
  /**
   * 感知器是否在跑（0.53.1）：`idle` / `standby` 且驱动已 park、且 AI 没关掉感知时为 true。
   * 界面据此显示「空闲 · 感知中」——让用户看见「它不是静默了，它在睁着眼等变化」。
   */
  sensing?: boolean
  /** 最近一次唤醒（谁把它叫醒的 + 原因）；界面与事件流共用 */
  lastWake?: { source: WakeSource; detail?: string; at: number }
  /** 最近一次采集到的内容（截断；界面「感知」页据此显示它看到了什么） */
  lastCollect?: { text: string; at: number }
  /**
   * 当前规划者（前置规划功能）：`preplan` = 前置规划给方向、主AI执行；`self` = 主AI自规划。
   * 界面「行动」页据此显示规划者徽标。可选：假体/旧状态可不带（渲染侧按 self 处理）。
   */
  planner?: { kind: 'self' | 'preplan' }
  /**
   * 前置规划滚动历史条数（**仅 preplan 路由时带**）：界面「已记节奏」随快照下发，
   * 不必为看一个数字另开 IPC；self 路由不带——self 模式零额外读盘。
   */
  preplanHistoryCount?: number
}

export interface RoomRuntime {
  /** 开启自主（进入 idle 并激活一次） */
  start: () => void
  /** 停止自主（回到 stopped；清待机定时器） */
  stop: () => void
  /** 是否在跑（phase !== 'stopped'） */
  isRunning: () => boolean
  /**
   * AI 主动声明待机：期间不主动做事，到期后自动回到 idle 并重新激活。
   * 时长由 AI 决定（计划输出 `standbyMs`），**没有产品上限**；感知器仍可提前叫醒它。
   */
  standby: (ms: number) => void
  /**
   * **用户侧回收路径**（0.53.3）：把 AI 的感知策略复位为默认（全部感知、不屏蔽）。
   * 为什么必须有：AI 可以把策略写成 `enabled=false` 并持久化；如果只有 AI 能改，
   * 一份「AI 拥有的配置」在运维上就是不可逆的。按钮走独立 IPC，不经过 AI。
   */
  resetSensorPolicy: () => { ok: boolean; policy?: RoomSensorPolicy; error?: string }
  /**
   * 事件唤醒（ADR-29 裁决3）：由主进程唤醒仲裁（`./wake`）调用，**不是**采集器/监控各自调。
   * 语义：`stopped`（用户关停）忽略；`running` 忽略（已在处理）；`standby`/`idle` → 清除待机并激活一次。
   * `detail` 是给人看的原因（如「CPU 12% → 78%」），进事件流。
   */
  wake: (reason: WakeSource, detail?: string) => void
  /**
   * 绑定承载会话：**在哪个会话开启自主，就继承哪个会话已有的逆生树**（0.53.18）。
   * 运行中不重新绑定（换窗口要先关停再开，见 `room:start-loop`）；房间**配置**仍挂在
   * (uid, aiId) 上——换会话不动配置，只有换 AI 才是另一个房间。
   */
  setHostSession: (sessionId: string | null) => void
  /**
   * 用户在房间视图里发了一条消息：作为**第一类输入**进入下一轮规划
   * （不依赖采集器是否开启 / 是否授权），并在 idle/standby 时激活。
   * `stopped`（用户关停）不自动拉起——尊重开关。
   */
  onUserMessage: (content: string, hostSessionId?: string) => { ok: boolean; error?: string }
  /** 手动跑一轮（UI 的「立即行动」） */
  tick: () => Promise<LoopTickResult>
  /**
   * 执行窗口终态事件通知（ADR-47）：由 ExecutionManager 在终态落盘后**直接调用**，
   * 不经 wake 仲裁器（避免跨源 60s 去抖吞掉完成事件）。运行中不打断当前轮，park 时立即激活补跑。
   */
  onExecutionEvent?: (detail?: string) => void
  getState: () => RoomRuntimeState
}
