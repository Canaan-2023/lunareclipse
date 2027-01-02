/**
 * @category UI
 * @summary 工具调用行渲染：摘要提炼、文件路径快捷打开、逐备份撤销按钮
 *
 * 为什么独立：RowRenderer 已承载行协议分段/思考块/子代理/时间线等渲染，工具调用卡片的
 * 摘要与撤销逻辑拆出后两个组件都保持在 500 行软红线内，也让摘要规则与撤销交互可单独演进。
 * 不删理由：AI 工具调用的可读摘要、打开文件路径与备份撤销入口都在这份组件里，
 * 删掉会导致工具行不可读、无法点开文件或无法撤销文件修改。
 */
import { useState } from 'react'
import { Loader2, Check, X } from 'lucide-react'
import type { ConversationRow } from '@shared/types'
import { openFilePreview } from '../Workshop/filePreviewOpener'
import { useT } from '../../i18n/useT'

/** 从工具参数提取文件路径（供点击打开）：Read/Write/Edit 等的 file_path、Grep/LS 的 path 等 */
function extractFilePaths(toolName: string, input: unknown): string[] {
  if (input == null || typeof input !== 'object') return []
  const obj = input as Record<string, unknown>
  const paths: string[] = []
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) paths.push(v.trim())
  }
  switch (toolName) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MoveFile':
    case 'CopyFile':
    case 'DeleteFile':
    case 'Mkdir':
    case 'read_md':
      push(obj.file_path)
      push(obj.path)
      break
    case 'Grep':
    case 'LS':
      push(obj.path)
      break
    case 'Glob':
      // Glob 的 pattern 是 glob 模式不是具体文件，只有给了 path 才可点
      push(obj.path)
      break
    case 'run_command':
      // 有明确 cwd 时可点开目录
      push(obj.cwd)
      break
    case 'Agent': {
      // 子任务里的文件操作路径
      if (Array.isArray(obj.tasks)) {
        for (const t of obj.tasks) {
          if (t && typeof t === 'object') {
            push((t as Record<string, unknown>).file_path)
            push((t as Record<string, unknown>).path)
          }
        }
      }
      break
    }
    default:
      break
  }
  // 去重保序
  return [...new Set(paths)].slice(0, 3)
}

/** 点击打开文件/目录：应用内预览（月蚀窗口内打开，主窗口右侧标签 / 独立窗口面板） */
function openPath(path: string) {
  openFilePreview(path)
}

/** 从工具参数提炼一句话摘要：让用户一眼看到"操作了啥" */
export function summarizeToolInput(
  toolName: string,
  input: unknown,
  t: (key: string, vars?: Record<string, string | number>) => string
): string {
  if (input == null) return ''
  if (typeof input === 'string') return input.length > 60 ? `${input.slice(0, 60)}…` : input
  if (typeof input !== 'object') return String(input)
  const obj = input as Record<string, unknown>
  // 按工具类型挑关键字段
  const pick = (keys: string[]): string | null => {
    for (const k of keys) {
      const v = obj[k]
      if (v == null) continue
      if (typeof v === 'string') return v.length > 60 ? `${v.slice(0, 60)}…` : v
      return JSON.stringify(v)
    }
    return null
  }
  switch (toolName) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'Glob':
    case 'MoveFile':
    case 'CopyFile':
    case 'DeleteFile':
    case 'Mkdir':
    case 'read_md':
      return pick(['file_path', 'path', 'pattern']) ?? ''
    case 'Grep':
      return pick(['pattern']) ? `/${obj.pattern}/ ${obj.path ?? ''}`.trim() : ''
    case 'run_command':
      return pick(['command']) ?? ''
    case 'web_search':
      return pick(['query']) ?? ''
    case 'LS':
      return pick(['path']) ?? ''
    case 'browser':
      return pick(['url', 'selector', 'script']) ?? `${obj.action ?? ''}`.trim()
    case 'computer':
      return pick(['title', 'text', 'keys']) ?? `${obj.action ?? ''}`.trim()
    case 'workflow':
    case 'set_mode':
    case 'mcp':
    case 'backup':
    case 'self':
      return `${obj.action ?? ''}${obj.name ? ` ${obj.name}` : ''}`.trim()
    case 'Agent':
      return obj.tasks
        ? t('chatui.subtaskCount', { n: Array.isArray(obj.tasks) ? obj.tasks.length : 1 })
        : ''
    default:
      return JSON.stringify(obj).slice(0, 60)
  }
}

