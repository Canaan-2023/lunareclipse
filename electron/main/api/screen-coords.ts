/**
 * @category API
 * @summary 截图坐标 → 屏幕物理坐标换算：记录最近一张截图的缩放比例，把鼠标工具参数换算回屏幕坐标
 *
 * 为什么存在：发给模型的截图会被缩小到确定尺寸（见 llm/wire-images.ts 的 MAX_IMAGE_EDGE），
 * AI 在图上看到的坐标是「缩放后截图上的像素」，而鼠标工具注入给系统的是屏幕原始（逻辑）坐标。
 * 模型报出的截图坐标必须按当前最近一张截图的比例换算回屏幕坐标，否则点击位置整体偏移。
 *
 * 口径：
 * - screen_capture 截图并作为图片发送给模型时，记录 { imageWidth, imageHeight, screenWidth, screenHeight }；
 *   其中 imageWidth/Height 是模型看到的（缩放后）图像尺寸，screenWidth/Height 是截图原始（=屏幕逻辑）尺寸。
 * - 鼠标类工具收到的 x/y 等参数按该比例换算；没有截图映射（如从未截屏）时原样透传。
 *
 * 不删理由：模型只能按「看到的图」报坐标，而系统输入需要屏幕坐标；删掉换算会让所有
 * 点击/拖拽在缩放过的大图上整体偏移（缩放比例由 MAX_IMAGE_EDGE 决定，非 1:1）。
 */

export interface ScreenCoordinateMap {
  /** 模型看到（发送给模型）的图像尺寸 */
  imageWidth: number
  imageHeight: number
  /** 屏幕原始（逻辑）尺寸，等于截图原图尺寸 */
  screenWidth: number
  screenHeight: number
}

let currentMap: ScreenCoordinateMap | null = null

/** 记录最近一次发送给模型的截图坐标映射（供后续鼠标工具换算） */
export function setScreenCoordinateMap(map: ScreenCoordinateMap): void {
  if (
    !Number.isFinite(map.imageWidth) ||
    !Number.isFinite(map.imageHeight) ||
    !Number.isFinite(map.screenWidth) ||
    !Number.isFinite(map.screenHeight) ||
    map.imageWidth <= 0 ||
    map.imageHeight <= 0 ||
    map.screenWidth <= 0 ||
    map.screenHeight <= 0
  ) {
    return
  }
  currentMap = { ...map }
}

export function getScreenCoordinateMap(): ScreenCoordinateMap | null {
  return currentMap ? { ...currentMap } : null
}

export function resetScreenCoordinateMap(): void {
  currentMap = null
}

/** 单个坐标点：截图坐标 → 屏幕坐标（取整；无映射或非法值原样返回） */
export function screenshotToScreenPoint(
  x: number,
  y: number,
  map: ScreenCoordinateMap | null = currentMap
): { x: number; y: number } {
  if (!map || !Number.isFinite(x) || !Number.isFinite(y)) return { x, y }
  const sx = (x * map.screenWidth) / map.imageWidth
  const sy = (y * map.screenHeight) / map.imageHeight
  return { x: Math.round(sx), y: Math.round(sy) }
}

/** 鼠标类工具名（坐标参数按截图坐标解释） */
export const MOUSE_COORDINATE_TOOLS = new Set([
  'mouse_move',
  'mouse_click',
  'mouse_double_click',
  'mouse_drag',
  'mouse_scroll',
  'computer'
])

function toNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * 鼠标工具参数换算：把截图坐标（x/y、fromX/fromY/toX/toY）换算成屏幕物理坐标。
 * 返回新对象（不修改调用方原始参数）；非鼠标工具、无映射或无坐标键时原样返回浅拷贝/原对象。
 */
export function convertMouseToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  map: ScreenCoordinateMap | null = currentMap
): Record<string, unknown> {
  if (!map || !MOUSE_COORDINATE_TOOLS.has(toolName)) return args
  let changed = false
  const out: Record<string, unknown> = { ...args }
  // x / y 成对换算
  if ('x' in args || 'y' in args) {
    const x = toNum(args.x)
    const y = toNum(args.y)
    if (x !== null && y !== null) {
      const p = screenshotToScreenPoint(x, y, map)
      out.x = p.x
      out.y = p.y
      changed = true
    }
  }
  // 拖拽起终点成对换算
  const fromX = toNum(args.fromX)
  const fromY = toNum(args.fromY)
  const toX = toNum(args.toX)
  const toY = toNum(args.toY)
  if (fromX !== null && fromY !== null && toX !== null && toY !== null) {
    const a = screenshotToScreenPoint(fromX, fromY, map)
    const b = screenshotToScreenPoint(toX, toY, map)
    out.fromX = a.x
    out.fromY = a.y
    out.toX = b.x
    out.toY = b.y
    changed = true
  }
  // 单坐标字段缺失成对时不做换算（避免半组参数错位）
  return changed ? out : args
}
