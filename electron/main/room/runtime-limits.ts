/**
 * @category ROOM
 * @summary ROOM 运行时的事件环/时间戳上限与工具白名单注入（从 runtime 拆出）
 */
export const EVENT_RING_MAX = 50

/** ECMAScript Date 可表示的最大时间戳（8.64e15，约公元 275760 年） */
export const MAX_DATE_MS = 8.64e15

let allowedToolsProvider: (() => readonly string[]) | null = null

export function setRoomAllowedTools(provider: (() => readonly string[]) | null): void {
  allowedToolsProvider = provider
}

export function getRoomAllowedTools(): readonly string[] {
  return allowedToolsProvider?.() ?? []
}