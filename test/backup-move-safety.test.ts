/**
 * 回归：跨盘复制路径删源失败时备份不得被丢弃、清单照常写出；
 * 哈希分块读取（不整文件 readFileSync）；移入备份区后后续步骤出错仍写出清单。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as NodeFs from 'node:fs'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setUserDataRoot, clearUserDataRootOverride } from '../electron/main/services/userdata-root'

const ctrl = vi.hoisted(() => ({
  failRename: false,
  /** 让「放到这个目标路径」的 rename 一直失败（模拟复原时副本替换目标持续被打断） */
  failRenameDest: '' as string,
  /** 只让「放到这个目标路径」的第一次 rename 失败（模拟瞬时占用，放回时已恢复） */
  failRenameDestOnce: '' as string,
  failRmPath: '' as string,
  failStatContains: '',
  failReadFileSync: false
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const exdev = () => {
    const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException
    err.code = 'EXDEV'
    return err
  }
  return {
    ...actual,
    renameSync: (src: NodeFs.PathLike, dest: NodeFs.PathLike) => {
      if (ctrl.failRename) throw exdev()
      const d = String(dest)
      if (ctrl.failRenameDest && d === ctrl.failRenameDest) throw exdev()
      if (ctrl.failRenameDestOnce && d === ctrl.failRenameDestOnce) {
        ctrl.failRenameDestOnce = ''
        throw exdev()
      }
      return actual.renameSync(src, dest)
    },
    rmSync: (p: NodeFs.PathLike, opts?: NodeFs.RmOptions) => {
      if (ctrl.failRmPath && String(p) === ctrl.failRmPath) {
        const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException
        err.code = 'EBUSY'
        throw err
      }
      return actual.rmSync(p, opts)
    },
    statSync: (p: NodeFs.PathLike, opts?: NodeFs.StatSyncOptions) => {
      if (ctrl.failStatContains && String(p).includes(ctrl.failStatContains)) {
        throw new Error('simulated stat failure')
      }
      return actual.statSync(p, opts as NodeFs.StatSyncOptions & { throwIfNoEntry: false })
    },
    readFileSync: ((p: NodeFs.PathLike, opts?: unknown) => {
      if (ctrl.failReadFileSync && !String(p).endsWith('manifest.json')) {
        const err = new RangeError('Cannot create a string longer than 0x1fffffe8 characters')
        throw err
      }
      return actual.readFileSync(p, opts as Parameters<typeof actual.readFileSync>[1])
    }) as typeof actual.readFileSync
  }
})

import {
  getBackupManifest,
  movePathToBackup,
  restoreBackup,
  sha256File,
  backupPath
} from '../electron/main/tools/backup-store'

let root: string
let work: string
let backupsRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'backup-move-root-'))
  work = mkdtempSync(join(tmpdir(), 'backup-move-work-'))
  setUserDataRoot(root)
  backupsRoot = join(root, 'backups')
  ctrl.failRename = false
  ctrl.failRenameDest = ''
  ctrl.failRenameDestOnce = ''
  ctrl.failRmPath = ''
  ctrl.failStatContains = ''
  ctrl.failReadFileSync = false
})

afterEach(() => {
  clearUserDataRootOverride()
  ctrl.failRename = false
  ctrl.failRenameDest = ''
  ctrl.failRenameDestOnce = ''
  ctrl.failRmPath = ''
  ctrl.failStatContains = ''
  ctrl.failReadFileSync = false
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
})

describe('副本校验通过后删源失败，备份保留且清单写出', () => {
  it('跨盘复制后 rmSync 失败：返回清单、payload 完整、原件保留并说明没删干净', () => {
    const dir = join(work, 'partial')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'one.txt'), 'ONE')
    writeFileSync(join(dir, 'sub', 'two.txt'), 'TWO')

    ctrl.failRename = true
    ctrl.failRmPath = dir

    const manifest = movePathToBackup(dir, { tool: 'DeleteFile', sessionId: 's' })
    expect(manifest.sourceRemovalError).toBeTruthy()
    const saved = getBackupManifest(manifest.id)
    expect(saved).not.toBeNull()
    expect(saved!.id).toBe(manifest.id)
    // 备份内容完整
    const payload = join(backupsRoot, 's', manifest.id.split('/')[1], 'payload')
    expect(readFileSync(join(payload, 'one.txt'), 'utf-8')).toBe('ONE')
    expect(readFileSync(join(payload, 'sub', 'two.txt'), 'utf-8')).toBe('TWO')
    // 原件仍在（未删干净）
    expect(existsSync(join(dir, 'one.txt'))).toBe(true)
  })
})

