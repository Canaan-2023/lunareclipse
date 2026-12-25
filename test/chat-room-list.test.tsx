// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ChatRoomList } from '../src/components/ChatRooms/ChatRoomList'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function props(overrides: Record<string, unknown> = {}) {
  return {
    embedded: true,
    ready: true,
    error: null,
    tab: 'chats' as const,
    setTab: vi.fn(),
    query: '',
    setQuery: vi.fn(),
    searching: false,
    searchMsgs: null,
    chatRooms: [],
    invites: [],
    showCreate: false,
    setShowCreate: vi.fn(),
    createName: '',
    setCreateName: vi.fn(),
    createDesc: '',
    setCreateDesc: vi.fn(),
    refreshing: false,
    creating: false,
    acceptingGid: null,
    ignoringGid: null,
    onRefresh: vi.fn(),
    onClose: vi.fn(),
    onOpenChat: vi.fn(),
    onAcceptInvite: vi.fn(),
    onDismissInvite: vi.fn(),
    onCreate: vi.fn(),
    ...overrides,
  }
}

describe('ChatRoomList 内嵌创建入口', () => {
  it('社交面板内嵌时仍显示创建聊天室按钮', async () => {
    const p = props()
    await act(async () => { root.render(<ChatRoomList {...p} />) })
    const create = [...container.querySelectorAll('button')]
      .find((item) => item.textContent?.trim() === '创建聊天室')
    expect(create).toBeDefined()
    act(() => create!.click())
    expect(p.setShowCreate).toHaveBeenCalledWith(true)
  })

  it('创建表单保留名称输入与提交动作', async () => {
    const p = props({ showCreate: true, createName: '开发讨论' })
    await act(async () => { root.render(<ChatRoomList {...p} />) })
    expect(container.querySelector<HTMLInputElement>('#chatroom-name')?.value).toBe('开发讨论')
    const submit = [...container.querySelectorAll('button')]
      .find((item) => item.textContent?.trim() === '创建') as HTMLButtonElement
    expect(submit.disabled).toBe(false)
    act(() => submit.click())
    expect(p.onCreate).toHaveBeenCalledTimes(1)
  })
})
