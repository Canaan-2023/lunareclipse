/**
 * @category 前端组件
 * @summary 任务中心面板（ADR-50）：展示统一 Task → Run 树、状态/endReason/token 用量并提供机械取消与打开会话
 * @note 为什么存在：ROOM 执行、子代理/Mission、后台对话轮、L8 工作流节点统一进 RuntimeStore 后，
 * 用户需要一个只看同一事实面板、且取消/重启/迟到结果不会在不同面板互相矛盾的入口。
 * @note 不删理由：本面板只有机械操作（停止 / 打开会话 / 刷新），不替 AI 选择任务或下一步；
 * 刷新由挂载一次读取 + 主进程 `runtime:event` 推送驱动，绝不 setInterval/setTimeout 轮询。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, AlertTriangle, ExternalLink, Layers, RefreshCw, Square, X } from 'lucide-react'
import type { RunKind, RunRecord, RunStatus, TaskRecord, TaskStatus } from '@shared/runtime/run'
import { isTerminalRunStatus } from '@shared/runtime/run'
import { useAppStore } from '../../stores/appStore'
import { useT } from '../../i18n/useT'

export type TaskCenterFilter = 'all' | 'active' | 'terminal'

export interface TaskGroup {
  /** null 表示未关联到已知 Task 的 Run 分组 */
  task: TaskRecord | null
  runs: RunRecord[]
}

const NON_TERMINAL: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting', 'cancelling'])

/** 纯函数：Task → Run 分组（活动分组在前，其余按最近更新排序；无归属 Task 的 Run 归入顶部「未归组」组）。 */
export function groupTasksAndRuns(
  tasks: TaskRecord[],
  runs: RunRecord[],
  filter: TaskCenterFilter,
  query: string
): TaskGroup[] {
  const q = query.trim().toLowerCase()
  const taskMap = new Map<string, TaskRecord>(tasks.map((t) => [t.id, t]))
  const byTask = new Map<string, RunRecord[]>()
  const orphans: RunRecord[] = []

  for (const r of runs) {
    if (filter === 'active' && !NON_TERMINAL.has(r.status)) continue
    if (filter === 'terminal' && !isTerminalRunStatus(r.status)) continue
    if (r.taskId && taskMap.has(r.taskId)) {
      const list = byTask.get(r.taskId) ?? []
      list.push(r)
      byTask.set(r.taskId, list)
    } else {
      orphans.push(r)
    }
  }

  const groups: TaskGroup[] = []
  const filteredOrphans = q
    ? orphans.filter((r) => r.id.toLowerCase().includes(q) || r.sessionId.toLowerCase().includes(q))
    : orphans
  if (filteredOrphans.length > 0) {
    groups.push({ task: null, runs: sortRuns(filteredOrphans) })
  }
  for (const t of tasks) {
    const list = byTask.get(t.id) ?? []
    const taskMatchesQ = !q || t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q)
    const filteredRuns = sortRuns(
      q && !taskMatchesQ ? list.filter((r) => r.id.toLowerCase().includes(q) || r.sessionId.toLowerCase().includes(q)) : list
    )
    if (filteredRuns.length === 0) {
      if (q && !taskMatchesQ) continue
      // 仅当未被 active/terminal 过滤条件排斥且无 Run 时展示空 Task（active 过滤只展示有活动 Run 的任务）
      if (filter === 'all') groups.push({ task: t, runs: [] })
      continue
    }
    if (q) {
      const anyRunMatches = filteredRuns.some((r) => r.id.toLowerCase().includes(q) || r.sessionId.toLowerCase().includes(q))
      if (!taskMatchesQ && !anyRunMatches) continue
    }
    groups.push({ task: t, runs: filteredRuns })
  }
  return groups.sort((a, b) => {
    const aAct = a.runs.some((r) => NON_TERMINAL.has(r.status)) ? 1 : 0
    const bAct = b.runs.some((r) => NON_TERMINAL.has(r.status)) ? 1 : 0
    if (aAct !== bAct) return bAct - aAct
    const aTime = Math.max(a.task?.updatedAt ?? 0, ...a.runs.map((r) => r.updatedAt))
    const bTime = Math.max(b.task?.updatedAt ?? 0, ...b.runs.map((r) => r.updatedAt))
    return bTime - aTime
  })
}

