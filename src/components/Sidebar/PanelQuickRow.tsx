/**
 * @category 前端组件
 * @summary 面板快捷入口行（高频快捷项 + 屏幕内自适应面板目录）
 * @note 快捷行只保留 4 个高频入口，其余面板与视图开关收进双列目录；
 *       折叠态与展开态共用高亮和定位逻辑，弹层不会被侧栏裁切或顶出屏幕。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  BarChart3,
  Globe,
  ListTodo,
  GraduationCap,
  CalendarDays,
  Puzzle,
  Timer,
  Webhook,
  FileTerminal,
  ShieldCheck,
  DatabaseBackup,
  Users,
  Workflow,
  Network,
  Layers,
  MoreHorizontal
} from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import { RightPanelTabId } from '../../stores/appStore'
import { useT } from '../../i18n/useT'

const PANEL_BUTTONS: { tabId: RightPanelTabId; icon: typeof Globe; labelKey: string }[] = [
  { tabId: 'browser', icon: Globe, labelKey: 'tab.browser' },
  { tabId: 'social', icon: Users, labelKey: 'tab.social' },
  { tabId: 'workshop', icon: FileTerminal, labelKey: 'tab.workshop' },
  { tabId: 'todo', icon: ListTodo, labelKey: 'tab.todo' },
  { tabId: 'calendar', icon: CalendarDays, labelKey: 'tab.calendar' },
  { tabId: 'skill', icon: GraduationCap, labelKey: 'tab.skill' },
  { tabId: 'plugin', icon: Puzzle, labelKey: 'tab.plugin' },
  { tabId: 'cron', icon: Timer, labelKey: 'tab.cron' },
  { tabId: 'hook', icon: Webhook, labelKey: 'tab.hook' },
  { tabId: 'workflow', icon: Workflow, labelKey: 'tab.workflow' },
  { tabId: 'admin', icon: ShieldCheck, labelKey: 'tab.admin' },
  { tabId: 'backup', icon: DatabaseBackup, labelKey: 'tab.backup' },
  { tabId: 'taskCenter', icon: Layers, labelKey: 'tab.taskCenter' }
]

const QUICK_TAB_IDS: RightPanelTabId[] = ['browser', 'social', 'workshop', 'todo']
const QUICK_BUTTONS = PANEL_BUTTONS.filter((p) => QUICK_TAB_IDS.includes(p.tabId))
const CATALOG_BUTTONS = PANEL_BUTTONS.filter((p) => !QUICK_TAB_IDS.includes(p.tabId))
/**
 * 只有主系统能用的面板：账号管理局的 `multi:admin*` 通道按角色拒绝，
 * 单机/分系统点开只会拿到一整页「非主系统」。入口按角色隐藏，不留死入口。
 */
const MASTER_ONLY_TABS: RightPanelTabId[] = ['admin']
const VIEWPORT_MARGIN = 8
const TRIGGER_GAP = 6
const CATALOG_WIDTH = 288

interface RectLike {
  left: number
  right: number
  top: number
  bottom: number
}

interface CatalogPosition {
  left: number
  top: number
  width: number
  maxHeight: number
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))

/** 按真实弹层尺寸定位：优先锚定触发器，空间不足时翻转到另一侧，最后钳制在视口内。 */
export function getPanelCatalogPosition(
  trigger: RectLike,
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  orientation: 'horizontal' | 'vertical'
): CatalogPosition {
  const maxWidth = Math.max(0, viewport.width - VIEWPORT_MARGIN * 2)
  const maxHeight = Math.max(0, viewport.height - VIEWPORT_MARGIN * 2)
  const width = Math.min(CATALOG_WIDTH, panel.width || CATALOG_WIDTH, maxWidth)
  const height = Math.min(panel.height, maxHeight)

  let left: number
  let top: number
  if (orientation === 'vertical') {
    const rightSide = trigger.right + TRIGGER_GAP
    left = rightSide + width <= viewport.width - VIEWPORT_MARGIN
      ? rightSide
      : trigger.left - width - TRIGGER_GAP
    top = trigger.bottom - height
  } else {
    left = trigger.right - width
    top = trigger.top - height - TRIGGER_GAP
    if (top < VIEWPORT_MARGIN && trigger.bottom + TRIGGER_GAP + height <= viewport.height - VIEWPORT_MARGIN) {
      top = trigger.bottom + TRIGGER_GAP
    }
  }

  return {
    left: clamp(left, VIEWPORT_MARGIN, viewport.width - width - VIEWPORT_MARGIN),
    top: clamp(top, VIEWPORT_MARGIN, viewport.height - height - VIEWPORT_MARGIN),
    width,
    maxHeight
  }
}

interface PanelQuickRowProps {
  orientation?: 'horizontal' | 'vertical'
}

