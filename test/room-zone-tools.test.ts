import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ROOM_ZONES, buildRoomNoteExecutor, createRoomZoneTrees, getRoomExtraToolExecutors,
  isRoomZone, setRoomZoneToolProvider, type RoomZoneTrees
} from '../electron/main/room/zone-tools'
import { querySessionIndex } from '../electron/main/services/session-index'

const OWNER = 'room-autonomous-U1-AI1'
let root = ''
let trees: RoomZoneTrees

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'le-zone-flat-'))
  trees = createRoomZoneTrees({ zonesRoot: root, ownerSessionId: OWNER })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('ROOM 平铺纸堆', () => {
  it('create 开空白平铺纸并设落点；旧 parentId/newTopic 不复制、不嵌套', () => {
    const parent = trees.create('executor', { title: '旧纸', content: '旧内容' })
    const paper = trees.create('executor', { title: '新纸', summary: '摘要', parentId: parent.id, newTopic: false })
    expect(trees.active('executor')).toBe(paper.id)
    expect(trees.read('executor', paper.id)?.body).toBe('')
    expect(paper.filePath).toContain(join(root, 'executor', OWNER, 'ai').replace(/\\/g, '/'))
    expect(paper.filePath.endsWith(`/${paper.id}.json`)).toBe(true)
    expect(paper.filePath).toMatch(/\/\d{4}\/\d{2}\/\d{2}\/is_[^/]+\.json$/)
    expect(paper.filePath).not.toContain(`/${parent.id}/`)
    expect('parentId' in paper).toBe(false)
    expect('writableTail' in paper).toBe(false)
  })

  it('read 默认有分页上限，正文不截断；nextOffset 续读', async () => {
    const paper = trees.create('executor', { title: '长纸' })
    for (let i = 0; i < 5; i++) await trees.append('executor', `第${i}行`, paper.id)
    const head = trees.read('executor', paper.id, 0, 2)!
    expect(head.total).toBe(5)
    expect(head.body.split('\n')).toHaveLength(2)
    expect(head.nextOffset).toBe(2)
    const tail = trees.read('executor', paper.id, head.nextOffset ?? 0, 2)!
    expect(tail.body).toContain('第2行')
    expect(tail.nextOffset).toBe(4)
  })

  it('append 默认最后有效落点；无 active 时回退最近纸，只有空区报错', async () => {
    expect((await trees.append('collector', '孤立')).ok).toBe(false)
    const older = trees.create('collector', { title: '较早' })
    const latest = trees.create('collector', { title: '最近' })
    await new Promise((r) => setTimeout(r, 5))
    await trees.append('collector', '刷新时间', latest.id)
    await trees.discard('collector', latest.id)
    const result = await trees.append('collector', '回退原文')
    expect(result).toEqual({ ok: true, internalId: older.id })
    expect(trees.active('collector')).toBe(older.id)
  })

  it('旧树字段不再锁定；select/append 可显式写历史纸，read 始终只读', async () => {
    const parent = trees.create('executor', { title: '旧节点', content: '原文' })
    trees.create('executor', { title: '另一纸', parentId: parent.id })
    expect(trees.select('executor', parent.id).ok).toBe(true)
    expect((await trees.append('executor', '继续', parent.id)).ok).toBe(true)
    expect(trees.read('executor', parent.id)?.body).toContain('继续')
  })

  it('每次 mutation 同步该区索引库 index.db，含完整摘要、路径与规模', async () => {
    const summary = `完整摘要\n${'保留'.repeat(3000)}`
    const paper = trees.create('device', { title: '设备纸', summary, content: '正文' })
    const dbFile = trees.index('device').indexFile
    expect(existsSync(dbFile)).toBe(true)
    const read = (sql: string): Array<Record<string, unknown>> => {
      const r = querySessionIndex(dbFile, sql)
      if (!r.ok) throw new Error(r.error)
      return r.rows as Array<Record<string, unknown>>
    }
    const [row] = read('select * from archives')
    expect(row.summary).toBe(summary)
    expect(row.abs_path).toBe(paper.filePath)
    expect(row.message_count).toBe(1)
    expect(row.created_at).toBe(paper.createdAt)
    await trees.append('device', '新增', paper.id)
    expect(read('select message_count from archives')[0].message_count).toBe(2)
  })

  it('区与房间隔离，物理落点不在 sessions/', () => {
    const other = createRoomZoneTrees({ zonesRoot: root, ownerSessionId: 'room-autonomous-U1-AI2' })
    trees.create('executor', { title: 'E' })
    trees.create('collector', { title: 'C' })
    expect(trees.index('executor').papers.map((p) => p.title)).toEqual(['E'])
    expect(trees.index('collector').papers.map((p) => p.title)).toEqual(['C'])
    expect(other.index('executor').papers).toEqual([])
    expect(readdirSync(root).every((d) => isRoomZone(d))).toBe(true)
    expect(root.includes('sessions')).toBe(false)
  })

  it('discard 明确丢纸并清落点', async () => {
    const paper = trees.create('device', { title: '设备' })
    expect((await trees.discard('device', paper.id)).ok).toBe(true)
    expect(trees.index('device').papers).toEqual([])
    expect(trees.active('device')).toBeNull()
  })
})

