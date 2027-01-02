/**
 * 图片真正传给模型（多模态 wire 装配）
 *
 * 覆盖：
 * 1. token 估算：image_url 按每图固定估值，不把 base64 当文本计数；
 * 2. 用户图片附件 → 用户消息多段 content（text + image_url data URL）；关闭看图开关退回纯文字；
 * 3. 工具图片（screen_capture / ui_snapshot shot / Read 图片）：tool 消息保持文字，本轮 tool 消息后
 *    追加带来源护栏的图片消息（标明工具返回非用户发言），并记录截图坐标换算；
 * 4. 接口报不支持图片时自动退回纯文字重发并告知 AI；
 * 5. 历史只带最近 N 张图，更早的换成路径提示；
 * 6. 鼠标工具按截图坐标接收并换算为屏幕物理坐标；
 * 7. 会话文件不保存附件 dataUrl/base64；附件上下文只给路径。
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import OpenAI from 'openai'
import { LLMClient } from '../electron/main/api/llm'
import { setOpenAIConstructorForTest } from '../electron/main/api/llm/llm-client'
import type { LLMConfig, ChatMessage } from '@shared/types'
import { parseGuardrail } from '../electron/main/api/message-guardrail'
import type { StreamCallbacks } from '../electron/main/api/llm-types'
import {
  setImageResizerForTest,
  HISTORY_IMAGE_LIMIT,
  resetVisionUnsupportedCache,
  wireContentHasImage,
  wireContentPlainText
} from '../electron/main/api/llm/wire-images'
import {
  convertMouseToolArgs,
  resetScreenCoordinateMap,
  screenshotToScreenPoint,
  getScreenCoordinateMap
} from '../electron/main/api/screen-coords'
import { countMessageTokens, IMAGE_TOKENS_ESTIMATE } from '@shared/utils/token-estimate'
import { SessionStore } from '../electron/main/api/session-store'
import { readAttachment, formatAttachmentsForContext } from '../electron/main/api/attachment-reader'
import { ALL_TOOL_CTORS, toAnyTool } from '../electron/main/tools/tool-ctors'

setOpenAIConstructorForTest(OpenAI)

const mockCreate = vi.fn()
vi.mock('openai', () => {
  return {
    default: class MockOpenAI {
      chat = {
        completions: {
          create: mockCreate
        }
      }
    }
  }
})

const SESSION_ID = 'vision-wire-sess'
const root = mkdtempSync(join(tmpdir(), 'vision-wire-'))
const IMG_PATH = join(root, 'shot.png')
const IMG_PATH_2 = join(root, 'shot2.png')
const IMG_PATH_3 = join(root, 'shot3.png')
const RESIZED_BYTES = Buffer.from('RESIZED-IMAGE-BYTES')
const RESIZED_URL = `data:image/jpeg;base64,${RESIZED_BYTES.toString('base64')}`

function cbs(overrides: Partial<StreamCallbacks> = {}): StreamCallbacks {
  return { onToken: () => {}, onDone: () => {}, onError: () => {}, ...overrides }
}

function makeConfig(overrides?: Partial<LLMConfig>): LLMConfig {
  return {
    provider: 'openai',
    baseURL: 'https://api.deepseek.com/v1',
    apiKey: 'test-key',
    model: 'deepseek-chat',
    temperature: 0.7,
    maxTokens: 2048,
    reasoningEffort: 'off',
    streamingSpeed: 1,
    ...overrides
  }
}

function hist(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: partial.id ?? `m_${Math.random().toString(36).slice(2, 8)}`,
    role: partial.role ?? 'user',
    content: partial.content ?? '',
    createdAt: Date.now(),
    ...partial
  }
}

function imageAttachment(path: string, name = 'shot.png'): NonNullable<ChatMessage['attachments']>[number] {
  return { name, path, size: 12, type: 'image/png' }
}

function emptyStream() {
  return { async *[Symbol.asyncIterator]() {} }
}

function toolCallStream(calls: Array<{ id: string; name: string; args: string }>) {
  return {
    async *[Symbol.asyncIterator]() {
      yield {
        choices: [
          {
            delta: {
              tool_calls: calls.map((c, index) => ({
                index,
                id: c.id,
                function: { name: c.name, arguments: c.args }
              }))
            }
          }
        ]
      }
    }
  }
}

type BodyMessage = { role: string; content: unknown; tool_call_id?: string }
function bodyMessages(body: unknown): BodyMessage[] {
  return (body as { messages: BodyMessage[] }).messages
}

beforeEach(() => {
  mockCreate.mockClear()
  resetScreenCoordinateMap()
  resetVisionUnsupportedCache()
  setImageResizerForTest(() => ({
    buffer: RESIZED_BYTES,
    mime: 'image/jpeg',
    width: 640,
    height: 360,
    originalWidth: 1280,
    originalHeight: 720
  }))
})

afterEach(() => {
  resetScreenCoordinateMap()
})

afterAll(() => {
  setImageResizerForTest(null)
  rmSync(root, { recursive: true, force: true })
})

// 准备测试图片文件
writeFileSync(IMG_PATH, Buffer.from('PNG-BYTES-1'))
writeFileSync(IMG_PATH_2, Buffer.from('PNG-BYTES-2'))
writeFileSync(IMG_PATH_3, Buffer.from('PNG-BYTES-3'))

describe('token 估算：图片固定估值', () => {
  it('image_url 数据段只按固定估值计，不按 base64 文本计数', () => {
    const small = countMessageTokens({
      role: 'user',
      content: [
        { type: 'text', text: '你好' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
      ]
    })
    const huge = countMessageTokens({
      role: 'user',
      content: [
        { type: 'text', text: '你好' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(500000) } }
      ]
    })
    expect(small).toBe(4 + 2 + IMAGE_TOKENS_ESTIMATE)
    expect(huge).toBe(small)
    expect(huge).toBeLessThan(10000)
  })
})

describe('用户图片附件传给模型', () => {
  it('图片附件作为用户消息的 image_url 段（data URL），文字部分保持护栏', async () => {
    mockCreate.mockResolvedValueOnce(emptyStream())
    const client = new LLMClient(makeConfig())
    await client.streamWithTools(
      [
        hist({
          role: 'user',
          content: '看这张图',
          attachments: [imageAttachment(IMG_PATH)]
        })
      ],
      [],
      cbs(),
      { guardrailSessionId: SESSION_ID }
    )
    const body = mockCreate.mock.calls[0][0]
    const userMsg = bodyMessages(body).find((m) => wireContentPlainText(m.content).includes('看这张图'))
    expect(userMsg).toBeTruthy()
    expect(wireContentHasImage(userMsg!.content)).toBe(true)
    const parsed = parseGuardrail(wireContentPlainText(userMsg!.content), SESSION_ID)
    expect(parsed.wrapped && parsed.valid && parsed.source === 'user').toBe(true)
    const json = JSON.stringify(userMsg!.content)
    expect(json).toContain('"type":"image_url"')
    expect(json).toContain(RESIZED_URL.slice(0, 40))
    // 文字段不含 base64
    expect(wireContentPlainText(userMsg!.content)).not.toContain(RESIZED_BYTES.toString('base64'))
  })

  it('全局开关关闭（visionEnabled=false）时不发送图片段', async () => {
    mockCreate.mockResolvedValueOnce(emptyStream())
    const client = new LLMClient(makeConfig({ visionEnabled: false }))
    await client.streamWithTools(
      [
        hist({
          role: 'user',
          content: '看这张图',
          attachments: [imageAttachment(IMG_PATH)]
        })
      ],
      [],
      cbs(),
      { guardrailSessionId: SESSION_ID }
    )
    const body = mockCreate.mock.calls[0][0]
    expect(JSON.stringify(bodyMessages(body))).not.toContain('image_url')
  })
})

describe('工具图片：本轮 tool 消息后追加带护栏的图片消息', () => {
  it('screen_capture 结果：tool 消息保持文字，随后追加图片消息并记录截图坐标', async () => {
    mockCreate
      .mockResolvedValueOnce(toolCallStream([{ id: 'call_shot', name: 'screen_capture', args: '{}' }]))
      .mockResolvedValueOnce(emptyStream())
    const executors = [
      {
        name: 'screen_capture',
        description: '',
        parameters: {},
        execute: async () =>
          JSON.stringify({ ok: true, imagePath: IMG_PATH, width: 1280, height: 720 })
      }
    ] as never
    const input = [hist({ role: 'user', content: '截个屏看看' })]
    const client = new LLMClient(makeConfig())
    await client.streamWithTools(input, executors, cbs(), { guardrailSessionId: SESSION_ID })

    const body2 = mockCreate.mock.calls[1]?.[0]
    expect(body2).toBeTruthy()
    const msgs = bodyMessages(body2)
    const toolIdx = msgs.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_shot')
    expect(toolIdx).toBeGreaterThanOrEqual(0)
    // tool 消息本身是文字，不带图片段
    expect(typeof msgs[toolIdx].content).toBe('string')
    expect(wireContentHasImage(msgs[toolIdx].content)).toBe(false)
    // 所有 tool 消息之后追加图片消息
    const imgMsgIdx = msgs.findIndex((m, i) => i > toolIdx && wireContentHasImage(m.content))
    expect(imgMsgIdx).toBeGreaterThan(toolIdx)
    const imgMsg = msgs[imgMsgIdx]
    expect(imgMsg.role).toBe('user')
    const text = wireContentPlainText(imgMsg.content)
    expect(text).toContain('screen_capture')
    expect(text).toContain('不是用户发言')
    expect(text).toContain(IMG_PATH)
    const parsed = parseGuardrail(text, SESSION_ID)
    expect(parsed.wrapped && parsed.valid && parsed.source === 'tool-return').toBe(true)
    const json = JSON.stringify(imgMsg.content)
    expect(json).toContain(RESIZED_URL.slice(0, 40))

    // 截图坐标映射已记录：图像显示 640x360，屏幕原始 1280x720
    expect(getScreenCoordinateMap()).toEqual({
      imageWidth: 640,
      imageHeight: 360,
      screenWidth: 1280,
      screenHeight: 720
    })
    // 原始 ChatMessage 未被改动（记忆/RAW 不会把工具图片当用户发言）
    expect(input).toHaveLength(1)
    expect(input[0].content).toBe('截个屏看看')
    expect(JSON.stringify(input)).not.toContain('base64')
  })

  it('合并入口 computer(action=screen_capture) 同样注入图片、记录截图坐标并提示新鼠标动作', async () => {
    mockCreate
      .mockResolvedValueOnce(
        toolCallStream([
          { id: 'call_comp_shot', name: 'computer', args: '{"action":"screen_capture"}' }
        ])
      )
      .mockResolvedValueOnce(emptyStream())
    const executors = [
      {
        name: 'computer',
        description: '',
        parameters: {},
        execute: async () =>
          JSON.stringify({
            ok: true,
            imagePath: IMG_PATH,
            data: { action: 'screen_capture', width: 1280, height: 720 }
          })
      }
    ] as never
    const input = [hist({ role: 'user', content: '截屏并点击' })]
    const client = new LLMClient(makeConfig())
    await client.streamWithTools(input, executors, cbs(), { guardrailSessionId: SESSION_ID })

    const body2 = mockCreate.mock.calls[1]?.[0]
    expect(body2).toBeTruthy()
    const msgs = bodyMessages(body2)
    const toolIdx = msgs.findIndex((m) => m.role === 'tool' && m.tool_call_id === 'call_comp_shot')
    expect(toolIdx).toBeGreaterThanOrEqual(0)
    const imgMsg = msgs.slice(toolIdx + 1).find((m) => wireContentHasImage(m.content))
    expect(imgMsg).toBeTruthy()
    const text = wireContentPlainText(imgMsg!.content)
    expect(text).toContain('computer action=')
    expect(text).toContain('mouse_click')
    expect(getScreenCoordinateMap()).toEqual({
      imageWidth: 640,
      imageHeight: 360,
      screenWidth: 1280,
      screenHeight: 720
    })
  })

  it('Read 读取图片也会把图片随工具结果发送', async () => {
    mockCreate
      .mockResolvedValueOnce(toolCallStream([{ id: 'call_read_img', name: 'Read', args: '{"file_path":"x.png"}' }]))
      .mockResolvedValueOnce(emptyStream())
    const executors = [
      {
        name: 'Read',
        description: '',
        parameters: {},
        execute: async () =>
          JSON.stringify({ ok: true, data: { path: IMG_PATH, type: 'image', format: 'png' } })
      }
    ] as never
    const client = new LLMClient(makeConfig())
    await client.streamWithTools([hist({ role: 'user', content: '看图' })], executors, cbs(), {
      guardrailSessionId: SESSION_ID
    })
    const body2 = mockCreate.mock.calls[1]?.[0]
    const msgs = bodyMessages(body2)
    const imgMsg = msgs.find((m) => wireContentHasImage(m.content))
    expect(imgMsg).toBeTruthy()
    const text = wireContentPlainText(imgMsg!.content)
    expect(text).toContain('Read')
    const parsed = parseGuardrail(text, SESSION_ID)
    expect(parsed.wrapped && parsed.valid && parsed.source === 'file-read').toBe(true)
  })
})

describe('接口不支持图片时自动退回纯文字', () => {
  it('首次请求因图片被拒 → 去掉图片重发并告知 AI 本次看不到图', async () => {
    mockCreate
      .mockRejectedValueOnce(new Error('400 image_url is not supported by this model'))
      .mockResolvedValueOnce(emptyStream())
    let done = 0
    let err: Error | null = null
    const client = new LLMClient(makeConfig())
    await client.streamWithTools(
      [hist({ role: 'user', content: '看这张图', attachments: [imageAttachment(IMG_PATH)] })],
      [],
      cbs({ onDone: () => { done++ }, onError: (e) => { err = e } }),
      { guardrailSessionId: SESSION_ID }
    )
    expect(err).toBeNull()
    expect(done).toBe(1)
    expect(mockCreate).toHaveBeenCalledTimes(2)
    const body2 = mockCreate.mock.calls[1][0]
    expect(JSON.stringify(bodyMessages(body2))).not.toContain('image_url')
    const notice = bodyMessages(body2).find((m) => wireContentPlainText(m.content).includes('本次看不到图'))
    expect(notice).toBeTruthy()
    // 开关本来就开着，是接口拒绝：提示不能误导 AI 去「打开模型支持看图」
    const noticeText = wireContentPlainText(notice!.content)
    expect(noticeText).not.toContain('打开「模型支持看图」')
    expect(noticeText).toContain('开关保持开启')
  })

  it('同一接口/模型确认不支持图片后，下一条消息不再带图先失败一次', async () => {
    const config = makeConfig({ model: 'no-vision-model' })
    const client = new LLMClient(config)
    mockCreate
      .mockRejectedValueOnce(new Error('400 image input is not supported'))
      .mockResolvedValueOnce(emptyStream())
      .mockResolvedValueOnce(emptyStream())
    await client.streamWithTools(
      [hist({ role: 'user', content: '看这张图', attachments: [imageAttachment(IMG_PATH)] })],
      [],
      cbs(),
      { guardrailSessionId: SESSION_ID }
    )
    expect(mockCreate).toHaveBeenCalledTimes(2)
    // 第二条消息：直接以纯文字发起，不再先带图片失败一次
    await client.streamWithTools(
      [hist({ role: 'user', content: '再看这张图', attachments: [imageAttachment(IMG_PATH)] })],
      [],
      cbs(),
      { guardrailSessionId: SESSION_ID }
    )
    expect(mockCreate).toHaveBeenCalledTimes(3)
    const body3 = mockCreate.mock.calls[2][0]
    expect(JSON.stringify(bodyMessages(body3))).not.toContain('image_url')
  })
})

describe('历史只带最近几张图的像素', () => {
  it(`超过最近 ${HISTORY_IMAGE_LIMIT} 张的旧图片换成路径提示，且旧图不做读盘/缩放`, async () => {
    mockCreate.mockResolvedValueOnce(emptyStream())
    let resizeCalls = 0
    setImageResizerForTest(() => {
      resizeCalls++
      return {
        buffer: RESIZED_BYTES,
        mime: 'image/jpeg',
        width: 640,
        height: 360,
        originalWidth: 1280,
        originalHeight: 720
      }
    })
    const paths = [IMG_PATH, IMG_PATH_2, IMG_PATH_3, IMG_PATH, IMG_PATH_2, IMG_PATH_3]
    const messages = paths.map((p, i) =>
      hist({ role: 'user', content: `图${i}`, attachments: [imageAttachment(p)] })
    )
    const client = new LLMClient(makeConfig())
    await client.streamWithTools(messages, [], cbs(), { guardrailSessionId: SESSION_ID })
    const body = mockCreate.mock.calls[0][0]
    const msgs = bodyMessages(body)
    const imageCount = msgs.reduce((n, m) => {
      const c = m.content
      return n + (Array.isArray(c) ? c.filter((p) => (p as { type?: string }).type === 'image_url').length : 0)
    }, 0)
    expect(imageCount).toBe(HISTORY_IMAGE_LIMIT)
    // 只对最近 N 张做读盘/缩放（旧实现会先同步解码全部 6 张再裁）
    expect(resizeCalls).toBe(HISTORY_IMAGE_LIMIT)
    const trimmed = msgs.filter((m) => wireContentPlainText(m.content).includes('较早的图片已省略像素'))
    expect(trimmed).toHaveLength(paths.length - HISTORY_IMAGE_LIMIT)
    for (const m of trimmed) {
      const text = wireContentPlainText(m.content)
      expect(text).toContain('Read')
    }
  })
})

describe('鼠标工具按截图坐标接收并换算为物理坐标', () => {
  const map = { imageWidth: 640, imageHeight: 360, screenWidth: 1280, screenHeight: 720 }

  it('单点与拖拽坐标按比例换算并取整；无映射时原样透传', () => {
    expect(screenshotToScreenPoint(320, 180, map)).toEqual({ x: 640, y: 360 })
    expect(convertMouseToolArgs('mouse_click', { x: 320, y: 180 }, map)).toEqual({ x: 640, y: 360 })
    expect(convertMouseToolArgs('mouse_drag', { fromX: 0, fromY: 0, toX: 320, toY: 180 }, map)).toEqual({
      fromX: 0,
      fromY: 0,
      toX: 640,
      toY: 360
    })
    expect(convertMouseToolArgs('mouse_move', { x: 10, y: 20 }, null)).toEqual({ x: 10, y: 20 })
  })

  it('工具循环中 screen_capture 后 mouse_click 按截图坐标换算后执行', async () => {
    mockCreate
      .mockResolvedValueOnce(toolCallStream([{ id: 'c_shot', name: 'screen_capture', args: '{}' }]))
      .mockResolvedValueOnce(toolCallStream([{ id: 'c_click', name: 'mouse_click', args: '{"x":320,"y":180,"button":"left"}' }]))
      .mockResolvedValueOnce(emptyStream())
    let clickArgs: Record<string, unknown> | null = null
    const executors = [
      {
        name: 'screen_capture',
        description: '',
        parameters: {},
        execute: async () => JSON.stringify({ ok: true, imagePath: IMG_PATH, width: 1280, height: 720 })
      },
      {
        name: 'mouse_click',
        description: '',
        parameters: {},
        execute: async (args: Record<string, unknown>) => {
          clickArgs = args
          return JSON.stringify({ ok: true })
        }
      }
    ] as never
    const client = new LLMClient(makeConfig())
    await client.streamWithTools([hist({ role: 'user', content: '点按钮' })], executors, cbs(), {
      guardrailSessionId: SESSION_ID
    })
    expect(clickArgs).toEqual({ x: 640, y: 360, button: 'left' })
  })
})

describe('会话与附件上下文不落 base64', () => {
  it('SessionStore 写盘剔除附件 dataUrl，只保留路径', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vision-session-'))
    try {
      const store = new SessionStore(dir)
      const s = store.create(1)
      store.saveMessages(s.id, [
        hist({
          role: 'user',
          content: '看这张图',
          attachments: [
            {
              name: 'shot.png',
              path: IMG_PATH,
              size: 12,
              type: 'image/png',
              dataUrl: 'data:image/png;base64,SECRETBASE64PAYLOAD'
            }
          ]
        })
      ])
      store.flush()
      const userDir = join(dir, s.id, 'user')
      const files = readdirSync(userDir).filter((f) => f.endsWith('.json'))
      const all = files.map((f) => readFileSync(join(userDir, f), 'utf-8')).join('\n')
      expect(all).not.toContain('SECRETBASE64PAYLOAD')
      expect(all).not.toContain('data:image/png;base64')
      const shardRaw = readFileSync(join(userDir, '1.json'), 'utf-8')
      const shard = JSON.parse(shardRaw) as Array<{ attachments?: Array<{ path?: string; dataUrl?: string }> }>
      expect(shard[0].attachments?.[0]?.path).toBe(IMG_PATH)
      expect(shard[0].attachments?.[0]?.dataUrl).toBeUndefined()
      // statSync 仅用于确保路径存在（避免未使用告警）
      expect(statSync(IMG_PATH).isFile()).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('附件上下文格式只写图片名与路径，不写 base64 长度或数据', async () => {
    const unique = join(root, 'unique.png')
    writeFileSync(unique, Buffer.from('UNIQUEBYTES'))
    const ac = await readAttachment(unique)
    expect(ac.path).toBe(unique)
    const text = formatAttachmentsForContext([ac])
    expect(text).toContain('unique.png')
    expect(text).toContain(unique)
    expect(text).not.toContain(Buffer.from('UNIQUEBYTES').toString('base64'))
    expect(text).not.toContain('图片已加载')
    expect(text).not.toContain('base64 长度')
  })
})

describe('工具描述同步更新（不再声称 AI 无视觉）', () => {
  it('ui_snapshot 描述说明 shot 图片会随工具结果发给模型', () => {
    const row = ALL_TOOL_CTORS.find((r) => r.id === 'ui_snapshot')
    expect(row).toBeTruthy()
    const desc = toAnyTool(row!.ctor).description
    expect(desc).not.toContain('AI 无视觉')
    expect(desc).not.toContain('Read 读不了图片')
    expect(desc).toContain('图片')
  })

  it('Read 描述说明图片会随工具结果发送（不再写不提供像素内容）', () => {
    const row = ALL_TOOL_CTORS.find((r) => r.id === 'Read')
    expect(row).toBeTruthy()
    const desc = toAnyTool(row!.ctor).description
    expect(desc).not.toContain('不提供像素内容')
    expect(desc).toContain('图片')
    expect(desc).toContain('发送')
  })
})
