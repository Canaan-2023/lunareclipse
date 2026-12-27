// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { getPanelCatalogPosition, PanelQuickRow } from '../src/components/Sidebar/PanelQuickRow'

const actions = vi.hoisted(() => ({
  openRightPanelTab: vi.fn(),
  setVizPanelOpen: vi.fn(),
  refreshVisualization: vi.fn(async () => undefined),
  setMemoryGraphOpen: vi.fn()
}))

vi.mock('../src/i18n/useT', () => ({
  useT: () => (key: string) => ({
    'sidebar.morePanels': '更多面板',
    'tab.workflow': '工作流',
    'tab.admin': '账号管理局',
    'tab.backup': '备份中心',
    'tab.taskCenter': '任务中心',
    'sidebar.viz': '监控可视化',
    'sidebar.memoryGraph': '记忆与图谱'
  } as Record<string, string>)[key] ?? key
}))

vi.mock('../src/stores/appStore', () => {
  const state = {
    ...actions,
    rightPanelTabs: ['chat'],
    activeRightPanel: 'chat',
    activeDrawer: null,
    vizPanelOpen: false,
    memoryGraphOpen: false
  }
  const useAppStore = Object.assign(
    (selector: (value: typeof state) => unknown) => selector(state),
    { getState: () => state }
  )
  return { useAppStore }
})

describe('更多面板目录视口定位', () => {
  it('展开侧栏：向左上方展开且完整留在视口内', () => {
    const result = getPanelCatalogPosition(
      { left: 16, right: 40, top: 550, bottom: 574 },
      { width: 288, height: 280 },
      { width: 800, height: 600 },
      'horizontal'
    )
    expect(result.left).toBeGreaterThanOrEqual(8)
    expect(result.left + result.width).toBeLessThanOrEqual(792)
    expect(result.top).toBe(264)
    expect(result.top + 280).toBeLessThanOrEqual(592)
  })

  it('折叠侧栏：优先向右侧展开，不被 48px 侧栏裁切', () => {
    const result = getPanelCatalogPosition(
      { left: 12, right: 44, top: 260, bottom: 284 },
      { width: 288, height: 280 },
      { width: 360, height: 320 },
      'vertical'
    )
    expect(result.left).toBe(50)
    expect(result.left + result.width).toBeLessThanOrEqual(352)
    expect(result.top).toBeGreaterThanOrEqual(8)
    expect(result.top + 280).toBeLessThanOrEqual(312)
  })

  it('上方空间不足但下方足够时翻转到触发器下方', () => {
    const result = getPanelCatalogPosition(
      { left: 20, right: 44, top: 10, bottom: 34 },
      { width: 288, height: 100 },
      { width: 600, height: 300 },
      'horizontal'
    )
    expect(result.top).toBe(40)
  })

  it('极小窗口限制弹层宽高并保留屏幕边距', () => {
    const result = getPanelCatalogPosition(
      { left: 12, right: 36, top: 130, bottom: 154 },
      { width: 288, height: 320 },
      { width: 200, height: 180 },
      'vertical'
    )
    expect(result).toEqual({ left: 8, top: 8, width: 184, maxHeight: 164 })
  })
})

describe('更多面板目录交互', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    // 角色查询：账号管理局只在主系统显示（默认按主系统给，单机场景由下面单独一条用例覆盖）
    ;(window as unknown as { lunareclipse: unknown }).lunareclipse = {
      multiGetStatus: vi.fn(async () => ({ role: 'master', master: null }))
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    delete (window as unknown as { lunareclipse?: unknown }).lunareclipse
  })

  it('目录完整展示其余面板，点击真实入口后关闭', async () => {
    await act(async () => { root.render(<PanelQuickRow />) })
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
    await act(async () => { trigger.click() })

    const dialog = document.body.querySelector<HTMLElement>('#panel-catalog-popover')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('工作流')
    expect(dialog.textContent).toContain('账号管理局')
    expect(dialog.textContent).toContain('备份中心')
    expect(dialog.textContent).toContain('任务中心')
    expect(dialog.textContent).toContain('监控可视化')
    expect(dialog.textContent).toContain('记忆与图谱')
    const workflow = [...dialog.querySelectorAll('button')]
      .find((button) => button.textContent?.trim() === '工作流')!
    await act(async () => { workflow.click() })
    expect(actions.openRightPanelTab).toHaveBeenCalledWith('workflow')
    expect(document.body.querySelector('#panel-catalog-popover')).toBeNull()
  })

  it('非主系统：账号管理局入口隐藏（该面板所有通道都按角色拒绝，留入口就是死页）', async () => {
    ;(window as unknown as { lunareclipse: unknown }).lunareclipse = {
      multiGetStatus: vi.fn(async () => ({ role: 'standalone', master: null }))
    }
    await act(async () => { root.render(<PanelQuickRow />) })
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
    await act(async () => { trigger.click() })

    const dialog = document.body.querySelector<HTMLElement>('#panel-catalog-popover')!
    expect(dialog.textContent).toContain('工作流')
    expect(dialog.textContent).not.toContain('账号管理局')
    expect(dialog.textContent).toContain('备份中心')
  })
})
