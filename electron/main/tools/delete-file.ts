/**
 * 删除文件工具：为什么存在——AI 整理文件时需要删除，但删除不可逆，行为必须明确可控；
 * 月蚀是本地 AI 助手，主流程允许全盘删除（用户授权），因此依赖工具描述中的
 * 提示 + recursive 显式语义来约束 AI，而不是路径白名单。
 * 作用：delete_file 按 file_paths 删除文件/目录（recursive 控制目录递归删除），
 * 逐路径 try/catch 保证单条失败不中断其余删除，结果数组供 AI 判断哪些失败。
 * 备份：executeTool 执行前会把这些路径移进备份区（ctx.preDeleteBackups），已被移走的路径
 * 按删除成功返回并附备份编号，可用 backup（action=restore） 复原。
 */
import { rmSync, existsSync } from 'fs'
import type { Tool, ToolResult, ToolContext } from './base-tool'
import { resolveToolPath, toolPathKey } from './base-tool'

export interface DeleteFileParams {
  file_paths: string[]
  recursive?: boolean
}

export class DeleteFileTool implements Tool<DeleteFileParams> {
  name = 'DeleteFile'
  description = '批量删除文件或目录（删除前会自动把文件或整个文件夹移入备份区，可用 backup（action=restore） 按备份编号复原）。参数：file_paths（必填，绝对路径数组）/ recursive（目录递归删除，默认 true）。返回 { results: [{path, deleted, error?, backupId?}], deletedCount }。'
  parameters = [
    { name: 'file_paths', type: 'array' as const, description: '绝对路径数组', required: true },
    { name: 'recursive', type: 'boolean' as const, description: '目录递归删除', required: false, default: true }
  ]

  // 行为声明：删除不可逆属最高破坏性；文件系统变更需串行
  behavior = {
    destructive: true,
    concurrencySafe: false
  }

  execute(params: DeleteFileParams, ctx?: ToolContext): Promise<ToolResult> {
    const resolvePath = (p: string) => resolveToolPath(p, ctx)
    const recursive = params.recursive ?? true
    const results: Array<{ path: string; deleted: boolean; error?: string; backupId?: string; backupWarning?: string }> = []
    // 同一路径出现两次先去重（否则第二次会误报“不存在”）；去重键与执行前备份那一层同一个口径
    const seen = new Set<string>()
    const paths: string[] = []
    for (const p of params.file_paths ?? []) {
      const abs = resolvePath(p)
      const key = toolPathKey(abs)
      if (seen.has(key)) continue
      seen.add(key)
      paths.push(abs)
    }

    for (const abs of paths) {
      const pre = ctx?.preDeleteBackups?.get(abs)
      try {
        if (!existsSync(abs)) {
          if (pre?.backupId) {
            // 执行链已把该路径移入备份区（删除=移进备份区）
            ctx?.handleAccessed?.(abs)
            results.push({
              path: abs,
              deleted: true,
              backupId: pre.backupId,
              ...(pre.removalError ? { backupWarning: `原件未能删除干净（${pre.removalError}），备份已保留（${pre.backupId}）` } : {})
            })
            continue
          }
          results.push({ path: abs, deleted: false, error: '不存在', ...(pre?.warning ? { backupWarning: pre.warning } : {}) })
          continue
        }
        rmSync(abs, { recursive, force: false })
        ctx?.handleAccessed?.(abs)
        results.push({
          path: abs,
          deleted: true,
          ...(pre?.backupId ? { backupId: pre.backupId } : {}),
          ...(pre?.warning ? { backupWarning: pre.warning } : {}),
          ...(pre?.removalError ? { backupWarning: `原件清理过程中曾有失败（${pre.removalError}），备份已保留（${pre.backupId}）` } : {})
        })
      } catch (err) {
        results.push({
          path: abs,
          deleted: false,
          error: (err as Error).message,
          ...(pre?.backupId ? { backupId: pre.backupId } : {}),
          ...(pre?.backupId
            ? { backupWarning: `原件未能删除干净（${pre.removalError ?? (err as Error).message}），备份已保留（${pre.backupId}），可用 backup（action=restore） 复原` }
            : pre?.warning
              ? { backupWarning: pre.warning }
              : {})
        })
      }
    }

    const ok = results.every(r => r.deleted)
    return Promise.resolve({ ok, data: { results, deletedCount: results.filter(r => r.deleted).length } })
  }
}
