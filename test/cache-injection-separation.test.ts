/**
 * 目录边界回归：NNG 检索图（cache/ 仅是它的投影视角）与会话投放缓存（cache_injection/）是两棵树。
 * 为什么锁定：两者曾同在 cache/AI{aiId}/U{uid}/ 下（镜像树 + injection/），容易被误认为两套重复缓存；
 * 镜像退役后 cache/ 不再落盘，这里验证路径真源、骨架创建（不再建 cache 骨架）与 AI 清理的边界。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, existsSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildDataPaths, resolveScopePaths } from '../electron/main/models/paths'
import { ensureUserScopeSkeleton } from '../electron/main/services/user-scope-skeleton'
import { purgeAiWorkspace } from '../electron/main/services/ai-workspace-purge'

describe('NNG 检索视图与 cache_injection 投放缓存目录分离', () => {
  let root: string
  let paths: ReturnType<typeof buildDataPaths>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cache-inj-sep-'))
    paths = buildDataPaths(root)
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('作用域路径：cacheInjectionRoot 是独立顶层树，不在 cache 目录下', () => {
    const scoped = resolveScopePaths(paths, { uid: 7, aiId: 2 })
    const norm = (s: string): string => s.replace(/\\/g, '/')
    expect(norm(scoped.cacheInjectionRoot)).toBe(`${norm(paths.root)}/cache_injection/AI2/U7`)
    expect(norm(scoped.cacheInjectionRoot).startsWith(`${norm(paths.cache)}/`)).toBe(false)
    // cache 路径保持原约定（虚拟路径，仍可被投影解析）
    expect(norm(scoped.cacheIndexJson)).toBe(`${norm(paths.root)}/cache/AI2/U7/index.json`)
  })

  it('骨架：不再建 cache 索引/一级目录，投放缓存单独创建', () => {
    mkdirSync(paths.root, { recursive: true })
    writeFileSync(
      paths.aiRegistryJson,
      JSON.stringify({ version: 1, updated_at: '', ais: [{ id: 1, name: '月蚀', agent: 'frontend', kind: 'system', deactivated: false }] }),
      'utf-8'
    )

    ensureUserScopeSkeleton(paths, 3)

    const scoped = resolveScopePaths(paths, { uid: 3, aiId: 1 })
    // 镜像退役：不再生成 index.json 与 index/，避免第二套图数据被养回来
    expect(existsSync(scoped.cacheIndexJson)).toBe(false)
    expect(existsSync(scoped.cacheLevel1Dir)).toBe(false)
    expect(existsSync(scoped.cacheInjectionRoot)).toBe(true)
  })

  it('删除 AI：cache 镜像树与 cache_injection 独立树一起清理', () => {
    const scoped = resolveScopePaths(paths, { uid: 1, aiId: 2 })
    mkdirSync(join(scoped.cacheIndex, 'index'), { recursive: true })
    mkdirSync(scoped.cacheInjectionRoot, { recursive: true })

    const res = purgeAiWorkspace(paths, 2)

    expect(existsSync(join(paths.cache, 'AI2'))).toBe(false)
    expect(existsSync(join(paths.root, 'cache_injection', 'AI2'))).toBe(false)
    expect(res.removedDirs.length).toBeGreaterThanOrEqual(2)
  })
})
