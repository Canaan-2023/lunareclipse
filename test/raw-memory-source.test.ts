/**
 * RAW 来源标记落盘（ADR-25 §3.5.1）契约测试。
 *
 * 为什么存在：0.52.38 只测了纯函数 `sourceHeaderLine`（拼行），**没测「写盘后头部真的有这行」**。
 * 而「来源标记可在 RAW 头部看到」是交接单 §7 要求**可复现验证**的交付项之一；
 * 本文件直接读落盘文件断言，锁住写入链路（含外部平台接入来源写入点口径 `source: 'messaging'`）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildDataPaths, resolveScopePaths } from '../electron/main/models/paths'
import { RawMemoryWriter } from '../electron/main/services/raw-memory-writer'
import { sourceOfSession, nonUserSpeakerLabel } from '../electron/main/services/raw-source'
import { createWriteRawMemoryForStream } from '../electron/main/api/raw-memory-for-stream'
import { runWithSessionScope } from '../electron/main/api/session-scope'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { UserStore } from '../electron/main/models/user-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage } from '@shared/types'

let tmp = ''
let paths = buildDataPaths('')

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'le-raw-source-'))
  paths = buildDataPaths(tmp)
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function makeWriter(): RawMemoryWriter {
  return new RawMemoryWriter(paths, () => ({ uid: 1, aiId: 2 }))
}

const TS = '2020-01-01T00:00:00.000Z'

describe('RawMemoryWriter：来源标记写进 RAW 头部', () => {
  it('带 source → 头部有「- 来源：…（可读名）」行（外部平台接入写入点口径）', () => {
    const w = makeWriter()
    const file = w.write('喂', '在的', [], TS, '甲', 'AI2', undefined, { source: 'messaging' })
    const text = readFileSync(file, 'utf-8')
    expect(text).toContain('- 来源：messaging（外部平台接入）')
    expect(text).toContain('## 用户（甲）')
    expect(text).toContain('## AI（AI2）')
  })

  it('自主轮次 source → 标为自主模式（与 A5 自主域判据同一枚举）', () => {
    const w = makeWriter()
    const file = w.write('x', 'y', [], TS, undefined, undefined, undefined, { source: 'autonomous' })
    expect(readFileSync(file, 'utf-8')).toContain('- 来源：autonomous（自主模式）')
  })

  it('不带 source → 不输出来源行（老文件格式兼容）', () => {
    const w = makeWriter()
    const file = w.write('x', 'y', [], TS)
    const text = readFileSync(file, 'utf-8')
    expect(text).not.toContain('- 来源：')
    expect(text).toContain('- 时间戳：')
  })

  it('落盘位置按 scope 分（memory/U{uid}/AI{aiId}/raw_memory）', () => {
    const w = makeWriter()
    const file = w.write('x', 'y', [], TS)
    const scoped = resolveScopePaths(paths, { uid: 1, aiId: 2 })
    expect(file.replace(/\\/g, '/')).toContain(scoped.rawMemory.replace(/\\/g, '/'))
  })
})

describe('任务 9：按 purpose/渠道判来源 + 触发人说话人标注', () => {
  it('purpose 优先于 sessionId 前缀（联系人自定义 sessionId 也能识别外部来源）', () => {
    expect(sourceOfSession('my-custom-contact-session', 'messaging')).toBe('messaging')
    expect(sourceOfSession('custom-friend-session', 'lan-direct')).toBe('lan-friend')
    expect(sourceOfSession('custom-room-session', 'lan-chat')).toBe('lan-group')
    expect(sourceOfSession('custom-board-session', 'publish-board')).toBe('lan-board')
    expect(sourceOfSession('custom-ai-session', 'ai-social')).toBe('ai-social')
    expect(sourceOfSession('room-autonomous-U1-AI1', 'room')).toBe('autonomous')
    // 无 purpose 时用前缀兜底；补上 msg_ 前缀
    expect(sourceOfSession('msg_feishu_p2p_ou_123')).toBe('messaging')
    expect(sourceOfSession('msg-feishu-group_abc')).toBe('messaging')
    expect(sourceOfSession('s_plain_user_session')).toBe('user-session')
    expect(sourceOfSession(undefined, 'cli')).toBe('user-session')
  })

  it('非用户会话说话人标注：外部联系人/群聊/局域网好友/群聊/AI 社交/自主轮次', () => {
    expect(nonUserSpeakerLabel('messaging', 'msg_feishu_p2p_ou_123', '张三')).toBe('外部联系人 张三，经飞书')
    expect(nonUserSpeakerLabel('messaging', 'msg_feishu_group_oc_9')).toBe('外部群聊 oc_9，经飞书')
    expect(nonUserSpeakerLabel('messaging', 'custom-sid', '群英会')).toBe('外部联系人 群英会，经飞书')
    expect(nonUserSpeakerLabel('lan-friend', 'lan-direct-chat-42-1')).toBe('局域网好友（UID=42）')
    expect(nonUserSpeakerLabel('lan-group', 'lan-chat-room-g9')).toBe('局域网群聊成员（聊天室 g9）')
    expect(nonUserSpeakerLabel('lan-board', 'lan-publish-board-a1')).toBe('局域网公示板')
    expect(nonUserSpeakerLabel('ai-social', 'ai-social-8-2')).toBe('其他 AI（UID=8，AI=2）')
    expect(nonUserSpeakerLabel('autonomous', 'room-autonomous-U1-AI1')).toBe('自主模式轮次')
  })

  it('headless 轮次（ALS sessionId/purpose）写入 RAW：来源正确、说话人写入 ## 用户（...）且保留前缀', () => {
    const calls: unknown[][] = []
    const fakeWriter = {
      write: (...args: unknown[]) => {
        calls.push(args)
        return 'ok.md'
      }
    } as unknown as RawMemoryWriter
    const cfg = {
      get: () => ({
        aiName: '月蚀',
        messaging: {
          contacts: [
            { id: 'ou_123', name: '张三', type: 'p2p', sessionId: 'custom-contact-session' }
          ]
        }
      })
    } as unknown as ConfigStore
    const userStore = {
      getCurrentUser: () => ({ UID: 1, 用户名: '机主' })
    } as unknown as UserStore
    const serverCtx = {
      sessionId: undefined,
      getInternalSessionStore: () => ({ list: () => [] })
    } as unknown as ToolContext
    const write = createWriteRawMemoryForStream({
      rawMemoryWriter: fakeWriter,
      activationContentRef: { current: null },
      configStore: cfg,
      userStore,
      dataPaths: paths,
      resolveSessionAiId: () => 1,
      serverCtx
    })
    const msgs: ChatMessage[] = [{ id: 'u1', role: 'user', content: '飞书里问的问题', createdAt: 1 }]
    // headless 通道不写全局 serverCtx.sessionId，而是靠 ALS 作用域把 sessionId/purpose 传进来
    return runWithSessionScope({ sessionId: 'custom-contact-session', purpose: 'messaging' }, async () => {
      write(false, '在的', false, msgs)
      expect(calls).toHaveLength(1)
      const args = calls[0]
      // 参数顺序：... userLabel, aiLabel, scope, opts, sessionId, hasInternalSession
      expect(args[4]).toBe('外部联系人 张三，经飞书')
      expect(args[7]).toMatchObject({ source: 'messaging' })
      expect(args[8]).toBe('custom-contact-session')
      expect(args[9]).toBe(false)
    })
  })
})
