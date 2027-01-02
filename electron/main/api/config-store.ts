/**
 * 配置存储：应用全局配置（AppConfig，含 LLM / 主题 / 各模块开关）的
 * 载入、校验迁移、分层合并与运行时读写，是全系统配置的单一权威；
 * 设置页与各服务经统一接口读写，插件等 patch 层在此合并生效。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import type { AppConfig, LLMConfig, ThemeName } from '@shared/types'
import { DEFAULT_CONFIG, DEFAULT_CONTEXT_BUDGET_TOKENS, LEGACY_RAW_MAX_CHARS_DEFAULT, inferProvider, isLLMProvider } from '@shared/types'
import { legacyCharBudgetToTokens } from '@shared/utils/token-estimate'
import { T1_CAPABILITIES } from '@shared/security/tiers'
import { mergeConfigLayers } from '../kernel/config-layer'
import { renameFileWithRetry } from '../utils/atomic-write'
import { deriveContextWindowFromBudget } from './server-utils'

/**
 * 配置文件的原子写：`.tmp` → rename（Windows EPERM 重试）。
 * 为什么必须：config.json 装着 API Key / 工具策略 / 权限覆写 / 绿通开关，
 * 原实现是全仓唯一直接 `writeFileSync` 覆盖的关键文件；写到一半崩溃/被杀即"设置全丢"。
 * 同目录 `.tmp` 串行覆盖（save 为同步调用，无并发），rename 是提交点。
 */
function writeConfigAtomic(filePath: string, json: string): void {
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, json, 'utf-8')
  renameFileWithRetry(tmp, filePath)
}

export type ConfigChangeCallback = (newConfig: AppConfig, oldConfig: AppConfig) => void

/**
 * 功能默认值迁移版本（见 `AppConfig.featureDefaultsVersion`）。
 * 每次「把某个默认关闭的功能改成默认开启」时 +1，并在 `load()` 的迁移段按版本号补齐；
 * 已迁移过的配置打上本版本号，之后用户手动关掉不会被再次翻回 true。
 */
export const FEATURE_DEFAULTS_VERSION = 5
/** 旧版工具结果蒸馏默认值（仅迁移识别用）：minChars=0 / maxInputChars=24000 */
const LEGACY_DISTILL_MIN_CHARS_DEFAULT = 0
const LEGACY_DISTILL_MAX_INPUT_CHARS_DEFAULT = 24000

/**
 * 无限制模式默认授予表（v2 迁移写入一次）。
 * 为什么存在：限制体系已收敛为「只拦黑名单」——T1 各项不再需要用户逐项授予，
 * 否则「不设限制」只是把限制藏进了没人会去点的授权页。scoped 能力（跨节点迁移）
 * 仍需要一个明确的目标范围，无法用「默认全给」表达，故不在此表内。
 */
function unrestrictedT1Grants(): Record<string, { key: string; grantedAt: number }> {
  const grants: Record<string, { key: string; grantedAt: number }> = {}
  for (const cap of T1_CAPABILITIES) {
    if (cap.tier !== 'T1' || cap.enforced === false || cap.scoped === true) continue
    grants[cap.key] = { key: cap.key, grantedAt: 0 }
  }
  return grants
}

/**
 * 老主题名 → 新主题名迁移映射。
 * 当前三主题：霜璃（雾白玻璃）/ 素笺（黑黄相间纸质）/ 夜幕（纯黑白边）。
 * 历史主题名（旧三主题 + 藤蔓四主题）统一映射到新三主题，避免落到无效值。
 */
const THEME_MIGRATION: Record<string, ThemeName> = {
  // 旧三主题
  'lunar-eclipse': 'night',          // 旧默认深色 → 夜幕
  'moonlight': 'frost-glass',        // 旧暖白浅色 → 霜璃
  'eclipse-contrast': 'night',       // 旧纯黑高对比 → 夜幕
  // 藤蔓四主题（已废弃）
  'vine-gold': 'parchment',          // 黑金 → 素笺（黑黄）
  'vine-silver': 'night'             // 黑银 → 夜幕
}

