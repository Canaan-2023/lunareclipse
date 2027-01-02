// @vitest-environment jsdom
/**
 * 回归：实际行渲染路径（RowRenderer → 进行项展开 → ToolCallRowBlock）显示撤销按钮；
 * backupId 来自行数据独立字段（即使 output.text 被截断不含 backupId），点撤销后调用复原并显示已撤销；
 * 一次删多个文件时每个备份可逐个撤销。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConversationRow } from '@shared/types'
import { RowRenderer } from '../src/components/Chat/RowRenderer'
import { extractBackupRefs } from '../electron/main/api/stream/tool-events'

let container: HTMLDivElement
let root: Root

const backupRestore = vi.fn(async (_id: string) => ({ ok: true }))

beforeEach(() => {
  backupRestore.mockClear()
  Object.assign(window, { lunareclipse: { backupRestore } })
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function expandActivity(): void {
  const toggle = container.querySelector('button')
  expect(toggle).toBeTruthy()
  act(() => {
    toggle!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('RowRenderer 的撤销按钮', () => {
  it('覆盖写后展开工具记录显示撤销，点击后调用 backupRestore 并显示已撤销', async () => {
    const rows: ConversationRow[] = [
      {
        kind: 'toolCall',
        rowId: 1,
        turnId: 't1',
        createdAt: 1,
        createdAtSeq: 1,
        toolCallId: 'tc1',
        toolName: 'Write',
        status: 'success',
        inputText: '{"file_path":"/tmp/a.txt"}',
        input: { file_path: '/tmp/a.txt' },
        // 模拟被截断的 output.text：不含 backupId
        output: { text: '{"ok":true,"data":{"truncated":true}...', truncated: true },
        backupId: 'sess-1/20270102-100000-001',
        startedAt: 1000,
        endedAt: 1500
      }
    ]
    await act(async () => {
      root.render(<RowRenderer rows={rows} streaming={false} />)
    })
    expandActivity()
    const undoBtn = container.querySelector('button[data-backup-id="sess-1/20270102-100000-001"]') as HTMLButtonElement | null
    expect(undoBtn).toBeTruthy()
    await act(async () => {
      undoBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(backupRestore).toHaveBeenCalledWith('sess-1/20270102-100000-001')
    expect(container.textContent).toContain('已撤销')
  })

  it('一次删多个文件：每个备份一个撤销按钮，可逐个撤销', async () => {
    const rows: ConversationRow[] = [
      {
        kind: 'toolCall',
        rowId: 2,
        turnId: 't1',
        createdAt: 1,
        createdAtSeq: 2,
        toolCallId: 'tc2',
        toolName: 'DeleteFile',
        status: 'success',
        inputText: '{}',
        input: { file_paths: ['/tmp/a.txt', '/tmp/b.txt'] },
        backupId: 'sess-1/b1',
        backups: [
          { path: '/tmp/a.txt', backupId: 'sess-1/b1' },
          { path: '/tmp/b.txt', backupId: 'sess-1/b2' }
        ],
        startedAt: 1000,
        endedAt: 1500
      }
    ]
    await act(async () => {
      root.render(<RowRenderer rows={rows} streaming={false} />)
    })
    expandActivity()
    const btn1 = container.querySelector('button[data-backup-id="sess-1/b1"]') as HTMLButtonElement | null
    const btn2 = container.querySelector('button[data-backup-id="sess-1/b2"]') as HTMLButtonElement | null
    expect(btn1).toBeTruthy()
    expect(btn2).toBeTruthy()
    await act(async () => {
      btn1!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(backupRestore).toHaveBeenCalledWith('sess-1/b1')
    await act(async () => {
      btn2!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(backupRestore).toHaveBeenCalledWith('sess-1/b2')
  })
})

describe('tool 事件把 backupId 写入行数据独立字段', () => {
  it('从工具结果 JSON 的 data 中提取 backupId/backups，不依赖 output.text', () => {
    const refs = extractBackupRefs({
      ok: true,
      data: {
        backupId: 'sess-1/b1',
        backups: [
          { path: '/tmp/a', backupId: 'sess-1/b1' },
          { path: '/tmp/b', backupId: 'sess-1/b2' }
        ]
      }
    })
    expect(refs.backupId).toBe('sess-1/b1')
    expect(refs.backups).toEqual([
      { path: '/tmp/a', backupId: 'sess-1/b1' },
      { path: '/tmp/b', backupId: 'sess-1/b2' }
    ])
    expect(extractBackupRefs({ ok: true, data: {} })).toEqual({})
  })
})