function sortRuns(list: RunRecord[]): RunRecord[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function taskStatusBadgeClass(s: TaskStatus): string {
  switch (s) {
    case 'active':
      return 'bg-accent/15 text-accent'
    case 'blocked':
      return 'bg-red-500/15 text-red-400'
    case 'done':
      return 'bg-emerald-500/15 text-emerald-400'
    default:
      return 'bg-bg-muted text-fg-muted'
  }
}

export function runStatusBadgeClass(s: RunStatus): string {
  switch (s) {
    case 'running':
      return 'bg-accent/15 text-accent'
    case 'succeeded':
      return 'bg-emerald-500/15 text-emerald-400'
    case 'failed':
      return 'bg-red-500/15 text-red-400'
    case 'cancelling':
    case 'waiting':
      return 'bg-amber-500/15 text-amber-400'
    default:
      return 'bg-bg-muted text-fg-muted'
  }
}

export function canJumpToExternalSession(run: RunRecord): boolean {
  if (run.kind === 'executor') return true
  if (run.sessionId.startsWith('workflow:') || run.sessionId.startsWith('subagent:')) return false
  if (run.sessionId === 'mission' || run.sessionId.includes('room-preplan')) return false
  return run.kind === 'chat' || run.meta?.source === 'room'
}

export interface TaskCenterViewProps {
  tasks: TaskRecord[]
  runs: RunRecord[]
  loading: boolean
  error: string | null
  filter: TaskCenterFilter
  search: string
  cancellingIds: ReadonlySet<string>
  onFilterChange: (f: TaskCenterFilter) => void
  onSearchChange: (v: string) => void
  onRefresh: () => void
  onCancelRun: (runId: string) => void
  onOpenSession: (sessionId: string) => void
  onClose: () => void
}

export function TaskCenterView(props: TaskCenterViewProps) {
  const t = useT()
  const { tasks, runs, loading, error, filter, search, cancellingIds } = props
  const groups = groupTasksAndRuns(tasks, runs, filter, search)
  const activeRuns = runs.filter((r) => NON_TERMINAL.has(r.status)).length

  return (
    <div className="flex h-full w-full flex-col bg-bg-surface text-fg">
      {/* 顶栏 */}
      <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <Layers size={15} className="shrink-0 text-accent" />
          <div className="min-w-0">
            <div className="text-sm font-medium text-fg">{t('tab.taskCenter')}</div>
            <div className="truncate text-[11px] text-fg-muted">
              {t('panelui.taskCenter.subtitle')} · {activeRuns} / {runs.length}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={props.onRefresh}
            title={t('panelui.taskCenter.refresh')}
            aria-label={t('panelui.taskCenter.refresh')}
            className="flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted hover:bg-bg-muted hover:text-fg"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            onClick={props.onClose}
            title={t('panelui.titlebar.close')}
            aria-label={t('panelui.titlebar.close')}
            className="flex h-6 w-6 items-center justify-center rounded-btn text-fg-muted hover:bg-bg-muted hover:text-fg"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 过滤与搜索 */}
      <div className="space-y-1.5 border-b border-border px-3 py-2">
        <div className="flex gap-1">
          {(['all', 'active', 'terminal'] as const).map((f) => (
            <button
              key={f}
              onClick={() => props.onFilterChange(f)}
              aria-pressed={filter === f}
              className={`rounded-btn px-2 py-0.5 text-xs transition-colors ${
                filter === f ? 'bg-accent/15 text-accent' : 'text-fg-muted hover:bg-bg-muted'
              }`}
            >
              {f === 'all'
                ? t('panelui.taskCenter.filterAll')
                : f === 'active'
                  ? t('panelui.taskCenter.filterActive')
                  : t('panelui.taskCenter.filterTerminal')}
            </button>
          ))}
        </div>
        <input
          value={search}
          onChange={(e) => props.onSearchChange(e.target.value)}
          placeholder={t('panelui.taskCenter.searchPlaceholder')}
          className="w-full rounded-btn border border-border bg-bg-base px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
        />
      </div>

      {/* 主体 */}
      <div className="flex-1 overflow-y-auto px-2.5 py-2 space-y-2.5">
        {error && (
          <div className="rounded-btn border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs text-red-400">{error}</div>
        )}
        {!loading && !error && groups.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-fg-muted">
            <Activity size={20} className="opacity-50" />
            <span>{t('panelui.taskCenter.empty')}</span>
          </div>
        )}
        {loading && groups.length === 0 && (
          <div className="py-10 text-center text-xs text-fg-muted">{t('panelui.taskCenter.loading')}</div>
        )}

        {groups.map((g) => (
          <div key={g.task?.id ?? '__ungrouped__'} className="rounded-btn border border-border bg-bg-base/40">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-fg-secondary" title={g.task?.title ?? t('panelui.taskCenter.ungrouped')}>
                  {g.task ? g.task.title : t('panelui.taskCenter.ungrouped')}
                </div>
                <div className="text-[10px] text-fg-muted">
                  {t('panelui.taskCenter.runsCount', { count: g.runs.length })}
                  {g.task ? ` · ${g.task.status}` : ''}
                </div>
              </div>
              {g.task && (
                <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${taskStatusBadgeClass(g.task.status)}`}>
                  {g.task.status}
                </span>
              )}
            </div>

            <div className="divide-y divide-border/40">
              {g.runs.map((r) => {
                const terminal = isTerminalRunStatus(r.status)
                const canOpen = canJumpToExternalSession(r)
                return (
                  <div key={r.id} className="px-2.5 py-2" data-testid={`task-center-run-${r.id}`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${runStatusBadgeClass(r.status)}`}>
                          {t(`panelui.taskCenter.status.${r.status}`)}
                        </span>
                        <RunKindLabel kind={r.kind} />
                        <span className="truncate text-[11px] font-mono text-fg-muted" title={r.id}>
                          {r.id.length > 26 ? `${r.id.slice(0, 14)}…${r.id.slice(-8)}` : r.id}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {!terminal && (
                          <button
                            onClick={() => props.onCancelRun(r.id)}
                            disabled={cancellingIds.has(r.id)}
                            title={t('panelui.taskCenter.stopHint')}
                            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-red-400 hover:bg-red-500/15 disabled:opacity-40"
                          >
                            <Square size={10} />
                            {t('panelui.taskCenter.stop')}
                          </button>
                        )}
                        {canOpen && (
                          <button
                            onClick={() => props.onOpenSession(r.sessionId)}
                            title={t('panelui.taskCenter.openSession')}
                            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-bg-muted hover:text-fg"
                          >
                            <ExternalLink size={10} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="mt-1 space-y-0.5 pl-0.5 text-[10px] text-fg-muted">
                      {r.endReason && (
                        <div className="break-all text-fg-secondary/90">{t('panelui.taskCenter.endReason', { reason: r.endReason })}</div>
                      )}
                      {r.usage && (
                        <div>
                          {t('panelui.taskCenter.tokens', { input: r.usage.inputTokens, output: r.usage.outputTokens })}
                          {' · '}
                          {r.usage.costUsd == null ? t('panelui.taskCenter.costUnknown') : `$${r.usage.costUsd.toFixed(4)}`}
                        </div>
                      )}
                      {r.cleanupPending && (
                        <div className="flex items-center gap-1 text-amber-400">
                          <AlertTriangle size={10} />
                          {t('panelui.taskCenter.cleanupPending')}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function RunKindLabel({ kind }: { kind: RunKind }) {
  return <span className="shrink-0 text-[10px] text-fg-secondary/80">{kind}</span>
}

export function TaskCenterPanel() {
  const t = useT()
  const open = useAppStore((s) => s.activeDrawer === 'taskCenter' && !s.vizPanelOpen && !s.settingsOpen)
  const closeDrawer = useAppStore((s) => s.closeDrawer)
  const [tasks, setTasks] = useState<TaskRecord[]>([])
  const [runs, setRuns] = useState<RunRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<TaskCenterFilter>('all')
  const [search, setSearch] = useState('')
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(new Set())

  const inFlightRef = useRef(false)
  const dirtyRef = useRef(false)

  const load = useCallback(async () => {
    if (inFlightRef.current) {
      dirtyRef.current = true
      return
    }
    inFlightRef.current = true
    setLoading(true)
    try {
      const api = window.lunareclipse
      if (!api?.runtimeList) throw new Error('runtime IPC unavailable')
      const res = await api.runtimeList({ limit: 300 })
      if (res.ok) {
        setTasks(res.tasks ?? [])
        setRuns(res.runs ?? [])
        setError(null)
      } else {
        setError(res.error ?? t('panelui.taskCenter.loadFailed'))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('panelui.taskCenter.loadFailed'))
    } finally {
      inFlightRef.current = false
      setLoading(false)
      if (dirtyRef.current) {
        dirtyRef.current = false
        void load()
      }
    }
  }, [t])

  // 挂载/打开时拉取一次全量快照，此后仅靠主进程提交事件推送触发重读（绝不轮询）。
  useEffect(() => {
    if (!open) return
    let disposed = false
    void load()
    const off = window.lunareclipse?.onRuntimeEvent?.(() => {
      if (!disposed) void load()
    })
    return () => {
      disposed = true
      off?.()
    }
  }, [open, load])

  const handleCancelRun = useCallback(
    async (runId: string) => {
      setCancellingIds((prev) => new Set(prev).add(runId))
      try {
        await window.lunareclipse.runtimeCancelRun(runId)
        await load()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setCancellingIds((prev) => {
          const next = new Set(prev)
          next.delete(runId)
          return next
        })
      }
    },
    [load]
  )

  const handleOpenSession = useCallback((sessionId: string) => {
    void (async () => {
      const store = useAppStore.getState()
      await store.selectSession(sessionId)
      store.setChatViewMode('normal')
    })()
  }, [])

  if (!open) return null

  return (
    <TaskCenterView
      tasks={tasks}
      runs={runs}
      loading={loading}
      error={error}
      filter={filter}
      search={search}
      cancellingIds={cancellingIds}
      onFilterChange={setFilter}
      onSearchChange={setSearch}
      onRefresh={() => void load()}
      onCancelRun={(id) => void handleCancelRun(id)}
      onOpenSession={handleOpenSession}
      onClose={closeDrawer}
    />
  )
}
