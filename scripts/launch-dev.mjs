/**
 * 开发启动入口（替代直接调用 `electron-vite dev`）。
 *
 * 为什么存在：`electron-vite dev` 每次启动都会全量构建 main + preload（约 2.8s，占冷启动
 * 总耗时近一半），但绝大多数启动并没有改过这两个进程的源码。本脚本先比对源码与产物的
 * mtime：未变更则走「skip 构建」快路径（electron-vite 的 rendererOnly 模式：只起渲染
 * dev server，随后拉起 Electron 加载 out/ 里已有的 main/preload 产物）；有变更才回退到
 * 完整 `electron-vite dev`（保持原有的 main/preload watch 体验）。
 *
 * 注意：快路径不 watch main/preload，改了这两个目录（或 shared/）后需要重启开发版，
 * 重启时 mtime 比对会发现变更并自动构建；脚本运行中检测到变更也会打印提示。
 */
import { readdirSync, statSync, watch } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_DIRS = ['electron', 'shared']
const SOURCE_FILES = ['electron.vite.config.ts', 'package.json']
const OUT_MAIN = join(ROOT, 'out/main/index.js')
const OUT_PRELOAD_CANDIDATES = [join(ROOT, 'out/preload/index.mjs'), join(ROOT, 'out/preload/index.js')]

/** 递归取目录下文件的最新 mtime（跳过 node_modules / out / 隐藏目录） */
function newestMtime(dir) {
  let newest = 0
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name.startsWith('.')) continue
      const full = join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else {
        try {
          const mtime = statSync(full).mtimeMs
          if (mtime > newest) newest = mtime
        } catch {
          /* 文件在扫描期间被删除，忽略 */
        }
      }
    }
  }
  return newest
}

function newestSourceMtime() {
  let newest = 0
  for (const rel of SOURCE_DIRS) newest = Math.max(newest, newestMtime(join(ROOT, rel)))
  for (const rel of SOURCE_FILES) {
    try {
      newest = Math.max(newest, statSync(join(ROOT, rel)).mtimeMs)
    } catch {
      /* 缺失的文件不参与比较 */
    }
  }
  return newest
}

/** main/preload 产物中最旧的 mtime 与是否存在（缺任一产物即视为需要构建） */
function outputsState() {
  const files = [OUT_MAIN, ...OUT_PRELOAD_CANDIDATES.filter((p) => {
    try {
      return statSync(p).isFile()
    } catch {
      return false
    }
  })]
  let oldest = Infinity
  for (const p of files) {
    try {
      oldest = Math.min(oldest, statSync(p).mtimeMs)
    } catch {
      return { complete: false, oldest: 0 }
    }
  }
  return { complete: files.length >= 2, oldest: oldest === Infinity ? 0 : oldest }
}

function needsBuild() {
  const sources = newestSourceMtime()
  const outputs = outputsState()
  if (!outputs.complete) return { build: true, reason: 'main/preload 产物缺失' }
  if (sources > outputs.oldest) return { build: true, reason: 'main/preload 源码有变更' }
  return { build: false, reason: `源码未变更（产物 mtime 新于源码 ${((outputs.oldest - sources) / 1000).toFixed(1)}s）` }
}

/** 完整构建 + watch 路径：保持 electron-vite dev 原有行为 */
function runFullDev() {
  console.log('[launch-dev] 走完整构建：electron-vite dev')
  const cli = join(ROOT, 'node_modules/electron-vite/bin/electron-vite.js')
  const child = spawn(process.execPath, [cli, 'dev'], { cwd: ROOT, stdio: 'inherit' })
  child.on('close', (code) => process.exit(code ?? 0))
}

/** 快路径：跳过构建，仅起渲染 dev server 后再拉起 Electron */
async function runFastDev() {
  console.log('[launch-dev] 跳过 main/preload 构建，直接启动渲染 dev server + Electron')
  const { createServer } = await import('electron-vite')
  // rendererOnly: 不构建 main/preload；监听渲染 dev server 后由 electron-vite 拉起 Electron。
  // ELECTRON_RENDERER_URL 由 createServer 内部设置，窗口据此加载 dev server。
  await createServer({ root: ROOT }, { rendererOnly: true })
}

/** 快路径下提醒 main/preload 变更（避免误以为热重载生效） */
function watchSourceHint() {
  let notified = false
  for (const rel of SOURCE_DIRS) {
    try {
      watch(join(ROOT, rel), { recursive: true }, (_event, file) => {
        if (!file) return
        if (file.startsWith('node_modules') || file.startsWith('out')) return
        if (notified) return
        notified = true
        console.log(`[launch-dev] 检测到 ${rel}/${file} 变更：本次跳过构建，重启开发版（关闭窗口后重新启动）才会应用`)
      })
    } catch {
      /* 目录不存在或 watch 不可用：不阻断启动 */
    }
  }
}

const decision = needsBuild()
console.log(`[launch-dev] ${decision.reason}`)
if (decision.build) {
  runFullDev()
} else {
  watchSourceHint()
  await runFastDev()
}
