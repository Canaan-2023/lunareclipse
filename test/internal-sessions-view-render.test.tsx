// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { InternalSessionsView } from '../src/components/Chat/InternalSessionsView'
import type { InternalSessionSummary } from '../shared/types'

const sessions: InternalSessionSummary[] = [
  { id: 'is_c', ownerSessionId: 'sess-render-1', title: '最近承接', summary: '九段摘要 C\n完整保留', createdAt: 1, updatedAt: 3, messageCount: 2, totalChars: 20, cacheLocations: [], filePath: 'is_c.json' },
  { id: 'is_a', ownerSessionId: 'sess-render-1', title: '较早会话', summary: '九段摘要 A', createdAt: 1, updatedAt: 1, messageCount: 0, totalChars: 0, cacheLocations: [], filePath: 'is_a.json' },
  { id: 'is_b', ownerSessionId: 'sess-render-1', title: '旧嵌套会话', summary: '旧摘要 B', createdAt: 1, updatedAt: 2, messageCount: 1, totalChars: 8, cacheLocations: [], filePath: 'legacy/is_b.json', parentId: 'is_a', gen: 9, timeBranchId: 'is_old' }
]
const internalApi = {
  list: vi.fn(async () => sessions),
  get: vi.fn(async (_sessionId: string, internalId: string) => ({
    id: internalId, ownerSessionId: 'sess-render-1', title: '详情', summary: '完整九段摘要',
    totalChars: 4, totalMessages: 1, updatedAt: 1,
    messages: [{ id: 'm1', role: 'user', content: '完整原文', createdAt: 1 }],
    nextOffset: 1, hasMore: false
  })),
  setActive: vi.fn(async () => undefined), create: vi.fn(async () => undefined),
  update: vi.fn(async () => undefined), delete: vi.fn(async () => undefined)
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.clearAllMocks()
  internalApi.list.mockResolvedValue(sessions)
  Object.assign(window, {
    lunareclipse: {
      listInternalSessions: internalApi.list,
      getActiveInternalSession: vi.fn(async () => 'is_c'),
      getInternalSession: internalApi.get,
      getInternalSessionPage: internalApi.get,
      setActiveInternalSession: internalApi.setActive,
      createInternalSession: internalApi.create,
      updateInternalSession: internalApi.update,
      deleteInternalSession: internalApi.delete
    }
  })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function renderView(): Promise<void> {
  await act(async () => {
    root.render(<InternalSessionsView sessionId="sess-render-1" />)
    await Promise.resolve()
  })
}
function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)
  if (!found) throw new Error(`找不到按钮：${text}`)
  return found as HTMLButtonElement
}

describe('InternalSessionsView 平铺列表', () => {
  it('所有会话作为独立卡片渲染，不构建树、不显示旧树字段', async () => {
    await renderView()
    expect(container.textContent).toContain('最近承接')
    expect(container.textContent).toContain('较早会话')
    expect(container.textContent).toContain('旧嵌套会话')
    expect(container.textContent).toContain('九段摘要 C')
    expect(container.textContent).toContain('完整保留')
    expect(container.textContent).toContain('当前承接')
    expect(container.textContent).toContain('新建空白会话')
    expect(container.querySelector('canvas, svg')).toBeNull()
    expect(container.textContent).not.toContain('第 9 代')
    expect(container.textContent).not.toContain('时间线')
    expect(container.textContent).not.toContain('新话题')
  })

  it('打开详情与设为承接复用现有 IPC，选择不改列表结构', async () => {
    await renderView()
    const older = [...container.querySelectorAll('button')].find((item) => item.textContent === '较早会话')!
    await act(async () => { older.click(); await Promise.resolve() })
    expect(container.textContent).toContain('完整原文')
    expect(internalApi.get).toHaveBeenCalledWith('sess-render-1', 'is_a', { offset: 0, limit: 50 })
    act(() => button('关闭').click())
    const olderCard = container.querySelector('[data-session-card="is_a"]')!
    const activate = [...olderCard.querySelectorAll('button')].find((item) => item.textContent?.trim() === '设为承接')!
    await act(async () => { activate.click(); await Promise.resolve() })
    expect(internalApi.setActive).toHaveBeenCalledWith('sess-render-1', 'is_a')
  })

  it('非空列表也可新建空白会话；刷新重新拉取', async () => {
    await renderView()
    await act(async () => { button('刷新').click(); await Promise.resolve() })
    expect(internalApi.list).toHaveBeenCalledTimes(2)
    act(() => button('新建空白会话').click())
    const title = container.querySelector('input[placeholder="新内部会话"]') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(title, '新主题')
      title.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { button('创建').click(); await Promise.resolve() })
    expect(internalApi.create).toHaveBeenCalledWith('sess-render-1', '新主题', '')
  })

  it('挂载即按 ChatArea 传入的 sessionId 读取', async () => {
    await renderView()
    expect(internalApi.list).toHaveBeenCalledWith('sess-render-1')
  })
})
