/**
 * 内部会话删除工具（session_delete）契约测试。
 * 为什么存在：删除不可恢复，是本工具集里唯一的高危会话动作（riskLevel=high）。
 * 本文件钉住三层护栏：
 * - 归属与二次确认：必须按用户会话归属、confirmTitle 逐字匹配；
 * - 叶子约束：有原样继承子（悬空 parentId）或被他者时间线引用（断 timeSourceId 回溯）时拒绝；
 * - 承接指针：删的正是承接会话 → 指针一并清除（否则下一轮装载已删会话）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import { SessionDeleteTool } from '../electron/main/tools/session-delete'
import type { ToolContext } from '../electron/main/tools/base-tool'

interface DeleteRes {
  ok: boolean
  error?: string
  data: { action?: string; internalId?: string; title?: string; releasedActive?: boolean; message?: string }
}
const exec = (t: SessionDeleteTool, params: Record<string, unknown>, ctx: ToolContext): Promise<DeleteRes> =>
  t.execute(params, ctx) as unknown as Promise<DeleteRes>
const OWNER = 'sess_delete_owner'
const TEST_DIR = join(tmpdir(), `session-delete-test-${process.pid}-${Date.now()}`)

const makeStore = (): InternalSessionStore => new InternalSessionStore(() => join(TEST_DIR, 'sessions'))
const makeCtx = (store: InternalSessionStore, sessionId: string = OWNER): ToolContext =>
  ({ sessionId, getInternalSessionStore: () => store }) as unknown as ToolContext

beforeEach(() => {
  mkdirSync(TEST_DIR, { recursive: true })
})

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe('SessionDeleteTool（高危：删内部会话）', () => {
  it('未注入 store / ctx.sessionId 为空 → 明确错误', async () => {
    const t = new SessionDeleteTool()
    const noStore = await exec(t, { internalId: 'x', confirmTitle: 'x' }, { sessionId: OWNER } as unknown as ToolContext)
    expect(noStore.ok).toBe(false)
    expect(noStore.error).toContain('内部会话存储不可用')
    const noOwner = await exec(t, { internalId: 'x', confirmTitle: 'x' }, {
      getInternalSessionStore: () => makeStore()
    } as unknown as ToolContext)
    expect(noOwner.ok).toBe(false)
    expect(noOwner.error).toContain('ctx.sessionId 为空')
  })

  it('缺 internalId → 拒绝；不传 confirmTitle 也能删（2026-12-18 危险判断交还 AI，不再强制二次确认）', async () => {
    const store = makeStore()
    const s = store.create(OWNER, { title: '可删的线' })
    const t = new SessionDeleteTool()
    const noId = await exec(t, { confirmTitle: 'x' }, makeCtx(store))
    expect(noId.ok).toBe(false)
    expect(noId.error).toContain('internalId')

    const noConfirm = await exec(t, { internalId: s.id }, makeCtx(store))
    expect(noConfirm.ok).toBe(true)
    expect(store.get(OWNER, s.id)).toBeNull()
  })

  it('confirmTitle 与标题不一致 → 拒绝且会话仍在（防 id 记错删错线）', async () => {
    const store = makeStore()
    const s = store.create(OWNER, { title: '要删的线' })
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: s.id, confirmTitle: '别的线' }, makeCtx(store))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('不一致')
    expect(store.get(OWNER, s.id)).not.toBeNull()
  })

  it('叶子会话 + 标题匹配 → 删除成功（跨实例已不存在）', async () => {
    const store = makeStore()
    const s = store.create(OWNER, { title: '废弃试错' })
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: s.id, confirmTitle: '废弃试错' }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(res.data.action).toBe('delete')
    expect(res.data.releasedActive).toBe(false)
    expect(store.get(OWNER, s.id)).toBeNull()
    expect(makeStore().list(OWNER)).toHaveLength(0)
  })

  it('有原样继承子 → 拒绝并列出挡路子会话（不留下悬空 parentId）', async () => {
    const store = makeStore()
    const parent = store.create(OWNER, { title: '父线' })
    const child = store.create(OWNER, { title: '子线', parentId: parent.id, gen: 2 })
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: parent.id, confirmTitle: '父线' }, makeCtx(store))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('继承子')
    expect(res.error).toContain('子线')
    expect(store.get(OWNER, parent.id)).not.toBeNull()
    expect(store.get(OWNER, child.id)).not.toBeNull()
  })

  it('被时间副本引为上游源 → 拒绝（不切断时间线回溯）', async () => {
    const store = makeStore()
    const source = store.create(OWNER, { title: '时间线源头' })
    const fork = store.create(OWNER, { title: '时间副本', isTimeFork: true, timeSourceId: source.id })
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: source.id, confirmTitle: '时间线源头' }, makeCtx(store))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('上游源')
    expect(store.get(OWNER, source.id)).not.toBeNull()
    expect(store.get(OWNER, fork.id)).not.toBeNull()
  })

  it('删的正是承接会话 → 一并清除承接指针（下一轮不装载已删会话）', async () => {
    const store = makeStore()
    const s = store.create(OWNER, { title: '当前承接' })
    store.setActive(OWNER, s.id)
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: s.id, confirmTitle: '当前承接' }, makeCtx(store))
    expect(res.ok).toBe(true)
    expect(res.data.releasedActive).toBe(true)
    expect(store.getActive(OWNER)).toBeNull()
  })

  it('不存在的会话 → 拒绝并提示先 tree/list', async () => {
    const t = new SessionDeleteTool()
    const res = await exec(t, { internalId: 'is_gone', confirmTitle: 'x' }, makeCtx(makeStore()))
    expect(res.ok).toBe(false)
    expect(res.error).toContain('不存在')
  })
})
