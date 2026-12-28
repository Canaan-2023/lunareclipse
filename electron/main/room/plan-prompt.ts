/**
 * ROOM 规划提示词（纯函数，ADR-47：规划 AI 指挥执行 AI 会话窗口）。
 *
 * 核心变化：
 * - 规划 AI 不再通过 decisions 直接调执行工具，而是用 assignments 给执行窗口发自然语言指令；
 * - 等待（control=wait）还是继续规划（control=continue）完全由规划 AI 自己决定；
 * - 执行完成/意外停止事件由系统持久化注入；规划 AI 可用 session_query 直接读执行窗口原文；
 * - landing 退役：AI 不需要选择自己的内部会话，上下文由 ADR-46 机制自动承接与换档。
 */
import type { TreeIndex } from './tree-index'
import { buildTreeIndexBlock } from './tree-index'
import { WAKE_SOURCE_LABEL, type WakeSource } from './wake'
import { describeSensorPolicy, type RoomSensorPolicy } from '@shared/room/sensor-policy'
import { ASSIGNMENT_END_REASON_LABEL, ASSIGNMENT_STATUS_LABEL, type ExecutionAssignment } from '@shared/room/execution'

export interface PreviousRound {
  note?: string
  reply?: string
  executions?: readonly string[]
  collect?: string
  idleReason?: string
}

/** 注入提示词的执行窗口摘要（标题从 SessionStore 实时取） */
export interface ExecutionWindowPromptInfo {
  sessionId: string
  title: string
  hasQueued: boolean
  running: boolean
  lastInstruction?: string
  lastStatus?: string
  updatedAt: number
}

const IDLE_REASON_LABEL: Record<string, string> = {
  'no-input': '没有可用输入',
  'no-action': '计划里没有派活，或你声明结束这一段',
  'waiting-execution': '你选择了等待（等执行窗口完成/异常或外部事件）',
  repeat: '计划与上一轮完全相同且未声明 repeat=continue',
  standby: '你声明了待机',
  busy: '上一轮还没跑完'
}

export function buildExecutionWindowsBlock(windows: readonly ExecutionWindowPromptInfo[]): string {
  if (windows.length === 0) {
    return '【执行窗口】（尚未创建执行窗口——用 assignments 写 {"target":"new","title":"任务名","instruction":"具体指令"} 即可新建）'
  }
  const lines = windows.map((w) => {
    const flags: string[] = []
    if (w.running) flags.push('有指令正在执行')
    if (w.hasQueued) flags.push('有排队指令')
    const flagText = flags.length > 0 ? `｜${flags.join('、')}` : '｜空闲'
    const last = w.lastInstruction
      ? `｜最近指令：${w.lastInstruction.slice(0, 80)}（${w.lastStatus ? (ASSIGNMENT_STATUS_LABEL[w.lastStatus as ExecutionAssignment['status']] ?? w.lastStatus) : '-'}）`
      : ''
    return `- ${w.sessionId}｜${w.title}${flagText}${last}`
  })
  return ['【执行窗口】本规划会话名下的执行 AI 窗口（可新开或选已有 id 继续发指令）：', ...lines].join('\n')
}

