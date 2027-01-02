/**
 * ROOM 区笔记：每区是平铺纸堆，不是会话，也不再使用逆生树。
 * 旧 parentId/newTopic/可写尾端实现已由 InternalSessionStore 中的兼容代码保留，入口不再执行。
 * 每区 ai/index.db（SQLite 索引库）由存储层在 mutation 后自动同步；正文只按需分页读取。
 */
import { join } from 'path'
import type { ToolExecutor } from '../api/llm-types'
import { InternalSessionStore } from '../services/internal-session-store'
import { indexDbPath } from '../services/session-index'
import type { InternalSession, InternalSessionSummary } from '@shared/types'

export const ROOM_ZONES = ['executor', 'collector', 'device'] as const
export type RoomZone = (typeof ROOM_ZONES)[number]

export function isRoomZone(v: unknown): v is RoomZone {
  return typeof v === 'string' && (ROOM_ZONES as readonly string[]).includes(v)
}

export interface ZonePaperIndex {
  id: string
  title: string
  summary: string
  messageCount: number
  totalChars: number
  createdAt: number
  updatedAt: number
  filePath: string
}

export interface ZoneReadPage {
  paper: ZonePaperIndex
  body: string
  total: number
  offset: number
  nextOffset: number | null
}

export interface RoomZoneTrees {
  index(zone: RoomZone): { papers: ZonePaperIndex[]; activeId: string | null; indexFile: string }
  read(zone: RoomZone, internalId: string, offset?: number, limit?: number): ZoneReadPage | null
  /** parentId/newTopic 是旧逆生树参数，仅为兼容调用保留；新纸永远空白、平铺。 */
  create(zone: RoomZone, opts: { title?: string; summary?: string; content?: string; parentId?: string; newTopic?: boolean }): ZonePaperIndex
  select(zone: RoomZone, internalId: string): { ok: true } | { ok: false; error: string }
  active(zone: RoomZone): string | null
  append(zone: RoomZone, content: string, internalId?: string): Promise<{ ok: true; internalId: string } | { ok: false; error: string }>
  discard(zone: RoomZone, internalId: string): Promise<{ ok: true } | { ok: false; error: string }>
}

export interface RoomZoneTreesOptions {
  zonesRoot: string
  ownerSessionId: string
}

function toIndex(s: InternalSessionSummary, absFilePath: string): ZonePaperIndex {
  return {
    id: s.id,
    title: s.title,
    summary: s.summary,
    messageCount: s.messageCount,
    totalChars: s.totalChars,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    filePath: absFilePath
  }
}

