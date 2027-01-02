/**
 * @category 安全
 * @summary 权限层审计落点：JSONL 追加写 + 尾部读取
 *
 * 为什么存在：交接单 §0 要求「全量审计」——T0 拒绝、T1 未授予拒绝、T1 越界拒绝、以及每次放行
 * 都必须可回溯。裁决层只负责产出 AuditEntry，落点独立成模块，使裁决保持纯逻辑可测。
 *
 * 什么作用：提供文件 sink（JSONL 追加）、内存 sink（测试用）与尾部读取（UI 审计视图用）。
 *
 * 不删理由：删掉即审计退回「只 console.log」，而 console 不落盘、不可回溯、分发包里也读不到。
 *
 * 写策略：`appendFileSync` 追加单行 JSON（追加型、非读改写覆盖，不适用 CODE-RULES §3.8 的
 * 原子写收敛规则——该规则针对「写临时文件再 rename 覆盖记录型文件」的形态）。
 * 写入失败一律吞掉：审计是旁路，绝不能因为它写不进去而改变裁决结果或阻断动作。
 *
 * 留存策略（用户 2026-12-27 定）：**只留存本次运行**。启动清空 + 退出清空（见 `clearAuditLog`），
 * 界面上看到的永远只有「本次开启之后」发生的事；不再跨运行累积成长期台账。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import type { AuditEntry, AuditSink } from '@shared/types/permission'
import { getAppAnchor } from '../../utils/app-root'

/**
 * 默认审计文件路径：`<锚点>/data/security/audit.jsonl`。
 * 为什么是单源函数：权限层的两个装配点（`bootstrap/assembly-ipc.ts` 的 `security:listAudit` 读取、
 * 路由栈 `routing/routing-stack.ts` 的审计落点）必须指向同一文件，各写一份必然漂移。
 * `data/` 不进包（CODE-RULES §3.4），锚点派生保证随程序整体搬迁。
 */
export function defaultAuditFilePath(): string {
  return join(getAppAnchor(), 'data', 'security', 'audit.jsonl')
}

/** 文件 sink：把每条审计以一行 JSON 追加到 filePath（目录不存在则先建）。 */
export function createFileAuditSink(filePath: string): AuditSink {
  return (entry: AuditEntry): void => {
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf-8')
    } catch {
      /* 审计写入失败不影响裁决（见文件头「写策略」） */
    }
  }
}

/** 内存 sink：测试用。`entries` 为实时数组（按写入顺序）。 */
export function createMemoryAuditSink(): { sink: AuditSink; entries: AuditEntry[] } {
  const entries: AuditEntry[] = []
  return {
    sink: (entry) => {
      entries.push(entry)
    },
    entries
  }
}

/**
 * 读取审计尾部 limit 条（最近的在最后）。
 * 文件不存在返回空数组；损坏行跳过（审计文件被外部截断/写入中断时不整体失败）。
 */
export function readAuditTail(filePath: string, limit = 200): AuditEntry[] {
  if (!existsSync(filePath)) return []
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch {
    return []
  }
  const lines = raw.split('\n').filter((l) => l.trim().length > 0)
  const tail = lines.slice(-Math.max(0, limit))
  const out: AuditEntry[] = []
  for (const line of tail) {
    try {
      out.push(JSON.parse(line) as AuditEntry)
    } catch {
      /* 跳过损坏行 */
    }
  }
  return out
}

/**
 * 清空审计文件（**按次运行留存**策略的唯一实现）。
 *
 * 为什么存在：用户要求「限制 → 审计」只显示**本次开启后**的记录，关闭程序后自动清理。
 * 审计因此退化为「本次运行的调试尾巴」而不是长期台账：启动时清空一次（保证界面上看到的
 * 一定来自本次运行，崩溃残留的上一轮记录也不会混进来），退出链最后一步再清一次
 * （不留文件在磁盘上）。读取侧（`security:listAudit` → `readAuditTail`）无需时间过滤，
 * 因为文件里本来就只会有本次运行的条目。
 *
 * 为什么不必做时间戳过滤：文件级清空比对每条条目比对 `ts >= 运行开始时间` 简单且不可绕过——
 * 时间戳由各写入方给出，一旦时钟回拨或某处传了旧值，过滤就会把记录藏起来而文件里仍有残留。
 *
 * 失败一律吞掉（含文件不存在）：清理是旁路，绝不能因为删文件失败而阻断启动或退出。
 * 多开实例共用同一锚点时，后启动的实例会清掉先启动实例的尾巴——审计按「本次运行」定义，
 * 这个行为与语义一致。
 */
export function clearAuditLog(filePath: string = defaultAuditFilePath()): void {
  try {
    if (!existsSync(filePath)) return
    unlinkSync(filePath)
  } catch {
    /* 审计清理失败不影响启动/退出（见函数头） */
  }
}
