import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { UserStore } from '../electron/main/models/user-store'

/**
 * 改密码的边界：本机账号唯一凭据，改错就会把用户锁在门外——
 * 必须校验旧密码、换新盐重哈希、失败不动磁盘。
 */
describe('UserStore.changePassword：本机账号改密码', () => {
  let root: string
  let store: UserStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'as-password-'))
    store = new UserStore(join(root, 'users.json'))
    store.register('小白', 'pass-1')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('旧密码正确：改完能用新密码登录，旧密码失效', () => {
    const uid = store.listUsers()[0].UID
    expect(store.changePassword(uid, 'pass-1', 'pass-2').ok).toBe(true)
    expect(store.login('小白', 'pass-1').ok).toBe(false)
    expect(store.login('小白', 'pass-2').ok).toBe(true)
  })

  it('换盐重哈希：users.json 里盐与哈希都变了，UID/创建时间不动', () => {
    const uid = store.listUsers()[0].UID
    const before = JSON.parse(readFileSync(join(root, 'users.json'), 'utf-8'))
    const recBefore = before.users.find((u: { UID: number }) => u.UID === uid)
    expect(store.changePassword(uid, 'pass-1', 'pass-2').ok).toBe(true)
    const after = JSON.parse(readFileSync(join(root, 'users.json'), 'utf-8'))
    const recAfter = after.users.find((u: { UID: number }) => u.UID === uid)
    expect(recAfter.盐).not.toBe(recBefore.盐)
    expect(recAfter.密码哈希).not.toBe(recBefore.密码哈希)
    expect(recAfter.UID).toBe(recBefore.UID)
    expect(recAfter.创建时间).toBe(recBefore.创建时间)
    // 不落明文
    expect(JSON.stringify(after)).not.toContain('pass-2')
  })

  it('旧密码错误 / 新密码与原密码相同 / 空新密码：全部拒绝且不动磁盘', () => {
    const uid = store.listUsers()[0].UID
    const before = readFileSync(join(root, 'users.json'), 'utf-8')
    expect(store.changePassword(uid, 'wrong', 'pass-2').ok).toBe(false)
    expect(store.changePassword(uid, 'pass-1', 'pass-1').ok).toBe(false)
    expect(store.changePassword(uid, 'pass-1', '').ok).toBe(false)
    expect(readFileSync(join(root, 'users.json'), 'utf-8')).toBe(before)
    expect(store.login('小白', 'pass-1').ok).toBe(true)
  })

  it('账号不存在：拒绝', () => {
    expect(store.changePassword(9999, 'pass-1', 'pass-2').ok).toBe(false)
  })

  it('改密码不改登录态（仍保持当前用户）', () => {
    const uid = store.listUsers()[0].UID
    expect(store.getCurrentUser()?.UID).toBe(uid)
    expect(store.changePassword(uid, 'pass-1', 'pass-2').ok).toBe(true)
    expect(store.getCurrentUser()?.UID).toBe(uid)
  })
})