export function createRoomZoneTrees(opts: RoomZoneTreesOptions): RoomZoneTrees {
  const owner = opts.ownerSessionId
  const stores = new Map<RoomZone, InternalSessionStore>()
  const storeOf = (zone: RoomZone): InternalSessionStore => {
    let store = stores.get(zone)
    if (!store) {
      store = new InternalSessionStore(() => join(opts.zonesRoot, zone))
      stores.set(zone, store)
    }
    return store
  }

  const index = (zone: RoomZone): { papers: ZonePaperIndex[]; activeId: string | null; indexFile: string } => {
    const store = storeOf(zone)
    return {
      papers: store.list(owner).map((s) => toIndex(s, store.absFilePath(owner, s.filePath))),
      activeId: store.getActive(owner),
      indexFile: indexDbPath(store, owner)
    }
  }

  const paperIndex = (zone: RoomZone, internalId: string): ZonePaperIndex | null => {
    const store = storeOf(zone)
    const summary = store.list(owner).find((s) => s.id === internalId)
    return summary ? toIndex(summary, store.absFilePath(owner, summary.filePath)) : null
  }

  return {
    index,

    read(zone, internalId, offset = 0, limit = 50) {
      const store = storeOf(zone)
      const paper = paperIndex(zone, internalId)
      const full = store.get(owner, internalId)
      if (!paper || !full) return null
      const from = Math.max(0, Math.floor(offset))
      const take = Math.min(100, Math.max(1, Math.floor(limit)))
      const messages = full.messages.slice(from, from + take)
      return {
        paper,
        body: messages.map((m) => `${m.role === 'user' ? '我' : m.role === 'assistant' ? '纸' : '注'}：${m.content}`).join('\n'),
        total: full.messages.length,
        offset: from,
        nextOffset: from + take < full.messages.length ? from + take : null
      }
    },

    create(zone, o) {
      const store = storeOf(zone)
      // 旧树入口保留记录但不再执行：
      // parent = o.parentId ? ...；create({ parentId, gen, isNewTopic: o.newTopic })
      const created: InternalSession = store.create(owner, {
        title: o.title?.trim() || `区·${zone}`,
        ...(o.summary ? { summary: o.summary } : {}),
        ...(o.content ? { content: o.content } : {})
      })
      store.setActive(owner, created.id)
      return paperIndex(zone, created.id) as ZonePaperIndex
    },

    select(zone, internalId) {
      const store = storeOf(zone)
      if (!store.list(owner).some((s) => s.id === internalId)) {
        return { ok: false, error: `纸 ${internalId} 不存在于区「${zone}」（先 list 取最新清单）` }
      }
      // 旧 timeBranchId/parentId 不再导致锁定，历史纸可显式选为落点。
      return store.setActive(owner, internalId) ? { ok: true } : { ok: false, error: `落点设置失败：纸 ${internalId}` }
    },

    active: (zone) => storeOf(zone).getActive(owner),

    async append(zone, content, internalId) {
      const store = storeOf(zone)
      const all = store.list(owner)
      let target = internalId ?? store.getActive(owner)
      if (!internalId && (!target || !all.some((s) => s.id === target))) {
        target = all.length > 0 ? all.reduce((latest, item) => item.updatedAt > latest.updatedAt ? item : latest).id : null
      }
      if (!target) return { ok: false, error: `区「${zone}」还没有纸——先 create 开一张；已有纸时会默认写最后落点` }
      if (!all.some((s) => s.id === target)) return { ok: false, error: `纸 ${target} 不存在于区「${zone}」` }
      if (!internalId) store.setActive(owner, target)
      const now = Date.now()
      await store.appendMessage(owner, target, {
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'note', content, createdAt: now
      })
      return { ok: true, internalId: target }
    },

    async discard(zone, internalId) {
      const store = storeOf(zone)
      if (!store.list(owner).some((s) => s.id === internalId)) return { ok: false, error: `纸 ${internalId} 不存在于区「${zone}」` }
      await store.delete(owner, internalId)
      return { ok: true }
    }
  }
}

export type RoomZoneToolProvider = (purpose: string | undefined, aiId?: number) => ToolExecutor[]
let zoneToolProvider: RoomZoneToolProvider | null = null

export function setRoomZoneToolProvider(fn: RoomZoneToolProvider | null): void {
  zoneToolProvider = fn
}

export function getRoomExtraToolExecutors(purpose: string | undefined, aiId?: number): ToolExecutor[] {
  if (purpose !== 'room') return []
  try {
    return zoneToolProvider?.(purpose, aiId) ?? []
  } catch (err) {
    console.error('[room] 区工具装配失败:', (err as Error).message)
    return []
  }
}

const ROOM_NOTE_DESCRIPTION = `在「区」上读写你自己用的平铺纸堆。区不是会话，不使用逆生树；每区一份 SQLite 索引库（index.db），要背景时按需查库或读原文。

- list：看纸的标题、摘要、文件位置、当前落点与索引库路径。
- read：按 offset/limit 分页读正文，nextOffset 非空时续读；消息原文不截断。
- append：省略 internalId 时写当前落点；无有效落点但已有纸时写最近更新纸；空区需先 create。
- create：开一张空白平铺纸并设为落点；旧 parentId/newTopic 参数不生效。
- select：显式选择当前落点；旧 parentId/timeBranchId 不再锁定纸。
- discard：明确丢弃一张纸。

只写结论、状态和下一步，不抄用户对话流水账。调查旧纸不改变落点。`