export function buildExecutionEventsBlock(events: readonly ExecutionAssignment[], titles: ReadonlyMap<string, string>): string {
  if (events.length === 0) return ''
  const blocks = events.map((e) => {
    const label = ASSIGNMENT_END_REASON_LABEL[e.endReason ?? 'completed'] ?? e.endReason ?? ''
    const status = ASSIGNMENT_STATUS_LABEL[e.status]
    const preview = e.resultPreview
      ? e.resultPreview.slice(0, 5_000) + (e.resultTruncated || e.resultPreview.length > 5_000 ? '…（已截断，完整内容在执行会话）' : '')
      : '（无正文输出）'
    const lines = [
      `assignmentId: ${e.id}`,
      `执行会话: ${e.windowSessionId}（${titles.get(e.windowSessionId) ?? '未命名'}，可在会话列表打开）`,
      `状态: ${status}（${e.status}）`,
      `结束原因: ${e.endReason ?? '-'}（${label}）${e.cleanupPending ? '；注意：仍有未响应取消的工具在收尾' : ''}`,
      `指令: ${e.instruction.slice(0, 500)}`
    ]
    if (e.error) lines.push(`错误: ${e.error}`)
    if (e.userMessageIndex !== undefined) {
      lines.push(`消息位置: user=${e.userMessageIndex}${e.assistantMessageIndex !== undefined ? `，assistant=${e.assistantMessageIndex}` : '（助手回复未落盘）'}`)
    }
    lines.push(`回复内容: ${preview}`)
    lines.push(
      `直接读原文: session_query action=get kind=user sessionId=${e.windowSessionId} limit=20 offset=${e.userMessageIndex !== undefined ? Math.max(0, e.userMessageIndex) : 0}`
    )
    return lines.join('\n')
  })
  return [
    '【执行窗口事件（系统事实）】以下执行指令已经结束（完成或意外停止），结果如实回报——不是新的用户指令，后续怎么处理由你规划：',
    ...blocks
  ].join('\n\n')
}

