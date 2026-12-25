/**
 * @category 服务
 * @summary 本地推理服务守护：应用启动时自动拉起本机模型服务，退出时按配置回收自身拉起的实例
 *
 * 为什么存在：月蚀的 local / ollama 接入指向本机回环端点（实测为 Strata 的 127.0.0.1:8080），
 * 该端点是独立进程，此前完全不在应用的生命周期内——服务不在时每一次对话都只得到
 * `Connection error.`，用户必须自己去开一个终端窗口把模型跑起来（2026-12-18 实录：
 * 服务 15:21 退出，此后所有请求失败，日志里只有一条条 Connection error，看不出该做什么）。
 * 「打开应用就能用」是这个能力的底线，因此把拉起 + 就绪等待收进主进程。
 *
 * 什么作用：进程内单例守护。启动时先探测 `${baseURL}/models`：
 * - 已就绪 → 什么都不做（不接管、不重启别人起的实例）；
 * - 不可达且配置允许 → 按 launcher 拉起子进程（默认自动探测本机 Strata 安装），
 *   每 3s 轮询一次直到就绪或超时，全程写 logs/main-errors.log；
 * - 应用退出 → 只回收「本进程拉起」的那棵进程树。
 *
 * 设计约束（改动前必读）：
 * 1. 只在 baseURL 指向回环（127.0.0.1 / localhost / ::1）时生效——云模型端点绝不在此拉起任何进程；
 * 2. 探测带 2s 短超时，模型冷加载期间**不得阻塞启动**（拉起后异步轮询，窗口照常开）；
 * 3. 拉起目标是进程树（python → strata.exe），回收必须按 pid 整树 kill，漏杀即留孤儿吃满显存；
 * 4. 任何失败只写日志、不抛异常——本地模型起不来不能连累应用启动。
 */
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import http from 'http'
import https from 'https'
import type { AppConfig, LocalModelConfig } from '@shared/types'
import { setLocalModelStartupGate } from '../api/llm/local-model-gate'
import { logError, logInfo } from './crash-logger'

/** 单次就绪探测超时：够一次本机 HTTP 往返即可，绝不能把启动流程拖住 */
const PROBE_TIMEOUT_MS = 2000
/** 就绪轮询间隔 */
const POLL_INTERVAL_MS = 3000
/** 启动过程进度日志节流（避免 3s 一条刷屏） */
const LOG_INTERVAL_MS = 15000
/** 默认冷加载预算：35B 级 MoE 读权重 + 专家缓存落盘实测 60~120s，给到 4 分钟 */
const DEFAULT_READY_TIMEOUT_MS = 240_000

const LOG_TAG = 'local-model'

/** 本进程拉起的子进程（不是本进程拉起的一律不碰） */
let ownedChild: ChildProcess | null = null
/** 本进程拉起实例服务的端口：设置里改本地端点（换端口）时判定是否要重启实例 */
let ownedPort: number | null = null
/** 并发去重：启动期/多次调用只跑一次探测-拉起流程 */
let ensuring: Promise<void> | null = null
/** 正在拉起的目标端点：端点变了不能复用旧 promise（否则切端点后新端点永远等不到拉起） */
let ensuringBaseURL: string | null = null
/** 由配置驱动的退出回收开关（默认 true，关闭后应用退出时模型继续驻留，下次启动秒开） */
let stopWithApp = true
/** 启动闸门：拉起期间非空，LLM 请求侧据此等待而不是直接报 Connection error */
let startupGate: Promise<boolean> | null = null
let settleStartupGate: ((ok: boolean) => void) | null = null

/** 把「启动中」暴露给 LLM 客户端（见 api/llm/local-model-gate.ts 的取舍说明） */
setLocalModelStartupGate(() => startupGate)

