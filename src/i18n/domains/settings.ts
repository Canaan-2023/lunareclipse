/**
 * @category i18n
 * @summary `settings` 域文案分片（218 条 zh/en 配对）
 * 为什么存在：界面文案随 UI 域增长，全部塞进单个 `locales.ts` 会让任意 UI 域的改动
 * 都在同一文件上产生 merge 冲突；按域分片后各域独立演进（ADR-07）。
 * 不删理由：本文件是该域文案的唯一来源，宿主 barrel 用对象展开合并；条目保持
 * `{ zh, en }` 成对（按域拆、**不按语言拆**——配对是「单侧漏 key」的类型级防线）。
 */
import type { DictEntry } from '../dict-types'

const dict = {
// ===== 设置页 =====
  'settings.title': { zh: '设置', en: 'Settings' },
  'settings.reasoning': { zh: '思考强度', en: 'Reasoning Effort' },
  'settings.reasoning.off': { zh: '关闭思考', en: 'Off' },
  'settings.reasoning.off.desc': { zh: '快速直答，不做深度推理', en: 'Direct answer, no deep reasoning' },
  'settings.reasoning.minimal': { zh: '最低', en: 'Minimal' },
  'settings.reasoning.minimal.desc': {
    zh: '最轻量的思考，简单任务快速过一遍',
    en: 'Lightest reasoning, quick pass for simple tasks'
  },
  'settings.reasoning.low': { zh: '低', en: 'Low' },
  'settings.reasoning.low.desc': {
    zh: '轻度思考，日常问答更稳',
    en: 'Brief reasoning, steadier everyday answers'
  },
  'settings.reasoning.medium': { zh: '中', en: 'Medium' },
  'settings.reasoning.medium.desc': { zh: '均衡档（默认）', en: 'Balanced (default)' },
  'settings.reasoning.high': { zh: '高', en: 'High' },
  'settings.reasoning.high.desc': { zh: '复杂任务，推理更充分', en: 'Complex tasks, deeper reasoning' },
  'settings.reasoning.very_high': { zh: '极高', en: 'Very High' },
  'settings.reasoning.very_high.desc': {
    zh: '接近上限的深度推理，难题优先',
    en: 'Near-maximum reasoning depth for hard problems'
  },
  'settings.reasoning.max': { zh: '最大', en: 'Max' },
  'settings.reasoning.max.desc': { zh: '不设上限，思考到完成', en: 'No limit, think to completion' },
  'settings.reasoning.note.deepseek': {
    zh: 'DeepSeek 接口区分「低/高/最大」三档：最低/低 按低发送，中/高 按高发送，极高/最大 按最大发送',
    en: 'DeepSeek distinguishes Low/High/Max: Minimal/Low map to Low, Medium/High to High, Very High/Max to Max'
  },
  'settings.reasoning.note.openai': {
    zh: 'OpenAI 接口档位到「高」为止：极高/最大 按高发送',
    en: 'OpenAI effort caps at High: Very High/Max map to High'
  },
  'settings.reasoning.note.gemini': {
    zh: 'Gemini 3.7 起无「最低」档：最低 按低发送，极高/最大 按高发送',
    en: 'Gemini 3.7+ dropped Minimal: Minimal maps to Low, Very High/Max to High'
  },
  'settings.reasoning.note.qwen': {
    zh: '千问接口仅支持开关思考（不分档）：选中「均衡档」即开启思考',
    en: 'Qwen only supports thinking on/off (no levels): selecting Balanced turns thinking on'
  },
  'settings.reasoning.note.anthropic': {
    zh: 'Claude 经兼容网关接入：极高/最大 按高发送',
    en: 'Claude via compatible gateway: Very High/Max map to High'
  },
  'settings.autoApprove': { zh: '权限直通', en: 'Auto-approve' },
  'settings.textWidth': { zh: '正文宽度', en: 'Text Width' },
  'settings.webSearch': { zh: '网络搜索', en: 'Web Search' },
  'settings.language': { zh: '语言', en: 'Language' },
  'settings.theme': { zh: '主题', en: 'Theme' },
  'settings.followFrontend': { zh: '跟随前端 AI 配置', en: 'Follow frontend AI' },
  'settings.notConfigured': { zh: '尚未配置额外模型', en: 'No additional models configured' },
  'settings.defaultModel': { zh: '默认模型', en: 'Default model' },
  'settings.notSet': { zh: '未设置', en: 'Not set' },

  // 主题描述
  'theme.frost-glass': { zh: '雾白玻璃·深雾蓝·立体阴影', en: 'Frosted glass·Mist blue·Shadowed' },
  'theme.parchment': { zh: '纯白底·黑边黑字·高对比', en: 'White·Black·High contrast' },
  'theme.night': { zh: '纯黑·白字·夜间', en: 'Black·White·Night' },
  'theme.violet-night': { zh: '深紫黑·紫罗兰光', en: 'Deep violet·Glow' },
  'theme.eclipse': { zh: '深靛夜空·月白·月晕金', en: 'Indigo night·Moonlight·Gold' },
  'theme.gilded': { zh: '深棕黑底·烫金描边', en: 'Dark bronze·Gold foil' },

  // ===== 登出 / 切换账号（不做任何确认与清理询问；清理数据只在账号管理区） =====
  'auth.logoutIncomplete': {
    zh: '已退出登录，但主进程收尾未全部完成：{reason}\n建议重启月蚀后再登录，以免旧账号的会话/房间状态残留。',
    en: 'Logged out, but main-process cleanup did not fully finish: {reason}\nRestart LunarEclipse before logging in again to avoid stale session/room state.'
  },
  'profile.title': { zh: '个人中心', en: 'Profile' },
  'profile.username': { zh: '用户名', en: 'Username' },
  'profile.usernameHint': { zh: '登录标识，修改后同步账号表，下次登录请用新用户名；不可与其他账号重复', en: 'Login identifier. Syncs to the account table; use the new name to log in next time. Must be unique.' },
  'profile.avatar': { zh: '头像', en: 'Avatar' },
  'profile.nickname': { zh: '昵称', en: 'Nickname' },
  'profile.nicknameHint': { zh: '未设置时展示用户名，保存后不可留空；最多 24 字符', en: 'Shows username when unset; once saved, cannot be empty. Max 24 chars' },
  'profile.nicknameEmpty': { zh: '昵称不能为空', en: 'Nickname cannot be empty' },
  'profile.save': { zh: '保存', en: 'Save' },
  'profile.saved': { zh: '已保存', en: 'Saved' },
  'profile.saveFail': { zh: '保存失败', en: 'Failed to save' },
  'profile.preference': { zh: '个人资料（USER.md）', en: 'Profile (USER.md)' },
  'profile.preferenceDesc': { zh: '所有 AI 会话共享的资料卡：姓名、生日、职业、住址、联系方式、联系人、偏好等。未填的字段将显示「（未填写）」，AI 也会按你的表达协助维护。', en: 'Shared profile card for all AI sessions: name, birthday, occupation, address, contacts, preferences, etc. Empty fields show (未填写); AI can also help maintain it.' },
  'profile.preferenceToggleRaw': { zh: '切换原始编辑', en: 'Toggle raw edit' },
  'profile.preferenceToggleFields': { zh: '切换字段编辑', en: 'Toggle field edit' },
  'profile.preferenceRawHint': { zh: '保持「# 用户个人资料卡」标题 + 字段表（字段 | 内容）；无信息的字段填（未填写）', en: 'Keep "# 用户个人资料卡" header + field table (Field | Value); use (未填写) for empty fields' },
  'profile.field.name': { zh: '姓名', en: 'Name' },
  'profile.field.gender': { zh: '性别', en: 'Gender' },
  'profile.field.birthday': { zh: '生日', en: 'Birthday' },
  'profile.field.occupation': { zh: '职业', en: 'Occupation' },
  'profile.field.workplace': { zh: '工作单位', en: 'Workplace' },
  'profile.field.personality': { zh: '性格', en: 'Personality' },
  'profile.field.experience': { zh: '经历', en: 'Experience' },
  'profile.field.preference': { zh: '偏好', en: 'Preferences' },
  'profile.field.address': { zh: '住址', en: 'Address' },
  'profile.field.contact': { zh: '联系方式', en: 'Contact' },
  'profile.field.contactHint': { zh: '标注类型再填内容，多种用分号分隔，如：邮箱（xxx@example.com）；手机（+86 138...）', en: 'Type first, then value; separate multiple with ";", e.g., Email (xxx@example.com); Phone (+86 138...)' },
  'profile.field.contacts': { zh: '联系人', en: 'Contacts' },
  'profile.field.contactsHint': { zh: '关系 + 姓名 + 联系方式，如：家人（妈妈，手机 138...）', en: 'Relation + name + contact, e.g., Family (Mom, phone 138...)' },
  'profile.field.social': { zh: '社交账号', en: 'Social accounts' },
  'profile.field.socialHint': { zh: '平台名（账号），如：微信（xxx）；微博（xxx）', en: 'Platform (account), e.g., WeChat (xxx); Weibo (xxx)' },
  'profile.field.timezone': { zh: '时区', en: 'Timezone' },
  'profile.field.notes': { zh: '备注', en: 'Notes' },
  'profile.writeFail': { zh: '偏好保存失败', en: 'Failed to save preferences' },
  'profile.writeSuccess': { zh: '偏好已保存，AI 会话将读取该文件', en: 'Preferences saved. AI sessions will read this file' },
  'sidebar.viz': { zh: '监控可视化', en: 'Monitoring' },
  'sidebar.vizOpen': { zh: '打开监控面板', en: 'Open monitoring panel' },
  'sidebar.memoryGraph': { zh: '记忆与图谱', en: 'Memory & Graph' },
  'sidebar.memoryGraphOpen': { zh: '打开记忆与图谱面板', en: 'Open memory & graph panel' },
  'sidebar.morePanels': { zh: '更多面板', en: 'More panels' },
  'sidebar.pin': { zh: '置顶', en: 'Pin' },
  'sidebar.unpin': { zh: '取消置顶', en: 'Unpin' },
  'sidebar.rename': { zh: '重命名', en: 'Rename' },
  'sidebar.confirmDeleteTitle': { zh: '删除会话', en: 'Delete Session' },
  'sidebar.confirmDeleteMessage': {
    zh: '会话「{name}」及其全部消息将被永久删除，此操作不可撤销。',
    en: 'The session "{name}" and all its messages will be permanently deleted. This action cannot be undone.'
  },
  'sidebar.time.justNow': { zh: '刚刚', en: 'Just now' },
  'sidebar.time.minutesAgo': { zh: '{n}分钟前', en: '{n}m ago' },
  'sidebar.time.hoursAgo': { zh: '{n}小时前', en: '{n}h ago' },
  'sidebar.time.daysAgo': { zh: '{n}天前', en: '{n}d ago' },

  // ===== 设置页扩展 =====
  'settings.tab.character': { zh: '角色', en: 'Character' },
  'settings.tab.frontendLlm': { zh: '前端 AI', en: 'Frontend AI' },
  'settings.tab.backendLlm': { zh: '后端 AI', en: 'Backend AI' },
  'settings.tab.mcp': { zh: 'MCP', en: 'MCP' },
  'settings.tab.hooks': { zh: 'Hooks', en: 'Hooks' },
  'settings.tab.eval': { zh: '评测', en: 'Eval' },
  'settings.tab.theme': { zh: '主题', en: 'Theme' },
  'settings.tab.workspace': { zh: '工作区', en: 'Workspace' },
  'settings.tab.messaging': { zh: '消息接入', en: 'Messaging' },
  'settings.tab.aiChat': { zh: 'AI 工具', en: 'AI Tools' },
  'settings.tab.data': { zh: '数据', en: 'Data' },
  'settings.tab.multi': { zh: '实例与中继', en: 'Instances & Relay' },
  'settings.tab.generation': { zh: '内容生成', en: 'Generation' },
  'settings.tab.security': { zh: '限制', en: 'Limits' },
  'settings.instance.title': { zh: '多开实例（本机并行）', en: 'Instances (parallel on this machine)' },
  'settings.instance.current': { zh: '当前实例', en: 'Current instance' },
  'settings.instance.defaultBadge': { zh: '默认实例', en: 'Default' },
  'settings.instance.namedBadge': { zh: '实例', en: 'Instance' },
  'settings.instance.listTitle': { zh: '已创建的实例', en: 'Created instances' },
  'settings.instance.empty': { zh: '暂无其他实例', en: 'No other instances yet' },
  'settings.instance.namePlaceholder': { zh: '输入实例名（字母/数字/下划线/连字符）', en: 'Instance name (A-Z a-z 0-9 _ -)' },
  'settings.instance.launch': { zh: '启动', en: 'Launch' },
  'settings.instance.launchNew': { zh: '启动新实例', en: 'Launch new instance' },
  'settings.instance.hint': { zh: '每个实例独立账号/数据/端口，可同时运行互不影响。启动后在新窗口中分别登录不同账号即可。', en: 'Each instance has its own account, data and port. Launch and sign in with different accounts in each window.' },
  'settings.instance.launched': { zh: '已启动实例', en: 'Launched instance' },
  'settings.instance.rename': { zh: '改名', en: 'Rename' },
  'settings.instance.renamePlaceholder': { zh: '新实例名', en: 'New name' },
  'settings.instance.renameConfirm': { zh: '确认', en: 'OK' },
  'settings.instance.renameDone': { zh: '实例已改名：', en: 'Renamed ' },
  'settings.instance.delete': { zh: '删除', en: 'Delete' },
  'settings.instance.deleteConfirm': { zh: '确认删除', en: 'Confirm' },
  'settings.instance.deleteDone': { zh: '实例已删除：', en: 'Deleted ' },
  'settings.instance.deleteCancel': { zh: '取消', en: 'Cancel' },
  'settings.instance.deleteHint': { zh: '删除将清空该实例的账号与数据，不可恢复。', en: 'Deleting clears the instance account and data permanently.' },

  // ===== Provider 预设 =====
  'provider.openai': { zh: 'OpenAI 官方', en: 'OpenAI' },
  'provider.ollama': { zh: 'Ollama 本地', en: 'Ollama Local' },
  'provider.local': { zh: '本地服务', en: 'Local' },
  'provider.custom': { zh: '自定义', en: 'Custom' },
  'provider.opencodeGo': { zh: 'OpenCode Go', en: 'OpenCode Go' },
  'settings.remoteProviders': { zh: '接入方式', en: 'Providers' },

  // ===== 测试结果 =====
  'settings.errorMsg': { zh: '错误：{msg}', en: 'Error: {msg}' },
  'settings.noModelsError': { zh: '未发现模型：{error}', en: 'No models: {error}' },
  'settings.noModelsHint': { zh: '未发现模型，请检查服务是否启动', en: 'No models. Check if service is running.' },

  // ===== 数据 tab =====
  'settings.dataBudget': { zh: '数据与预算', en: 'Data & Budget' },
  'settings.configFilePath': { zh: '配置文件位置', en: 'Config File Location' },
  'settings.configFilePathDesc': { zh: '全部设置持久化于此 JSON 文件', en: 'All settings are persisted in this JSON file' },
  'settings.openInFolder': { zh: '在文件夹中显示', en: 'Show in Folder' },
  'settings.configPathLoadFail': { zh: '配置文件路径读取失败', en: 'Failed to read config file path' },
  'settings.dataDir': { zh: '数据目录', en: 'Data Directory' },
  'settings.dataDirReadonly': {
    zh: '数据目录在运行时不可修改（主进程 PROTECTED_FIELDS 保护）。如需迁移，请先退出应用后移动 data/ 目录。',
    en: 'Data directory cannot be changed while running (protected by main-process PROTECTED_FIELDS). To migrate, quit the app and move the data/ directory.'
  },
  'settings.openDataDir': { zh: '打开数据目录', en: 'Open Data Directory' },
  'settings.openDataDirFail': { zh: '打不开数据目录（系统未接受打开请求）', en: 'Could not open the data directory' },
  'settings.dataDirLoadFail': { zh: '数据目录路径读取失败', en: 'Failed to read data directory path' },
  'settings.tokenBudget': { zh: 'Token 预算（留空=无限，AI 不主动截断）', en: 'Token Budget (empty=unlimited)' },
  'settings.webSearchDesc': { zh: '允许 AI 搜索互联网补充回答', en: 'Allow AI to search the web' },
  'settings.bochaKey': { zh: '博查 Search API Key', en: 'Bocha Search API Key' },
  'settings.bochaDesc': { zh: 'AI 友好搜索引擎（bochaai.com），有免费额度。配置后 auto 模式优先使用', en: 'AI-friendly search (bochaai.com). Free tier available.' },
  'settings.bochaPlaceholder': { zh: '未配置则 auto 模式并行 11 源兜底', en: 'Empty = auto mode uses 11 parallel sources' },
  'settings.searchSources': { zh: '支持的搜索源（AI 通过 source 参数选用）', en: 'Supported search sources' },
  'settings.searchGeneral': { zh: '通用', en: 'General' },
  'settings.searchCommunity': { zh: '社区', en: 'Community' },
  'settings.searchWiki': { zh: '百科', en: 'Wiki' },
  'settings.searchClassic': { zh: '古典', en: 'Classic' },
  'settings.clickDisable': { zh: '点击关闭', en: 'Click to disable' },
  'settings.clickEnable': { zh: '点击开启', en: 'Click to enable' },
  'settings.preciseLocation': { zh: '启用时间与位置感知', en: 'Enable time & location awareness' },
  'settings.preciseLocationDesc': {
    zh: '开启（默认）：通过操作系统定位获取所在城市、天气与精确时段，仅供本机 AI 环境感知；精确坐标不写入日志、记忆与持久化缓存。关闭后：AI 上下文仅注入时区，不发起任何定位请求。',
    en: 'On (default): uses OS location for city, weather and precise time for on-device AI awareness; coordinates are never written to logs, memory or persistent cache. Off: AI context includes timezone only; no location requests are made.'
  },
  'settings.internalSessionBudget': { zh: '内部会话存储', en: 'Internal Sessions' },
  'settings.internalSessionBudgetDesc': { zh: '内部会话上下文层配置。这是全系统唯一的上下文 / RAW 预算（单位 Token，默认 256000，按估算值计并受模型窗口约束）：上下文窗口的截断窗口由它派生，到达预算后后台写摘要换会话，旧档原文保留可查。', en: 'Internal session context settings. This is the ONLY context / RAW budget (tokens, default 256000, estimated and clamped to the model window): the history truncation window is derived from it; on reaching it a summary is written in the background and a new session continues, keeping old raw text queryable.' },
  // 以下两个 key 名沿用旧名（避免快照/调用方无谓改动），展示文案与配置字段已统一为 Token：config.contextBudgetTokens
  'settings.summaryBudgetChars': { zh: '上下文 / RAW 统一预算（Token）', en: 'Context / RAW shared budget (tokens)' },
  'settings.summaryBudgetCharsDesc': { zh: '上下文窗口、RAW 记忆与会话换档共用这一个数字（config.contextBudgetTokens，单位 Token，默认 256000；Token 数为保守估算值）。会话正文估算 Token 达到预算后后台自动写摘要并换新会话，旧会话原文完整保留、可随时查库读回；实际生效值还受当前模型上下文窗口与输出预留约束。改后即时生效。', en: 'The context window, RAW memory and session rollover all share this single number (config.contextBudgetTokens, tokens, default 256000; token counts are conservative estimates). When a session body reaches it, a summary is written in the background and a new session continues; old raw text is kept and queryable. Effective value is clamped to the model window. Applies immediately.' },
  'settings.summaryBudgetModelWindow': { zh: '模型窗口 {n} Token', en: 'Model window {n} tokens' },

  // ===== 账号管理 =====
  'settings.accountMgmt': { zh: '账号管理', en: 'Account' },
  'settings.deregister': { zh: '注销当前账号', en: 'Deregister Account' },
  'settings.deregisterDesc': { zh: '删除账号 {name} 的登录记录，保留所有记忆数据。注销后该用户名可被重新注册。', en: 'Remove login record for {name}. Memory preserved. Username reusable.' },
  'settings.deregisterBtn': { zh: '注销账号', en: 'Deregister' },
  'settings.deregisterConfirm': { zh: '确认注销账号 {name}？', en: 'Confirm deregistering {name}?' },
  'settings.deregisterConfirmDesc': { zh: '此操作不可撤销，账号记录将被永久删除。记忆数据会保留但不再关联到本账号。', en: 'Irreversible. Account permanently deleted. Memory preserved but unlinked.' },
  'settings.processing': { zh: '处理中', en: 'Processing' },
  'settings.confirmDeregister': { zh: '确认注销', en: 'Confirm' },

  // ===== 工作区 =====
  'settings.wsAiWorkspace': { zh: 'AI 专属工作区', en: 'AI Workspace' },
  'settings.wsActive': { zh: '当前激活：{name}', en: 'Active: {name}' },
  'settings.wsActiveLabel': { zh: '当前激活：', en: 'Active: ' },
  'settings.wsPathParen': { zh: '（{path}）', en: '({path})' },
  'settings.wsAdd': { zh: '添加', en: 'Add' },
  'settings.wsNameField': { zh: '名称', en: 'Name' },
  'settings.wsNamePh': { zh: '如：我的工作区', en: 'e.g. My Workspace' },
  'settings.wsPathField': { zh: '路径', en: 'Path' },
  'settings.wsPathPh': { zh: '点击右侧选择目录，或手动输入绝对路径', en: 'Click to browse, or type absolute path' },
  'settings.wsSelectDir': { zh: '选择目录', en: 'Browse' },
  'settings.wsConfirmAdd': { zh: '确认添加', en: 'Confirm' },
  'settings.wsProcessing': { zh: '处理中…', en: 'Processing…' },
  'settings.wsSelectDirFirst': { zh: '请先选择目录', en: 'Select a directory first' },
  'settings.wsAdded': { zh: '已添加工作区', en: 'Workspace added' },
  'settings.wsAddFail': { zh: '添加失败：{error}', en: 'Add failed: {error}' },
  'settings.wsDeleted': { zh: '已删除工作区', en: 'Workspace deleted' },
  'settings.wsDeleteFail': { zh: '删除失败：{error}', en: 'Delete failed: {error}' },
  'settings.wsSwitched': { zh: '已切换激活工作区', en: 'Switched active workspace' },
  'settings.wsSwitchFail': { zh: '切换失败：{error}', en: 'Switch failed: {error}' },
  'settings.wsRenameFail': { zh: '重命名失败：{error}', en: 'Rename failed: {error}' },
  'settings.wsActiveBadge': { zh: '激活', en: 'Active' },
  'settings.wsSwitch': { zh: '切换', en: 'Switch' },
  'settings.wsRename': { zh: '重命名', en: 'Rename' },
  'settings.wsOpenInFinder': { zh: '在文件管理器中打开', en: 'Open in file manager' },
  'settings.wsKeepOne': { zh: '至少保留一个工作区', en: 'Keep at least one workspace' },
  'settings.wsCreatedAt': { zh: '创建于 {time}', en: 'Created {time}' },
  'settings.wsEmptyState': { zh: '暂无工作区（异常状态，应至少有一个默认工作区）', en: 'No workspaces (abnormal — should have at least one default)' },
  'settings.wsAboutTitle': { zh: '关于工作区', en: 'About Workspace' },
  'settings.wsAboutDesc': { zh: '工作区是 AI 的专属工作目录：AI 创建文件、整理资料、保存产物时放在这里。默认工作区为应用所在目录（随程序整体搬迁，不写入用户目录）。可添加多个工作区并切换激活——切换后，', en: 'Workspace is AI\'s dedicated directory: where AI creates files, organizes materials, and stores artifacts. Default workspace is the application directory (moves with the app; never written to the user home). You can add multiple workspaces and switch the active one — after switching, ' },
  'settings.wsAboutDesc2': { zh: 'hooks 配置会跟着切换。AI 收到的系统提示中会包含当前激活工作区路径和整洁规则。', en: 'hooks config will follow. AI\'s system prompt includes the current active workspace path and tidiness rules.' },
  'settings.wsUnnamed': { zh: '未命名工作区', en: 'Unnamed Workspace' },
  'settings.wsUnknownError': { zh: '未知错误', en: 'Unknown error' },
  'settings.wsActiveDblRename': { zh: '当前激活（双击重命名）', en: 'Active (double-click to rename)' },
  'settings.wsSelectDblRename': { zh: '点击选中（双击重命名）', en: 'Click to select (double-click to rename)' },
  'settings.wsSwitchToActive': { zh: '切换为激活工作区', en: 'Switch to active workspace' },

  // ===== 账号管理（新增） =====
  'settings.changePassword': { zh: '修改密码', en: 'Change password' },
  'settings.changePasswordDesc': {
    zh: '修改账号 {name} 的登录密码。需要先输入原密码，改完立即生效。',
    en: 'Change the login password for {name}. The current password is required; takes effect immediately.'
  },
  'settings.oldPassword': { zh: '原密码', en: 'Current password' },
  'settings.newPassword': { zh: '新密码', en: 'New password' },
  'settings.confirmPassword': { zh: '再次输入新密码', en: 'Repeat new password' },
  'settings.savePassword': { zh: '保存新密码', en: 'Save password' },
  'settings.passwordChanged': { zh: '密码已修改，下次登录请使用新密码', en: 'Password changed — use the new one next login' },
  'settings.passwordMismatch': { zh: '两次输入的新密码不一致', en: 'The two new passwords do not match' },
  'settings.oldPasswordRequired': { zh: '请输入原密码', en: 'Current password is required' },
  'settings.passwordChangeFail': { zh: '修改密码失败', en: 'Failed to change password' },
  'settings.purgeOnDelete': { zh: '同时清空该账号在本机的全部工作域数据', en: 'Also wipe this account’s local workspace' },
  'settings.purgeOnDeleteHint': {
    zh: '记忆、会话、技能、配置、备份等一并删除，不可恢复。不勾选则只删账号记录、数据保留。',
    en: 'Memory, sessions, skills, config and backups are deleted — irreversible. Leave unchecked to keep the data.'
  },
  'settings.deleteAccount': { zh: '注销当前账号', en: 'Delete Account' },
  'settings.deleteAccountDesc': { zh: '删除账号 {name} 的登录记录，默认保留所有记忆数据。注销后用户名可重新注册。', en: 'Deletes login record for {name}; memory retained by default. Username re-registerable.' },
  'settings.deleteAccountBtn': { zh: '注销账号', en: 'Delete Account' },
  'settings.deleteConfirm': { zh: '确认注销账号 {name}？此操作不可撤销，账号记录将被永久删除。', en: 'Confirm deleting account {name}? Irreversible; the account record is removed.' },
  'settings.confirmDelete': { zh: '确认注销', en: 'Confirm Delete' },

  // ===== 清理本机工作域（登出不再询问，唯一入口在这里 + 账号管理局） =====
  'settings.purgeWorkspace': { zh: '清理本机工作域数据', en: 'Wipe local workspace data' },
  'settings.purgeWorkspaceDesc': {
    zh: '清空账号 {name}（UID {uid}）在本机的全部工作域：记忆、会话、技能、配置、备份等，不可恢复。账号本身与登录密码保留。',
    en: 'Erase everything this account ({name}, UID {uid}) owns on this machine: memory, sessions, skills, config, backups — irreversible. The account and its password are kept.'
  },
  'settings.purgeWorkspaceBtn': { zh: '清空工作域数据', en: 'Wipe workspace data' },
  'settings.purgeWorkspaceConfirm': {
    zh: '确认清空 {name} 的本机工作域？记忆、会话、技能、配置、备份将全部删除，无法撤销。',
    en: 'Wipe the local workspace of {name}? Memory, sessions, skills, config and backups are deleted irreversibly.'
  },
  'settings.purgeWorkspaceDone': { zh: '已清空：{dirs} 个目录、{files} 个文件', en: 'Wiped {dirs} folders and {files} files' },
  'settings.purgeWorkspaceFail': { zh: '清空工作域失败，请查看日志', en: 'Failed to wipe workspace — see logs' },

  // ===== 设置面板补充 =====
  'settings.closeSettings': { zh: '关闭设置', en: 'Close settings' },

  // ===== 内容生成 =====
  'settings.genTitle': { zh: '多模态内容生成', en: 'Multimodal Generation' },
  'settings.genEnabledCount': { zh: '{n} 个模态已启用', en: '{n} modalities enabled' },
  'settings.genDesc': { zh: '按模态独立配置 OpenAI 兼容生成端点。模态启用后，对应工具自动暴露给 AI 并写入「内容生成能力」提示。', en: 'Configure OpenAI-compatible generation endpoints per modality. Once enabled, the matching tool is exposed to AI and added to the content-generation prompt.' },
  'settings.genOutputDir': { zh: '产物目录：generated/U{uid}/AI{aiId}/{分类=image|video|audio|document}/{年}/{月}/{日}/', en: 'Output dir: generated/U{uid}/AI{aiId}/{kind=image|video|audio|document}/{Y}/{M}/{D}/' },
  'settings.genImageTitle': { zh: '图片生成', en: 'Image Generation' },
  'settings.genImageHint': { zh: '文生图，OpenAI 兼容 /images/generations（硅基流动 / 通义 / OpenAI 等）。', en: 'Text-to-image via OpenAI-compatible /images/generations (SiliconFlow / Qwen / OpenAI, etc.).' },
  'settings.genVideoTitle': { zh: '视频生成', en: 'Video Generation' },
  'settings.genVideoHint': { zh: '文生视频，OpenAI 兼容 /videos/generations。视频生成通常较慢。', en: 'Text-to-video via OpenAI-compatible /videos/generations. Video generation is usually slow.' },
  'settings.genAudioTitle': { zh: '音频生成', en: 'Audio Generation' },
  'settings.genAudioHint': { zh: '文生音频/音乐，OpenAI 兼容 /audio/generations。', en: 'Text-to-audio/music via OpenAI-compatible /audio/generations.' },
  'settings.genDocTitle': { zh: '文稿归档', en: 'Document Archive' },
  'settings.genDocBadge': { zh: '即时可用', en: 'Ready to use' },
  'settings.genDocDesc': { zh: ' 工具：把 AI 起草的文稿（md/txt）按分类+日期存档，无需任何外部端点配置。', en: ' tool: archives AI-drafted documents (md/txt) by category and date with no external endpoint required.' },
  'settings.genNeedUrlKey': { zh: '请先填 Base URL 和 API Key', en: 'Fill in Base URL and API Key first' },
  'settings.genEmptyList': { zh: '返回模型列表为空', en: 'Model list is empty' },
  'settings.genFoundModels': { zh: '发现 {n} 个模型，输入框可下拉选择', en: 'Found {n} models; pick from the dropdown' },
  'settings.genFetchFail': { zh: '拉取失败：{error}（手填模型名即可）', en: 'Fetch failed: {error} (type the model name manually)' },
  'settings.genToolLabel': { zh: '工具：', en: 'Tool: ' },
  'settings.genEnabledTitle': { zh: '{tool} 已启用', en: '{tool} enabled' },
  'settings.genDisabledTitle': { zh: '{tool} 未启用', en: '{tool} disabled' },
  'settings.genBaseUrlLabel': { zh: 'Base URL（OpenAI 兼容，如 https://api.siliconflow.cn/v1）', en: 'Base URL (OpenAI-compatible, e.g. https://api.siliconflow.cn/v1)' },
  'settings.genModelLabel': { zh: '模型', en: 'Model' },
  'settings.genModelPlaceholder': { zh: '模型名（可点右侧按钮拉取）', en: 'Model name (or fetch with the button)' },
  'settings.genFetchTitle': { zh: '从端点拉取模型清单（GET /models）', en: 'Fetch model list from endpoint (GET /models)' },
  'settings.genFetchBtn': { zh: '拉取', en: 'Fetch' },
  'settings.genEndpointLabel': { zh: '端点路径段（默认按模态）', en: 'Endpoint path (defaults per modality)' },

  // ===== 浏览器配置 =====
  'settings.browserIntro': { zh: '浏览器工具接入配置：无头（AI 快照看页面，默认，可分发）与真实系统浏览器（复用登录态）二选一。', en: 'Browser tool setup: headless (AI views snapshots; default, distributable) or the real system browser (reuses login state).' },
  'settings.browserSystemTitle': { zh: '用系统默认浏览器打开网页', en: 'Open pages in the system default browser' },
  'settings.browserSystemDesc': { zh: '开启后弃用内置浏览器面板，AI 导航/外链一律转到系统默认浏览器（无法注入/点击/截图，仅外开）', en: 'When on, the built-in browser panel is bypassed; AI navigation and external links open in the system browser (no injection/click/screenshot, open only).' },
  'settings.browserSystemAria': { zh: '使用系统默认浏览器', en: 'Use system default browser' },
  'settings.browserSystemOnTip': { zh: '点击改回内置浏览器', en: 'Click to switch back to the built-in browser' },
  'settings.browserSystemOffTip': { zh: '点击切到系统默认浏览器', en: 'Click to use the system default browser' },
  'settings.geoAllowTitle': { zh: '允许外部网页获取系统定位', en: 'Allow external pages to access system location' },
  'settings.geoAllowDesc': { zh: '关闭（默认）：内置浏览器里打开的普通网页一律拒绝 geolocation，拿不到你的系统定位； 开启后放行（仍需网站自己的授权流程）。主页、受信本地窗口不依赖此开关，能力不受影响', en: 'Off (default): regular pages in the built-in browser are denied geolocation and cannot read your system location; On: allowed (the site\'s own permission flow still applies). Home and trusted local windows ignore this switch.' },
  'settings.geoAllowDenyTip': { zh: '点击改回默认拒绝', en: 'Click to restore deny-by-default' },
  'settings.geoAllowTip': { zh: '点击允许外部网页获取系统定位', en: 'Click to allow external pages to access location' },
  'settings.debugPort': { zh: '调试端口', en: 'Debug port' },
  'settings.checkPortTip': { zh: '检测调试端口', en: 'Check debug port' },
  'settings.checkBtn': { zh: '检测', en: 'Check' },
  'settings.connectBrowserTip': { zh: '连接调试模式浏览器（复用已登录会话）', en: 'Connect to the debug browser (reuse the signed-in session)' },
  'settings.connectBrowser': { zh: '连接本地浏览器', en: 'Connect local browser' },
  'settings.takeoverBrowserTip': { zh: '一键接管默认浏览器：自动检测默认浏览器 → 调试端口启动（独立 profile）→ 连接复用登录态', en: 'One-click takeover: detect the default browser → launch with a debug port (separate profile) → connect and reuse the session' },
  'settings.launching': { zh: '启动中…', en: 'Launching…' },
  'settings.takeoverBrowser': { zh: '一键接管默认浏览器', en: 'Take over default browser' },
  'settings.portAvailable': { zh: '● 端口可用', en: '● Port available' },
  'settings.portNoBrowser': { zh: '○ 端口无浏览器', en: '○ No browser on port' },
  'settings.connected': { zh: '已连接', en: 'Connected' },
  'settings.browserModeTip': { zh: '浏览器工具当前工作模式', en: 'Current browser tool mode' },
  'settings.cdpActive': { zh: '● CDP 接管中', en: '● CDP takeover' },
  'settings.headlessMode': { zh: '○ 无头快照模式', en: '○ Headless snapshot mode' },
  'settings.launchCmd': { zh: '启动命令："Edge/Chrome 路径" --remote-debugging-port=9222', en: 'Launch command: "Edge/Chrome path" --remote-debugging-port=9222' },
  'settings.saveLoginTip': { zh: '保存当前浏览器登录态（持久化 profile）', en: 'Save the current browser login (persistent profile)' },
  'settings.saveLogin': { zh: '保存登录态', en: 'Save login' },
  'settings.clearLoginTip': { zh: '清除持久化登录态', en: 'Clear the persistent login' },
  'settings.clearBtn': { zh: '清除', en: 'Clear' },
  'settings.saveLoginHint': { zh: '保存后浏览器工具自动复用登录态', en: 'After saving, the browser tool reuses the login automatically' },
  'settings.clearLoginConfirm': { zh: '清除持久化登录态后，浏览器工具将需要重新登录。确定清除？', en: 'Clearing the persistent login means the browser tool must sign in again. Clear it?' },
  'settings.clearLoginDone': { zh: '已清除持久化登录态', en: 'Persistent login cleared' },
  'settings.clearLoginFail': { zh: '清除登录态失败，请查看日志', en: 'Failed to clear login; check the logs' },
  'settings.cdpDetected': { zh: '✅ 检测到本地浏览器（{n} 个标签页），可连接复用登录态', en: '✅ Local browser detected ({n} tabs); you can connect and reuse the session' },
  'settings.cdpNotFound': { zh: '⚠️ 未检测到调试端口浏览器。用 `--remote-debugging-port=9222` 启动 Edge/Chrome 后可连接', en: '⚠️ No debug-port browser detected. Launch Edge/Chrome with `--remote-debugging-port=9222` to connect' },
  'settings.cdpConnectedMsg': { zh: '✅ 已连接本地浏览器（{n} 个标签页），浏览器工具将使用其登录会话', en: '✅ Connected to the local browser ({n} tabs); the browser tool will use its session' },
  'settings.cdpLaunched': { zh: '✅ 已启动并接管默认浏览器（{name}），登录会话已复用', en: '✅ Launched and took over the default browser ({name}); session reused' },
  'settings.cdpTakeoverDone': { zh: '✅ 已连接本地浏览器（端口已有浏览器，直接接管）', en: '✅ Connected to the local browser (already on the port, taken over directly)' },
  'settings.loginSaved': { zh: '✅ 登录态已保存（持久化 profile），浏览器工具可复用', en: '✅ Login saved (persistent profile); the browser tool can reuse it' },

  // ===== 实例操作失败 =====
  'settings.instanceLaunchFail': { zh: '启动失败', en: 'Launch failed' },
  'settings.instanceRenameFail': { zh: '改名失败', en: 'Rename failed' },
  'settings.instanceDeleteFail': { zh: '删除失败', en: 'Delete failed' },

  // ===== 中继传输 =====
  'settings.relayTitle': { zh: '中继传输', en: 'Relay Transfer' },
  'settings.relayEffectiveDir': { zh: '生效下载位置：', en: 'Effective download path: ' },
  'settings.relayRetention': { zh: '保留 {n} 天', en: 'Kept {n} days' },
  'settings.relayHub': { zh: '本机为主系统中继存储端', en: 'This machine is the master relay host' },
  'settings.relayViaMaster': { zh: '本机经主系统中继存取（非存储端）', en: 'This machine stores via the master relay (not the host)' },
  'settings.relayDownloadLabel': { zh: '接收取件下载位置', en: 'Receiving download path' },
  'settings.relayDownloadDefaultHint': { zh: '（留空 = 默认 {root}/relay/downloads）', en: '(empty = default {root}/relay/downloads)' },
  'settings.relayDirPlaceholder': { zh: '例如 C:\\Users\\me\\Downloads\\relay', en: 'e.g. C:\\Users\\me\\Downloads\\relay' },
  'settings.relayDownloadAria': { zh: '中继下载位置', en: 'Relay download path' },
  'settings.relayRetentionLabel': { zh: '无人确认保留天数', en: 'Unclaimed retention days' },
  'settings.relayRetentionHint': { zh: '（发送方可在保留期内撤回，超期自动清理）', en: '(sender can recall within retention; expired items are cleaned up)' },
  'settings.relayRetentionAria': { zh: '中继保留天数', en: 'Relay retention days' },
  'settings.relaySaveHint': { zh: '修改随设置面板右下角「保存」一并落盘；保存后（主系统中继场景）立即生效，AI 提示词中的下载位置同步更新。', en: 'Changes are saved with the panel\'s Save button; after saving (master relay), they take effect immediately and the AI prompt download path updates.' },

  // ===== 工作区删除确认 =====
  'settings.wsDeleteConfirm': { zh: '删除工作区「{name}」？此操作仅移除列表配置，不会删除磁盘文件。', en: 'Delete workspace "{name}"? This only removes it from the list; disk files are kept.' },

  // ===== 记忆工作流重置 =====
  // ===== 主题名称 =====
  'settings.themeLabel.frostGlass': { zh: '霜璃', en: 'Frost Glass' },
  'settings.themeLabel.parchment': { zh: '素笺', en: 'Parchment' },
  'settings.themeLabel.night': { zh: '夜幕', en: 'Night' },
  'settings.themeLabel.violetNight': { zh: '紫夜', en: 'Violet Night' },
  'settings.themeLabel.eclipse': { zh: '月蚀', en: 'Lunar Eclipse' },
  'settings.themeLabel.gilded': { zh: '烫金', en: 'Gilded' },

  // ===== 权限与工具策略 =====
  'settings.toolPolicy.title': { zh: '权限与工具策略', en: 'Permissions & Tool Policy' },
  'settings.toolPolicy.greenlight': { zh: '权限绿通', en: 'Auto-approve permissions' },
  'settings.toolPolicy.autoAllowReadonly': { zh: '只读命令自动放行', en: 'Auto-allow read-only commands' },
  'settings.toolPolicy.overrides': { zh: '工具权限覆写', en: 'Tool permission overrides' },
  'settings.toolPolicy.toolName': { zh: '工具名（如 run_command）', en: 'Tool name (e.g. run_command)' },
  'settings.toolPolicy.addTool': { zh: '添加覆写', en: 'Add override' },
  'settings.toolPolicy.remove': { zh: '移除', en: 'Remove' },
  'settings.toolPolicy.default': { zh: '默认', en: 'Default' },
  'settings.toolPolicy.requireApproval': { zh: '每次询问', en: 'Require approval' },
  'settings.toolPolicy.deny': { zh: '直接拒绝', en: 'Deny' },

  // ===== AI 元搜索（ask_ai） =====
  'settings.aiAssist.title': { zh: 'AI 元搜索（ask_ai）', en: 'AI Meta Search (ask_ai)' },
  'settings.aiAssist.enabled': { zh: '启用平台', en: 'Enable platform' },
  'settings.aiAssist.name': { zh: '名称', en: 'Name' },
  'settings.aiAssist.baseUrl': { zh: 'Base URL', en: 'Base URL' },
  'settings.aiAssist.apiKey': { zh: 'API Key', en: 'API Key' },
  'settings.aiAssist.model': { zh: '模型', en: 'Model' },
  'settings.aiAssist.add': { zh: '添加平台', en: 'Add platform' },
  'settings.aiAssist.remove': { zh: '移除平台', en: 'Remove platform' },
  'settings.aiAssist.empty': { zh: '暂无平台', en: 'No platforms' },
} satisfies Record<string, DictEntry>

export default dict