/** 工具调用卡片：每个工具单独一行，显示操作摘要（看了啥/干了啥）+ 可点开文件路径 */
export function ToolCallRowBlock({ row }: { row: Extract<ConversationRow, { kind: 'toolCall' }> }) {
  const t = useT()
  const running = row.status === 'running'
  const ok = row.status === 'success'
  const err = row.status === 'error'
  const duration = row.startedAt && row.endedAt ? `${row.endedAt - row.startedAt}ms` : null
  const summary = summarizeToolInput(row.toolName, row.input, t)
  const paths = extractFilePaths(row.toolName, row.input)
  return (
    <div className="rounded-btn border border-border-subtle/60 bg-bg-muted/30 px-2.5 py-1.5">
      <div className="flex items-center gap-1.5">
        {running ? (
          <Loader2 size={11} className="animate-spin text-accent" />
        ) : ok ? (
          <Check size={11} className="text-success" />
        ) : err ? (
          <X size={11} className="text-danger" />
        ) : (
          <span className="h-1.5 w-1.5 rounded-full bg-fg-muted/40" />
        )}
        <span className="text-[11px] font-medium text-fg-primary">{row.toolName}</span>
        {summary && <span className="truncate text-[10px] text-fg-muted/80">{summary}</span>}
        <span className="ml-auto shrink-0 text-[9px] text-fg-muted">
          {running ? t('chatui.running') : duration ?? ''}
        </span>
      </div>
      {paths.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          {paths.map((p) => (
            <button
              key={p}
              onClick={() => openPath(p)}
              title={t('chatui.openPath', { path: p })}
              className="max-w-full truncate text-[10px] text-accent underline decoration-accent/40 underline-offset-2 transition-opacity hover:opacity-80"
            >
              📄 {p}
            </button>
          ))}
        </div>
      )}
      {!running && (row.backups?.length || row.backupId) && <ToolRowUndo row={row} />}
      {err && row.error && (
        <div className="mt-1 text-[10px] text-danger">{row.error.message}</div>
      )}
    </div>
  )
}

/** 行内撤销：按备份编号逐个复原（backupId 来自行数据独立字段，不从截断的 output.text 解析） */
function ToolRowUndo({ row }: { row: Extract<ConversationRow, { kind: 'toolCall' }> }) {
  const t = useT()
  const items =
    row.backups && row.backups.length > 0
      ? row.backups
      : row.backupId
        ? [{ backupId: row.backupId }]
        : []
  const [states, setStates] = useState<Record<string, 'idle' | 'undoing' | 'done' | 'error'>>({})

  const handleUndo = async (backupId: string): Promise<void> => {
    if (states[backupId] === 'undoing') return
    setStates((prev) => ({ ...prev, [backupId]: 'undoing' }))
    try {
      const res = await window.lunareclipse?.backupRestore?.(backupId)
      setStates((prev) => ({ ...prev, [backupId]: res?.ok ? 'done' : 'error' }))
    } catch {
      setStates((prev) => ({ ...prev, [backupId]: 'error' }))
    }
  }

  if (items.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {items.map((item) => {
        const state = states[item.backupId] ?? 'idle'
        const label = item.path ? `${item.path}` : item.backupId
        if (state === 'done') {
          return (
            <span key={item.backupId} className="text-[10px] text-success" title={label}>
              {t('chatui.undone')}
            </span>
          )
        }
        return (
          <button
            key={item.backupId}
            data-backup-id={item.backupId}
            onClick={(e) => {
              e.stopPropagation()
              void handleUndo(item.backupId)
            }}
            disabled={state === 'undoing'}
            className="shrink-0 rounded px-1 text-[10px] text-accent hover:underline disabled:opacity-50"
            title={state === 'error' ? t('chatui.undoFailed') : item.backupId}
          >
            {state === 'undoing'
              ? t('chatui.undoing')
              : state === 'error'
                ? t('chatui.undoFailed')
                : items.length > 1 && item.path
                  ? `${t('chatui.undo')} ${item.path}`
                  : t('chatui.undo')}
          </button>
        )
      })}
    </div>
  )
}
