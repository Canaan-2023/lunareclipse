/**
 * 内部会话的 AI 隔离（ADR-25 L5）契约测试。
 *
 * 为什么存在：迁移前内部会话根恒为 `sessions/U{uid}/AI1/`（所有 AI 共用），
 * 两个 AI 用同一 ownerSessionId 时会共享内部会话，与「个算个的」直接冲突。
 * 现改为按 owner 会话**所属 AI** 解析（`sessions/U{uid}/AI{aiId}/{owner}/ai`）。
 *
 * 本文件钉住两条契约（ADR-25 §6 具名回归验证点）：
 * - **隔离**：不同 AI 用同一 ownerSessionId 互不可见；
 * - **兼容读**：老数据在 AI1 下，主目录尚未建立时仍可读，且读与写同址（老会话不消失）。
 *
 * 口径：`getRoot` = 该 AI 的会话根（`…/AI{aiId}`）；`getLegacyRoot` = AI1 的会话根（无兜底传 undefined）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { InternalSessionStore, purgeLegacyAutonomousTrees } from '../electron/main/services/internal-session-store'

const OWNER = 's_shared_owner'
let root = ''

const aiRoot = (aiId: number): string => join(root, 'sessions', 'U1', `AI${aiId}`)
const aiDir = (aiId: number, owner: string = OWNER): string => join(aiRoot(aiId), owner, 'ai')

/** 造一个内部会话 JSON 直接落盘（模拟迁移前写在 AI1 下的老数据）。 */
function seedSession(dir: string, id: string, title: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      ownerSessionId: OWNER,
      title,
      summary: '',
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      totalChars: 0,
      cacheLocations: [],
      filePath: `${id}.json`
    })
  )
}

function makeStore(aiId: number, legacyAiId?: number): InternalSessionStore {
  return new InternalSessionStore(
    () => aiRoot(aiId),
    legacyAiId === undefined ? undefined : () => aiRoot(legacyAiId)
  )
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'le-ai-scope-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('内部会话 AI 隔离（L5）', () => {
  it('不同 AI 用同一 ownerSessionId 互不可见（各落各自 AI 目录）', () => {
    const s1 = makeStore(1)
    const s2 = makeStore(2)
    const a = s1.create(OWNER, { title: 'AI1 的会话' })
    const b = s2.create(OWNER, { title: 'AI2 的会话' })

    // 物理落位：各 AI 根目录下按日期平铺（ADR-43 起不再按父子嵌套）
    expect(a.filePath).toMatch(/^\d{4}\/\d{2}\/\d{2}\/is_.+\.json$/)
    expect(existsSync(s1.absFilePath(OWNER, a.filePath))).toBe(true)
    expect(existsSync(s2.absFilePath(OWNER, b.filePath))).toBe(true)
    expect(s1.absFilePath(OWNER, a.filePath).includes('/AI1/')).toBe(true)
    expect(s2.absFilePath(OWNER, b.filePath).includes('/AI2/')).toBe(true)

    expect(s1.list(OWNER).map((s) => s.id)).toEqual([a.id])
    expect(s2.list(OWNER).map((s) => s.id)).toEqual([b.id])
    expect(s1.get(OWNER, b.id)).toBeNull()
    expect(s2.get(OWNER, a.id)).toBeNull()
  })

  it('新 owner（无老目录）直接落主目录', () => {
    const s = makeStore(2, 1)
    const n = s.create(OWNER, { title: '新会话' })
    expect(existsSync(s.absFilePath(OWNER, n.filePath))).toBe(true)
    expect(existsSync(aiDir(1))).toBe(false)
  })

  it('主目录未建立而老目录存在 → 老数据仍可读，且读写同址（老会话不消失）', () => {
    seedSession(aiDir(1), 'is_legacy_1', '老会话')
    const s = makeStore(2, 1)

    expect(s.list(OWNER).map((x) => x.id)).toEqual(['is_legacy_1'])
    expect(s.get(OWNER, 'is_legacy_1')?.title).toBe('老会话')
    // 绝对路径也指向老目录（AI 回翻原话文件时路径必须真实）
    expect(s.absFilePath(OWNER, 'is_legacy_1.json')).toBe(
      join(aiDir(1), 'is_legacy_1.json').replace(/\\/g, '/')
    )

    const n = s.create(OWNER, { title: '新会话' })
    expect(existsSync(s.absFilePath(OWNER, n.filePath))).toBe(true)
    expect(s.absFilePath(OWNER, n.filePath).includes('/AI1/')).toBe(true)
    expect(s.list(OWNER).map((x) => x.id).sort()).toEqual(['is_legacy_1', n.id].sort())
  })

  it('主目录已建立 → 以主目录为准，不回看老目录（避免跨 AI 串读）', () => {
    seedSession(aiDir(1), 'is_old', 'AI1 老会话')
    seedSession(aiDir(2), 'is_new', 'AI2 会话')
    const s = makeStore(2, 1)
    expect(s.list(OWNER).map((x) => x.id)).toEqual(['is_new'])
  })

  it('无老目录兜底（undefined）时行为与旧版一致（仅主目录）', () => {
    const s = makeStore(1)
    const n = s.create(OWNER, { title: '会话' })
    expect(existsSync(s.absFilePath(OWNER, n.filePath))).toBe(true)
    expect(s.get(OWNER, n.id)?.title).toBe('会话')
  })
})

