/**
 * 回归：日记索引（memory/U{uid}/AI{aiId}/diary/{年}/{月}/index.json）不是退役的缓存索引，
 * IndexSync 不得删除它；启动时按 raw_memory 日目录里的 diary.md 补回缺失的日记索引。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDataPaths, resolveScopePaths } from '../electron/main/models/paths'
import { IndexSync } from '../electron/main/monitor/index-sync'
import { OrphanCheck } from '../electron/main/monitor/orphan-check'
import { ErrorLog } from '../electron/main/monitor/error-log'
import { rebuildDiaryIndexes } from '../electron/main/monitor/diary-index-rebuild'

let root: string
let indexSync: IndexSync

function norm(p: string): string {
  return p.replace(/\\/g, '/')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'diary-index-'))
  const paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
  mkdirSync(paths.nngLevel1Dir, { recursive: true })
  const marker = new Set<string>()
  const orphan = new OrphanCheck(join(root, 'corrupted'), marker)
  const errorLog = new ErrorLog(join(root, 'error-log.json'))
  indexSync = new IndexSync(paths.nngRootJson, paths.cacheIndexJson, orphan, errorLog)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('IndexSync 不删除日记索引', () => {
  it('覆盖写日记索引两次后文件仍在，月份目录不被回收', () => {
    const paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
    const diaryIndex = join(paths.diary!, '2027', '01', 'index.json')
    mkdirSync(join(paths.diary!, '2027', '01'), { recursive: true })
    writeFileSync(diaryIndex, JSON.stringify({ meta: { updatedAt: 't1' }, entries: [] }), 'utf-8')
    indexSync.sync(norm(diaryIndex))
    writeFileSync(diaryIndex, JSON.stringify({ meta: { updatedAt: 't2' }, entries: [] }), 'utf-8')
    indexSync.sync(norm(diaryIndex))
    expect(existsSync(diaryIndex)).toBe(true)
    expect(existsSync(join(paths.diary!, '2027', '01'))).toBe(true)
    expect(indexSync.isIndexFile(norm(diaryIndex))).toBe(false)
  })

  it('缓存根目录之下的 index.json 仍会被清理', () => {
    const paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
    const stale = join(paths.cacheIndex, 'index', '1子', 'index.json')
    mkdirSync(join(paths.cacheIndex, 'index', '1子'), { recursive: true })
    writeFileSync(stale, '{}', 'utf-8')
    indexSync.sync(norm(stale))
    expect(existsSync(stale)).toBe(false)
  })
})

describe('rebuildDiaryIndexes：按 raw_memory 日目录的 diary.md 补回缺失索引', () => {
  it('索引缺失时按当月 diary.md 生成 entries，且不重复登记已有日期', () => {
    const paths = resolveScopePaths(buildDataPaths(root), { uid: 1, aiId: 1 })
    const day1 = join(paths.rawMemory, '2027', '01', '02')
    const day2 = join(paths.rawMemory, '2027', '01', '03')
    mkdirSync(day1, { recursive: true })
    mkdirSync(day2, { recursive: true })
    writeFileSync(join(day1, 'diary.md'), '# 2027-01-02 日记\n\n## 这天\n修好了监视器删索引的问题。\n', 'utf-8')
    writeFileSync(join(day2, 'diary.md'), '# 2027-01-03 日记\n\n## 这天\n补齐备份上限保护。\n', 'utf-8')

    const rebuilt = rebuildDiaryIndexes(paths.root)
    expect(rebuilt).toBeGreaterThanOrEqual(1)

    const diaryIndex = join(paths.diary!, '2027', '01', 'index.json')
    expect(existsSync(diaryIndex)).toBe(true)
    const data = JSON.parse(readFileSync(diaryIndex, 'utf-8')) as {
      meta: { updatedAt: string }
      entries: Array<{ date: string; file: string; summary: string }>
    }
    expect(data.entries.map((e) => e.date).sort()).toEqual(['2027-01-02', '2027-01-03'])
    const e1 = data.entries.find((e) => e.date === '2027-01-02')!
    expect(e1.file).toBe('raw_memory/2027/01/02/diary.md')
    expect(e1.summary).toContain('监视器')
    expect(typeof data.meta.updatedAt).toBe('string')

    // 已存在且完整的索引不再改动
    const before = readFileSync(diaryIndex, 'utf-8')
    expect(rebuildDiaryIndexes(paths.root)).toBe(0)
    expect(readFileSync(diaryIndex, 'utf-8')).toBe(before)
  })
})
