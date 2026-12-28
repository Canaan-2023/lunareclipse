/**
 * @category ROOM
 * @summary ROOM 自主循环（ADR-47）：采集（感官）→ 分诊 → 规划 → 派活给执行 AI 窗口 → 按 control 等待或继续
 *
 * 驱动口径（用户定稿）：
 * - **不直接执行工具**：规划产物是 `assignments`（自然语言指令 + 目标窗口）与 `control: wait|continue`。
 * - `dispatch` 只做入队/派发给 ExecutionManager，**绝不 await 执行窗口跑完**——执行期间规划 AI 可继续或挂起。
 * - `control='wait'`（默认）：本轮派完（或没有派活）就 park 休息；执行完成/异常事件、用户消息或感知唤醒会重新激活。
 * - `control='continue'`：驱动立即接着跑下一轮规划（用 setImmediate 让出宏任务，保证定时器/IO/IPC 不挨饿）。
 * - 仍不使用 `setInterval`：循环没有节拍器，没有计数上限，由 AI 自决与外部事件驱动。
 */
import type { RoomSceneDirective } from '@shared/room/room-scene'
import type { AssignmentSpec } from '@shared/room/execution'
import { extractTriageFeatures, suggestMode, type TriageMode } from './triage'

/** 一条派活指令的下发结果（只表示有没有被受理下发，不表示执行窗口已完成）。 */
export interface DispatchItemResult {
  ok: boolean
  target: string
  windowSessionId?: string
  assignmentId?: string
  error?: string
}

/** 规划产物：一组派活指令 + 自决的控制方式（wait / continue）。 */
export interface PlanDecision {
  assignments: AssignmentSpec[]
  /** 派活后自己决定等待还是继续规划；缺省 = wait */
  control?: 'wait' | 'continue'
  done?: boolean
  note?: string
  standbyMs?: number
  repeat?: 'continue' | 'stop'
  llmFailed?: boolean
  reply?: string
  scene?: RoomSceneDirective
}

export type LoopPhase = 'collect' | 'triage' | 'recall' | 'plan' | 'execute' | 'idle'

export type IdleReason = 'no-input' | 'no-action' | 'standby' | 'repeat' | 'busy' | 'waiting-execution'

