/**
 * @category i18n
 * @summary `memory` 域文案分片（30 条 zh/en 配对）
 * 为什么存在：界面文案随 UI 域增长，全部塞进单个 `locales.ts` 会让任意 UI 域的改动
 * 都在同一文件上产生 merge 冲突；按域分片后各域独立演进（ADR-07）。
 * 不删理由：本文件是该域文案的唯一来源，宿主 barrel 用对象展开合并；条目保持
 * `{ zh, en }` 成对（按域拆、**不按语言拆**——配对是「单侧漏 key」的类型级防线）。
 */
import type { DictEntry } from '../dict-types'

const dict = {
  // ===== 记忆/图谱数据面板 =====
  'memoryGraph.title': { zh: '记忆与图谱', en: 'Memory & Graph' },
  'memoryGraph.loading': { zh: '加载中…', en: 'Loading…' },
  'memoryGraph.empty': { zh: '暂无数据', en: 'No data' },
  'memoryGraph.refresh': { zh: '刷新', en: 'Refresh' },
  'memoryGraph.close': { zh: '关闭', en: 'Close' },
  'memoryGraph.closeAria': { zh: '关闭记忆与图谱面板', en: 'Close memory & graph panel' },
  'memoryGraph.noContent': { zh: '（无内容）', en: '(No content)' },
  'memoryGraph.type.meta': { zh: '元认知', en: 'Meta' },
  'memoryGraph.type.high': { zh: '高阶', en: 'High' },
  'memoryGraph.type.standard': { zh: '普通', en: 'Standard' },
  'memoryGraph.tab.nng': { zh: 'NNG 图谱', en: 'NNG Graph' },
  'memoryGraph.tab.cache': { zh: '缓存图谱', en: 'Cache Graph' },
  'memoryGraph.hint': { zh: '滚轮平移 · Ctrl+滚轮缩放 · 拖拽画布 · 点击节点查看 JSON', en: 'Scroll to pan · Ctrl+scroll to zoom · Drag canvas · Click a node to view JSON' },
  'memoryGraph.zoomIn': { zh: '放大', en: 'Zoom in' },
  'memoryGraph.zoomOut': { zh: '缩小', en: 'Zoom out' },
  'memoryGraph.zoomFit': { zh: '适应视图', en: 'Fit view' },
  'memoryGraph.reset': { zh: '重置视图', en: 'Reset view' },
  'memoryGraph.jsonPreview': { zh: 'JSON 预览', en: 'JSON Preview' },
  'memoryGraph.closePreview': { zh: '关闭预览', en: 'Close preview' },

  // ===== Memory Workflow section =====
  'settings.fetchModelsTitle': { zh: '从服务端拉取可用模型列表', en: 'Fetch models from server' },

  // 记忆工作流的设置页文案已全部移除：该 Tab 因不再有任何可配置项被删除，
  // 预算入口只在「数据 → 内部会话存储」，提示词与工作流文件仍在 workflows/prompts/ 下。

} satisfies Record<string, DictEntry>

export default dict