describe('哈希分块与移入后必写清单', () => {
  it('sha256File 不整文件 readFileSync，分块计算哈希正确', () => {
    const file = join(work, 'hash.bin')
    const buf = Buffer.alloc(300_000)
    for (let i = 0; i < buf.length; i++) buf[i] = i % 251
    writeFileSync(file, buf)

    ctrl.failReadFileSync = true
    const digest = sha256File(file)
    expect(digest).toBe(createHash('sha256').update(buf).digest('hex'))
  })

  it('文件移入备份区后 stat/hash 后续步骤失败：清单仍然写出', () => {
    const file = join(work, 'moved.txt')
    writeFileSync(file, 'content-to-move')

    ctrl.failRename = false
    ctrl.failStatContains = 'payload'

    const manifest = movePathToBackup(file, { tool: 'DeleteFile', sessionId: 's' })
    expect(getBackupManifest(manifest.id)).not.toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('readFileSync 不可用时移动文件仍能成功算出哈希并写出清单', () => {
    const file = join(work, 'big-sim.txt')
    const text = 'chunked-hash-content'
    writeFileSync(file, text)
    ctrl.failReadFileSync = true
    const manifest = movePathToBackup(file, { tool: 'DeleteFile', sessionId: 's' })
    expect(manifest.sha256).toBe(createHash('sha256').update(text).digest('hex'))
    expect(getBackupManifest(manifest.id)).not.toBeNull()
  })
})

describe('复原：副本替换目标被打断', () => {
  /** 建一个「目标目录当前内容 ≠ 备份内容」的场景，返回备份编号 */
  function makeDirToRestore(name: string): { dir: string; id: string } {
    const dir = join(work, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'old.txt'), 'OLD')
    const b = backupPath(dir, { tool: 'test', sessionId: 's' })!
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'new.txt'), 'NEW')
    return { dir, id: b.id }
  }

  it('副本放不到位（瞬时）时目标内容原样放回、不残留临时文件，错误里带上当前版本的备份编号', () => {
    const { dir, id } = makeDirToRestore('interrupted-once')

    ctrl.failRenameDestOnce = dir
    let message = ''
    try {
      restoreBackup(id)
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).not.toBe('')
    // 目标仍是复原前的内容（不能出现目标与副本同时消失的窗口）
    expect(existsSync(join(dir, 'new.txt'))).toBe(true)
    expect(existsSync(join(dir, 'old.txt'))).toBe(false)
    const leftovers = readdirSync(work).filter((n) => n.includes('.restore-'))
    expect(leftovers).toEqual([])
    // 当前版本已另有备份，错误里要能让用户找回
    const prev = listPrevIds(dir, id)
    expect(prev.length).toBeGreaterThan(0)
    expect(message).toContain(prev[0])
    expect(existsSync(join(backupsRoot, 's', prev[0].split('/')[1], 'payload', 'new.txt'))).toBe(true)
  })

  it('副本放不到位且放回也失败时：旧版本留在目标旁边并在错误里写明位置，临时副本被清理', () => {
    const { dir, id } = makeDirToRestore('interrupted-always')

    ctrl.failRenameDest = dir
    let message = ''
    try {
      restoreBackup(id)
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).not.toBe('')
    const aside = readdirSync(work).filter((n) => n.startsWith('.restore-old-'))
    expect(aside).toHaveLength(1)
    expect(existsSync(join(work, aside[0], 'new.txt'))).toBe(true)
    expect(readdirSync(work).filter((n) => n.startsWith('.restore-') && !n.startsWith('.restore-old-'))).toEqual([])
    expect(message).toContain(aside[0])
    // 当前版本同时有备份可找回
    const prev = listPrevIds(dir, id)
    expect(prev.length).toBeGreaterThan(0)
  })

  it('替换成功后目标为备份内容，旧版本与临时副本都被清掉', () => {
    const file = join(work, 'clean-swap.txt')
    writeFileSync(file, 'v1')
    const b = backupPath(file, { tool: 'test', sessionId: 's' })!
    writeFileSync(file, 'v2')

    const res = restoreBackup(b.id)
    expect(readFileSync(file, 'utf-8')).toBe('v1')
    expect(res.previousBackupId).toBeTruthy()
    expect(readdirSync(work).filter((n) => n.includes('.restore-'))).toEqual([])
  })
})

/** 该原路径除指定备份外的其他备份编号（即复原前对当前版本做的备份） */
function listPrevIds(originalPath: string, excludeId: string): string[] {
  const out: string[] = []
  const rootDir = join(backupsRoot, 's')
  for (const d of readdirSync(rootDir)) {
    const m = getBackupManifest(`s/${d}`)
    if (m && m.originalPath === originalPath && m.id !== excludeId) out.push(m.id)
  }
  return out
}
