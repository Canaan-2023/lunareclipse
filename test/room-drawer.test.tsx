/**
 * ROOM「细节」面板（UI v3：常驻只剩顶栏 / 房间画面 / 输出流，其余**降一层**到这里）回归。
 *
 * 为什么测：
 * 1. **授权页的条数必须等于真实能力目录**——面板里写死一份「能力清单」是本处最容易犯的错
 *    （目录是唯一真源 `@shared/security/tiers`，面板只能读它）；授权页现在是**与设置页共用的
 *    `SecurityPanel`**（用户 2026-10-19 补了授予入口与告知义务），故本处顺带锁「两处同一个组件」；
 * 2. **关闭时整块不渲染**（不是「渲染了再隐藏」——否则里面的组件仍会取数）；
 * 3. **六页齐全且只有一个 `aria-selected`**（tab ↔ tabpanel 对得上）。
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect } from 'vitest'
import {
  T0_CAPABILITIES,
  T1_CAPABILITIES,
  T2_CAPABILITIES
} from '@shared/security/tiers'
import { shiftIso, toIso, todayIso } from '../src/components/Room/drawer/dates'
import { AboutPanel } from '../src/components/Room/drawer/RoomPanels'
import { SecurityPanel, formatStamp, splitScopeLines } from '../src/components/Security/SecurityPanel'
import { addScopeEntry, normalizeScopeEntry, removeScopeEntry } from '../src/components/Security/scope-input'
import { DetailPanel } from '../src/components/Room/DetailPanel'
import { EMPTY_ROOM_SNAPSHOT } from '../src/components/Room/room-status'

describe('细节面板 · 日期纯函数（日记页）', () => {
  it('toIso 用本地时区（不按 UTC 跨日）', () => {
    expect(toIso(new Date(2026, 9, 19, 0, 30))).toBe('2026-10-19')
    expect(toIso(new Date(2026, 0, 5))).toBe('2026-01-05')
  })

  it('todayIso 的 now 可注入（时间只采样一次）', () => {
    expect(todayIso(new Date(2026, 9, 19, 23, 59))).toBe('2026-10-19')
  })

  it('shiftIso 跨月 / 跨年 / 闰年 / 负数都正确；非法输入原样返回不抛', () => {
    expect(shiftIso('2026-11-01', -1)).toBe('2026-10-31')
    expect(shiftIso('2026-01-01', -1)).toBe('2025-12-31')
    expect(shiftIso('2024-02-28', 1)).toBe('2024-02-29')
    expect(shiftIso('not-a-date', 1)).toBe('not-a-date')
  })
})

describe('细节面板 · 限制页（与设置页同一个组件）', () => {
  const html = renderToStaticMarkup(<SecurityPanel />)

  it('只保留审计，不再把说明文字与 T0/T1/T2 清单摆在面板里', () => {
    expect(html).toContain('审计')
    expect(html).not.toContain('黑名单')
    for (const c of [...T0_CAPABILITIES, ...T1_CAPABILITIES, ...T2_CAPABILITIES]) {
      expect(html, `面板不应出现能力行：${c.key}`).not.toContain(c.key)
      expect(html, `面板不应出现能力标题：${c.title}`).not.toContain(c.title)
    }
  })

  it('没有告知义务/授予按钮（限制体系已收敛，不再需要逐项授权）', () => {
    expect(html).not.toContain('权限授予告知')
    expect(html).not.toContain('由你自行承担')
    expect(html).not.toContain('未授予 T1')
    expect(html).not.toContain('读取局域网节点')
  })
})

describe('限制目录 · scoped 能力仍自述范围（目录唯一真源）', () => {
  const scoped = T1_CAPABILITIES.filter((c) => c.scoped === true)

  it('每个 scoped 能力都自述范围字段 / 怎么填 / 授予后会发生什么', () => {
    expect(scoped.length).toBeGreaterThan(0)
    for (const c of scoped) {
      expect(c.scopeField, `${c.key} 缺少 scopeField`).toBeTruthy()
      expect(c.scopeHint, `${c.key} 缺少 scopeHint`).toBeTruthy()
      expect(c.usage, `${c.key} 缺少 usage`).toBeTruthy()
    }
  })

  it('targets / endpoints 仍给出可点选示例', () => {
    const targets = T1_CAPABILITIES.find((c) => c.key === 't1.authorized-target-ops')!
    const egress = T1_CAPABILITIES.find((c) => c.key === 't1.declared-egress')!
    expect(targets.scopeExamples?.length).toBeGreaterThan(0)
    expect(egress.scopeExamples?.some((x) => x.startsWith('http'))).toBe(true)
  })
})

describe('授权面板 · 纯函数', () => {
  it('splitScopeLines 去空、去重、认换行与逗号', () => {
    expect(splitScopeLines('a\n b , a\n\nc')).toEqual(['a', 'b', 'c'])
    expect(splitScopeLines('   ')).toEqual([])
  })

  it('formatStamp 只依赖入参（不读当前时刻）', () => {
    expect(formatStamp(new Date(2026, 9, 19, 8, 5).getTime())).toBe('2026-10-19 08:05')
  })

  it('0.53.1 范围条目：规范化 / 去重追加 / 移除（不改入参）', () => {
    expect(normalizeScopeEntry('  "192.168.1.10"  ')).toBe('192.168.1.10')
    expect(normalizeScopeEntry('   ')).toBeNull()
    const base = ['a']
    expect(addScopeEntry(base, ' b ')).toEqual(['a', 'b'])
    expect(addScopeEntry(base, 'a')).toEqual(['a'])
    expect(base).toEqual(['a'])
    expect(removeScopeEntry(['a', 'b'], 'a')).toEqual(['b'])
  })
})

describe('细节面板 · 关于页', () => {
  it('SSR（规格未取到）时仍显示 AI 名字与承载会话 id', () => {
    const html = renderToStaticMarkup(<AboutPanel aiId={1} aiName="月蚀" hostSessionId="s_chat_1" />)
    expect(html).toContain('月蚀')
    expect(html).toContain('s_chat_1')
  })
})

describe('细节面板 · 壳', () => {
  const noop = (): void => undefined
  const render = (open: boolean, tab: 'act' | 'diary' = 'act'): string =>
    renderToStaticMarkup(
      <DetailPanel
        open={open}
        tab={tab}
        onTab={noop}
        onClose={noop}
        state={EMPTY_ROOM_SNAPSHOT}
        aiId={1}
        aiName="月蚀"
      />
    )

  it('关闭时**不渲染**（不是渲染了再隐藏——否则面板仍会取数）', () => {
    expect(render(false)).toBe('')
  })

  it('打开时是 dialog + 六页，且只有一个 aria-selected', () => {
    const html = render(true)
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('role="tablist"')
    for (const label of ['动作', '感知', '设备', '日记', '限制', '关于我']) {
      expect(html, `缺少页：${label}`).toContain(label)
    }
    expect([...html.matchAll(/aria-selected="true"/g)]).toHaveLength(1)
  })

  it('tab 与 tabpanel 通过 aria-controls / aria-labelledby 对得上', () => {
    const html = render(true, 'diary')
    expect(html).toContain('id="room-detail-tab-diary"')
    expect(html).toContain('aria-controls="room-detail-panel-diary"')
    expect(html).toContain('id="room-detail-panel-diary"')
    expect(html).toContain('aria-labelledby="room-detail-tab-diary"')
  })
})