/**
 * 0.53.18：自主模式不再自持房间树，改为继承承载会话的树；旧树**一次性清空**（用户裁决）。
 * 边界必须钉住：只删 `ai/` 纸堆，**不删** owner 目录里的会话记录（那是历史，不是树）。
 */
describe('旧自主房间树一次性清空（0.53.18）', () => {
  it('清掉所有 U*/AI* 下的 room-autonomous*/ai，保留会话记录与普通会话树', () => {
    seedSession(join(aiRoot(1), 'room-autonomous-U1-AI1', 'ai'), 'is_r1', '旧自主')
    seedSession(join(aiRoot(2), 'room-autonomous-U1-AI2', 'ai'), 'is_r2', '旧自主 AI2')
    seedSession(aiDir(1), 'is_normal', '普通')
    // 旧自主 owner 的会话记录（与 ai/ 同级）——不属于「树」，必须留下
    const record = join(aiRoot(1), 'room-autonomous-U1-AI1', 'meta.json')
    writeFileSync(record, '{}')

    const removed = purgeLegacyAutonomousTrees(join(aiRoot(1)))

    expect(removed.sort()).toEqual(
      [
        join(aiRoot(1), 'room-autonomous-U1-AI1', 'ai'),
        join(aiRoot(2), 'room-autonomous-U1-AI2', 'ai')
      ].sort()
    )
    expect(existsSync(join(aiRoot(1), 'room-autonomous-U1-AI1', 'ai'))).toBe(false)
    expect(existsSync(join(aiRoot(2), 'room-autonomous-U1-AI2', 'ai'))).toBe(false)
    expect(existsSync(record)).toBe(true)
    expect(existsSync(join(aiDir(1), 'is_normal.json'))).toBe(true)
  })

  it('没有旧树 → 不动任何东西（幂等）', () => {
    seedSession(aiDir(1), 'is_normal', '普通')
    expect(purgeLegacyAutonomousTrees(join(aiRoot(1)))).toEqual([])
    expect(existsSync(join(aiDir(1), 'is_normal.json'))).toBe(true)
  })
})

describe('自主域不再特殊（0.53.17 撤销保护）', () => {
  const AUTONOMOUS_OWNER = 'room-autonomous-U1-AI1'

  it('自主 owner 与普通会话一样直接级联删除', () => {
    const s = makeStore(1)
    const n = s.create(AUTONOMOUS_OWNER, { title: '自主会话' })
    expect(s.deleteByOwner(AUTONOMOUS_OWNER)).toBe(true)
    expect(s.get(AUTONOMOUS_OWNER, n.id)).toBeNull()
  })

  it('普通 owner 行为不变', () => {
    const s = makeStore(1)
    const n = s.create(OWNER, { title: '普通会话' })
    expect(s.deleteByOwner(OWNER)).toBe(true)
    expect(s.get(OWNER, n.id)).toBeNull()
  })
})
