/**
 * ADR-50 Task Center 前端契约测试：
 * - 纯函数分组/过滤/排序（活动在前、孤儿 Run 归组、过滤条件生效）；
 * - 纯视图 SSR 渲染（状态 badge、endReason、费用未知显式文案、cleanupPending、停止按钮仅非终态可见、
 *   打开会话按钮仅真实外部会话窗口可见）；
 * - 机械守卫：源码零 setInterval/setTimeout 轮询，IPC 通道字面在 handler 与 preload 两侧一致。
 */
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  TaskCenterView,
  canJumpToExternalSession,
  groupTasksAndRuns
} from '../src/components/TaskCenter/TaskCenterPanel'
import type { RunRecord, TaskRecord } from '@shared/runtime/run'

function makeRun(partial: Partial<RunRecord> & Pick<RunRecord, 'id' | 'status'>): RunRecord {
  return {
    sessionId: 'sess-1',
    kind: 'executor',
    attempt: 1,
    idempotencyKey: partial.id,
    inputRef: 'session:sess-1',
    modelProfile: 'default',
    createdAt: 100,
    updatedAt: 200,
    ...partial
  }
}

const tasks: TaskRecord[] = [
  { id: 't-idle', ownerSessionId: 'p1', title: '空闲任务', goalRef: 'session:p1', status: 'waiting', createdAt: 1, updatedAt: 100 },
  { id: 't-act', ownerSessionId: 'p2', title: '活跃任务', goalRef: 'session:p2', status: 'active', createdAt: 2, updatedAt: 150 }
]

const runs: RunRecord[] = [
  makeRun({ id: 'r-old', taskId: 't-act', status: 'succeeded', updatedAt: 160, endReason: 'completed', usage: { inputTokens: 100, outputTokens: 20, costUsd: null } }),
  makeRun({ id: 'r-run', taskId: 't-act', status: 'running', updatedAt: 300 }),
  makeRun({ id: 'r-orphan', status: 'failed', updatedAt: 400, endReason: 'timeout', cleanupPending: true })
]

describe('Task Center 纯逻辑与视图（ADR-50）', () => {
  it('groupTasksAndRuns：活动任务排前、孤儿 Run 单独成组，filter=active 只留有活动 Run 的组', () => {
    const all = groupTasksAndRuns(tasks, runs, 'all', '')
    expect(all[0]?.runs.some((r) => r.id === 'r-run')).toBe(true)
    expect(all.some((g) => g.task === null && g.runs.some((r) => r.id === 'r-orphan'))).toBe(true)
    const idleGroup = all.find((g) => g.task?.id === 't-idle')
    expect(idleGroup).toBeTruthy()

    const activeOnly = groupTasksAndRuns(tasks, runs, 'active', '')
    expect(activeOnly.every((g) => g.runs.every((r) => r.status === 'running'))).toBe(true)
    expect(activeOnly.some((g) => g.task?.id === 't-idle')).toBe(false)

    const terminalOnly = groupTasksAndRuns(tasks, runs, 'terminal', '')
    expect(terminalOnly.every((g) => g.runs.every((r) => r.status !== 'running'))).toBe(true)

    const searched = groupTasksAndRuns(tasks, runs, 'all', '孤儿不存在的关键词xyz')
    expect(searched.length).toBe(0)
  })

  it('canJumpToExternalSession：执行窗口与对话可跳，虚拟工作流/内部子代理会话不跳', () => {
    expect(canJumpToExternalSession(runs[1]!)).toBe(true)
    expect(canJumpToExternalSession(makeRun({ id: 'w1', status: 'running', kind: 'workflow-node', sessionId: 'workflow:i1' }))).toBe(false)
    expect(canJumpToExternalSession(makeRun({ id: 's1', status: 'running', kind: 'subagent', sessionId: 'subagent:x' }))).toBe(false)
  })

  it('SSR 渲染：费用未知如实显示、cleanupPending 提示、停止按钮只对非终态显示、endReason 展示', () => {
    const html = renderToStaticMarkup(
      <TaskCenterView
        tasks={tasks}
        runs={runs}
        loading={false}
        error={null}
        filter="all"
        search=""
        cancellingIds={new Set()}
        onFilterChange={() => {}}
        onSearchChange={() => {}}
        onRefresh={() => {}}
        onCancelRun={() => {}}
        onOpenSession={() => {}}
        onClose={() => {}}
      />
    )
    expect(html).toContain('data-testid="task-center-run-r-run"')
    expect(html).toContain('费用未知')
    expect(html).toContain('工具未收尾')
    expect(html).toContain('timeout')
    expect(html).toContain('空闲任务')
    expect(html).not.toContain('L8 ·') // 本测试数据无 L8 节点
    expect(html).toContain('title="打开会话"')
    // 停止按钮带唯一 title（机械取消提示）：只有非终态的 r-run 应有 1 个（r-old succeeded、r-orphan failed 均已终态）
    const stopOccurrences = html.split('title="机械取消该 Run（走真实执行链）"').length - 1
    expect(stopOccurrences).toBe(1)
  })

  it('机械守卫：TaskCenterPanel 无定时轮询，IPC 通道名两侧一致', () => {
    const root = join(__dirname, '..')
    const viewSrc = readFileSync(join(root, 'src/components/TaskCenter/TaskCenterPanel.tsx'), 'utf-8')
    expect(viewSrc).not.toMatch(/setInterval\s*\(/)
    expect(viewSrc).not.toMatch(/setTimeout\s*\(/)

    const handlerSrc = readFileSync(join(root, 'electron/main/ipc/handlers/runtime.ts'), 'utf-8')
    const preloadSrc = readFileSync(join(root, 'electron/preload/domains/runtime.ts'), 'utf-8')
    for (const ch of ['runtime:list', 'runtime:eventsAfter', 'runtime:cancelRun', 'runtime:listRuns']) {
      expect(handlerSrc).toContain(`'${ch}'`)
      expect(preloadSrc).toContain(`'${ch}'`)
    }
    expect(handlerSrc).toContain(`'runtime:event'`)
    expect(preloadSrc).toContain(`'runtime:event'`)
  })
})
