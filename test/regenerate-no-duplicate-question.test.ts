/**
 * 重新生成时本轮问题只发一次。
 *
 * 为什么存在：重新生成走的是「把 assistant 清空、把到此为止的消息再发一遍」，
 * 那条 user 消息在上一轮已经写进内部会话档案。锚点历史里有它，请求尾部又把它当本轮
 * user 再放一遍 → 模型收到同一个问题两次，回答会开始复读或自问自答。
 * 作用：钉住 buildInjectedMessages 的内部会话分支——锚点里与本轮 user 同一个 id 的条目
 * （含 parent_tail_ 前缀的续档尾巴副本）必须被剔除，最终只剩一份。
 */
import { describe, it, expect } from 'vitest'
import { createBuildInjectedMessages } from '../electron/main/api/injected-messages'
import type { ChatMessage, SessionContext } from '@shared/types'

function makeBuild() {
  return createBuildInjectedMessages({
    configStore: {
      getEffective: () => ({ contextWindow: { mode: 'off', pairs: 10, chars: 0, tokensMode: false }, governance: {} })
    } as never,
    hookManager: { isLoaded: () => false, run: async () => ({ action: 'continue' }) } as never,
    segments: []
  })
}

function sessionContext(anchorMessages: ChatMessage[]): SessionContext {
  return {
    internal: { id: 'int-1', ownerSessionId: 'sess-1', title: '档' } as never,
    anchorMessages
  }
}

describe('内部会话分支：本轮 user 不重复注入', () => {
  it('锚点里已有同 id 的 user → 只在尾部保留一份', async () => {
    const build = makeBuild()
    // 重新生成：请求里去掉正在重生成的 assistant（a2），以内会话档案里仍有 u2 与 a2
    const ctx = sessionContext([
      { id: 'u1', role: 'user', content: '第一问', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '第一答', createdAt: 2 },
      { id: 'u2', role: 'user', content: '第二问', createdAt: 3 },
      { id: 'a2', role: 'assistant', content: '', createdAt: 4 }
    ])
    const out = await build(
      [
        { id: 'u1', role: 'user', content: '第一问', createdAt: 1 },
        { id: 'a1', role: 'assistant', content: '第一答', createdAt: 2 },
        { id: 'u2', role: 'user', content: '第二问', createdAt: 3 }
      ] as never,
      'sess-1',
      ctx
    )
    const asks = out.filter((m) => m.role === 'user' && m.content === '第二问')
    expect(asks).toHaveLength(1)
    // 唯一那份在尾部（本轮 user 的位置），不在锚点历史中间
    expect(out[out.length - 1].content).toBe('第二问')
    // 上一轮回答仍留在历史里
    expect(out.filter((m) => m.content === '第一答')).toHaveLength(1)
  })

  it('续档父档尾巴里的副本（parent_tail_<id>）同样剔除', async () => {
    const build = makeBuild()
    const ctx = sessionContext([
      { id: 'u1', role: 'user', content: '第一问', createdAt: 1 },
      { id: 'parent_tail_u2', role: 'user', content: '第二问', createdAt: 3 }
    ])
    const out = await build(
      [
        { id: 'u1', role: 'user', content: '第一问', createdAt: 1 },
        { id: 'u2', role: 'user', content: '第二问', createdAt: 3 }
      ] as never,
      'sess-1',
      ctx
    )
    expect(out.filter((m) => m.role === 'user' && m.content === '第二问')).toHaveLength(1)
    expect(out[out.length - 1].id).toBe('u2')
  })

  it('锚点里没有同 id 的历史（首次发问）→ 锚点原样保留', async () => {
    const build = makeBuild()
    const ctx = sessionContext([{ id: 'u1', role: 'user', content: '第一问', createdAt: 1 }])
    const out = await build(
      [
        { id: 'u1', role: 'user', content: '第一问', createdAt: 1 },
        { id: 'a1', role: 'assistant', content: '第一答', createdAt: 2 },
        { id: 'u2', role: 'user', content: '第二问', createdAt: 3 }
      ] as never,
      'sess-1',
      ctx
    )
    expect(out.filter((m) => m.content === '第一问')).toHaveLength(1)
    expect(out.filter((m) => m.content === '第二问')).toHaveLength(1)
  })
})
