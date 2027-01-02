/**
 * 接入链接拼装与局域网地址选择。
 *
 * 为什么存在：这两件事只依赖「接入码 + 端口 + 网卡列表」，与实例状态无关；
 * 留在 `multi-instance/index.ts` 会把超限文件继续推高（体量棘轮 800 行）。
 * 不删理由：主系统生成接入信息与轮换接入码必须拼出同一种链接格式，
 * 抽出单点实现避免两处各拼一份。
 */
import { networkInterfaces } from 'os'

/** 局域网可达 IPv4：优先 192.168/10/172.16 段，回退首个非回环 IPv4 */
export function pickLanIPv4(): string | null {
  const ifaces = networkInterfaces()
  const candidates: string[] = []
  for (const list of Object.values(ifaces)) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address)) {
        return item.address
      }
      candidates.push(item.address)
    }
  }
  return candidates[0] ?? null
}

/** 接入链接：`{基地址}/join?code={接入码}`，解析侧唯一实现见 join-link.ts */
export function buildJoinLink(baseUrl: string, code: string): string {
  return `${baseUrl}/join?code=${code}`
}