export function PanelQuickRow({ orientation = 'horizontal' }: PanelQuickRowProps) {
  const openRightPanelTab = useAppStore((s) => s.openRightPanelTab)
  const rightPanelTabs = useAppStore((s) => s.rightPanelTabs)
  const activeRightPanel = useAppStore((s) => s.activeRightPanel)
  const activeDrawer = useAppStore((s) => s.activeDrawer)
  const vizPanelOpen = useAppStore((s) => s.vizPanelOpen)
  const memoryGraphOpen = useAppStore((s) => s.memoryGraphOpen)
  const t = useT()

  const [catalogOpen, setCatalogOpen] = useState(false)
  const [position, setPosition] = useState<CatalogPosition | null>(null)
  // 主分角色：账号管理局等仅主系统可用的入口按它隐藏（角色可能因接入/重置而变，开目录时刷新）
  const [role, setRole] = useState<'standalone' | 'master' | 'satellite' | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

  const isPanelActive = (tabId: RightPanelTabId) =>
    rightPanelTabs.includes(tabId) ? activeRightPanel === tabId : activeDrawer === tabId

  useEffect(() => {
    let cancelled = false
    window.lunareclipse
      ?.multiGetStatus?.()
      .then((s) => {
        if (!cancelled) setRole(s?.role ?? 'standalone')
      })
      .catch(() => {
        if (!cancelled) setRole('standalone')
      })
    return () => {
      cancelled = true
    }
  }, [catalogOpen])

  const catalogButtons = CATALOG_BUTTONS.filter(
    (p) => !MASTER_ONLY_TABS.includes(p.tabId) || role === 'master'
  )

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect()
    if (!trigger) return
    const panelRect = popoverRef.current?.getBoundingClientRect()
    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const next = getPanelCatalogPosition(trigger, {
      width: panelRect?.width || CATALOG_WIDTH,
      // 首次渲染尚未测量时先按视口估算，下一帧 ResizeObserver 会按真实高度校正
      height: panelRect?.height || Math.min(320, viewport.height - VIEWPORT_MARGIN * 2)
    }, viewport, orientation)
    setPosition(next)
  }, [orientation])

  useLayoutEffect(() => {
    if (!catalogOpen) {
      setPosition(null)
      return
    }
    updatePosition()
  }, [catalogOpen, updatePosition])

  useEffect(() => {
    if (!catalogOpen) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setCatalogOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCatalogOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : null
    if (popoverRef.current) observer?.observe(popoverRef.current)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      observer?.disconnect()
    }
  }, [catalogOpen, updatePosition])

  const iconBtnClass = (active: boolean) =>
    `flex h-6 w-6 shrink-0 items-center justify-center rounded-btn transition-all duration-150 active:scale-95 ${
      active ? 'bg-accent/15 text-accent' : 'text-fg-muted hover:bg-bg-muted hover:text-fg-secondary'
    }`

  const itemClass = (active: boolean) =>
    `flex min-w-0 items-center gap-2 rounded-btn px-2.5 py-2 text-left text-caption transition-colors ${
      active ? 'bg-accent/15 text-accent' : 'text-fg-secondary hover:bg-bg-muted hover:text-fg-primary'
    }`

  const runAction = (action: () => void) => {
    action()
    setCatalogOpen(false)
  }

  return (
    <div className={orientation === 'vertical' ? 'flex flex-col items-center gap-0.5' : 'flex items-center gap-0.5'}>
      {QUICK_BUTTONS.map((p) => (
        <button
          key={p.tabId}
          onClick={() => openRightPanelTab(p.tabId)}
          className={iconBtnClass(isPanelActive(p.tabId))}
          title={t(p.labelKey)}
          aria-label={t(p.labelKey)}
          aria-pressed={isPanelActive(p.tabId)}
        >
          <p.icon size={orientation === 'vertical' ? 14 : 13} />
        </button>
      ))}
      <button
        ref={triggerRef}
        onClick={() => setCatalogOpen((value) => !value)}
        className={iconBtnClass(catalogOpen)}
        title={t('sidebar.morePanels')}
        aria-label={t('sidebar.morePanels')}
        aria-expanded={catalogOpen}
        aria-haspopup="dialog"
        aria-controls={catalogOpen ? 'panel-catalog-popover' : undefined}
      >
        <MoreHorizontal size={orientation === 'vertical' ? 14 : 13} />
      </button>

      {catalogOpen && createPortal(
        <div
          id="panel-catalog-popover"
          ref={popoverRef}
          role="dialog"
          aria-label={t('sidebar.morePanels')}
          style={{
            position: 'fixed',
            left: position?.left ?? VIEWPORT_MARGIN,
            top: position?.top ?? VIEWPORT_MARGIN,
            width: position?.width ?? Math.min(CATALOG_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2),
            maxHeight: position?.maxHeight ?? window.innerHeight - VIEWPORT_MARGIN * 2,
            visibility: position ? 'visible' : 'hidden',
            zIndex: 1000
          }}
          className="overflow-y-auto overscroll-contain rounded-xl border border-border-subtle bg-bg-surface p-2 shadow-[0_12px_40px_rgba(0,0,0,0.35)]"
        >
          <div className="px-1.5 pb-1.5 text-caption font-medium text-fg-muted">{t('sidebar.morePanels')}</div>
          <div className="grid gap-1" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))' }}>
            {catalogButtons.map((p) => (
              <button
                key={p.tabId}
                onClick={() => runAction(() => openRightPanelTab(p.tabId))}
                className={itemClass(isPanelActive(p.tabId))}
                title={t(p.labelKey)}
              >
                <p.icon size={14} className="shrink-0" />
                <span className="truncate">{t(p.labelKey)}</span>
              </button>
            ))}
          </div>
          <div className="mx-1 my-2 border-t border-border-subtle" />
          <div className="grid gap-1" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))' }}>
            <button
              onClick={() => runAction(() => {
                useAppStore.getState().setVizPanelOpen(true)
                void useAppStore.getState().refreshVisualization()
              })}
              className={itemClass(vizPanelOpen)}
              title={t('sidebar.viz')}
            >
              <BarChart3 size={14} className="shrink-0" />
              <span className="truncate">{t('sidebar.viz')}</span>
            </button>
            <button
              onClick={() => runAction(() => useAppStore.getState().setMemoryGraphOpen(!memoryGraphOpen))}
              className={itemClass(memoryGraphOpen)}
              title={t('sidebar.memoryGraph')}
            >
              <Network size={14} className="shrink-0" />
              <span className="truncate">{t('sidebar.memoryGraph')}</span>
            </button>
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
