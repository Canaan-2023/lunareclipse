/**
 * @category 基础设施
 * @summary 设备身份：UUID 是设备名，也是对外账号；装机生成、跨重启不变
 *
 * 为什么存在：0.56 取消主/分系统后，跨机识别不再依赖主系统发号。每台月蚀需要一个稳定、
 * 与账号（UID）解耦的设备标识：UUID 对外作为"账号"，UID 只在内部记账，界面展示用户名。
 *
 * 写入边界：只新增/读写 `node.json`，**不碰 instance.json、不删任何数据**。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { randomUUID, createHash } from 'crypto'
import { dirname, join } from 'path'
import { renameFileWithRetry } from '../utils/atomic-write'

/** node.json 结构（版本化便于后续字段扩展；未知字段原样保留由调用方决定） */
export interface NodeIdentity {
  version: 1
  /** 设备 UUID（对外账号） */
  uuid: string
  /** 生成时间（ISO 字符串） */
  createdAt: string
}

/** UUID v1~v5 形态校验（announce 包来源校验用；不做严格 RFC 位校验，够防脏数据即可） */
export function isValidDeviceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  )
}

/** 进程内缓存：同一 root 只读一次盘（Identity 创建后不变） */
const identityCache = new Map<string, NodeIdentity>()

/**
 * 读取/创建本机设备身份。
 * - 已有合法 `node.json` → 直接返回（绝不重写，避免制造无意义写入）
 * - 文件损坏/缺失 → 生成新 UUID 并原子写入（不删除原文件内容以外的任何数据）
 */
export function loadNodeIdentity(root: string): NodeIdentity {
  const cached = identityCache.get(root)
  if (cached) return cached

  const path = join(root, 'node.json')
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<NodeIdentity>
      if (isValidDeviceId(raw.uuid)) {
        const identity: NodeIdentity = {
          version: 1,
          uuid: raw.uuid,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
        }
        identityCache.set(root, identity)
        return identity
      }
    }
  } catch {
    // 损坏：按缺失处理，下面重建（不抛错、不阻断启动）
  }

  const identity: NodeIdentity = {
    version: 1,
    uuid: randomUUID(),
    createdAt: new Date().toISOString(),
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(identity, null, 2), 'utf-8')
  renameFileWithRetry(tmp, path)
  identityCache.set(root, identity)
  return identity
}

/** 测试专用：清空缓存（避免同一临时目录复用旧身份） */
export function resetNodeIdentityCacheForTest(): void {
  identityCache.clear()
}

/**
 * 用户改本机设备 UUID（设置 → 局域网 → 本机账号）。
 *
 * 为什么存在：UUID 既是设备名也是对外账号，用户会遇到「换机迁移」「多台统一编号」「地址泄露后
 * 换号」这类需求，此前只能在 node.json 里手工改（且没有校验，写坏了下次启动会被当成损坏重建）。
 *
 * **不更新进程内缓存**：`identity` 在 `MultiInstanceService` 构造期就被注入 LAN 广播、路由栈节点
 * 键、房间/好友成员表；运行中换值会让「我是谁」与已建立的对端表打架。这里只落盘，本次运行仍用
 * 旧值，下次启动由 `loadNodeIdentity` 读到新值——调用方必须把「重启生效」告诉用户。
 *
 * 写入沿用 loadNodeIdentity 的同一套原子写（临时文件 + rename），并保留原 createdAt。
 * @returns 写入后的身份（uuid 为新值）；uuid 非法时抛错，由调用方转成用户可读原因。
 */
export function saveNodeIdentityUuid(root: string, uuid: string): NodeIdentity {
  const next = typeof uuid === 'string' ? uuid.trim().toLowerCase() : ''
  if (!isValidDeviceId(next)) {
    throw new Error('UUID 必须是 8-4-4-4-12 的十六进制格式')
  }
  const path = join(root, 'node.json')
  const identity: NodeIdentity = {
    version: 1,
    uuid: next,
    createdAt: identityCache.get(root)?.createdAt ?? new Date().toISOString(),
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(identity, null, 2), 'utf-8')
  renameFileWithRetry(tmp, path)
  return identity
}

/** 生成一个新设备 UUID（「换一个」按钮用；随机 v4，与首次装机同源） */
export function generateDeviceUuid(): string {
  return randomUUID()
}

/**
 * 只读磁盘上的设备 UUID（不建文件、不动缓存）。
 * 为什么需要：`identityCache` 是「本次运行」的身份，用户改完 UUID 后它仍是旧值；
 * 设置页要显示「已保存、下次启动生效」的新值，只能直接读 `node.json`，否则点完按钮界面毫无变化。
 * 文件缺失/损坏/格式非法 → null，由调用方回落到运行中的身份。
 */
export function readNodeIdentityUuid(root: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, 'node.json'), 'utf-8')) as Partial<NodeIdentity>
    return isValidDeviceId(raw.uuid) ? raw.uuid : null
  } catch {
    return null
  }
}

/**
 * 由设备 UUID 派生本机 UID 起始号（6 位，100000~999999）。
 * 0.56 无主系统统一发号后，UID 只做内部记账；若两台全新设备都从 1 开始，
 * 局域网对端表会按 uid 互相覆盖。用设备派生号把撞号概率降到 ~1/90 万。
 */
export function deriveUidBase(deviceId: string): number {
  const digest = createHash('sha1').update(deviceId).digest()
  return 100_000 + (digest.readUInt32BE(0) % 900_000)
}
