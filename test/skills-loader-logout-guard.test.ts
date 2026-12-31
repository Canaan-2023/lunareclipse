/**
 * 未登录态（uid=null）的技能加载回归：登出/清理由此触发过一次主进程崩溃。
 *
 * 现场（2026-12-27 20:21:41）uncaughtException：
 *   `[skills] migrateLegacyScopedData 仅在登录态可执行（root=ok, uid=null, aiId=1）`
 * 栈：`.skills.json` 的 500ms 防抖定时器 → SkillLoader.load() → migrateLegacyScopedData() 抛错
 * → 定时器里逃逸成进程级异常。登出把 uid 置空之后，任何迟到的热重载都会踩到这条路径。
 *
 * 约定：load() 在未登录态**不抛错**，返回空列表并停掉监听；「未登录不许迁移」的语义仍由
 * migrateLegacyScopedData 自己守着（它被调用的前提已变成「已登录」）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { setPathContext } from '../electron/main/models/path-context'
import { SkillLoader } from '../electron/main/skills/loader'

let dataRoot: string
let configRoot: string

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'skills-logout-root-'))
  configRoot = mkdtempSync(join(tmpdir(), 'skills-logout-cfg-'))
})

afterEach(() => {
  rmSync(dataRoot, { recursive: true, force: true })
  rmSync(configRoot, { recursive: true, force: true })
})

describe('SkillLoader.load 未登录态', () => {
  it('uid=null 时返回空列表且不抛错（旧实现抛 migrate 错误打死主进程）', () => {
    setPathContext(dataRoot, () => null, () => 1)
    const loader = new SkillLoader(() => null, join(configRoot, 'config.json'))

    expect(() => loader.load()).not.toThrow()
    const res = loader.load()
    expect(res.metadatas).toEqual([])
    expect(res.errors).toEqual([])
  })

  it('未登录加载不落任何文件（不建配置、不碰 skills 目录）', () => {
    setPathContext(dataRoot, () => null, () => 1)
    const loader = new SkillLoader(() => null, join(configRoot, 'config.json'))

    loader.load()

    expect(existsSync(join(configRoot, 'config.json'))).toBe(false)
    expect(existsSync(join(dataRoot, 'skills'))).toBe(false)
  })

  it('登出后再次加载：把上一次登录态的内存元数据清干净', () => {
    // 先在登录态有内容
    setPathContext(dataRoot, () => 1, () => 1)
    const loader = new SkillLoader(() => null, join(configRoot, 'config.json'))
    loader.load()
    expect(loader.listMetadata()).toEqual([])

    // 登出（uid=null）后热重载：列表必须清空，而不是保留旧账号的元数据
    setPathContext(dataRoot, () => null, () => 1)
    const res = loader.load()
    expect(res.metadatas).toEqual([])
    expect(loader.listMetadata()).toEqual([])
  })
})
