/**
 * 单测统一隔离 userData 根：备份区（backups）与动作记录（activity）落在临时目录，
 * 避免跑单测时写进真实开发数据 data/userdata（曾因新增的写前备份/活动记录污染真实目录）。
 * 每个测试文件各自建一个临时目录，退出时清理。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'lunareclipse-test-userdata-'))
process.env.LUNARECLIPSE_USER_DATA = dir
process.once('exit', () => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 })
  } catch {
    /* 进程退出清理失败不拖垮测试进程 */
  }
})
