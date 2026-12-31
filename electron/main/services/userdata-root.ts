/**
 * 运行时 userData 根目录（备份区、活动记录共用）。
 * 为什么单独成模块：备份（data/userdata/backups）与动作记录（data/userdata/activity）
 * 都落在 Electron userData 下；单测（纯 Node 无 electron app）需要可注入临时根目录，
 * 生产启动时由入口显式注入 app.getPath('userData')（default 实例即 app/data/userdata）。
 */
import { app } from 'electron'
import { join } from 'path'
import { getAppAnchor } from '../utils/app-root'

let overrideRoot: string | null = null

/** 注入 userData 根（启动入口 / 测试用） */
export function setUserDataRoot(dir: string): void {
  overrideRoot = dir
}

/** 清除注入覆盖（测试隔离用） */
export function clearUserDataRootOverride(): void {
  overrideRoot = null
}

/** 当前生效的 userData 根目录 */
export function getUserDataRoot(): string {
  if (overrideRoot) return overrideRoot
  // 测试隔离 / 自定义运行目录：优先读环境变量（单测由 setup-userdata.ts 指到临时目录，避免污染真实 data/userdata）
  const envRoot = process.env.LUNARECLIPSE_USER_DATA?.trim()
  if (envRoot) return envRoot
  try {
    const p = app?.getPath?.('userData')
    if (p) return p
  } catch {
    /* 纯 Node 环境（单测）无 electron app：回落锚点约定位置 */
  }
  return join(getAppAnchor(), 'data', 'userdata')
}
