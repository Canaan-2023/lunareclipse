/**
 * 任务 7 回归：工具记录与附件元数据进内部会话上下文
 * - 工具记录：工具名 + 关键参数 + 成败 + 简短结果，≤200 字/条、≤1500 字/轮，过 redactSecrets
 * - persistTurn 写入 toolNote；注入时作为 assistant 之后的 system 附注，不拼进正文
 * - 带附件用户消息入档追加「附件名 + 路径」，不存附件内容
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, rmSync } from 'fs'
import { buildToolTurnNote, formatToolKeyArgs, userContentWithAttachments } from '../electron/main/services/turn-notes'
import { persistTurn } from '../electron/main/api/stream/persistence'
import { createInternalSessionLayer, type InternalSessionJob } from '../electron/main/api/internal-session'
import { InternalSessionStore } from '../electron/main/services/internal-session-store'
import type { ConfigStore } from '../electron/main/api/config-store'
import type { SessionStore } from '../electron/main/api/session-store'
import type { ToolContext } from '../electron/main/tools/base-tool'
import type { ChatMessage } from '@shared/types'

const OWNER = 'sess_task7_owner'
const TEST_DIR = join(tmpdir(), `tool-context-notes-${process.pid}-${Date.now()}`)

beforeEach(() => mkdirSync(TEST_DIR, { recursive: true }))
afterEach(() => rmSync(TEST_DIR, { recursive: true, force: true }))

describe('任务 7：turn-notes 格式化', () => {
  it('关键参数优先取路径/命令/查询词并脱敏；成败与结果可辨', () => {
    expect(formatToolKeyArgs({ path: 'D:/work/a.ts', extra: 1 })).toBe('path=D:/work/a.ts')
    const note = buildToolTurnNote([
      { name: 'read_file', args: { path: 'D:/work/secret.ts' }, ok: true, result: '文件内容 20 行' },
      { name: 'run_command', args: { command: 'npm test' }, ok: false, result: JSON.stringify({ ok: false, error: 'exit code 1' }) },
      { name: 'search', args: { query: 'sk-abcdefghijklmnopqrstuv' }, result: 'ok' }
    ])
    expect(note).toContain('read_file 成功')
    expect(note).toContain('path=D:/work/secret.ts')
    expect(note).toContain('run_command 失败')
    expect(note).toContain('command=npm test')
    expect(note).toContain('exit code 1')
    expect(note).not.toContain('sk-abcdefghijklmnopqrstuv')
    expect(note).toContain('[REDACTED:API_KEY]')
  })

  it('单条 ≤200 字，整轮 ≤1500 字', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      name: 'read_file',
      args: { path: `D:/work/file_${i}.ts` },
      ok: true,
      result: 'x'.repeat(500)
    }))
    const note = buildToolTurnNote(many)
    expect(note.length).toBeLessThanOrEqual(1500)
    for (const line of note.split('\n').slice(1)) {
      expect(line.length).toBeLessThanOrEqual(200)
    }
    const one = buildToolTurnNote([{ name: 'read_file', args: { path: 'a' }, result: 'y'.repeat(500) }])
    expect(one.split('\n')[1].length).toBeLessThanOrEqual(200)
  })

  it('附件入档只加附件名和路径，不含二进制/dataUrl', () => {
    const text = userContentWithAttachments('请总结附件', [
      { name: '报告.pdf', path: 'D:/files/报告.pdf', size: 100, type: 'application/pdf', dataUrl: 'data:application/pdf;base64,SECRET_BINARY' }
    ])
    expect(text).toContain('请总结附件')
    expect(text).toContain('报告.pdf')
    expect(text).toContain('D:/files/报告.pdf')
    expect(text).not.toContain('SECRET_BINARY')
    expect(text).not.toContain('data:application/pdf')
  })
})

describe('任务 7：落盘与注入', () => {
  it('persistTurn 从工具行生成 toolNote 交给内部会话队列（含参数与成败）', () => {
    const jobs: InternalSessionJob[] = []
    const rows = {
      finalizeTurn: () => [
        {
          kind: 'toolCall', rowId: 1, turnId: 't1', createdAt: 1, createdAtSeq: 1,
          toolCallId: 'c1', toolName: 'read_file', status: 'success',
          input: { path: 'D:/work/a.ts' }, output: { text: 'export const x = 1' }
        },
        {
          kind: 'toolCall', rowId: 2, turnId: 't1', createdAt: 2, createdAtSeq: 2,
          toolCallId: 'c2', toolName: 'run_command', status: 'error',
          input: { command: 'npm test' }, error: { code: 'tool_error', message: '测试失败' }
        }
      ]
    }
    persistTurn({
      sessionId: OWNER,
      messageId: 'm_ai_1',
      messages: [{ id: 'm_u1', role: 'user', content: '读文件并跑测试', createdAt: 1 }],
      activation: false,
      fullOutput: '已完成检查',
      fullReasoning: '',
      isRepeatTurn: false,
      activeInternalContext: { sessionId: OWNER, internalId: 'is_1' },
      activationContentRef: { current: null },
      rows: rows as never,
      sessionStore: { saveMessages: () => {} } as unknown as SessionStore,
      enqueueInternalSessionJob: (_sid, _iid, job) => { jobs.push(job) }
    })
    expect(jobs).toHaveLength(1)
    const note = jobs[0].toolNote ?? ''
    expect(note).toContain('read_file 成功')
    expect(note).toContain('path=D:/work/a.ts')
    expect(note).toContain('run_command 失败')
    expect(note).toContain('command=npm test')
    expect(note).toContain('测试失败')
    // 不拼进 assistant 正文
    expect(jobs[0].aiMsg.content).toBe('已完成检查')
  })

  it('内部会话入档与注入：附件名/路径写入 user 消息，工具记录紧跟 assistant 以 system 附注注入', async () => {
    const root = join(TEST_DIR, 'root')
    const dataDir = join(TEST_DIR, 'sessions')
    mkdirSync(join(root, '.memory_workflow'), { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const store = new InternalSessionStore(() => dataDir)
    const layer = createInternalSessionLayer({
      configStore: { get: () => ({ llm: { model: 'qwen2.5-72b-instruct' } }) } as unknown as ConfigStore,
      sessionStore: { getDir: () => dataDir } as unknown as SessionStore,
      sharedInternalSessionStore: store,
      toolCtx: { paths: { root } } as unknown as ToolContext,
      makeLlmClient: (() => ({ isReady: () => true, chatWithTools: async () => ({ content: '{}' }) })) as never
    })
    const s = store.create(OWNER, { title: '会话' })
    store.setActive(OWNER, s.id, 'auto')
    const userMsg: ChatMessage = {
      id: 'u1', role: 'user', content: '看这个附件', createdAt: 1,
      attachments: [{ name: '设计稿.md', path: 'D:/files/设计稿.md', size: 10, type: 'text/markdown', dataUrl: 'data:text/plain;base64,SECRET' }]
    }
    layer.enqueueInternalSessionJob(OWNER, s.id, {
      userMsg,
      aiMsg: { id: 'a1', role: 'assistant', content: '读完了', createdAt: 2 },
      toolSummaries: ['read_file: ok'],
      toolNote: '【工具调用记录】\n- read_file 成功｜参数：path=D:/files/设计稿.md｜结果：读取成功'
    })
    await layer.flushPendingInternalSessionJobs()

    const after = store.get(OWNER, s.id)!
    expect(after.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'note'])
    expect(after.messages[0].content).toContain('设计稿.md')
    expect(after.messages[0].content).toContain('D:/files/设计稿.md')
    expect(after.messages[0].content).not.toContain('SECRET')
    expect(after.messages[1].content).toBe('读完了')

    const ctx = layer.buildSessionContext(after)
    const msgs = ctx.anchorMessages
    const aIdx = msgs.findIndex((m) => m.id === 'a1')
    const noteMsg = msgs[aIdx + 1]
    expect(noteMsg.role).toBe('system')
    expect(noteMsg.id.startsWith('note_tool_')).toBe(true)
    expect(noteMsg.content).toContain('read_file 成功')
    expect(noteMsg.content).toContain('D:/files/设计稿.md')
    expect(msgs[aIdx].content).not.toContain('【工具调用记录】')
  })
})