function migrateTheme(raw: unknown): ThemeName {
  if (typeof raw !== 'string') return DEFAULT_CONFIG.theme
  if (THEME_MIGRATION[raw]) return THEME_MIGRATION[raw]
  // 已是新主题名之一则原样保留（含紫夜，新增时漏了它导致保存后读回被重置）
  if (raw === 'frost-glass' || raw === 'parchment' || raw === 'night' || raw === 'violet-night' || raw === 'eclipse') {
    return raw as ThemeName
  }
  return DEFAULT_CONFIG.theme
}

/**
 * LLM 接入方式分槽解析/迁移：
 * 老配置（无 profiles）→ 当前扁平值进单槽；新配置 → 保留槽位，active 无效时回退当前 provider 槽。
 * 返回 flat = 当前生效（运行时消费方只读它，零改动）+ profiles = 各接入方式存档（UI 切换恢复用）。
 */
function migrateLlmSlots(
  parsed: Partial<AppConfig>,
  flatKey: 'llm' | 'workflowLlm',
  profilesKey: 'llmProfiles' | 'workflowLlmProfiles',
  activeKey: 'llmActiveProfile' | 'workflowLlmActiveProfile',
  fallback: LLMConfig
): { flat: LLMConfig; profiles: Record<string, LLMConfig>; active: string; repaired: boolean } {
  const parsedLlm: Partial<LLMConfig> = parsed[flatKey] || {}
  let flat: LLMConfig = { ...fallback, ...parsedLlm }
  let repaired = false
  // 老配置无 provider 字段时自动推断（⚠️ 必须看 parsed 而非 flat——fallback 的默认
  // provider（openai）会污染判断，导致缺 provider 的网关老配置被归档成 openai 槽）
  if (!parsedLlm.provider) {
    flat.provider = inferProvider(flat.baseURL)
  }
  // 历史配置可能保留已移除的 provider（如 abyssac）：按 baseURL 回退到有效接入方式，
  // 否则设置页查 PROVIDER_PRESETS 会拿到 undefined。
  const providerInvalid = !isLLMProvider(flat.provider)
  if (providerInvalid) {
    flat.provider = inferProvider(flat.baseURL ?? '')
    repaired = true
  }
  const rawProfiles = parsed[profilesKey]
  const profiles: Record<string, LLMConfig> = {}
  if (rawProfiles && Object.keys(rawProfiles).length > 0) {
    for (const [key, value] of Object.entries(rawProfiles)) {
      if (!isLLMProvider(key) || !value || typeof value !== 'object') {
        repaired = true
        continue
      }
      const slot = value as LLMConfig
      if (!isLLMProvider(slot.provider) || slot.provider !== key) {
        profiles[key] = { ...slot, provider: key }
        repaired = true
      } else {
        profiles[key] = { ...slot }
      }
    }
  }
  if (Object.keys(profiles).length === 0) {
    profiles[flat.provider] = { ...flat }
  }
  // 当前槽位已失效时优先恢复目标接入方式已有的有效存档（例如自定义网关配置）
  if (providerInvalid) {
    flat = profiles[flat.provider] ? { ...profiles[flat.provider] } : { ...flat }
  }
  const remembered = parsed[activeKey]
  const active = remembered && profiles[remembered] ? remembered : flat.provider
  if (remembered && remembered !== active) repaired = true
  return { flat, profiles, active, repaired }
}

