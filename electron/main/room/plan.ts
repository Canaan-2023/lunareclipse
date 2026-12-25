/**
 * ROOM 规划契约解析（ADR-47：assignments + control；decisions / landing 退役）。
 *
 * 为什么独立成纯函数：「AI 文本 → 结构化派活」是自主模式的安全咽喉——
 * 形状非法一律丢弃留痕（dropped），绝不把半截指令交给执行窗口。
 * 旧 `decisions` / `actions` / `landing` 不再执行：出现即明确记入 dropped，
 * 让规划 AI 下一轮从反馈里看到旧契约已停用，而不是静默成功。
 */
import { DEFAULT_EXECUTION_TIMEOUT_MS, type AssignmentSpec } from '@shared/room/execution'
import type { RoomSceneDirective } from '@shared/room/room-scene'
import { isRoomZone, ROOM_SCENE_ACTIONS } from '@shared/room/room-scene'

export interface ParsedPlan {
  assignments: AssignmentSpec[]
  /** 派活后的自决：wait = 挂起等事件；continue = 立即继续下一轮规划（默认 wait） */
  control: 'wait' | 'continue'
  note?: string
  parseError?: string
  dropped: string[]
  reply?: string
  scene?: RoomSceneDirective
  standbyMs?: number
  repeat?: 'continue' | 'stop'
  collectorView?: unknown
  sensor?: unknown
  avatar?: unknown
}

/** 提取模型回复中的 JSON 对象（```json 围栏优先，其次第一个平衡大括号对象） */
export function extractJsonObject(text: string): string | null {
  if (!text || typeof text !== 'string') return null
  const fence = /```(?:json)?\s*([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = fence.exec(text)) !== null) {
    const inner = (m[1] ?? '').trim()
    if (inner.startsWith('{') && inner.endsWith('}')) return inner
  }
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

const MAX_ASSIGNMENTS_PER_TURN = 8

function normalizeAssignment(raw: unknown, idx: number, dropped: string[]): AssignmentSpec | null {
  if (!raw || typeof raw !== 'object') {
    dropped.push(`assignments[${idx}]：不是对象，已丢弃`)
    return null
  }
  const o = raw as Record<string, unknown>
  const rawTarget = o.target ?? o.sessionId ?? o.targetSessionId ?? 'new'
  const target = typeof rawTarget === 'string' ? rawTarget.trim() : ''
  if (!target) {
    dropped.push(`assignments[${idx}]：缺少 target（"new" 或已有执行会话 id）`)
    return null
  }
  const instruction = typeof o.instruction === 'string' ? o.instruction.trim() : ''
  if (!instruction) {
    dropped.push(`assignments[${idx}]：缺少非空 instruction`)
    return null
  }
  const spec: AssignmentSpec = { target, instruction: instruction.slice(0, 20_000) }
  if (typeof o.title === 'string' && o.title.trim()) spec.title = o.title.trim().slice(0, 40)
  if (o.timeoutMs !== undefined) {
    const t = typeof o.timeoutMs === 'number' ? o.timeoutMs : Number(o.timeoutMs)
    if (Number.isFinite(t) && t >= 1000) spec.timeoutMs = Math.floor(t)
    else dropped.push(`assignments[${idx}].timeoutMs 非有效正数（≥1000ms），已用默认`)
  }
  return spec
}

export function parsePlan(
  reply: string,
  _allowedTools?: readonly string[],
  _defaultTimeoutMs: number = DEFAULT_EXECUTION_TIMEOUT_MS
): ParsedPlan {
  const dropped: string[] = []
  const jsonText = extractJsonObject(reply)
  if (!jsonText) {
    return { assignments: [], control: 'wait', dropped, parseError: '未找到 JSON 计划块' }
  }
  let obj: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(jsonText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { assignments: [], control: 'wait', dropped, parseError: 'JSON 不是对象' }
    }
    obj = parsed as Record<string, unknown>
  } catch (err) {
    return { assignments: [], control: 'wait', dropped, parseError: `JSON 解析失败：${(err as Error).message}` }
  }

  if (obj.decisions !== undefined || obj.actions !== undefined) {
    dropped.push('decisions/actions 工具直执行已停用：请改用 assignments 给执行 AI 窗口发指令')
  }
  if (obj.landing !== undefined) {
    dropped.push('landing 落点已停用：请用 assignments.target 选择或新建执行会话窗口')
  }

  const rawList =
    obj.assignments !== undefined
      ? obj.assignments
      : obj.assign !== undefined
        ? obj.assign
        : []
  const rawArray = Array.isArray(rawList) ? rawList : rawList !== null && rawList !== undefined && rawList !== '' ? [rawList] : []
  if (!Array.isArray(rawList) && rawList !== undefined) {
    dropped.push('assignments 必须是数组或单个派活对象')
  }

  const assignments: AssignmentSpec[] = []
  rawArray.slice(0, MAX_ASSIGNMENTS_PER_TURN).forEach((item, idx) => {
    const spec = normalizeAssignment(item, idx, dropped)
    if (spec) assignments.push(spec)
  })
  if (rawArray.length > MAX_ASSIGNMENTS_PER_TURN) {
    dropped.push(`assignments 超过单轮 ${MAX_ASSIGNMENTS_PER_TURN} 条上限，多余已丢弃`)
  }

  let control: 'wait' | 'continue' = 'wait'
  if (obj.control !== undefined) {
    if (obj.control === 'wait' || obj.control === 'continue') control = obj.control
    else dropped.push(`control「${String(obj.control)}」非法（只接受 wait 或 continue），已按 wait 处理`)
  }

  const plan: ParsedPlan = { assignments, control, dropped }
  if (typeof obj.note === 'string' && obj.note.trim()) plan.note = obj.note.trim().slice(0, 500)
  if (typeof obj.reply === 'string' && obj.reply.trim()) plan.reply = obj.reply.trim().slice(0, 500)
  if (obj.scene && typeof obj.scene === 'object') {
    const s = obj.scene as Record<string, unknown>
    if (typeof s.zone === 'string' && isRoomZone(s.zone)) {
      const action = typeof s.action === 'string' && (ROOM_SCENE_ACTIONS as readonly string[]).includes(s.action)
        ? (s.action as RoomSceneDirective['action'])
        : 'walk'
      plan.scene = {
        zone: s.zone,
        action,
        ...(typeof s.say === 'string' && s.say.trim() ? { say: s.say.trim().slice(0, 80) } : {})
      }
    }
  }
  if (typeof obj.standbyMs === 'number' && Number.isFinite(obj.standbyMs) && obj.standbyMs > 0) {
    plan.standbyMs = Math.floor(obj.standbyMs)
  }
  if (obj.repeat === 'continue' || obj.repeat === 'stop') plan.repeat = obj.repeat
  if (obj.collectorView !== undefined) plan.collectorView = obj.collectorView
  if (obj.sensor !== undefined) plan.sensor = obj.sensor
  if (obj.avatar !== undefined) plan.avatar = obj.avatar
  return plan
}