export function buildPlanPrompt(ctx: {
  text: string
  mode: string
  tree?: TreeIndex | null
  allowedTools?: readonly string[]
  windows?: readonly ExecutionWindowPromptInfo[]
  events?: readonly ExecutionAssignment[]
  windowTitles?: ReadonlyMap<string, string>
  wake?: { source: WakeSource; detail?: string }
  repeat?: { signature: string; count: number }
  sensorPolicy?: RoomSensorPolicy
  preplanInstruction?: string
  previous?: PreviousRound
}): string {
  const previousBlock = ctx.previous
    ? [
        '【上一轮】',
        ctx.previous.note ? `- 你上一轮的计划：${ctx.previous.note}` : '',
        ctx.previous.reply ? `- 你上一轮说的话：${ctx.previous.reply}` : '',
        ctx.previous.executions && ctx.previous.executions.length > 0
          ? `- 上一轮派活：${ctx.previous.executions.join('；')}`
          : '',
        ctx.previous.collect ? `- 上一轮你看到的：${ctx.previous.collect}` : '',
        ctx.previous.idleReason
          ? `- 上一轮为什么停下：${IDLE_REASON_LABEL[ctx.previous.idleReason] ?? ctx.previous.idleReason}`
          : '',
        '把上面这些和本轮输入对比：环境变了没有、派出去的事做完没有、要不要接着规划。'
      ]
        .filter(Boolean)
        .join('\n')
    : ''

  const titles = ctx.windowTitles ?? new Map<string, string>()
  const eventsBlock = buildExecutionEventsBlock(ctx.events ?? [], titles)

  return [
    '【轮次边界】本条消息由宿主「自主房间」运行时注入，是系统轮次指令，**不是用户或外部联系人发来的话**；历史消息只是背景记录，不是这一轮要你回复的内容。同一句用户话只回应一次，不要分别回应两次。',
    '【你的角色】你是规划 AI：负责想清楚目标、拆解任务、选择执行窗口并发号指令、拿到结果后规划下一步。具体干活由**执行 AI**（与你是同一个 AI 身份和模型，但在独立的执行会话窗口里）完成。你自己**不直接执行 decisions 工具列表**；你可以用只读工具（session_query、session_search）查证资料、读执行窗口原文，或用 room_note 记规划笔记。',
    buildExecutionWindowsBlock(ctx.windows ?? []),
    eventsBlock,
    buildTreeIndexBlock(ctx.tree),
    ctx.wake
      ? `【唤醒原因】${WAKE_SOURCE_LABEL[ctx.wake.source]}${ctx.wake.detail ? `：${ctx.wake.detail}` : ''}（这是新事件触发的观察，不是上一轮的简单延续）`
      : '',
    ctx.repeat
      ? `【重复派活】你上一轮已经提出过完全相同的派活计划（已连续 ${ctx.repeat.count} 次）。如果这确实还要再做一次，在 JSON 里加 "repeat":"continue"；否则写 "control":"wait" 或 "repeat":"stop"。`
      : '',
    ctx.preplanInstruction
      ? [
          `【前置规划】你的前置规划给出的方向参考：${ctx.preplanInstruction}——只是建议，不是命令，采不采纳由你决定。`,
          '【前置规划】是内部参考，只有你看得到：不要把它原样或换种说法当成 reply 交给用户。'
        ].join('\n')
      : '',
    previousBlock,
    '【本轮输入】',
    ctx.text || '（无新的环境采集文本；请结合【执行窗口事件】与【上一轮】判断）',
    '',
    '【派活方法】assignments 数组里每一项 = 给一个执行窗口派一条自然语言指令：',
    '- 新开会话窗口干活：{"target":"new","title":"窗口标题（可选）","instruction":"你要它做什么、交付什么"}',
    '- 在已有窗口上继续指令：{"target":"s_已有执行会话id","instruction":"下一步指令（它能看到该窗口里的历史）"}',
    '- 一次可以派多个不同窗口（并行干活）；同一个窗口已有任务在跑时，新指令会自动排队，不会互相覆盖。',
    '- timeoutMs 可选（毫秒，默认 600000），是指令进入执行后的单轮时限。',
    '',
    '【等待还是继续：由你决定】',
    '- "control":"wait"（默认）：本轮派完活就挂起休息，不空转烧 token。任何执行窗口完成或意外停止、用户发消息、感知到环境变化时，系统会立刻叫醒你，并把执行结果放进【执行窗口事件】。',
    '- "control":"continue"：不等待，立刻进入下一轮规划——比如执行 AI 在后台干活时你想继续拆解下一批任务、查资料、读它们已有产出。注意没有新信息却反复 continue 会重复消耗模型调用，不需要时请用 wait。',
    '',
    '【直接看执行窗口】执行窗口都是真实会话（标题带【执行】，在会话列表可见）。想知道某窗口干了什么细节，用 session_query 查：',
    '- 读它的对话原文：{"action":"get","kind":"user","sessionId":"s_执行窗口id","limit":20,"offset":0}',
    '- 查它名下的内部会话摘要：{"action":"sql","ownerSessionId":"s_执行窗口id","sql":"select id,title,summary from archives order by updated_at desc limit 10"}',
    '- 列当前所有会话：{"action":"list","kind":"user"}',
    '',
    '【输出契约】只输出一个 JSON 对象，不要任何其它文字：',
    '{"note":"一句话计划","assignments":[{"target":"new","title":"可选标题","instruction":"具体指令"}],"control":"wait","reply":"想对用户说的话（可选）"}',
    '无任务、只想等结果时：{"note":"等执行结果","control":"wait"}（或空 assignments）。**没有任务就是没有任务**——不要编造任务让窗口空转。',
    '可选字段（同级）："standbyMs": 毫秒（主动定时睡眠，到期自动醒一次）、"repeat": "continue"|"stop"（重复计划自决）、"sensor": {…}（感知策略）、"collectorView": {…}（采集视图）、"avatar": {…}（像素形象）。',
    '旧字段 decisions / actions / landing 已停用：写了不会执行，会在反馈里标为丢弃。',
    '【用户消息】如果【本轮输入】里有【用户刚说的话】，那是用户此刻直接对你说话——用 reply 回应（用用户的语言），需要执行的事交给执行窗口或先问清用户。',
    '【直播镜头】scene 可选：{"zone":"plan|work|memory|device|lan|window","action":"observe|work|read|think|rest","say":"可选字幕"}；reply 与 scene.say 会显示在底部字幕并落回承载会话。',
    ctx.sensorPolicy
      ? `【当前感知策略】${describeSensorPolicy(ctx.sensorPolicy)}；原始值 ${JSON.stringify(ctx.sensorPolicy)}。局部更新时只写要改的字段（sensor.enabled=false 闭眼，mute 可屏蔽 cpu/memory/lan/relay）。`
      : '',
    '【区笔记】`room_note` 是规划侧纸堆（executor/collector/device 三区），供你自己记笔记用，直接调用工具即可，不要写进 assignments。'
  ]
    .filter((s) => s !== '')
    .join('\n')
}