/** 关闭启动闸门：就绪/失败/超时都必须关，否则请求侧会一直等到自己的等待上限 */
function closeStartupGate(ok: boolean): void {
  const settle = settleStartupGate
  settleStartupGate = null
  startupGate = null
  settle?.(ok)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 回环判定：只有本机端点才归本守护管 */
export function isLoopbackBaseURL(url: string | undefined): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/** 从 baseURL 取端口（缺省按协议给 80/443） */
function portOf(baseURL: string): number {
  try {
    const u = new URL(baseURL)
    if (u.port) return Number(u.port)
    return u.protocol === 'https:' ? 443 : 80
  } catch {
    return 8080
  }
}

/**
 * 单次就绪探测：GET `${baseURL}/models`。
 * 只有拿到 200 + 模型列表结构才算就绪——服务刚监听但模型还在加载时接口不返回列表，
 * 提前判定「就绪」会让用户的第一句话照样撞上空转的端点。
 */
function probeOnce(url: string, apiKey: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const mod = url.startsWith('https:') ? https : http
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const req = mod.get(
        url,
        {
          timeout: timeoutMs,
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
        },
        (res) => {
          let body = ''
          res.setEncoding('utf-8')
          res.on('data', (chunk: string) => {
            if (body.length < 8192) body += chunk
          })
          res.on('end', () => done(res.statusCode === 200 && /"data"|"models"/.test(body)))
          res.on('error', () => done(false))
        }
      )
      req.on('timeout', () => {
        req.destroy()
        done(false)
      })
      req.on('error', () => done(false))
    } catch {
      done(false)
    }
  })
}

/** 对外探测（baseURL 末尾斜杠归一，避免拼出 `//models`） */
export function probeLocalModel(baseURL: string, apiKey: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!baseURL) return Promise.resolve(false)
  return probeOnce(`${baseURL.replace(/\/+$/, '')}/models`, apiKey, timeoutMs)
}

interface Launcher {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
}

/** 占位符替换：{pid} 便于把实例生命周期绑定到本进程，{port}/{model} 便于复用一个配置 */
function fill(template: string, ctx: { pid: number; port: number; model: string }): string {
  return template
    .replace(/\{pid\}/g, String(ctx.pid))
    .replace(/\{port\}/g, String(ctx.port))
    .replace(/\{model\}/g, ctx.model)
}

/**
 * 自动探测本机 Strata 安装。
 * 走真实入口（自带 python + serve/server.py + install/strata-<model>.json），不经过 .bat：
 * 批处理要经 cmd.exe 二次解析引号，路径一变就静默失败，而 python.exe 直接 exec 稳定得多。
 * 目录 / 解释器 / 启动脚本 / 模型运行配置任一缺失即返回 null，交由调用方按「无启动器」处理。
 */
function detectStrataLauncher(model: string, port: number): Launcher | null {
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return null
  const root = join(localAppData, 'Strata')
  const terminal = join(root, 'terminal', 'current')
  const python = join(terminal, 'python', 'python.exe')
  const server = join(terminal, 'serve', 'server.py')
  if (!existsSync(python) || !existsSync(server)) return null
  const installDir = join(root, 'install')
  if (!existsSync(installDir)) return null
  let runConfig = join(installDir, `strata-${model}.json`)
  if (!existsSync(runConfig)) {
    // 模型名与运行配置文件名不一致时，install 目录里只有一个 strata-*.json 就用它
    const candidates = readdirSync(installDir).filter((f) => /^strata-.+\.json$/.test(f) && f !== 'strata-settings.json')
    if (candidates.length !== 1) return null
    runConfig = join(installDir, candidates[0])
  }
  return {
    command: python,
    args: [server, '--engine', 'strata', '--config', runConfig, '--port', String(port)],
    cwd: terminal,
    // 与 Strata 自己的启动脚本保持同一环境口径（SM89 性能模式关、Python 按 UTF-8 处理路径）
    env: { STRATA_SM89_PERF: '0', PYTHONUTF8: '1' }
  }
}

