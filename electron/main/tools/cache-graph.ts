/**
 * 缓存图工具（cache_graph）：cache 已是 NNG 的只读投影，本工具按原契约返回「缓存视角」的结构。
 *
 * 为什么存在：AI 的检索线沿 cache 路径走（index.json → *_cache.json → 关联记忆 → 原始记忆），
 * 需要按结构定位节点，而逐文件读内容开销大。旧实现扫描磁盘上的镜像文件；镜像退役后，
 * 这里改为把起点换算成对应的 NNG 节点，扫描唯一的真源 NNG，再按旧命名（*_cache.json、
 * index.json）输出路径——调用方看到的形状不变，但磁盘上只有一份数据。
 *
 * 作用：以缓存文件（index.json / *_cache.json）或缓存文件夹为起点生成树形图（只扫结构不读内容）；
 * 起点换算不到 NNG 时（如 cache_injection/ 投放区、用户手放的旧文件）退回按真实路径字面扫描。
 *
 * 目录边界：cache/AI{aiId}/U{uid}/index 是 NNG/AI{aiId}/U{uid}/root 的投影视角；
 * 会话投放缓存在 {root}/cache_injection/，不属于 NNG 图，只能靠显式起点访问。
 */
import { existsSync, statSync, readdirSync } from 'fs'
import { basename, dirname, join } from 'path'
import type { Tool, ToolResult, ToolContext } from './base-tool'
import {
  cacheFolderToNngFolder,
  cacheIndexToNngRoot,
  cachePathToNngSource,
  nngPathToCacheProjection
} from '../services/cache-projection'

export interface CacheGraphParams {
  start_path?: string
  最大深度?: number
}

export interface GraphNode {
  name: string
  path: string
  type: 'file' | 'root'
  children: GraphNode[]
}

type ResolvedStart =
  | { kind: 'index'; label: string; virtualPath: string; nngLevel1: string; nngRootJson: string }
  | { kind: 'folder'; label: string; virtualPath: string; nngFolder: string }
  | { kind: 'file'; label: string; virtualPath: string; nngFile: string }
  | { kind: 'literal'; label: string; path: string }

export class CacheGraphTool implements Tool<CacheGraphParams> {
  name = 'cache_graph'
  description =
    '查看缓存视角的检索图（NNG 的只读投影，磁盘上没有独立副本）：以缓存文件（index.json / *_cache.json）或缓存文件夹为起点生成树形图（只扫结构，不读 JSON 内容）。参数：start_path（选填，默认 cache/AI{aiId}/U{uid}/index.json；会话投放缓存独立在 cache_injection/，与检索图无关）/ 最大深度（选填，起点为 0，默认不限）。返回 { tree: {name, path, type, children}, 最大深度, 起点 }。看结构层级用本工具，读内容用 Read。'
  parameters = [
    { name: 'start_path', type: 'string' as const, description: '起点文件或文件夹绝对路径，默认 cache/AI{aiId}/U{uid}/index.json', required: false },
    { name: '最大深度', type: 'number' as const, description: '最大深度，起点为 0，下级为 1，默认不限', required: false }
  ]

