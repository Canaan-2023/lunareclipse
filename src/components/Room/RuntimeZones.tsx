/**
 * 规划区 / 记忆区细节面板（ADR-47）。
 *
 * - 规划区：本轮派活计划（assignments + control）+ **执行窗口列表**（点击打开真实会话窗口）+ 立即行动；
 * - 记忆区：分诊结果 + 采集视图 + 上下文机制说明（统一 RAW 上限自动换档、session_query 回溯）。
 * **本文件不取数、不含任何定时器**：状态由 `useRoomRuntimeState` 推送下传，点击窗口走一次性 store 动作。
 */
import { useState } from 'react'
import { Compass, Brain, Zap, ExternalLink, AppWindow } from 'lucide-react'
import { useT } from '../../i18n/useT'
import { useAppStore } from '../../stores/appStore'
import { ASSIGNMENT_STATUS_LABEL, type AssignmentStatus } from '@shared/room/execution'
import type { RoomRuntimeSnapshot } from './room-status'

export function PlanZone({ aiId, state }: { aiId: number; state: RoomRuntimeSnapshot }) {
  const t = useT()
  const [busy, setBusy] = useState(false)

  const act = async (fn: 'tick') => {
    setBusy(true)
    const api = window.lunareclipse
    try {
      if (fn === 'tick') await api?.roomTick?.(aiId)
    } finally {
      setBusy(false)
    }
  }

  const openWindow = async (sessionId: string): Promise<void> => {
    const store = useAppStore.getState()
    await store.selectSession(sessionId)
    store.setChatViewMode('normal')
  }

  const plan = state.lastPlan
  const tick = state.lastTick
  const assignments = plan?.assignments ?? []
  const windows = state.executions ?? []

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto">
      <div className="flex items-center justify-between rounded-card border-2 border-border-subtle bg-bg-surface p-3">
        <div className="flex items-center gap-2 font-mono text-caption tracking-wider text-fg-muted">
          <Compass size={12} />
          {t('room.zone.plan')}
          <span
            className={`rounded-btn border border-border-subtle px-1 py-0 text-micro ${
              state.planner?.kind === 'preplan' ? 'text-accent' : 'text-fg-muted'
            }`}
            title={t('room.planner.hint')}
          >
            {state.planner?.kind === 'preplan' ? t('room.planner.preplan') : t('room.planner.self')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => void act('tick')}
            disabled={busy}
            className="rounded-btn border-2 border-border-subtle px-2 py-1 text-fg-muted active:scale-95 disabled:opacity-40"
            title={t('room.plan.actNow')}
          >
            <Zap size={12} />
          </button>
        </div>
      </div>

      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3">
        <div className="mb-2 flex items-center justify-between font-mono text-[11px] tracking-wider text-fg-muted">
          <span>{t('room.plan.lastPlan')}</span>
          {plan?.control && (
            <span className="rounded-btn border border-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-accent">
              control: {plan.control}
            </span>
          )}
        </div>
        {assignments.length === 0 ? (
          <div className="text-[11px] text-fg-muted">{plan?.note || t('room.plan.noPlan')}</div>
        ) : (
          <ol className="space-y-1 text-[11px] text-fg-secondary">
            {assignments.map((a, i) => (
              <li key={i}>
                {i + 1}.{' '}
                <span className="font-mono text-accent">{a.target === 'new' ? `新开：${a.title || ''}` : a.target}</span>{' '}
                — {a.instruction}
              </li>
            ))}
          </ol>
        )}
        {plan?.note && assignments.length > 0 && <div className="mt-2 text-[11px] text-fg-muted">{plan.note}</div>}
      </div>

      {/* 执行窗口列表：展示 queued/running/终态（不混淆状态），点击打开真实会话 */}
      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3">
        <div className="mb-2 flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-fg-muted">
          <AppWindow size={12} />
          {t('room.exec.title')}
        </div>
        {windows.length === 0 ? (
          <div className="text-[11px] text-fg-muted">{t('room.exec.empty')}</div>
        ) : (
          <div className="space-y-1.5">
            {windows.map((w) => (
              <button
                key={w.sessionId}
                type="button"
                onClick={() => void openWindow(w.sessionId)}
                title={t('room.exec.open')}
                className="group flex w-full items-start justify-between gap-2 rounded-btn border border-border-subtle px-2 py-1.5 text-left hover:border-accent"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11px] font-medium text-fg-secondary group-hover:text-accent">
                    {w.title || w.sessionId}
                  </div>
                  {w.lastInstruction && (
                    <div className="mt-0.5 line-clamp-1 text-[10px] text-fg-muted">{w.lastInstruction}</div>
                  )}
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className={w.running ? 'text-accent' : 'text-fg-muted'}>
                      {w.running ? t('room.exec.running') : w.lastStatus ? (ASSIGNMENT_STATUS_LABEL[w.lastStatus as AssignmentStatus] ?? w.lastStatus) : '空闲'}
                    </span>
                    {w.hasQueued && <span className="text-fg-muted">· {t('room.exec.queued')}</span>}
                  </div>
                </div>
                <ExternalLink size={11} className="mt-0.5 shrink-0 text-fg-muted group-hover:text-accent" />
              </button>
            ))}
          </div>
        )}
      </div>

      {tick && (
        <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3 text-[11px] text-fg-muted">
          {t('room.plan.lastTick')}：{tick.phase}
          {tick.mode ? ` · ${tick.mode}` : ''}
          {(tick.executions?.length ?? 0) > 0 ? ` · ${tick.executions?.length} ${t('room.plan.actions')}` : ''}
          {tick.error ? ` · ${tick.error}` : ''}
        </div>
      )}
    </div>
  )
}

/** 记忆区：分诊结果 + 采集视图 + 同构上下文说明。 */
export function MemoryZone({ state }: { state: RoomRuntimeSnapshot }) {
  const t = useT()
  const tick = state.lastTick

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto">
      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3">
        <div className="mb-2 flex items-center gap-2 font-mono text-caption tracking-wider text-fg-muted">
          <Brain size={12} />
          {t('room.zone.memory')}
        </div>
        <div className="text-[11px] text-fg-secondary">
          {tick?.mode ? (
            <>
              <span className="font-mono text-accent">
                {tick.mode === 'long-term' ? t('room.memory.longTerm') : t('room.memory.immediate')}
              </span>
              {tick.triageReason ? ` — ${tick.triageReason}` : ''}
            </>
          ) : (
            t('room.memory.noTriage')
          )}
        </div>
      </div>
      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3">
        <div className="mb-1 font-mono text-[11px] tracking-wider text-fg-muted">{t('room.collector.view')}</div>
        {state.collectorView ? (
          <div className="text-[11px] text-fg-secondary">
            <span className="font-mono text-accent">{state.collectorView.name}</span>
            {` · ${state.collectorView.scopes.join('/')} · ${state.collectorView.fields.join('、')}`}
          </div>
        ) : (
          <div className="text-[11px] text-fg-muted">{t('room.collector.viewDefault')}</div>
        )}
      </div>
      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3 text-[11px] text-fg-muted">
        {t('room.exec.hint')}
      </div>
      <div className="rounded-card border-2 border-border-subtle bg-bg-surface p-3 text-[11px] text-fg-muted">
        <div className="mb-1 font-mono tracking-wider">{t('room.memory.chain')}</div>
        {t('room.memory.chainHint')}
      </div>
    </div>
  )
}
