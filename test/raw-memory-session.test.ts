/**
 * 任务 8 回归：RAW 按会话累计、换档封口、open.json 续写、超限/跨日、未封口清单与游标。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { buildDataPaths, resolveScopePaths } from '../electron/main/models/paths'
import {
  RawMemoryWriter,
  readRawOpenIndex,
  RAW_WITH_INTERNAL_BUDGET_RATIO
} from '../electron/main/services/raw-memory-writer'
import {
  getNextRawMemoryBatch,
  updateRawMemoryProgress
} from '../electron/main/services/raw-memory-next-batch'

const SCOPE = { uid: 1, aiId: 1 }
let tmp = ''
let base = buildDataPaths('')
let scoped = resolveScopePaths(base, SCOPE)
let writer: RawMemoryWriter

const dayKeyOf = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'raw-session-'))
  base = buildDataPaths(tmp)
  scoped = resolveScopePaths(base, SCOPE)
  writer = new RawMemoryWriter(base, () => SCOPE)
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const writeFor = (
  w: RawMemoryWriter,
  sid: string,
  user: string,
  ai: string,
  opts: { ts?: string; hasInternal?: boolean; maxTokens?: number } = {}
): string =>
  w.write(user, ai, [], opts.ts ?? new Date().toISOString(), undefined, undefined, SCOPE, undefined, sid, opts.hasInternal)

describe('任务 8：按会话累计与 open.json', () => {
  it('两个会话交替聊内容不进同一文件；open.json 记在写文件；重启后各自接着写', () => {
    const a1 = writeFor(writer, 'sessA', 'A 的第一句', 'A 的回答')
    const b1 = writeFor(writer, 'sessB', 'B 的第一句', 'B 的回答')
    expect(a1).not.toBe(b1)
    expect(readFileSync(a1, 'utf-8')).not.toContain('B 的第一句')
    expect(readFileSync(b1, 'utf-8')).not.toContain('A 的第一句')

    const openFile = join(scoped.rawMemory, 'open.json')
    expect(existsSync(openFile)).toBe(true)
    const index = readRawOpenIndex(scoped)
    expect(index.会话.sessA.路径.replace(/\\/g, '/')).toBe(a1.replace(/\\/g, '/'))
    expect(index.会话.sessB.路径.replace(/\\/g, '/')).toBe(b1.replace(/\\/g, '/'))

    // 重启：新实例读 open.json 接着写各自文件
    const w2 = new RawMemoryWriter(base, () => SCOPE)
    expect(writeFor(w2, 'sessA', 'A 的第二句', 'A 的回答2')).toBe(a1)
    expect(writeFor(w2, 'sessB', 'B 的第二句', 'B 的回答2')).toBe(b1)
    expect(readFileSync(a1, 'utf-8')).toContain('A 的第二句')
    expect(readFileSync(b1, 'utf-8')).toContain('B 的第二句')
  })

  it('seal（换档）后该会话下一轮写新文件，其他会话不受影响', () => {
    const a1 = writeFor(writer, 'sessA', 'A1', '答1')
    const b1 = writeFor(writer, 'sessB', 'B1', '答1')
    writer.seal(SCOPE, 'sessA')
    expect(readRawOpenIndex(scoped).会话.sessA).toBeUndefined()
    expect(readRawOpenIndex(scoped).会话.sessB).toBeDefined()

    const a2 = writeFor(writer, 'sessA', 'A2', '答2')
    expect(a2).not.toBe(a1)
    expect(readFileSync(a1, 'utf-8')).not.toContain('A2')
    expect(readFileSync(a2, 'utf-8')).toContain('A2')
    // 其他会话仍追加原文件
    expect(writeFor(writer, 'sessB', 'B2', '答2')).toBe(b1)
  })

  it('跨日自动封口：同一会话次日写新文件，open.json 更新为新的日期', () => {
    const now = new Date()
    const y = now.getFullYear()
    const m = now.getMonth()
    const d = now.getDate()
    const tomorrow = new Date(y, m, d + 1, 12, 0, 0)
    const a1 = writer.write('今天', '答', [], now.toISOString(), undefined, undefined, SCOPE, undefined, 'sessA')
    const a2 = writer.write('明天', '答', [], tomorrow.toISOString(), undefined, undefined, SCOPE, undefined, 'sessA')
    expect(a2).not.toBe(a1)
    expect(a2.replace(/\\/g, '/')).toContain(`/${tomorrow.getFullYear()}/${String(tomorrow.getMonth() + 1).padStart(2, '0')}/${String(tomorrow.getDate()).padStart(2, '0')}/`)
    expect(readRawOpenIndex(scoped).会话.sessA.日期).toBe(dayKeyOf(tomorrow))
  })

  it('超限封口：无内部会话按共享预算；有内部会话按预算 ×1.5 只做保险', () => {
    const longUser = '甲'.repeat(400)
    const longAi = '乙'.repeat(200)
    // 无内部会话：两次写合计超过 1000 Token → 新文件
    const w1 = new RawMemoryWriter(base, () => SCOPE, 1000)
    const p1 = writeFor(w1, 'sessPlain', longUser, longAi, { hasInternal: false })
    const p2 = writeFor(w1, 'sessPlain', longUser, longAi, { hasInternal: false })
    expect(p2).not.toBe(p1)

    // 有内部会话：阈值 1500 → 前两次仍在同一文件，第三次超限开新文件
    const w2 = new RawMemoryWriter(base, () => SCOPE, 1000)
    const q1 = writeFor(w2, 'sessInternal', longUser, longAi, { hasInternal: true })
    const q2 = writeFor(w2, 'sessInternal', longUser, longAi, { hasInternal: true })
    const q3 = writeFor(w2, 'sessInternal', longUser, longAi, { hasInternal: true })
    expect(RAW_WITH_INTERNAL_BUDGET_RATIO).toBe(1.5)
    expect(q2).toBe(q1)
    expect(q3).not.toBe(q1)
  })
})

describe('任务 8：未封口清单与游标', () => {
  it('A（序号小）未封口时先处理 B；清单随进度落盘；A 封口后能补处理且游标不回退', () => {
    const today = dayKeyOf(new Date())
    const a1 = writeFor(writer, 'sessA', 'A 内容', '答A') // seq 1，保持未封口
    const b1 = writeFor(writer, 'sessB', 'B 内容', '答B') // seq 2
    expect(a1).not.toBe(b1)

    // B 换档封口，A 仍在写
    writer.seal(SCOPE, 'sessB')
    const batch1 = getNextRawMemoryBatch(scoped, 1)
    expect(batch1.batch.map((e) => e.seq)).toEqual([2])
    expect(batch1.nextProgress).toEqual({
      最后处理日期: today,
      最后处理序号: 2,
      未封口清单: [{ 日期: today, 序号: 1 }]
    })

    // 清单随 nextProgress 落盘
    updateRawMemoryProgress(scoped, batch1.nextProgress)
    const persisted = JSON.parse(readFileSync(scoped.rawMemoryProgress, 'utf-8')) as {
      未封口清单?: Array<{ 日期: string; 序号: number }>
    }
    expect(persisted.未封口清单).toEqual([{ 日期: today, 序号: 1 }])

    // A 仍未封口：没有可处理批次，清单保留
    const whileOpen = getNextRawMemoryBatch(scoped, 1)
    expect(whileOpen.batch).toEqual([])
    expect(whileOpen.nextProgress.未封口清单).toEqual([{ 日期: today, 序号: 1 }])

    // A 换档封口 → 从清单补处理 A，游标仍停在已处理的 B（不回退）
    writer.seal(SCOPE, 'sessA')
    const batch2 = getNextRawMemoryBatch(scoped, 1)
    expect(batch2.batch.map((e) => e.seq)).toEqual([1])
    expect(batch2.nextProgress).toEqual({ 最后处理日期: today, 最后处理序号: 2 })

    // 落盘后继续扫描不会重复处理 A
    updateRawMemoryProgress(scoped, batch2.nextProgress)
    const after = getNextRawMemoryBatch(scoped, 1)
    expect(after.batch).toEqual([])
  })
})