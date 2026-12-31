/**
 * 「限制面板可达 + 不再展示『不能做什么』清单」的机械守卫。
 *
 * 为什么存在：0.53 时期设置抽屉曾把「权限」Tab 裁掉，用户根本找不到授权入口；
 * 现在的方向相反——限制体系收敛为「只拦黑名单」，面板不该再把 T0/T1/T2 清单
 * 摆出来。两条都要机械锁住，避免下一次改版把清单又加回去。
 */
import { describe, it, expect } from 'vitest'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'fs'
import { join } from 'path'
import { SecurityPanel } from '../src/components/Security/SecurityPanel'

const SRC = join(__dirname, '..', 'src')
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf-8')

describe('设置页 · 限制入口可达', () => {
  const settings = read('components/Settings/SettingsPanel.tsx')

  it('左侧 Tab 侧栏可滚动（Tab 不被 88vh 抽屉裁掉）', () => {
    const nav = settings.match(/<nav[^>]*className="([^"]*)"/)
    expect(nav, '找不到设置页 Tab 侧栏').not.toBeNull()
    expect(nav![1]).toContain('overflow-y-auto')
  })

  it('「限制」Tab 在导航表里，且内容区**真的挂载** SecurityPanel（不是只 import）', () => {
    expect(settings).toContain("id: 'security' as Tab")
    expect(settings).toMatch(/\{tab === 'security' && <SecurityPanel\b/)
    expect(settings).toContain('focusKey')
  })

  it('采集器分区仍能跳到限制页', () => {
    const room = read('components/Settings/sections/RoomSection.tsx')
    expect(room).toContain('onOpenSecurity')
    expect(room).toContain("'t1.collector'")
  })

  it('面板只保留审计，不再渲染说明文字与 T0/T1/T2 能力清单', () => {
    const panel = read('components/Security/SecurityPanel.tsx')
    expect(panel).not.toContain("t('security.honest')")
    expect(panel).not.toContain('T0_CAPABILITIES')
    expect(panel).not.toContain('T1_CAPABILITIES')
    expect(panel).not.toContain('GRANT_SURFACE_CAPABILITIES')
    expect(panel).not.toContain('security.grant')
    // 审计标题旁只允许一条极短口径（按次运行留存），不允许再回到整段解释文案
    expect(panel).toContain("t('security.audit.hint')")
    const dict = read('i18n/domains/security.ts')
    const hint = dict.match(/'security\.audit\.hint':\s*\{[^}]*zh:\s*'([^']*)'/)?.[1] ?? ''
    expect(hint.length).toBeLessThan(40)
    expect(hint).toContain('本次运行')
  })

  it('面板能独立渲染（空审计时不崩，且不出现授予按钮）', () => {
    const html = renderToStaticMarkup(React.createElement(SecurityPanel, { focusKey: 't1.collector' }))
    expect(html).toContain('审计')
    expect(html).not.toContain('授予')
  })
})