describe('room_note 工具契约', () => {
  it('list/create/append/read/select/discard 走通，list 返回索引库路径', async () => {
    const executor = buildRoomNoteExecutor(trees)
    const empty = JSON.parse(await executor.execute({ action: 'list', zone: 'collector' })) as { ok: boolean; count: number; indexFile: string }
    expect(empty.ok).toBe(true)
    expect(empty.count).toBe(0)
    expect(empty.indexFile.endsWith('/index.db')).toBe(true)
    const created = JSON.parse(await executor.execute({ action: 'create', zone: 'collector', title: '盯内存', summary: '观察' })) as { ok: boolean; paper: { id: string } }
    const appended = JSON.parse(await executor.execute({ action: 'append', zone: 'collector', content: '内存 82%' })) as { ok: boolean; internalId: string }
    expect(appended.internalId).toBe(created.paper.id)
    const read = JSON.parse(await executor.execute({ action: 'read', zone: 'collector', internalId: created.paper.id, offset: 0, limit: 1 })) as { ok: boolean; body: string; nextOffset: number | null }
    expect(read.body).toContain('内存 82%')
    expect(read.nextOffset).toBeNull()
    expect((await trees.discard('collector', created.paper.id)).ok).toBe(true)
  })

  it('未知 action / 缺参数 / 未知区返回 ok:false', async () => {
    const executor = buildRoomNoteExecutor(trees)
    expect(JSON.parse(await executor.execute({ action: 'nope' })).ok).toBe(false)
    expect(JSON.parse(await executor.execute({ action: 'read' })).ok).toBe(false)
    expect(JSON.parse(await executor.execute({ action: 'list', zone: 'kitchen' })).ok).toBe(false)
    expect(JSON.parse(await executor.execute({ action: 'append', content: ' ' })).ok).toBe(false)
  })
})

describe('room_note 只进房间轮', () => {
  afterEach(() => setRoomZoneToolProvider(null))
  it('普通对话为空，登记后 room 才获得工具', () => {
    expect(getRoomExtraToolExecutors('chat')).toEqual([])
    expect(getRoomExtraToolExecutors('room')).toEqual([])
    setRoomZoneToolProvider((_purpose, aiId) => aiId === 1 ? [buildRoomNoteExecutor(trees)] : [])
    expect(getRoomExtraToolExecutors('chat')).toEqual([])
    expect(getRoomExtraToolExecutors('room', 1).map((tool) => tool.name)).toEqual(['room_note'])
    expect(getRoomExtraToolExecutors('room', 2)).toEqual([])
  })
  it('provider 抛错不打崩本轮', () => {
    setRoomZoneToolProvider(() => { throw new Error('未登录') })
    expect(getRoomExtraToolExecutors('room', 1)).toEqual([])
  })
})

describe('区枚举', () => {
  it('三个固定区', () => {
    expect([...ROOM_ZONES]).toEqual(['executor', 'collector', 'device'])
    expect(isRoomZone('executor')).toBe(true)
    expect(isRoomZone('kitchen')).toBe(false)
    expect(isRoomZone(1)).toBe(false)
  })
})
