/**
 * sub-agent-engine / async-delegation.ts
 * 异步委托

 * 核心价值：子 agent 后台跑，父对话不阻塞——这是月蚀子 agent"性能差"的解药。
 * 配套机制：
 * 1. dispatchAsync：后台启动子 agent，立即返回委托记录
 * 2. 完成事件推送（EventEmitter）：父对话监听 'completed'/'failed'/'interrupted'
 * 3. 生命周期查询：listActive / get
 * 4. 中断/引导透传
 * 5. 持久化恢复：崩溃后 recoverAbandoned（遗留委托不续跑但留痕）

* 与 engine.ts 的关系：engine 提供核心机制（注册表/心跳），本文件提供
 * 异步调度层（把子 agent 跑在独立 Promise 里，不阻塞调用方）。
 * 注意：不做工具级审批（工具高危拦截由 run_command 的 security-engine 承担，
 * 引擎级 ApprovalManager 未接线，见 engine.ts 留存说明）。
 */

import { EventEmitter } from 'events';
import { existsSync, readFileSync } from 'fs';
import {
  SubAgentRegistry,
  HeartbeatMonitor,
  IterationBudget,
} from './engine';
import { dynamicSubAgentPool } from '../../performance/dynamic-pool';
import type { RuntimeStore } from '../../runtime/runtime-store';
import type { RunStatus } from '@shared/runtime/run';

// ==================== 类型定义 ====================

/** 委托记录 */
export interface DelegationRecord {
  id: string;
  parentId: string | null;
  task: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'timed_out';
  startedAt: number;
  finishedAt?: number;
  result?: string;
  error?: string;
  /** 迭代预算：跨轮累计已用 / 上限 */
  iterationsUsed?: number;
  maxIterations?: number;
}

/** 执行器签名——由月蚀侧注入（llmClient.streamWithTools 的封装） */
export type SubAgentRunner = (
  record: DelegationRecord,
  signal: AbortSignal,
  budget: IterationBudget,
) => Promise<string>;

/** 异步委托管理器配置 */
export interface AsyncDelegationOptions {
  runner: SubAgentRunner;
  /** 心跳监控配置 */
  heartbeatTimeoutMs?: number;
  /** 旧委托 JSON 持久化路径（ADR-50 起**只读**：仅崩溃恢复/导入读取，绝不再写该文件） */
  persistencePath?: string;
  /** 统一运行时库（B2 起提供即把委托投影为 Task/Run，替代 JSON 全量快照） */
  runtime?: RuntimeStore;
  /** 若委托属于某个 Mission（Mission.id === 委托 id），返回该 Mission Task id 以便归到同一任务下 */
  resolveTaskId?: (delegationId: string) => string | undefined;
}

// ==================== 事件 ====================

export interface AsyncDelegationEvents {
  completed: (record: DelegationRecord) => void;
  failed: (record: DelegationRecord, error: string) => void;
  interrupted: (record: DelegationRecord) => void;
  timed_out: (record: DelegationRecord) => void;
}

// ==================== 管理器 ====================

export class AsyncDelegationManager {
  private registry: SubAgentRegistry;
  private monitor: HeartbeatMonitor;
  private runner: SubAgentRunner;
  private persistencePath?: string;
  private emitter = new EventEmitter();
  private records = new Map<string, DelegationRecord>();
  /** 进行中的 abort 控制器：中断/超时用 */
  private controllers = new Map<string, AbortController>();
  private readonly runtime?: RuntimeStore;
  private readonly resolveTaskId?: (delegationId: string) => string | undefined;
  private segmentSeqById = new Map<string, number>();
  private currentRunIdById = new Map<string, string>();

  constructor(registry: SubAgentRegistry, opts: AsyncDelegationOptions) {
    this.registry = registry;
    this.runner = opts.runner;
    this.persistencePath = opts.persistencePath;
    this.runtime = opts.runtime;
    this.resolveTaskId = opts.resolveTaskId;
    this.monitor = new HeartbeatMonitor(registry, {
      timeoutMs: opts.heartbeatTimeoutMs ?? 300_000,
      onTimeout: (agent) => {
        const record = this.records.get(agent.id);
        if (!record) return;
        const ctrl = this.controllers.get(agent.id);
        ctrl?.abort();
        record.status = 'timed_out';
        record.finishedAt = Date.now();
        record.error = agent.note ?? 'heartbeat timeout';
        this.emitter.emit('timed_out', record);
        this.persistOne(record);
      },
    });
    this.monitor.start();
    // ADR-50：删除原 30s 周期性 JSON 全量落盘定时器（每次状态变更已原子事务写入 RuntimeStore）。
    // 构造时若启用 runtime，把非终态遗留 subagent Run 标为中断投影（进程刚启动，本进程没有它们的 controller）。
    this.recoverRuntimeLeftovers();
  }

