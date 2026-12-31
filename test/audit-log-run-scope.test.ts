/**
 * 审计「按次运行留存」：写入 → 读尾 → clearAuditLog 后文件消失且读尾为空。
 *
 * 覆盖用户 2026-12-27 的口径：「限制 → 审计」只显示本次开启后的记录、关闭后自动清理。
 * 副作用约定：clearAuditLog 在任何情况下都不抛（路径不存在 / 已删过 / 目录不对）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { clearAuditLog, createFileAuditSink, readAuditTail } from '../electron/main/tools/security-engine/audit-log'
import type { AuditEntry } from '@shared/types/permission'

const DIR = join(tmpdir(), `audit-run-scope-${process.pid}-${Date.now()}`)
const FILE = join(DIR, 'security', 'audit.jsonl')

beforeEach(() => mkdirSync(DIR, { recursive: true }))
afterEach(() => rmSync(DIR, { recursive: true, force: true }))

const entry = (id: string, ts: number): AuditEntry => ({
  id,
  ts,
  capability: 'fs.read',
  action: 'read',
  actor: 'ai',
  tier: 'T0',
  decision: 'allow',
  code: 'allowed',
  reason: 'test'
})

describe('audit-log：按次运行留存', () => {
  it('写入后可读回，clearAuditLog 后文件消失、读尾为空', () => {
    const sink = createFileAuditSink(FILE)
    sink(entry('a', 1))
    sink(entry('b', 2))
    expect(readAuditTail(FILE).map((e) => e.id)).toEqual(['a', 'b'])

    clearAuditLog(FILE)
    expect(existsSync(FILE)).toBe(false)
    expect(readAuditTail(FILE)).toEqual([])

    // 清空后 sink 继续可用（同一目录重建文件），新条目就是「本次运行」的
    sink(entry('c', 3))
    expect(readAuditTail(FILE).map((e) => e.id)).toEqual(['c'])
  })

  it('上一轮运行残留的条目会被启动清空吃掉（不留跨运行尾巴）', () => {
    mkdirSync(join(DIR, 'security'), { recursive: true })
    writeFileSync(FILE, `${JSON.stringify(entry('last-run', 1))}\n`, 'utf-8')
    expect(readAuditTail(FILE)).toHaveLength(1)

    // 模拟本次启动：assembly-ipc 里第一件事就是 clearAuditLog()
    clearAuditLog(FILE)
    expect(readAuditTail(FILE)).toEqual([])
  })

  it('路径不存在 / 已清理过 / 指向目录：不抛且不误删', () => {
    expect(() => clearAuditLog(join(DIR, 'nope', 'audit.jsonl'))).not.toThrow()
    expect(() => clearAuditLog(FILE)).not.toThrow()

    // 极端误用：把目录当审计文件传进来。清理是旁路，只能失败静默，绝不能删掉目录
    const dirAsFile = join(DIR, 'security')
    mkdirSync(dirAsFile, { recursive: true })
    expect(() => clearAuditLog(dirAsFile)).not.toThrow()
    expect(existsSync(dirAsFile)).toBe(true)
  })
})
