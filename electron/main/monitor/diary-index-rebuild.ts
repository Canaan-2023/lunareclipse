/**
 * @category 监控
 * @summary 日记索引重建：按现有 raw_memory/年/月/日/diary.md 补回缺失的 diary/{年}/{月}/index.json 条目
 *
 * 为什么存在：日记索引被误删后（0.55.10 的 IndexSync 会删除所有 index.json），
 * 即使 diary.md 仍在，AI 按月份索引回忆时也找不到对应日记；diary.md 是内容真源，
 * 索引是可重建的投影，启动时应按实际 diary.md 补齐。
 *
 * 不删理由：删掉后历史日记无法从内容重建月度索引，AI 按日期检索日记会永久缺失；
 * 启动自愈链依赖它在索引损坏/误删后补回投影。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { normalizePath } from '../models/paths'
import { atomicWriteFile } from '../utils/atomic-write'

interface DiaryIndexEntry {
  date: string
  file: string
  summary: string
}

interface DiaryIndexFile {
  meta: { updatedAt: string }
  entries: DiaryIndexEntry[]
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

/** 从 diary.md 提取一句话摘要：优先「## 这天」下的第一行，否则第一条正文 */
function extractSummary(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  let inThisDay = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (/^##\s*这天/.test(line)) {
      inThisDay = true
      continue
    }
    if (inThisDay) {
      if (/^#/.test(line)) break
      return line.replace(/^[-*]\s*/, '').slice(0, 120)
    }
  }
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || /^#/.test(line)) continue
    return line.replace(/^[-*]\s*/, '').slice(0, 120)
  }
  return ''
}

function writeJsonAtomic(file: string, data: DiaryIndexFile): void {
  mkdirSync(dirname(file), { recursive: true })
  atomicWriteFile(file, JSON.stringify(data, null, 2), 'utf-8')
}

function readIndexFile(file: string): DiaryIndexFile | null {
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as DiaryIndexFile
    if (!parsed || !Array.isArray(parsed.entries)) return null
    return { meta: parsed.meta ?? { updatedAt: '' }, entries: parsed.entries }
  } catch {
    return null
  }
}

/**
 * 遍历 dataRoot/memory/U{uid}/AI{aiId}/raw_memory 下所有 diary.md，补齐对应月份的 diary index.json。
 * @returns 实际写回的索引文件数
 */
export function rebuildDiaryIndexes(dataRoot: string): number {
  let written = 0
  const memoryRoot = join(dataRoot, 'memory')
  for (const uidName of listDirs(memoryRoot)) {
    if (!/^U\d+$/.test(uidName)) continue
    const uidDir = join(memoryRoot, uidName)
    for (const aiName of listDirs(uidDir)) {
      if (!/^AI\d+$/.test(aiName)) continue
      const scopeDir = join(uidDir, aiName)
      const rawMemory = join(scopeDir, 'raw_memory')
      if (!existsSync(rawMemory)) continue
      written += rebuildScope(scopeDir, rawMemory)
    }
  }
  return written
}

function rebuildScope(scopeDir: string, rawMemory: string): number {
  let written = 0
  for (const yearName of listDirs(rawMemory)) {
    if (!/^\d{4}$/.test(yearName)) continue
    const yearDir = join(rawMemory, yearName)
    for (const monthName of listDirs(yearDir)) {
      if (!/^\d{2}$/.test(monthName)) continue
      const monthDir = join(yearDir, monthName)
      const days: Array<{ date: string; file: string; diaryPath: string }> = []
      for (const dayName of listDirs(monthDir)) {
        if (!/^\d{2}$/.test(dayName)) continue
        const diaryPath = join(monthDir, dayName, 'diary.md')
        if (!existsSync(diaryPath)) continue
        days.push({
          date: `${yearName}-${monthName}-${dayName}`,
          file: normalizePath(`raw_memory/${yearName}/${monthName}/${dayName}/diary.md`),
          diaryPath
        })
      }
      if (days.length === 0) continue
      days.sort((a, b) => a.date.localeCompare(b.date))

      const indexDir = join(scopeDir, 'diary', yearName, monthName)
      const indexPath = join(indexDir, 'index.json')
      const existing = readIndexFile(indexPath)
      const entries = existing ? [...existing.entries] : []
      const knownDates = new Set(entries.map((e) => e.date))
      let changed = !existing

      for (const d of days) {
        if (knownDates.has(d.date)) continue
        let content = ''
        try {
          content = readFileSync(d.diaryPath, 'utf-8')
        } catch {
          continue
        }
        // 新条目插入头部（与日记撰写模板约定一致）
        entries.unshift({ date: d.date, file: d.file, summary: extractSummary(content) })
        knownDates.add(d.date)
        changed = true
      }
      if (!changed) continue

      writeJsonAtomic(indexPath, {
        meta: { updatedAt: new Date().toISOString() },
        entries
      })
      written++
    }
  }
  return written
}