  private recoverRuntimeLeftovers(): void {
    if (!this.runtime) return;
    try {
      for (const r of this.runtime.listNonTerminalRuns('subagent')) {
        if (this.controllers.has(r.meta?.delegationId as string)) continue;
        this.runtime.syncProjectedRun({
          id: r.id,
          idempotencyKey: r.idempotencyKey,
          sessionId: r.sessionId,
          kind: 'subagent',
          inputRef: r.inputRef,
          status: 'cancelled',
          ...(r.taskId ? { taskId: r.taskId } : {}),
          endReason: 'process-restarted',
          meta: { ...(r.meta ?? {}), externalTruth: true }
        });
      }
    } catch (err) {
      console.error('[async-delegation] 清理遗留运行投影失败:', err);
    }
  }

  // ----- 事件订阅（父对话用） -----

  on<K extends keyof AsyncDelegationEvents>(event: K, listener: AsyncDelegationEvents[K]): void {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
  }

  off<K extends keyof AsyncDelegationEvents>(event: K, listener: AsyncDelegationEvents[K]): void {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
  }

  // ----- 调度 -----

  /**
   * 异步委托：后台启动子 agent，立即返回记录 id。
   * 父对话不阻塞；完成/失败/中断通过事件通知。
   * @param task 任务描述
   * @param parentId 父 id
* @param maxIterations 迭代预算上限（2026-10-02 默认取消：MAX_SAFE_INTEGER 表示不限制；JSON 持久化不能用 Infinity，否则读回成 null 破坏预算判定）
    * @param explicitId 显式任务 id（①④：长期 mission 复用同一 id，跨段累计预算/失败计数）
    */
  dispatch(task: string, parentId: string | null = null, maxIterations = Number.MAX_SAFE_INTEGER, explicitId?: string): string {
    const id = explicitId && explicitId.trim() ? explicitId.trim() : `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const record: DelegationRecord = {
      id,
      parentId,
      task,
      status: 'running',
      startedAt: Date.now(),
      iterationsUsed: 0,
      maxIterations,
    };
    this.records.set(id, record);
    const seg = (this.segmentSeqById.get(id) ?? 0) + 1;
    this.segmentSeqById.set(id, seg);
    this.currentRunIdById.set(id, `subrun_${id}_${seg}`);
    this.persistOne(record);

    // 注册到心跳注册表（诊断/生命周期查询可见）
    this.registry.register({
      id,
      parentId,
      status: 'running',
      task,
      prompt: task,
      createdAt: Date.now(),
      lastHeartbeat: Date.now(),
      childIds: [],
    });

    const ctrl = new AbortController();
    this.controllers.set(id, ctrl);
    this.monitor.registerAbort(id, () => ctrl.abort());
    const budget = new IterationBudget(maxIterations);

    void this.runBackground(record, ctrl, budget);
    return id;
  }

  private async runBackground(record: DelegationRecord, ctrl: AbortController, budget: IterationBudget): Promise<void> {
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    // 是否成功获得全局调度槽位：只有 acquire 成功才允许 release，防止未占槽时误放行排队任务
    let admittedSlot = false;
    try {
      heartbeatTimer = setInterval(() => {
        this.registry.heartbeat(record.id);
      }, 10_000);

      // 全局动态调度器排队：与同步 SubAgentManager 共享同一并发预算（dynamicSubAgentPool
      // 随当前设备参数 + 实时负载自动收放上限），机器资源（CPU/内存）不足时按 FIFO
      // 等待空位而不是直接叠加并发打爆机器。
      // 为什么在启动后、执行前：dispatch 只登记不阻塞（后台任务的卖点），
      // 真正占资源的是 runner（LLM 流式会话 + 工具进程），所以在跑执行器前申请槽位。
      // 排队期间被 interrupt（ctrl.signal abort）时 acquire 返回 false：按中断处理，
      // 不进执行器、不占槽位，由下方 ctrl.signal.aborted 分支统一收尾。
      admittedSlot = await dynamicSubAgentPool.acquire(ctrl.signal);
      if (!admittedSlot) {
        // 排队中被中断：interrupt()/心跳超时已同步置状态并发过事件（interrupted/timed_out），
        // 这里只做资源清理，不再重复 emit，也不覆盖 timeout 语义。
        // 仅当外部发起中断时未落状态（防御性兜底，正常流程不会走到）才自置 interrupted。
        if (record.status === 'running') {
          record.status = 'interrupted';
          record.finishedAt = Date.now();
          this.emitter.emit('interrupted', record);
        }
        this.registry.unregister(record.id);
        this.controllers.delete(record.id);
        this.persistOne(record);
        return;
      }

      const result = await this.runner(record, ctrl.signal, budget);

      if (ctrl.signal.aborted) {
        // 中断由 interrupt()/心跳超时前置处理：它们已置最终状态并 emit 事件，
        // 这里只清理资源。仅当状态仍是 running（防御性兜底）时才自置 interrupted 补发事件。
        if (record.status === 'running') {
          record.status = 'interrupted';
          record.finishedAt = Date.now();
          this.emitter.emit('interrupted', record);
        }
        this.registry.unregister(record.id);
        this.controllers.delete(record.id);
        this.persistOne(record);
        return;
      }
      record.iterationsUsed = budget.usedCount;
      if (budget.exhausted && record.status !== 'completed') {
        record.status = 'interrupted';
        record.finishedAt = Date.now();
        record.error = 'iteration_budget_exhausted';
        this.registry.unregister(record.id);
        this.controllers.delete(record.id);
        this.persistOne(record);
        this.emitter.emit('interrupted', record);
        return;
      }

      record.status = 'completed';
      record.result = result;
      record.iterationsUsed = budget.usedCount;
      record.finishedAt = Date.now();
      this.registry.complete(record.id, result);
      this.controllers.delete(record.id);
      // 先通知、后持久化（2026-10-17 复验轮修复）：
      // 原顺序为 persist() → emit('completed')，而 persist 的 .tmp→rename 在 Windows 文件锁下
      // 可能抛 EPERM——那样"已完成"这一结论**永远传达不到上层**（事件被跳过），
      // 上层（mission 编排）于是看不到成功、只看到失败计数，最终误判 blocked。
      // 持久化是副作用：其失败只能记录，不能阻断完成通知。
      this.emitter.emit('completed', record);
      this.persistOne(record);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record.iterationsUsed = budget.usedCount;
      record.finishedAt = Date.now();
      this.controllers.delete(record.id);
      if (ctrl.signal.aborted) {
        // 中断由 interrupt()/心跳超时前置处理并已 emit；这里只清理，不重复发事件
        this.registry.unregister(record.id);
        this.persistOne(record);
        return;
      }
      // 非中止的运行时错误 = 真实失败：置 failed 并通知监听方
      //
      // 2026-10-17（0.52.9 复验轮修复）：**已完成的任务不得被改判为 failed**。
      // 上方 completed 分支先置 record.status='completed'，随后才 `registry.complete` + `persist()`；
      // 若这两步抛错（典型：persist 的 .tmp→rename 在 Windows 文件锁下抛 EPERM），会落进本 catch
      // 并把一次**成功**改判为 failed → 上层按失败计数（mission attemptCount+1），
      // 两次即 blocked。这正是 mission-orchestration 偶发 `expected 'done' to be 'blocked'` 的根因
      // （该用例 runner 只可能抛一次错，第二次"失败"只能来自本路径）。
      // 语义：执行器已成功 → 收尾（持久化/注册表）故障属副作用故障，只能记录，不能改判结论。
      if (record.status === 'completed') {
        console.error(
          `[async-delegation] 任务 ${record.id} 已完成，但收尾（持久化/注册）失败，保持 completed 不改判: ${msg}`
        )
        return
      }
      record.status = 'failed';
      record.error = msg;
      this.registry.fail(record.id, msg);
      this.persistOne(record);
      this.emitter.emit('failed', record, msg);
    } finally {
      // 释放全局调度槽位：无论成功/失败/中断/超时，执行器结束后必须放行队首排队任务
      if (admittedSlot) dynamicSubAgentPool.release();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
  }

  // ----- 控制 -----

  /** 中断指定子 agent：abort 其 AbortController 并解除监控注册 */
  interrupt(id: string, reason = 'user interrupt'): boolean {
    const record = this.records.get(id);
    if (!record || record.status !== 'running') return false;
    const ctrl = this.controllers.get(id);
    ctrl?.abort();
    this.monitor.unregisterAbort(id);
    record.status = 'interrupted';
    record.finishedAt = Date.now();
    record.error = reason;
    this.persistOne(record);
    this.emitter.emit('interrupted', record);
    return true;
  }

  /** 引导子 agent 调整方向：向 registry 记录写入 [STEER] 方向注入信号 */
  steer(id: string, message: string): boolean {
    const record = this.records.get(id);
    if (!record || record.status !== 'running') return false;
    const agent = this.registry.get(id);
    if (!agent || agent.status !== 'running') return false;
    agent.note = `[STEER] ${message}`;
    this.persistOne(record);
    return true;
  }

  /** 中断全部活跃子 agent（父对话关闭/崩溃恢复前调用） */
  interruptAll(): void {
    for (const record of this.records.values()) {
      if (record.status === 'running') {
        this.interrupt(record.id, 'parent shutdown');
      }
    }
  }

  // ----- 查询 -----

  get(id: string): DelegationRecord | undefined {
    return this.records.get(id);
  }

  listActive(): DelegationRecord[] {
    return [...this.records.values()].filter((r) => r.status === 'running');
  }

  listAll(): DelegationRecord[] {
    return [...this.records.values()];
  }

  // ----- 持久化与恢复 -----

  /**
   * ADR-50：单条委托增量投影到 RuntimeStore（Task + 当前段 Run），替代旧的全量 JSON .tmp→rename 快照。
   * 内部自捕获异常：持久化失败绝不改判 `completed` 状态，也绝不阻断事件派发（沿用 2026-10-17 的 EPERM 教训）。
   */
  private persistOne(record: DelegationRecord): void {
    if (!this.runtime) return;
    try {
      let runId = this.currentRunIdById.get(record.id);
      if (!runId) {
        const seg = (this.segmentSeqById.get(record.id) ?? 0) || 1;
        this.segmentSeqById.set(record.id, seg);
        runId = `subrun_${record.id}_${seg}`;
        this.currentRunIdById.set(record.id, runId);
      }
      const mapped: RunStatus =
        record.status === 'completed'
          ? 'succeeded'
          : record.status === 'running'
            ? 'running'
            : record.status === 'interrupted'
              ? 'cancelled'
              : 'failed';
      const missionTaskId = this.resolveTaskId?.(record.id);
      const taskId = missionTaskId ?? `deleg_${record.id}`;
      const taskStatus =
        mapped === 'running' ? 'active' : mapped === 'succeeded' ? 'done' : mapped === 'failed' ? 'blocked' : 'cancelled';
      const existingTask = missionTaskId ? null : this.runtime.getTask(taskId);
      this.runtime.upsertTask({
        id: taskId,
        ownerSessionId: existingTask?.ownerSessionId ?? record.parentId ?? `subagent:${record.id}`,
        title: existingTask?.title ?? record.task.slice(0, 120),
        goalRef: existingTask?.goalRef ?? `delegation:${record.id}`,
        status: taskStatus as 'active' | 'done' | 'blocked' | 'cancelled',
        meta: { ...(existingTask?.meta ?? {}), source: missionTaskId ? existingTask?.meta?.source ?? 'mission' : 'delegation', delegationId: record.id }
      });
      const prevRun = this.runtime.getRun(runId);
      this.runtime.syncProjectedRun({
        id: runId,
        idempotencyKey: `delegation-segment:${runId}`,
        sessionId: record.parentId || `subagent:${record.id}`,
        taskId,
        kind: 'subagent',
        inputRef: `delegation:${record.id}`,
        status: mapped,
        createdAt: record.startedAt,
        ...(record.finishedAt !== undefined ? { endedAt: record.finishedAt } : {}),
        ...(prevRun?.startedAt !== undefined ? { startedAt: prevRun.startedAt } : record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
        ...(record.error ? { endReason: record.error } : record.status === 'completed' ? { endReason: 'completed' } : {}),
        ...(record.result ? { resultRef: `delegation:${record.id}:result` } : {}),
        meta: {
          externalTruth: true,
          delegationId: record.id,
          legacyStatus: record.status,
          iterationsUsed: record.iterationsUsed ?? 0,
          maxIterations: record.maxIterations ?? Number.MAX_SAFE_INTEGER,
          ...(record.result ? { resultPreview: record.result.slice(0, 300), resultChars: record.result.length } : {}),
          ...(record.error ? { error: record.error } : {})
        }
      });
    } catch (err) {
      console.error(`[async-delegation] Run 投影持久化失败（不改变委托结论 ${record.status}）:`, err);
    }
  }

/**
   * 崩溃恢复：读取旧持久化 JSON（只读，不改写原文件），把 running 的标记为 interrupted 并投影到 RuntimeStore。
   */
  recoverAbandoned(): DelegationRecord[] {
    if (!this.persistencePath) return [];
    if (!existsSync(this.persistencePath)) return [];
    const raw = readFileSync(this.persistencePath, 'utf-8');
    const saved = JSON.parse(raw) as DelegationRecord[];
    const abandoned: DelegationRecord[] = [];
    for (const rec of saved) {
      if (rec.status === 'running') {
        rec.status = 'interrupted';
        rec.finishedAt = Date.now();
        rec.error = 'recovered after crash (abandoned delegation)';
        abandoned.push(rec);
      }
      this.records.set(rec.id, rec);
      this.persistOne(rec);
    }
    return abandoned;
  }

  /** 关闭管理器：停心跳监控、中断全部（各次中断已即时投影到 RuntimeStore，无需周期定时器） */
  dispose(): void {
    this.monitor.stop();
    this.interruptAll();
  }
}
