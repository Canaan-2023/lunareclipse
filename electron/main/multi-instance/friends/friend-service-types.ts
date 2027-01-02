/**
 * @category 多实例
 * @summary 好友服务依赖与文件传输端口类型（从 friend-service 拆出）
 */
import type { LanPeer } from '../lan/lan-types'
import type { LanSendResult } from '../lan/lan-service'
import type { LanDirectoryProgress, LanDirectoryResult, SendStreamResult } from '../lan/lan-stream'
import type { FriendChatMessage, FriendEvent } from './friend-types'

/** 邀请选择器返回值（主进程 dialog 选择 + 统计后传入） */
export interface FriendFilePick {
  path: string
  name: string
  kind: 'file' | 'dir'
  totalBytes: number
  files: number
  dirs: number
}

/**
 * 中继上传端口（L1.5 主系统中继）：FriendService 只消费「登记 → 流式上传」三个动作，
 * 不持有 RelayService 内部状态；直传改走中继后，接收方同意制仍由中继端 confirm 流程保证。
 */
export interface RelayUploadPort {
  beginUpload(input: {
    receiverUid: number
    kind: 'file' | 'dir'
    name: string
    totalBytes: number
    files: number
    dirs: number
  }): { ok: boolean; itemId?: string; error?: string }
  uploadFile(filePath: string, opts: { itemId: string; name: string }): Promise<{ ok: boolean; error?: string }>
  uploadDirectory(dirPath: string, opts: { itemId: string; name: string }): Promise<{ ok: boolean; error?: string }>
}

/**
 * 好友系统（L1）业务门面：好友簿 + 私聊 + 邀请制直传，基于 L0 局域网底座。
 */
export interface FriendServiceDeps {
  root: string
  getIdentity: () => { uid: number; 用户名: string } | null
  getDeviceId?: () => string | null
  sendLan: (uid: number, type: string, payload: unknown, deviceId?: string) => LanSendResult
  listPeers: () => LanPeer[]
  listRoster: () => LanPeer[]
  emit: (event: FriendEvent) => void
  sendLanFile: (uid: number, filePath: string, options?: { name?: string; transferId?: string; deviceId?: string }) => Promise<SendStreamResult>
  sendLanDirectory: (uid: number, dirPath: string, options?: { transferId?: string; onProgress?: (p: LanDirectoryProgress) => void; deviceId?: string }) => Promise<LanDirectoryResult>
  getDownloadDir: () => string
  aiConfig?: { isDirectChatEnabled: (chatId: string) => boolean }
  aiReply?: (peerUid: number, msg: FriendChatMessage) => Promise<string | null>
  getRelay?: () => RelayUploadPort | null
}