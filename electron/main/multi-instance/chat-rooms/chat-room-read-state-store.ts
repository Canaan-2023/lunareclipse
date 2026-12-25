/**
 * 为什么存在：聊天室未读必须按「本机设备 UUID + 房间」持久化，才能在重启后保持，
 * 同时避免同一 UID 的多台设备互相清空已读。
 * 作用：读写 federation/chat-room-read-state.json，保存每个设备在每个房间的已读水位。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { renameFileWithRetry } from '../../utils/atomic-write'

export interface ChatRoomReadState {
  /** 已读到的最后一条消息时间（epoch ms） */
  lastReadTs: number
  /** 已读到的最后一条消息 ID（用于区分同毫秒消息） */
  lastReadMessageId?: string
}

/** 结构：deviceId → gid → 已读水位 */
export type ChatRoomReadStateMap = Record<string, Record<string, ChatRoomReadState>>

export class ChatRoomReadStateStore {
  private readonly file: string

  constructor(root: string) {
    const dir = join(root, 'federation')
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'chat-room-read-state.json')
  }

  load(): ChatRoomReadStateMap {
    try {
      if (!existsSync(this.file)) return {}
      const raw = JSON.parse(readFileSync(this.file, 'utf-8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
      return raw as ChatRoomReadStateMap
    } catch {
      return {}
    }
  }

  save(map: ChatRoomReadStateMap): void {
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
    renameFileWithRetry(tmp, this.file)
  }
}