export interface RepeatContext {
  signature: string
  count: number
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 派活计划签名（目标窗口 + 指令正文，键序无关）。 */
export function planSignature(
  assignments: ReadonlyArray<{ target?: string; instruction?: string }>
): string {
  return stableStringify(assignments.map((a) => [a.target ?? 'new', a.instruction ?? '']))
}

export interface LoopEvent {
  phase: LoopPhase
  ts: number
  detail?: string
  mode?: TriageMode
}

export interface LoopTickResult {
  phase: LoopPhase
  /** 本轮是否有实质派活被受理 */
  acted: boolean
  mode?: TriageMode
  triageReason?: string
  /** 本轮派活下发结果（非执行窗口最终结果；最终结果经执行事件块回传） */
  executions: DispatchItemResult[]
  /** AI 本轮选择的 control（驱动据此决定继续还是 park） */
  control?: 'wait' | 'continue'
  error?: string
  idleReason?: IdleReason
  llmFailed?: boolean
}

export interface AutonomousLoopDeps {
  collect: () => Promise<{ ok: boolean; text?: string; error?: string }>
  consumeUserInput?: () => string | null
  hasPendingInput?: () => boolean
  /** 是否有尚未投递给规划 AI 的执行窗口终态事件（有则即使无环境输入也进入规划） */
  hasPendingEvents?: () => boolean
  recall?: (ctx: { text: string; mode: TriageMode }) => Promise<{ text: string; sources?: string[] }>
  plan: (ctx: {
    text: string
    mode: TriageMode
    recalled?: string
    repeat?: RepeatContext
  }) => Promise<PlanDecision | null>
  /** 派发给执行管理器（只入队，不等待执行完成） */
  dispatch?: (assignments: readonly AssignmentSpec[]) => Promise<DispatchItemResult[]> | DispatchItemResult[]
  triage?: (features: ReturnType<typeof extractTriageFeatures>) => { mode: TriageMode; reason: string }
  isStopped?: () => boolean
  onPhase?: (phase: 'running' | 'idle') => void
  onResult?: (result: LoopTickResult) => void
  onEvent?: (ev: LoopEvent) => void
  onDriveEnd?: () => void
  now?: () => number
}

export interface AutonomousLoop {
  tick: () => Promise<LoopTickResult>
  start: () => () => void
}

export function createAutonomousLoop(deps: AutonomousLoopDeps): AutonomousLoop {
  const now = deps.now ?? (() => Date.now())
  const emit = (ev: Omit<LoopEvent, 'ts'>): void => {
    deps.onEvent?.({ ...ev, ts: now() })
  }

  let recentLongTerm = false
  let lastSignature = ''
  let samePlanCount = 0

  const tick = async (): Promise<LoopTickResult> => {
    emit({ phase: 'collect' })
    const userText = (deps.consumeUserInput?.() ?? '').trim()
    if (userText) emit({ phase: 'collect', detail: '收到你的消息' })
    const collected = await deps.collect()
    const hasEvents = deps.hasPendingEvents?.() === true
    const chunks: string[] = []
    if (userText) chunks.push(`【用户刚说的话】\n${userText}`)
    if (collected.ok && collected.text) chunks.push(collected.text)
    const text = chunks.join('\n\n').trim()
    if (!text && !hasEvents) {
      emit({ phase: 'idle', detail: collected.error ?? '无采集输入' })
      return {
        phase: 'idle',
        acted: false,
        executions: [],
        control: 'wait',
        idleReason: 'no-input',
        ...(collected.error ? { error: collected.error } : {})
      }
    }
    if (!collected.ok && collected.error) {
      emit({ phase: 'collect', detail: `采集未完成：${collected.error}` })
    }

    emit({ phase: 'triage' })
    const features = extractTriageFeatures(text || '执行窗口事件回传', { recentLongTerm, hasOpenPlan: false })
    const triage = deps.triage ? deps.triage(features) : suggestMode(features)
    emit({ phase: 'triage', mode: triage.mode, detail: triage.reason })

    let recalled: string | undefined
    if (triage.mode === 'long-term' && deps.recall) {
      emit({ phase: 'recall', mode: triage.mode })
      const r = await deps.recall({ text, mode: triage.mode })
      recalled = r.text
    }

    emit({ phase: 'plan', mode: triage.mode })
    const planned = await deps.plan({
      text: text || '（本轮由执行窗口回传事件触发，详情见【执行窗口事件】）',
      mode: triage.mode,
      ...(recalled ? { recalled } : {}),
      ...(samePlanCount > 0 ? { repeat: { signature: lastSignature, count: samePlanCount } } : {})
    })
    recentLongTerm = triage.mode === 'long-term'

    if (deps.isStopped?.()) {
      emit({ phase: 'idle', mode: triage.mode, detail: '房间已停止，丢弃本轮计划' })
      lastSignature = ''
      samePlanCount = 0
      return {
        phase: 'idle',
        acted: false,
        mode: triage.mode,
        triageReason: triage.reason,
        executions: [],
        control: 'wait',
        idleReason: 'no-action'
      }
    }

    if (planned?.llmFailed) {
      emit({ phase: 'idle', mode: triage.mode, detail: planned.note ?? 'LLM 未回复' })
      lastSignature = ''
      samePlanCount = 0
      return {
        phase: 'idle',
        acted: false,
        mode: triage.mode,
        triageReason: triage.reason,
        executions: [],
        llmFailed: true,
        control: 'wait',
        error: planned.note ?? 'LLM 未回复'
      }
    }

    if (!planned) {
      emit({ phase: 'idle', mode: triage.mode, detail: '规划无返回' })
      lastSignature = ''
      samePlanCount = 0
      return {
        phase: 'idle',
        acted: false,
        mode: triage.mode,
        triageReason: triage.reason,
        executions: [],
        control: 'wait',
        idleReason: 'no-action'
      }
    }

    const control = planned.control ?? 'wait'

    if (planned.repeat === 'stop') {
      emit({ phase: 'idle', mode: triage.mode, detail: planned.note ?? 'AI 声明结束这一段' })
      lastSignature = ''
      samePlanCount = 0
      return {
        phase: 'idle',
        acted: false,
        mode: triage.mode,
        triageReason: triage.reason,
        executions: [],
        control: 'wait',
        idleReason: 'no-action'
      }
    }

    const specs = planned.assignments ?? []
    // 完全相同派活计划的重复护栏：未声明 repeat='continue' 时不重复下发（防止 AI 反复派同一指令）
    if (specs.length > 0) {
      const signature = planSignature(specs)
      if (signature === lastSignature) samePlanCount += 1
      else {
        lastSignature = signature
        samePlanCount = 1
      }
      if (samePlanCount > 1 && planned.repeat !== 'continue') {
        emit({
          phase: 'idle',
          mode: triage.mode,
          detail: `与上一轮相同的派活（第 ${samePlanCount} 次）；未声明 repeat=continue，转入等待`
        })
        return {
          phase: 'idle',
          acted: false,
          mode: triage.mode,
          triageReason: triage.reason,
          executions: [],
          control: 'wait',
          idleReason: 'repeat'
        }
      }
    } else if (control !== 'continue') {
      lastSignature = ''
      samePlanCount = 0
    }

    if (specs.length === 0) {
      emit({ phase: 'idle', mode: triage.mode, detail: planned.note ?? '无派活，按 control 决定等待/继续' })
      return {
        phase: 'idle',
        acted: false,
        mode: triage.mode,
        triageReason: triage.reason,
        executions: [],
        control,
        idleReason: 'no-action'
      }
    }

    emit({ phase: 'execute', mode: triage.mode, detail: `派发 ${specs.length} 条指令给执行窗口` })
    let executions: DispatchItemResult[] = []
    if (deps.dispatch) {
      try {
        executions = await deps.dispatch(specs)
      } catch (err) {
        const message = (err as Error).message
        executions = specs.map((s) => ({ ok: false, target: s.target, error: message }))
      }
    } else {
      executions = specs.map((s) => ({ ok: false, target: s.target, error: '执行派发未接线' }))
    }
    const acted = executions.some((e) => e.ok)
    return {
      phase: acted ? 'execute' : 'idle',
      acted,
      mode: triage.mode,
      triageReason: triage.reason,
      executions,
      control,
      ...(control === 'wait' ? { idleReason: 'waiting-execution' as const } : {})
    }
  }

  const start = (): (() => void) => {
    let alive = true
    const drive = async (): Promise<void> => {
      try {
        while (alive) {
          deps.onPhase?.('running')
          const r = await tick()
          deps.onResult?.(r)
          deps.onPhase?.('idle')
          if (r.llmFailed || !alive || deps.isStopped?.()) break
          // 唯一由 AI 自决的续跑条件是 control === 'continue'；此外用户消息与未投递事件也会再补一轮
          const again = r.control === 'continue' || !!deps.hasPendingInput?.() || !!deps.hasPendingEvents?.()
          if (!again) break
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        emit({ phase: 'idle', detail: `驱动异常退出：${message}` })
        deps.onPhase?.('idle')
        deps.onResult?.({ phase: 'idle', acted: false, executions: [], control: 'wait', error: message })
      } finally {
        deps.onDriveEnd?.()
      }
    }
    void drive().catch(() => undefined)
    return () => {
      alive = false
    }
  }

  return { tick, start }
}
