/**
 * @category 核心
 * @summary RuntimeHub（ADR-50）：按工具区目录共享一份 RuntimeStore / RunManager / RuntimeScheduler
 *
 * 为什么存在：ROOM 投影、ConversationTurnEngine、AsyncDelegationManager、MissionStore、Task Center IPC
 * 与 HTTP 接口必须看到**同一个 runtime.db 与同一组事件回调**，不能各开一份互不相干的连接与内存状态。
 * 本模块做轻量按路径缓存，退出时统一幂等关闭（close 重复调用安全）。
 * 不删理由：所有需要读写运行时事实库的模块经它取实例，保证一个工具区目录只有一个真相句柄。
 */
import { join, resolve } from 'path'
import { RuntimeStore } from './runtime-store'
import { RunManager } from './run-manager'
import { RuntimeScheduler } from './scheduler'

export interface RuntimeHub {
  filePath: string
  store: RuntimeStore
  runManager: RunManager
  scheduler: RuntimeScheduler
  refs: number
}

const hubs = new Map<string, RuntimeHub>()

export function getRuntimeHub(toolZoneDir: string): RuntimeHub {
  const filePath = resolve(join(toolZoneDir, 'runtime.db'))
  const existing = hubs.get(filePath)
  if (existing) return existing
  const store = new RuntimeStore(filePath)
  const runManager = new RunManager(store)
  const scheduler = new RuntimeScheduler()
  runManager.scheduler = scheduler
  const hub: RuntimeHub = { filePath, store, runManager, scheduler, refs: 0 }
  hubs.set(filePath, hub)
  return hub
}

/** 按当前数据根推导 `room/` 工具区目录并取共享 RuntimeHub（找不到数据路径时返回 null，测试与未登录态安全）。 */
export function findRuntimeHubByRoot(dataRoot: string | null | undefined): RuntimeHub | null {
  if (!dataRoot) return null
  return getRuntimeHub(join(dataRoot, 'room'))
}

export function listRuntimeHubs(): RuntimeHub[] {
  return [...hubs.values()]
}

export function closeAllRuntimeHubs(): void {
  for (const hub of hubs.values()) {
    hub.store.close()
  }
  hubs.clear()
}

/** 按路径查找已打开的 hub（不新建）——供 IPC/HTTP 只读查询在房间未启动时不误建库文件。 */
export function peekRuntimeHubByRoot(dataRoot: string | null | undefined): RuntimeHub | null {
  if (!dataRoot) return null
  return hubs.get(resolve(join(dataRoot, 'room', 'runtime.db'))) ?? null
}