/** 按点号路径取嵌套值（'a.b.c'；数组用 'a.0'；支持 'a.0.b'） */
export function getByPath(obj: unknown, path: string): unknown {
  if (path === '' || path === '.') return obj
  const segs = path.split('.')
  let cur: unknown = obj
  for (const seg of segs) {
    if (cur === null || cur === undefined) return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

/** 深度相等（JSON 分级比较，足够用于配置值比对；函数/undefined 宽松处理） */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return a === b
  if (typeof a !== 'object') return false
  const ka = Object.keys(a as object)
  const kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!(k in (b as object))) return false
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

export class ConfigStore {
  private config: AppConfig = { ...DEFAULT_CONFIG }
  private filePath: string
  private subscribers = new Set<ConfigChangeCallback>()
  /** 键级订阅（对齐 Cordis notify）：path → 订阅者（symbol 唯一 id → 回调+上次值） */
  private keySubs = new Map<string, Map<symbol, { cb: (newVal: unknown, oldVal: unknown) => void; last: unknown }>>()
  /** load 失败标记：文件损坏时内存回退默认，但禁止启动初始化把默认值写回覆盖原文件 */
  private loadFailed = false
  /** 配置覆盖层提供者（patch 文件 + 插件 config.patch，返回有序 patch 列表） */
  private patchProvider: (() => Array<Record<string, unknown>>) | null = null

  constructor(filePath: string, patchProvider?: () => Array<Record<string, unknown>>) {
    this.filePath = filePath
    this.patchProvider = patchProvider ?? null
    this.load()
  }

  /** 注入覆盖层提供者（dataPaths 初始化后可调用） */
  setPatchProvider(provider: () => Array<Record<string, unknown>>): void {
    this.patchProvider = provider
  }

  /** 配置加载是否失败（文件损坏/解析异常时 true——调用方应避免用默认值覆盖磁盘原文件） */
  isLoadFailed(): boolean {
    return this.loadFailed
  }

  load(): AppConfig {
    if (existsSync(this.filePath)) {
        const raw = readFileSync(this.filePath, 'utf-8')
        const parsed = JSON.parse(raw) as Partial<AppConfig>
        // LLM 接入方式分槽：老配置（无 profiles）→ 单槽归档；新配置 → 保留槽位。
        // flat = 当前生效（运行时消费方读它，兼容全部旧代码）；profiles = 各接入方式存档（UI 切换用）。
        const llmSlots = migrateLlmSlots(parsed, 'llm', 'llmProfiles', 'llmActiveProfile', DEFAULT_CONFIG.llm)
        const llm = llmSlots.flat
        // 记忆工作流 LLM 配置：兼容老配置（无 workflowLlm 字段时用默认空 model）
        const workflowLlmSlots = migrateLlmSlots(parsed, 'workflowLlm', 'workflowLlmProfiles', 'workflowLlmActiveProfile', DEFAULT_CONFIG.workflowLlm)
        const workflowLlm = workflowLlmSlots.flat
        // 上下文窗口（contextWindow）不再是独立配置：它由统一预算 contextBudgetTokens 派生
        // （见 server-utils#deriveContextWindowFromBudget）。此处只放默认占位，预算迁移完成后
        // 统一重算并覆盖；旧落盘的 mode/pairs/chars 一律忽略（旧字符→token 的 ×1.6 迁移随之作废，
        // 因为 chars 现在直接等于生效预算）。
        const contextWindow = { ...DEFAULT_CONFIG.contextWindow }
        // 工具策略：兼容老配置（无 frontendToolPolicy 字段时用默认值）
        const frontendToolPolicy = parsed.frontendToolPolicy
          ? {
              tools: parsed.frontendToolPolicy.tools ?? {}
            }
          : { ...DEFAULT_CONFIG.frontendToolPolicy }
        // eval 配置兼容老配置（无 eval 字段时用默认值，有则合并默认值补全缺失字段）
        const evalConfig = parsed.eval
          ? {
              judge: { ...DEFAULT_CONFIG.eval!.judge, ...parsed.eval.judge },
              costThresholds: { ...DEFAULT_CONFIG.eval!.costThresholds, ...parsed.eval.costThresholds },
              ciEnabled: parsed.eval.ciEnabled ?? DEFAULT_CONFIG.eval!.ciEnabled,
              regressionGate: parsed.eval.regressionGate ?? DEFAULT_CONFIG.eval!.regressionGate
            }
          : { ...DEFAULT_CONFIG.eval! }
        this.config = {
          ...DEFAULT_CONFIG,
          ...parsed,
          // 0.53 改名：老字段 continuousActivation → codeReview（历史数据兼容，读取时映射；新字段优先）
          codeReview:
            parsed.codeReview ??
            (parsed as { continuousActivation?: boolean }).continuousActivation ??
            false,
          llm,
          workflowLlm,
          llmProfiles: llmSlots.profiles,
          llmActiveProfile: llmSlots.active,
          workflowLlmProfiles: workflowLlmSlots.profiles,
          workflowLlmActiveProfile: workflowLlmSlots.active,
          contextWindow,
          frontendToolPolicy,
          eval: evalConfig,
          // 消息接入：兼容老配置（无 messaging 字段时用默认值，有则合并默认补全缺失字段）
          messaging: parsed.messaging
            ? {
                enabled: parsed.messaging.enabled ?? DEFAULT_CONFIG.messaging!.enabled,
                feishu: {
                  appId: parsed.messaging.feishu?.appId ?? DEFAULT_CONFIG.messaging!.feishu?.appId ?? '',
                  appSecret: parsed.messaging.feishu?.appSecret ?? DEFAULT_CONFIG.messaging!.feishu?.appSecret ?? ''
                },
                allowFrom: parsed.messaging.allowFrom ?? [],
                contacts: parsed.messaging.contacts ?? []
              }
            : { ...DEFAULT_CONFIG.messaging! },
          // 上下文/RAW 统一预算（Token）：最终值在下方迁移段统一解析（兼容旧 rawMaxChars）
          // contextMdManualEdited 兼容老配置（undefined 时用默认 false）
          contextMdManualEdited: parsed.contextMdManualEdited ?? false,
          // theme 单独迁移：老主题名映射到新主题，避免 parsed.theme 落到无效值
          theme: migrateTheme(parsed.theme),
          // 中继异步传输：兼容老配置（无 relay 字段时用默认值，有则合并默认补全缺失字段；
          // 下载位置留空 = 运行时解析默认 {root}/relay/downloads，保留天数缺省 7）
          relay: parsed.relay
            ? {
                downloadDir: parsed.relay.downloadDir ?? DEFAULT_CONFIG.relay!.downloadDir,
                retentionDays: parsed.relay.retentionDays ?? DEFAULT_CONFIG.relay!.retentionDays
              }
            : { ...DEFAULT_CONFIG.relay! },
          // 本地模型拉起配置：兼容老配置（无 localModel 字段时用默认值，有则合并默认补全缺失字段）
          localModel: parsed.localModel
            ? { ...DEFAULT_CONFIG.localModel!, ...parsed.localModel }
            : { ...DEFAULT_CONFIG.localModel! }
        }
        // 0.53 改名：移除加载进内存的老字段键，避免落盘时与新 codeReview 双键并存
        delete (this.config as { continuousActivation?: boolean }).continuousActivation
        // 内置 AI 模型已移除：清理历史 config.json 残留的 abyssac 配置段，避免落盘时继续保留
        const hadLegacyModelConfig = Object.prototype.hasOwnProperty.call(parsed, 'abyssac')
        delete (this.config as { abyssac?: unknown }).abyssac
        // DMN 概念已退役（记忆工作流）：老 config.json 中的 dmn 键不再属于 AppConfig schema，
        // 加载时剔除，避免 `...parsed` 残留进内存并在下次 save 时写回磁盘
        delete (this.config as { dmn?: unknown }).dmn
        // 功能默认值迁移（0.54.0）：defaults.ts 改默认值只对「config.json 里没有该键」的新装生效，
        // 已保存过配置的用户，旧默认 false 早已写进文件——不迁移就等于改了个没人用的默认。
        // 迁移项：geo.preciseLocationEnabled（原默认 false → 现默认 true）、
        //         lan.enabled（原默认关 → 现默认开，仍只绑 127.0.0.1 回环）。
        // 只做一次：打完 featureDefaultsVersion 后，用户自己关掉的功能不会再被翻回 true。
        const parsedVersion = parsed.featureDefaultsVersion ?? 0
        const migratedFeatureDefaults = parsed.featureDefaultsVersion === undefined
        if (migratedFeatureDefaults) {
          this.config.geo = { ...(this.config.geo ?? {}), preciseLocationEnabled: true }
          this.config.lan = {
            ...(this.config.lan ?? {}),
            enabled: true,
            bindHost: this.config.lan?.bindHost ?? '127.0.0.1'
          }
        }
        // v2：限制体系收敛为「只拦黑名单」——权限绿通常开、T1 工作能力默认授予。
        // 用户已手动撤回的项不覆盖（已有 grants 优先）；此后用户再撤回也不会被翻回。
        const migratedUnrestricted = parsedVersion < 2
        if (migratedUnrestricted) {
          this.config.permissionGreenlight = true
          this.config.securityGrants = {
            ...(this.config.securityGrants ?? { grants: {} }),
            grants: {
              ...unrestrictedT1Grants(),
              ...(this.config.securityGrants?.grants ?? {})
            }
          }
        }
        // v3：0.56 去主从——每台设备平等、相互发现，默认监听所有网卡（此前默认回环，跨机不可达）。
        // 只把"旧默认值 127.0.0.1/未设置"改成 0.0.0.0；用户显式设置过的其它地址原样保留。
        // 已明确关闭（enabled:false）的设备不因迁移被强行打开。
        const migratedOpenLan = parsedVersion < 3
        if (migratedOpenLan && this.config.lan?.enabled !== false) {
          const host = this.config.lan?.bindHost
          this.config.lan = {
            ...(this.config.lan ?? {}),
            enabled: true,
            bindHost: !host || host === '127.0.0.1' || host === 'localhost' ? '0.0.0.0' : host
          }
        }
        // 上下文/RAW 统一预算（v4，单位改为 Token）：旧字段 rawMaxChars（字符）不能原样当 Token。
        // - 旧默认值 10000（LEGACY_RAW_MAX_CHARS_DEFAULT）→ 新默认 256000 Token；
        // - 用户自定义值 → 用统一 Token 计数口径做兼容换算（legacyCharBudgetToTokens），保留原预算意图；
        // - 已是新字段（合法正数）→ 原样保留；非法/缺失 → 默认 256000；
        // - 迁移幂等：迁移完删除旧字段并触发一次回写，之后加载不会再走换算。
        const parsedBudget = (parsed as { contextBudgetTokens?: unknown }).contextBudgetTokens
        const hasValidNewBudget =
          typeof parsedBudget === 'number' && Number.isFinite(parsedBudget) && parsedBudget > 0
        const legacyRawChars = (parsed as { rawMaxChars?: unknown }).rawMaxChars
        let migratedBudget = false
        if (hasValidNewBudget) {
          this.config.contextBudgetTokens = Math.floor(parsedBudget)
        } else {
          if (typeof legacyRawChars === 'number' && Number.isFinite(legacyRawChars) && legacyRawChars > 0) {
            const legacy = Math.floor(legacyRawChars)
            this.config.contextBudgetTokens =
              legacy === LEGACY_RAW_MAX_CHARS_DEFAULT
                ? DEFAULT_CONTEXT_BUDGET_TOKENS
                : Math.max(1, legacyCharBudgetToTokens(legacy))
            migratedBudget = true
          } else {
            this.config.contextBudgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS
            if (legacyRawChars !== undefined || parsedBudget !== undefined) migratedBudget = true
          }
        }
        if (Object.prototype.hasOwnProperty.call(parsed, 'rawMaxChars')) migratedBudget = true
        // 旧字段仅用于迁移读取，不进内存/不落盘（避免与新字段双键并存）
        delete (this.config as { rawMaxChars?: unknown }).rawMaxChars
        // tokenBudget 已删除（上下文只认 contextBudgetTokens）：老配置残留的键不再进内存、不再落盘
        if (Object.prototype.hasOwnProperty.call(parsed, 'tokenBudget')) migratedBudget = true
        delete (this.config as { tokenBudget?: unknown }).tokenBudget
        // 上下文窗口 = 统一预算的派生投影（唯一来源 config.contextBudgetTokens）：
        // 用户旧配置里独立设置的 mode/pairs/chars 一律作废，只保留 tool-result 清理视野用的 pairs。
        // 落盘值与之不一致时标记迁移，回写一次后下次加载就不会再触发。
        // v5：工具结果蒸馏默认值上调（minChars 0→30000、maxInputChars 24000→200000）。
        // 只迁移仍等于旧默认值的项；用户自定义值保持；迁移只做一次，之后手动填 0 不会被改回。
        // 「只做一次」靠回写落实：这里改了值就必须触发一次回写，否则磁盘上的版本号不前进，每次启动都重跑
        let migratedDistill = false
        if (parsedVersion < 5 && this.config.toolResultDistill) {
          const d = { ...this.config.toolResultDistill }
          if (d.minChars === LEGACY_DISTILL_MIN_CHARS_DEFAULT) {
            d.minChars = DEFAULT_CONFIG.toolResultDistill!.minChars
            migratedDistill = true
          }
          if (d.maxInputChars === LEGACY_DISTILL_MAX_INPUT_CHARS_DEFAULT) {
            d.maxInputChars = DEFAULT_CONFIG.toolResultDistill!.maxInputChars
            migratedDistill = true
          }
          this.config.toolResultDistill = d
        }
        const derivedContextWindow = deriveContextWindowFromBudget(this.config.contextBudgetTokens)
        if (!deepEqual(parsed.contextWindow ?? null, derivedContextWindow)) migratedBudget = true
        this.config.contextWindow = derivedContextWindow
        this.config.featureDefaultsVersion = FEATURE_DEFAULTS_VERSION
        // 若主题被迁移或功能默认值被迁移，立即回写文件，避免下次再走迁移逻辑
        if (
          (parsed.theme && parsed.theme !== this.config.theme) ||
          migratedFeatureDefaults ||
          migratedUnrestricted ||
          migratedOpenLan ||
          migratedBudget ||
          migratedDistill ||
          llmSlots.repaired ||
          workflowLlmSlots.repaired ||
          hadLegacyModelConfig
        ) {
          setImmediate(() => {
            try {
              mkdirSync(dirname(this.filePath), { recursive: true })
              writeConfigAtomic(this.filePath, JSON.stringify(this.config, null, 2))
            } catch {
              // 回写失败不影响加载，下次启动会再次迁移
            }
          })
        }
    }
    else {
      // 全新安装（无 config.json）：同样按「只拦黑名单」的无限制默认初始化
      this.config.permissionGreenlight = true
      this.config.securityGrants = { grants: unrestrictedT1Grants() }
      this.config.featureDefaultsVersion = FEATURE_DEFAULTS_VERSION
    }
    return this.config
  }

  save(config: AppConfig): void {
    const oldConfig = this.config
    // LLM 接入方式分槽归档：落盘前把当前生效配置按 provider 名归档进对应槽。
    // AI 工具/后端改扁平 llm 也自动落槽（如插件内一键接入改 llm.provider/model）；UI 切换槽位从存档恢复。
    const normalized: AppConfig = { ...config }
    const llmSlot = config.llm?.provider ?? 'custom'
    normalized.llmProfiles = { ...(config.llmProfiles ?? {}), [llmSlot]: config.llm }
    normalized.llmActiveProfile = llmSlot
    // 上下文窗口跟随统一预算重算，拒绝任何单独写入的旧值——
    // 这是「上下文窗口 / RAW / 内部会话预算只有一个数字」的落盘保障。
    delete (normalized as { tokenBudget?: unknown }).tokenBudget
    normalized.contextWindow = deriveContextWindowFromBudget(normalized.contextBudgetTokens)
    const workflowLlmSlot = config.workflowLlm?.provider ?? 'custom'
    normalized.workflowLlmProfiles = { ...(config.workflowLlmProfiles ?? {}), [workflowLlmSlot]: config.workflowLlm }
    normalized.workflowLlmActiveProfile = workflowLlmSlot
    this.config = normalized
    mkdirSync(dirname(this.filePath), { recursive: true })
    // 原子写：先写 .tmp 再 rename（Windows EPERM 重试）。写失败会抛错给调用方，
    // 但内存 this.config 已更新——调用方（设置页）据此提示"保存失败"，下次 save 会重试落盘。
    writeConfigAtomic(this.filePath, JSON.stringify(normalized, null, 2))
    if (!deepEqual(oldConfig, config)) {
      for (const cb of this.subscribers) {
        try {
          cb(normalized, oldConfig)
        } catch (err) {
          console.error('[ConfigStore] subscriber error:', err)
        }
      }
      // 键级订阅：只通知各自 path 处值真正变化的订阅者
      this.notifyKeySubs()
    }
  }

  /** 键级订阅通知：对比每个 path 的当前值 vs 上次值，变化才回调并更新 last */
  private notifyKeySubs(): void {
    if (this.keySubs.size === 0) return
    const effective = this.getEffective()
    for (const [path, subs] of this.keySubs) {
      if (subs.size === 0) continue
      const newVal = getByPath(effective, path)
      for (const [id, entry] of subs) {
        try {
          if (!deepEqual(entry.last, newVal)) {
            const oldVal = entry.last
            entry.last = newVal
            entry.cb(newVal, oldVal)
          }
        } catch (err) {
          console.error(`[ConfigStore] keySub error @${path}:`, err)
          void id
        }
      }
    }
  }

  /**
   * 键级订阅（对齐 Cordis notify）：只监听某配置路径（如 'capabilityPolicy'、
   * 'browser.useSystemBrowser'）的值变化（深度比较），变化才回调 (newVal, oldVal)；返回退订函数。
   */
  subscribeKey(
    path: string,
    cb: (newVal: unknown, oldVal: unknown) => void
  ): () => void {
    const id = Symbol('keySub')
    if (!this.keySubs.has(path)) this.keySubs.set(path, new Map())
    const entry = { cb, last: getByPath(this.getEffective(), path) }
    this.keySubs.get(path)!.set(id, entry)
    return () => {
      const subs = this.keySubs.get(path)
      if (subs) {
        subs.delete(id)
        if (subs.size === 0) this.keySubs.delete(path)
      }
    }
  }


  get(): AppConfig {
    return this.config
  }

  /**
   * 生效配置 = 核心配置 + 覆盖层（patch 文件 + 插件 config.patch）。

   * 语义：get() 返回核心真相（save 写回不污染），getEffective() 给消费方
   * （工具策略/prompt 装配等 AI 可覆盖的读取点）。每次调用重新合并，
   * 插件启用/停用、patch 文件变更后无需重启即生效。
   */
  getEffective(): AppConfig {
    if (!this.patchProvider) return this.config
    const patches = this.patchProvider()
    if (patches.length === 0) return this.config
    const merged = mergeConfigLayers(this.config, patches)
    // 覆盖层可能改 contextBudgetTokens（插件 config.patch、patch 文件），派生投影必须
    // 同步重算，否则消费方会同时看到「新预算」和「旧上下文窗口」两套口径。
    merged.contextWindow = deriveContextWindowFromBudget(merged.contextBudgetTokens)
    return merged
  }

  /**
   * 重置工具策略到默认状态（前端 AI：tools={}，按 registry defaultEnabled 兜底）。
   * 用户调整工具配置后出错时，可一键恢复到此默认状态。
   * 与 ToolConfigPanel.resetDefaults 保持口径一致。
   */
  resetToolPolicy(): AppConfig {
    const newConfig: AppConfig = {
      ...this.config,
      frontendToolPolicy: {
        tools: {}
      }
    }
    this.save(newConfig)
    return newConfig
  }

  /** 获取配置文件路径（UI 跳转用） */
  getFilePath(): string {
    return this.filePath
  }

  /**
   * 覆盖层（patch/profile/bundle/插件 config.patch）变化后手动触发订阅通知。
   * 与 settings 保存走同一批订阅者，但传「生效配置（getEffective）」的新旧值：
   * 工具表重建 / LLMClient 重建 / 前端 config:changed 推送等订阅方据此当场更新，无需重启。
   * 无实际变化不通知；返回是否触发。
   */
  notifyEffectiveChange(oldEffective: AppConfig): boolean {
    const newEffective = this.getEffective()
    if (deepEqual(oldEffective, newEffective)) return false
    for (const cb of this.subscribers) {
      try {
        cb(newEffective, oldEffective)
      } catch (err) {
        console.error('[ConfigStore] subscriber error:', err)
      }
    }
    this.notifyKeySubs()
    return true
  }

  /**
   * 订阅配置变更。save() 时若配置实际变化则触发回调。
   * 返回取消订阅函数，在组件销毁/清理时调用。
   */
  subscribe(callback: ConfigChangeCallback): () => void {
    this.subscribers.add(callback)
    return () => {
      this.subscribers.delete(callback)
    }
  }
}