const ROOM_NOTE_PARAMS = [
  { name: 'action', type: 'string', description: 'list / read / append / create / select / discard（必填）', required: true },
  { name: 'zone', type: 'string', description: 'executor / collector / device；省略默认 executor', required: false },
  { name: 'internalId', type: 'string', description: '目标纸 id；append 省略 = 当前或最近落点', required: false },
  { name: 'content', type: 'string', description: 'append 必填；create 可选首行', required: false },
  { name: 'title', type: 'string', description: 'create 可选标题', required: false },
  { name: 'summary', type: 'string', description: 'create 可选摘要', required: false },
  { name: 'parentId', type: 'string', description: '已停用（旧逆生树参数，忽略）', required: false },
  { name: 'newTopic', type: 'boolean', description: '已停用（旧逆生树参数，忽略）', required: false },
  { name: 'offset', type: 'number', description: 'read 从第几条开始（0 起）', required: false },
  { name: 'limit', type: 'number', description: 'read 本页条数（默认 50，上限 100）', required: false }
]

function paramsToJsonSchema(params: typeof ROOM_NOTE_PARAMS): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const p of params) {
    properties[p.name] = { type: p.type, description: p.description }
    if (p.required) required.push(p.name)
  }
  return { type: 'object', properties, required }
}

function ok(data: unknown): string { return JSON.stringify({ ok: true, ...(data as object) }) }
function fail(error: string): string { return JSON.stringify({ ok: false, error }) }

export function buildRoomNoteExecutor(trees: RoomZoneTrees): ToolExecutor {
  return {
    name: 'room_note',
    description: ROOM_NOTE_DESCRIPTION,
    parameters: paramsToJsonSchema(ROOM_NOTE_PARAMS),
    execute: async (args) => {
      const action = typeof args.action === 'string' ? args.action : ''
      const zoneRaw = args.zone
      const zone: RoomZone = zoneRaw === undefined ? 'executor' : isRoomZone(zoneRaw) ? zoneRaw : 'executor'
      if (zoneRaw !== undefined && !isRoomZone(zoneRaw)) return fail(`未知区「${String(zoneRaw)}」`)
      const internalId = typeof args.internalId === 'string' && args.internalId ? args.internalId : undefined
      switch (action) {
        case 'list': {
          const { papers, activeId, indexFile } = trees.index(zone)
          return ok({ zone, activeId, indexFile, count: papers.length, papers, hint: papers.length ? '按需 read；select 才换落点' : '空区用 create 开第一张' })
        }
        case 'read': {
          if (!internalId) return fail('read 需要 internalId')
          const offset = typeof args.offset === 'number' ? args.offset : 0
          const limit = typeof args.limit === 'number' ? args.limit : undefined
          const page = trees.read(zone, internalId, offset, limit)
          return page ? ok({ zone, paper: page.paper, total: page.total, from: page.offset, nextOffset: page.nextOffset, body: page.body }) : fail(`纸 ${internalId} 不存在于区「${zone}」`)
        }
        case 'create': {
          const paper = trees.create(zone, {
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
            ...(typeof args.content === 'string' ? { content: args.content } : {})
          })
          return ok({ zone, action: 'create', paper, hint: '空白平铺纸已设为当前落点' })
        }
        case 'select': {
          if (!internalId) return fail('select 需要 internalId')
          const result = trees.select(zone, internalId)
          return result.ok ? ok({ zone, action: 'select', internalId }) : fail(result.error)
        }
        case 'append': {
          const content = typeof args.content === 'string' ? args.content : ''
          if (!content.trim()) return fail('append 需要 content')
          const result = await trees.append(zone, content, internalId)
          return result.ok ? ok({ zone, action: 'append', internalId: result.internalId }) : fail(result.error)
        }
        case 'discard': {
          if (!internalId) return fail('discard 需要 internalId')
          const result = await trees.discard(zone, internalId)
          return result.ok ? ok({ zone, action: 'discard', internalId }) : fail(result.error)
        }
        default:
          return fail(`未知 action：${action}`)
      }
    }
  }
}
