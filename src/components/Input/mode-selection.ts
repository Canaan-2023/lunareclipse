/**
 * 输入区「模式选择」的纯判定（从 `InputArea` 抽出，便于单测且不给该文件加行——它在体量台账内）。
 *
 * 界面只显示编程 / 会话 / 自主三种模式。
 * `planModeActive` 参数仅为调用兼容保留：plan 是后端安全闸，不参与界面模式判定。
 *
 * 不删理由：删掉即判定退回内联三元，三种性质的优先级（room > plan > aiMode）散落在 JSX 里不可测。
 */

/** 用户可选的三种产品模式；plan 仅是后端安全闸，不再作为一种界面模式。 */
export type ModeKey = 'coding' | 'chat' | 'auto'

/**
 * pill 当前显示哪个模式。优先级：**房间视图 > 计划模式 > aiMode**。
 * 为什么 room 最优先：进了房间，pill 就是在说「你在自主里」，与配置里的 aiMode 无关；
 * 为什么 plan 次优先：计划模式是会话级只读闸，激活期间无论 aiMode 是什么都在只读阶段。
 */
export function resolveCurrentModeKey(o: {
  inRoom: boolean
  planModeActive: boolean
  aiMode?: string
}): ModeKey {
  if (o.inRoom) return 'auto'
  // task/plan 是历史配置或后端安全状态，不再作为第五种界面模式展示。
  return o.aiMode === 'chat' ? 'chat' : 'coding'
}

/**
 * 视图切换按钮的下一态：**普通 ↔ 会话树**。
 * 为什么不再循环到 `room`：入口去重——房间的入口收窄到模式菜单的「自主」，
 * 同一个地方不该有两个语义不同的入口（循环按钮表达的是「视图密度」，房间是「一个地方」）。
 * 从 `room` 点它 → 去会话树（用户显然是想离开房间看别的）。
 */
export function nextViewModeForToggle(current: 'normal' | 'tree' | 'room'): 'normal' | 'tree' {
  return current === 'tree' ? 'normal' : 'tree'
}

/**
 * 是否显示「自主运行中」标记（pill 上的状态点 + 菜单里的「运行中」文案与快捷入口）。
 *
 * 为什么必须有这个标记：循环生命周期归主进程（视图不持有），所以**切走视图不会停循环**。
 * 若不加标记，用户会看到「界面已经回到对话了」却不知道它还在后台干活——这是任务 §一.4 点名
 * 要避免的情况。在房间视图内不显示（房间自己就是状态显示器）。
 */
export function shouldShowRunningIndicator(o: { inRoom: boolean; roomRunning: boolean }): boolean {
  return !o.inRoom && o.roomRunning
}
