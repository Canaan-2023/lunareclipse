/**
 * 任务 6：撤回/删除后，沿续档链重算受影响的继承摘要。
 *
 * 场景：档案链 A → B → C（sourceId 链）。用户删除 A 里的一条消息后，A 的换档摘要 / B 的
 * inheritedSummary 仍包含被删内容（锚点会注入 B.inheritedSummary）。因此需要从变更档案出发，
 * 按层级顺序对每条边（parent → child）用 parent 的现有原文重新生成摘要，同时写回
 * parent.summary 与 child.inheritedSummary；生成完成前由调用方（layer）用
 * 「父档 inheritedSummary + 父档原文尾巴」兜底注入。
 */
import type { InternalSession } from '@shared/types'
import type { InternalSessionStore } from './internal-session-store'
import type { InheritancePlan } from './session-summarizer'

export interface SummaryChainEdge {
  parentId: string
  childId: string
}

/** 计算从 seeds 出发沿 sourceId 向下的全部边（BFS 顺序：先近后远，防环）。 */
export function collectSummaryChainEdges(
  summaries: Array<{ id: string; sourceId?: string }>,
  seedIds: readonly string[]
): SummaryChainEdge[] {
  const childrenOf = new Map<string, string[]>()
  for (const s of summaries) {
    if (!s.sourceId) continue
    const arr = childrenOf.get(s.sourceId)
    if (arr) arr.push(s.id)
    else childrenOf.set(s.sourceId, [s.id])
  }
  const edges: SummaryChainEdge[] = []
  const seenParent = new Set<string>()
  let frontier = Array.from(new Set(seedIds))
  while (frontier.length > 0) {
    const next: string[] = []
    for (const parentId of frontier) {
      if (seenParent.has(parentId)) continue
      seenParent.add(parentId)
      for (const childId of childrenOf.get(parentId) ?? []) {
        edges.push({ parentId, childId })
        next.push(childId)
      }
    }
    frontier = next
  }
  return edges
}

export interface SummaryRegenRunnerDeps {
  store: InternalSessionStore
  /** 用 parent 的当前原文重新生成摘要（失败返回 null） */
  summarize: (parent: InternalSession) => Promise<InheritancePlan | null>
  /** 某条边的处理结束（成功清 pending；失败保持 pending 走兜底） */
  onChildDone?: (childId: string, ok: boolean) => void
}

/**
 * 顺序执行受影响边的摘要重算；按 BFS 顺序保证父档先更新、子档再基于新内容重算。
 * 某个 parent 摘要生成失败时，其整条子树保留 pending（继续使用兜底注入），不阻塞其余分支。
 */
export async function runSummaryRegenChain(
  deps: SummaryRegenRunnerDeps,
  sid: string,
  edges: readonly SummaryChainEdge[]
): Promise<void> {
  const { store, summarize, onChildDone } = deps
  const failedParents = new Set<string>()
  for (const edge of edges) {
    if (failedParents.has(edge.parentId)) {
      failedParents.add(edge.childId)
      continue
    }
    const parent = store.get(sid, edge.parentId)
    const child = store.get(sid, edge.childId)
    if (!parent || !child) {
      // 父/子已被后续操作删除：无事可做
      onChildDone?.(edge.childId, true)
      continue
    }
    const plan = await summarize(parent)
    if (!plan) {
      console.warn(
        `[session] 受影响继承摘要重算失败（session=${sid}, parent=${edge.parentId}, child=${edge.childId}），继续用父档兜底注入`
      )
      failedParents.add(edge.parentId)
      failedParents.add(edge.childId)
      continue
    }
    const oldInherited = child.inheritedSummary ?? ''
    await store.update(sid, edge.parentId, { summary: plan.summary })
    await store.update(sid, edge.childId, {
      inheritedSummary: plan.summary,
      // 子档 summary 若仍是继承摘要初始值（未被手动改/未被再次换档覆盖），同步更新以保持索引一致
      ...(child.summary === oldInherited ? { summary: plan.summary } : {})
    })
    onChildDone?.(edge.childId, true)
  }
}