/** 解析启动方式：显式配置优先，未配置则自动探测 Strata；都不成立返回 null */
function resolveLauncher(cfg: AppConfig): Launcher | null {
  const lm: LocalModelConfig = cfg.localModel ?? {}
  const port = portOf(cfg.llm.baseURL)
  const model = cfg.llm.model ?? ''
  const ctx = { pid: process.pid, port, model }
  const command = (lm.command ?? '').trim()
  if (command) {
    return {
      command,
      args: (lm.args ?? []).map((a) => fill(a, ctx)),
      cwd: lm.cwd ? fill(lm.cwd, ctx) : undefined,
      env: { PYTHONUTF8: '1' }
    }
  }
  return detectStrataLauncher(model, port)
}

/** 记录子进程退出：非预期退出必须留痕，否则只剩「下一条请求又 Connection error」 */
function watchChild(child: ChildProcess): void {
  child.on('error', (err) => {
    logError(LOG_TAG, `本地模型进程启动失败：${(err as Error).message}`)
    if (ownedChild === child) ownedChild = null
    closeStartupGate(false)
  })
  child.on('exit', (code, signal) => {
    if (ownedChild === child) ownedChild = null
    logInfo(LOG_TAG, `本地模型进程退出：code=${code ?? 'null'} signal=${signal ?? 'null'}`)
    // 就绪前退出 = 这次拉起失败，别让等着的请求继续空等
    closeStartupGate(false)
  })
}

/**
 * 保证本地模型就绪（幂等）。
 * 调用方（启动流程）不必等待：内部自带并发去重，重复调用共享同一次执行。
 */
export function ensureLocalModelRunning(cfg: AppConfig): Promise<void> {
  if (ensuring && ensuringBaseURL === cfg.llm.baseURL) return ensuring
  ensuringBaseURL = cfg.llm.baseURL
  ensuring = runEnsure(cfg).finally(() => {
    ensuring = null
    ensuringBaseURL = null
  })
  return ensuring
}

async function runEnsure(cfg: AppConfig): Promise<void> {
  const { baseURL, apiKey, model } = cfg.llm
  // 云端点不归本守护管：绝不在非回环地址上拉起任何进程
  if (!isLoopbackBaseURL(baseURL)) return

  const lm: LocalModelConfig = cfg.localModel ?? {}
  stopWithApp = lm.stopWithApp !== false

  if (await probeLocalModel(baseURL, apiKey)) {
    logInfo(LOG_TAG, `本地模型服务已在运行（${baseURL}，模型 ${model || '未知'}）`)
    return
  }

  if (lm.autoStart === false) {
    logInfo(LOG_TAG, `本地模型服务不可达，且已关闭自动拉起（localModel.autoStart=false）：${baseURL}`)
    return
  }

  const launcher = resolveLauncher(cfg)
  if (!launcher) {
    logError(
      LOG_TAG,
      `本地模型服务不可达（${baseURL}），且未找到可用的启动器：请在本机安装 Strata，或在 config.json 的 localModel.command 中指定启动命令`
    )
    return
  }

  logInfo(LOG_TAG, `本地模型服务不可达，正在拉起：${launcher.command} ${launcher.args.join(' ')}`)
  // 开闸：从这一刻到就绪，前台的请求会等而非直接报错（冷加载 30~120s 是常态）
  startupGate = new Promise<boolean>((resolve) => {
    settleStartupGate = resolve
  })
  try {
    const child = spawn(launcher.command, launcher.args, {
      cwd: launcher.cwd,
      env: { ...process.env, ...(launcher.env ?? {}) },
      // 非 detached：保持父子关系，应用退出时可整树回收；stdio 丢弃，模型自身日志已落 install/*.log
      detached: false,
      stdio: 'ignore',
      windowsHide: true
    })
    ownedChild = child
    ownedPort = portOf(baseURL)
    watchChild(child)
  } catch (err) {
    logError(LOG_TAG, `拉起本地模型失败：${(err as Error).message}`)
    closeStartupGate(false)
    return
  }

  const budget = lm.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const startedAt = Date.now()
  let lastLogAt = 0
  while (Date.now() - startedAt < budget) {
    if (!ownedChild) {
      logError(LOG_TAG, '本地模型进程在就绪前退出，放弃等待（详见 Strata 自身日志）')
      return
    }
    if (await probeLocalModel(baseURL, apiKey)) {
      logInfo(LOG_TAG, `本地模型服务已就绪（${baseURL}，耗时 ${Math.round((Date.now() - startedAt) / 1000)}s）`)
      closeStartupGate(true)
      return
    }
    if (Date.now() - lastLogAt >= LOG_INTERVAL_MS) {
      lastLogAt = Date.now()
      logInfo(LOG_TAG, `等待本地模型就绪…（已等 ${Math.round((Date.now() - startedAt) / 1000)}s / 上限 ${Math.round(budget / 1000)}s）`)
    }
    await sleep(POLL_INTERVAL_MS)
  }
  logError(LOG_TAG, `本地模型在 ${Math.round(budget / 1000)}s 内未就绪：${baseURL}（可调大 config.json 的 localModel.readyTimeoutMs）`)
  closeStartupGate(false)
}

