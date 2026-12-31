/**
 * @category 服务
 * @summary 内部会话路径与作用域工具（从 internal-session-store 拆出，保持原导出路径兼容）
 */
import { existsSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import { DEFAULT_AI_ID } from '@shared/types'

export const DEFAULT_INTERNAL_SESSION_TITLE = '新内部会话'

/** 与日记/raw_memory 一致的 YYYY/MM/DD 归档；目录不表达父子会话关系。 */
export function internalSessionDateFolder(timestamp: number): string {
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}/${month}/${day}`
}

/**
 * 承接指针来源：
 * - explicit：显式选择（AI 调 session_select 选定 / 用户手动新建）——跨轮冻结，后续轮直接装载；
 * - auto：自动路由本轮的承接结果（continue 命中 / create 新建）——仅记录「当前写入目标」，
 *   下一轮仍必须重新自动路由（AI 每轮自主选择，不能被上一轮的路由结果冻结）。
 */
export type ActiveSource = 'explicit' | 'auto'

/** 会话存储的最小结构（只取本模块需要的两项，避免 services 层依赖 api 层的具体类） */
export interface SessionScopeSource {
  getDir: () => string
  get: (id: string) => { aiId?: number } | null
}

/**
 * 构造内部会话的 AI 作用域目录解析器（ADR-25 L5）。
 * 组合根与 `createInternalSessionLayer` 的非共享回退都复用本函数，避免两处各写一份。
 */
export function createAiScopedSessionRoots(src: SessionScopeSource): {
  getRoot: (ownerSessionId: string) => string
  getLegacyRoot: (ownerSessionId: string) => string | null
} {
  const sessionsRoot = (): string => {
    const dir = src.getDir().replace(/[\\/]+$/, '')
    return /[\\/]AI\d+$/.test(dir) ? dirname(dir) : dir
  }
  const aiIdOf = (ownerSessionId: string): number => {
    const aiId = src.get(ownerSessionId)?.aiId
    return typeof aiId === 'number' && Number.isInteger(aiId) && aiId >= 1 ? aiId : DEFAULT_AI_ID
  }
  return {
    getRoot: (ownerSessionId) => {
      const aiId = aiIdOf(ownerSessionId)
      return aiId === DEFAULT_AI_ID ? src.getDir() : join(sessionsRoot(), `AI${aiId}`)
    },
    getLegacyRoot: (ownerSessionId) =>
      aiIdOf(ownerSessionId) === DEFAULT_AI_ID ? null : join(sessionsRoot(), `AI${DEFAULT_AI_ID}`)
  }
}

/**
 * 一次性清空旧自主房间树（0.53.18）：只删 room-autonomous* owner 下的 ai/ 内部会话树，
 * owner 目录里的会话记录保留；扫描所有用户与 AI 目录。
 */
export function purgeLegacyAutonomousTrees(sessionDir: string): string[] {
  const removed: string[] = []
  const dir = sessionDir.replace(/[\\/]+$/, '')
  const marker = /[\\/]sessions(?=$|[\\/])/i.exec(dir)
  const base = marker ? dir.slice(0, marker.index + marker[0].length) : dir
  if (!existsSync(base)) return removed
  const listDirs = (p: string): string[] => {
    try {
      return readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch {
      return []
    }
  }
  for (const user of listDirs(base)) {
    if (!/^U\d+$/.test(user)) continue
    const userDir = join(base, user)
    for (const ai of listDirs(userDir)) {
      if (!/^AI\d+$/.test(ai)) continue
      const aiDir = join(userDir, ai)
      for (const owner of listDirs(aiDir)) {
        if (!owner.startsWith('room-autonomous')) continue
        const tree = join(aiDir, owner, 'ai')
        if (!existsSync(tree)) continue
        rmSync(tree, { recursive: true, force: true })
        removed.push(tree)
      }
    }
  }
  return removed
}