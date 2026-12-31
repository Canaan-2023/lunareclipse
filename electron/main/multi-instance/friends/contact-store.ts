/**
 * 为什么存在：好友名单是各实例"本机持有"的资产，需落盘并在重启后恢复，不随 LAN 断线丢失。
 * 作用：读写好友联系人清单（federation/contacts.json），结构损坏时安全回退空列表。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { renameFileWithRetry } from '../../utils/atomic-write'
import { join } from 'path'
import type { ContactsFile, FriendContact, FriendStatus } from './friend-types'
import { isValidDeviceId } from '../node-identity'

/**
 * 联系人账号键 = 设备 UUID（唯一对外身份）。同 uid 的不同设备据此分别记账，不互相覆盖；
 * 无设备 UUID 的记录不参与任何匹配（协议不提供区分同 uid 多设备的依据）。
 */
export function contactAccountKey(contact: Pick<FriendContact, 'deviceId'>): string {
  return contact.deviceId ?? ''
}

/**
 * 好友簿存储（abyssac_data/federation/contacts.json）。
 * 本机持有 × 崩溃安全：整文件原子覆写（.tmp + rename）。
 * 不产生 oplog、不进主分记忆汇聚（与 L0 目录白名单一致）。
 */
export class ContactStore {
  private readonly path: string

  constructor(root: string) {
    const dir = join(root, 'federation')
    mkdirSync(dir, { recursive: true })
    this.path = join(dir, 'contacts.json')
  }

  load(): FriendContact[] {
    try {
      if (!existsSync(this.path)) return []
      const raw = JSON.parse(readFileSync(this.path, 'utf-8')) as ContactsFile
      if (!Array.isArray(raw.contacts)) return []
      return raw.contacts
        // 只保留带合法设备 UUID 的记录；旧记录（无 UUID / 非法 UUID）忽略
        .filter((c): c is FriendContact => !!c && isValidDeviceId(c.deviceId))
    } catch {
      return []
    }
  }

  private save(contacts: FriendContact[]): void {
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), contacts } satisfies ContactsFile, null, 2), 'utf-8')
    renameFileWithRetry(tmp, this.path)
  }

  /** 定位记录下标：只按设备 UUID 精确匹配 */
  private findIndex(contacts: FriendContact[], deviceId: string): number {
    if (!deviceId) return -1
    return contacts.findIndex((c) => c.deviceId === deviceId)
  }

  get(deviceId: string): FriendContact | null {
    const contacts = this.load()
    const idx = this.findIndex(contacts, deviceId)
    return idx >= 0 ? contacts[idx] : null
  }

  /** 新增或覆盖更新（保留 status/direction/addedAt 由调用方传入）；只接受带设备 UUID 的记录 */
  upsert(contact: FriendContact): void {
    if (!isValidDeviceId(contact.deviceId)) return
    const contacts = this.load()
    const exact = contacts.findIndex((c) => c.deviceId === contact.deviceId)
    if (exact >= 0) {
      contacts[exact] = contact
      this.save(contacts)
      return
    }
    contacts.push(contact)
    this.save(contacts)
  }

  /** 状态流转：friend | blocked | pending（附方向） */
  setStatus(deviceId: string, status: FriendStatus, direction?: 'in' | 'out'): FriendContact | null {
    const contacts = this.load()
    const idx = this.findIndex(contacts, deviceId)
    if (idx < 0) return null
    const updated: FriendContact = { ...contacts[idx], status, ...(direction ? { direction } : {}) }
    contacts[idx] = updated
    this.save(contacts)
    return updated
  }

  /** 更新展示字段（昵称快照/备注/分组） */
  patch(deviceId: string, patch: Partial<Pick<FriendContact, '昵称' | '备注' | '分组'>>): FriendContact | null {
    const contacts = this.load()
    const idx = this.findIndex(contacts, deviceId)
    if (idx < 0) return null
    const updated: FriendContact = { ...contacts[idx], ...patch }
    contacts[idx] = updated
    this.save(contacts)
    return updated
  }

  remove(deviceId: string): void {
    const contacts = this.load()
    const idx = this.findIndex(contacts, deviceId)
    if (idx < 0) return
    contacts.splice(idx, 1)
    this.save(contacts)
  }
}