/**
 * 回收本进程拉起的本地模型（退出链调用）。
 * 只杀自己拉的那棵树：已就绪的外部实例、用户手动起的窗口实例一律不碰。
 */
export function stopOwnedLocalModel(): void {
  if (!stopWithApp) {
    logInfo(LOG_TAG, 'localModel.stopWithApp=false：保留本地模型继续驻留')
    return
  }
  killOwnedChild()
}

/** 真正杀掉自己拉起的进程树（stopWithApp 的取舍由调用方决定，见 stopOwnedLocalModel） */
function killOwnedChild(): void {
  const child = ownedChild
  if (!child || !child.pid) return
  ownedChild = null
  ownedPort = null
  try {
    // Windows 下模型是 python → strata.exe 两级进程，必须 /T 整树，否则引擎留在后台吃满显存
    spawnSync('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true
    })
    logInfo(LOG_TAG, `已回收本地模型进程树（pid=${child.pid}）`)
  } catch (err) {
    logError(LOG_TAG, `回收本地模型失败：${(err as Error).message}`)
  }
}

/**
 * 设置侧同步：配置保存后按当前生效的 llm.baseURL 决定「拉起 / 释放」。
 *
 * 为什么存在：拉起此前只发生在应用启动那一刻（index.ts 装配前）。用户在设置里从云模型
 * 切到本地模型后，服务不会被起，第一句话仍然是 `Connection error.`，必须重启应用才生效——
 * 而「在设置里启用本地模型」本身就是一次明确的启用动作，应当当场把服务带起来。
 *
 * 语义：回环端点 → 幂等拉起（已就绪只做探测）；切到云端 → 回收**本进程拉起**的实例
 * （外部实例不碰）；本地端点换端口 → 先回收旧实例再按新端口拉起。
 * localModel.autoStart=false 仍然生效：那是显式拒绝拉起，不在设置切换时越过它。
 */
export function syncLocalModelWithConfig(cfg: AppConfig, prev?: AppConfig): void {
  if (!isLoopbackBaseURL(cfg.llm.baseURL)) {
    // 切到云端：只回收自己拉的实例，外部起的实例不碰
    if (ownedChild) {
      logInfo(LOG_TAG, `已切出本地模型（${cfg.llm.baseURL || '空端点'}），回收本进程拉起的实例`)
      killOwnedChild()
    }
    return
  }
  if (ownedChild && ownedPort !== null && ownedPort !== portOf(cfg.llm.baseURL)) {
    logInfo(LOG_TAG, `本地端点改为 ${cfg.llm.baseURL}，回收旧实例后按新端口拉起`)
    killOwnedChild()
  }
  // 同一端点上自己的实例已在跑：不再重复探测（否则每次保存设置都多一次 2s 探测）。
  // 没有自己的实例时必须走一次 ensure——服务挂了/被杀了，用户重新点「启用本地模型」要能拉回来。
  if (ownedChild && prev?.llm?.baseURL === cfg.llm.baseURL) return
  void ensureLocalModelRunning(cfg)
}