  execute(params: CacheGraphParams, ctx?: ToolContext): Promise<ToolResult> {
    if (!ctx?.paths) {
      return Promise.resolve({ ok: false, error: 'ToolContext.paths 未初始化' })
    }
    const startPath = (params.start_path || ctx.paths.cacheIndexJson).replace(/\\/g, '/')
    const maxDepth =
      typeof params.最大深度 === 'number' && params.最大深度 >= 0
        ? params.最大深度
        : Number.MAX_SAFE_INTEGER
    const resolved = this.resolveStart(startPath)
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        error: `起点不存在: ${startPath}（缓存是 NNG 的只读投影，该路径既不对应 NNG 节点，也不是磁盘上的真实文件）`
      })
    }
    try {
      const tree = this.buildNode(resolved, 0, maxDepth)
      return Promise.resolve({
        ok: true,
        data: { tree, 最大深度: this.measureDepth(tree), 起点: startPath }
      })
    } catch (err) {
      return Promise.resolve({ ok: false, error: (err as Error).message })
    }
  }

  /** 把起点换算成 NNG 侧实体；换算不到才退回字面路径（投放区/用户手放文件） */
  private resolveStart(startPath: string): ResolvedStart | null {
    // 1) 索引：cache/**/index.json（虚拟或旧残留）或 NNG/**/root.json
    // root.json 可能尚未写入（新作用域），只要一级目录在就仍能出树，避免"空图 = 起点不存在"的误报
    const nngRootJson = cacheIndexToNngRoot(startPath)
    if (nngRootJson) {
      const nngLevel1 = `${dirname(nngRootJson).replace(/\\/g, '/')}/root`
      if (existsSync(nngRootJson) || existsSync(nngLevel1)) {
        return { kind: 'index', label: 'index.json', virtualPath: startPath, nngLevel1, nngRootJson }
      }
    }
    if (startPath.endsWith('/root.json') && /\/NNG\/AI\d+\/U\d+\/root\.json$/.test(startPath) && existsSync(startPath)) {
      return {
        kind: 'index',
        label: 'index.json',
        virtualPath: startPath.replace(/\/NNG(\/AI\d+\/U\d+)\/root\.json$/, '/cache$1/index.json'),
        nngLevel1: `${dirname(startPath).replace(/\\/g, '/')}/root`,
        nngRootJson: startPath
      }
    }
    // 2) 文件夹：cache/**/index[/...] 或 NNG/**/root[/...]
    const nngFolder = this.resolveNngFolder(startPath)
    if (nngFolder && existsSync(nngFolder)) {
      return { kind: 'folder', label: basename(startPath), virtualPath: startPath, nngFolder }
    }
    // 3) 文件：*_cache.json（虚拟）或真实 *_nng.json
    const nngFile = this.resolveNngFile(startPath)
    if (nngFile && existsSync(nngFile)) {
      const virtualPath = nngPathToCacheProjection(nngFile) ?? startPath
      return { kind: 'file', label: basename(virtualPath), virtualPath, nngFile }
    }
    // 4) 字面路径：起点确实在磁盘上（投放区缓存、旧残留文件）就按真实结构扫描
    if (existsSync(startPath)) {
      return { kind: 'literal', label: basename(startPath), path: startPath }
    }
    return null
  }

  private resolveNngFolder(p: string): string | null {
    const mapped = cacheFolderToNngFolder(p)
    if (mapped) return mapped
    const nngScoped = /^(.+\/NNG\/AI\d+\/U\d+)\/root(\/.*)?$/.exec(p.replace(/\/$/, ''))
    if (nngScoped) return `${nngScoped[1]}/root${nngScoped[2] ?? ''}`
    return null
  }

  private resolveNngFile(p: string): string | null {
    if (p.endsWith('_cache.json')) return cachePathToNngSource(p)
    if (p.endsWith('_nng.json')) return p
    return null
  }

  private buildNode(start: ResolvedStart, depth: number, maxDepth: number): GraphNode {
    if (start.kind === 'literal') {
      return this.buildLiteralNode(start.path, depth, maxDepth)
    }
    if (start.kind === 'index') {
      const node: GraphNode = {
        name: start.label,
        path: start.virtualPath,
        type: 'root',
        children: []
      }
      if (depth >= maxDepth) return node
      node.children = this.scanNngFolder(start.nngLevel1, depth + 1, maxDepth)
      return node
    }
    if (start.kind === 'folder') {
      const node: GraphNode = {
        name: start.label,
        path: start.virtualPath,
        type: 'root',
        children: []
      }
      if (depth >= maxDepth) return node
      node.children = this.scanNngFolder(start.nngFolder, depth + 1, maxDepth)
      return node
    }
    // file
    const node: GraphNode = {
      name: start.label,
      path: start.virtualPath,
      type: 'file',
      children: []
    }
    if (depth >= maxDepth) return node
    const sibling = this.nngSiblingFolder(start.nngFile)
    if (sibling) node.children = this.scanNngFolder(sibling, depth + 1, maxDepth)
    return node
  }

  /** 扫描 NNG 文件夹内的 *_nng.json（文件为点），每个子节点经同名文件夹（线）继续下钻 */
  private scanNngFolder(folder: string, childDepth: number, maxDepth: number): GraphNode[] {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) return []
    const children: GraphNode[] = []
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('_nng.json')) continue
      const nngFile = join(folder, entry.name).replace(/\\/g, '/')
      const virtualPath = nngPathToCacheProjection(nngFile)
      if (!virtualPath) continue
      children.push(this.buildNode({ kind: 'file', label: basename(virtualPath), virtualPath, nngFile }, childDepth, maxDepth))
    }
    children.sort((a, b) => a.name.localeCompare(b.name))
    return children
  }

  private nngSiblingFolder(nngFile: string): string | null {
    const name = basename(nngFile).replace(/_nng\.json$/, '')
    const sibling = join(dirname(nngFile), name).replace(/\\/g, '/')
    return existsSync(sibling) ? sibling : null
  }

  /** 字面扫描（投放区 / 磁盘上的旧文件）：与原实现一致，*_cache.json 为点、同名文件夹为线 */
  private buildLiteralNode(filePath: string, depth: number, maxDepth: number): GraphNode {
    const fileName = basename(filePath)
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      const node: GraphNode = { name: fileName, path: filePath, type: 'root', children: [] }
      if (depth >= maxDepth) return node
      node.children = this.scanLiteralFolder(filePath, depth + 1, maxDepth)
      return node
    }
    const node: GraphNode = {
      name: fileName,
      path: filePath,
      type: fileName === 'index.json' ? 'root' : 'file',
      children: []
    }
    if (depth >= maxDepth) return node
    const sibling = this.literalSiblingFolder(filePath)
    if (!sibling || !existsSync(sibling) || !statSync(sibling).isDirectory()) return node
    node.children = this.scanLiteralFolder(sibling, depth + 1, maxDepth)
    return node
  }

  private scanLiteralFolder(folder: string, childDepth: number, maxDepth: number): GraphNode[] {
    const children: GraphNode[] = []
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('_cache.json')) {
        children.push(this.buildLiteralNode(join(folder, entry.name).replace(/\\/g, '/'), childDepth, maxDepth))
      }
    }
    children.sort((a, b) => a.name.localeCompare(b.name))
    return children
  }

  private literalSiblingFolder(filePath: string): string | null {
    const fileName = basename(filePath)
    if (fileName === 'index.json') return join(dirname(filePath), 'index').replace(/\\/g, '/')
    if (fileName.endsWith('_cache.json')) {
      return join(dirname(filePath), fileName.replace(/_cache\.json$/, '')).replace(/\\/g, '/')
    }
    return null
  }

  private measureDepth(node: GraphNode): number {
    if (node.children.length === 0) return 0
    let max = 0
    for (const child of node.children) {
      const d = this.measureDepth(child)
      if (d > max) max = d
    }
    return max + 1
  }
}
