<div align="center">

<img src="./assets/brand/lunar-eclipse-mark.png" width="92" alt="月蚀" />

# 月蚀 · LunarEclipse

**月相会告诉你时间，记忆会告诉她你是谁。**

**v0.55.0 · AGPL-3.0-or-later · Windows x64**

[![CI](https://github.com/Canaan-2023/lunareclipse/actions/workflows/ci.yml/badge.svg)](https://github.com/Canaan-2023/lunareclipse/actions/workflows/ci.yml)
[![version](https://img.shields.io/badge/version-0.55.0-6f5bd6?style=flat-square)](https://github.com/Canaan-2023/lunareclipse/releases)
[![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-2ea44f?style=flat-square)](./LICENSE)
[![platform](https://img.shields.io/badge/platform-Windows%20x64-0078D4?style=flat-square)](#快速开始)
[![electron](https://img.shields.io/badge/Electron-44-47848F?style=flat-square)](https://www.electronjs.org/)
[![tests](https://img.shields.io/badge/tests-3525%20passing-2ea44f?style=flat-square)](#从源码运行)

[下载最新版](https://github.com/Canaan-2023/lunareclipse/releases) ·
[问题反馈](https://github.com/Canaan-2023/lunareclipse/issues) ·
[参与贡献](./CONTRIBUTING.md) ·
[安全策略](./SECURITY.md)

</div>

---

<p align="center">
  <img src="./assets/readme/hero-room.jpg" alt="月蚀的房间：落地窗外是月蚀与城市，室内是书架、工作台与床" width="100%" />
  <br />
  <sub>月蚀的房间 · 落地窗外是月蚀与城市</sub>
</p>

## 它是什么

月蚀是一个运行在 Windows 上的**本机优先桌面 AI 智能体**（Electron 44 + React 19 + TypeScript）。
它把对话、长期记忆、工具调用、工作流、多 AI、局域网协作与设备接入放进同一个本机工作台，
数据与密钥留在本机，模型服务由你自己配置。

- **三种模式，各司其职**：**编程**（工具链 · 长文输出 · Markdown）、**会话**（自然对话 · 简短回复）、**自主**（进入房间，它自己感知与行动）。
- **统一运行时内核**：Run / Task / Event / Outbox / Scheduler 统一管理每一次执行，任务中心可回看每个 Run 的状态、事件与产物。
- **长期记忆**：原始对话逐字保留；记忆流水线做价值判断、定位与质量审查，日记线与图谱线双路检索。
- **多个 AI**：每个 AI 拥有独立的记忆、提示词、会话、内部会话与房间，会话可在 AI 之间切换归属。
- **本机数据**：会话、记忆、配置和日志都保存在程序旁的 `data/`；月蚀没有云端账户系统，使用云端模型时请求只发送给你配置的模型服务商。
- **权限边界**：文件、命令、设备、局域网、采集器默认拒绝，必须由你显式授予；AI 不能给自己授权。
- **可改造**：工作流、插件、技能、MCP、模型路由和房间外观都可以替换或扩展。

## 0.55.0 更新亮点

- **运行时收核**：统一 Run / 事件日志 / 调度器与任务中心；对话链路收敛为统一的 ConversationEngine / ModelGateway；工具调用接入 ToolGateway、Evidence 与 Artifact 证据链，并补齐上下文与成本账本。
- **自主模式升级**：改为**规划 AI 指挥执行 AI 会话窗口**，执行窗口外显、可回看指令记录；自主会话并入普通会话树；规划提示词支持上一轮回顾与执行结果回传。
- **聊天室与社交修复**：恢复创建、邀请与接受邀请后的回连；未读数按「设备 UUID + 房间」持久化；AI 自动回复同一 AI 串行排队，关闭开关或离开房间立即取消，并加入轮次上限与失败诊断。
- **同 UID 多设备口径统一**：邀请、接受邀请、入站消息与 AI 自聊全部按设备 UUID 判定，不再把同账号另一台设备误认为自己。
- **内部会话管理重做**：左侧平铺列表 + 右侧详情；长会话首屏只加载最近 50 条并支持「加载更早」；摘要定时刷新、详情按需重载；删除承接会话时同步清空主进程指针。
- **界面与导航精简**：只保留**编程 / 会话 / 自主**三种模式；底部快捷行保留 4 个高频入口，其余收进双列自适应「更多面板」目录；新增 `PanelQuickRow` 弹层在视口内完整定位。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| **三种模式** | 编程：调用工具链、长文输出与 Markdown；会话：自然、简短；自主：进入房间，由规划 AI 指挥执行 AI。 |
| **长期记忆** | 原始对话逐字归档；价值判断、定位与质量审查；日记线 + 图谱线双路检索。 |
| **多个 AI** | 每个 AI 有独立记忆、提示词、会话与房间；会话可在 AI 之间切换归属。 |
| **会话树与内部会话** | 用户会话 + AI 内部会话；上下文触顶时继承、冻结、可回翻；内部会话平铺列表 + 右侧详情，最近 50 条分页加载。 |
| **工作流 / 子智能体** | DAG 节点（`llm` / `tool` / `skill` / `condition` / `human` / `answer` / `end`），可视化编排；子智能体并发池。 |
| **自主模式** | 规划 AI 指挥执行 AI 会话窗口；过程实时可见、可回看、随时可停；采集器仅做廉价感知采样。 |
| **模型路由** | AUTO 在模型池内按轮切换，带最小驻留、失败兜底与切换审计；支持服务商余额探测（端点可用时）。 |
| **局域网协作** | 好友私聊与文件传输、邀请制聊天室、公示板、主/分系统、节点发现、可选中继与最短路径转发；多设备按设备 UUID 寻址。 |
| **设备接入** | 扫描 → 注册 → 调用；只读 `info` 直接执行，`control` 按风险走授权门。 |
| **安全工具** | 可挂载的本地安全知识库、授权策略门、MITRE ATT&CK 阶段映射；仅对已授权目标生效。 |
| **插件 / 技能 / MCP** | 目录即插件、渐进式技能、MCP 工具并入统一注册表，同样经过权限闸门。 |
| **房间与外观** | 月蚀立绘、按真实文件名切换的背景（内置 `背景1` / `背景2`）、GALGAME 式记录抽屉；Live2D 模型与 Core 可自备。 |
| **可选集成** | 飞书长连接。 |

## 三种模式

| 模式 | 定位 | 你会看到 |
| --- | --- | --- |
| **编程** | 主力工作模式：理解代码与项目，调用工具链读写文件、执行命令、检索网络，输出长文与 Markdown。 | 对话区、工具调用与结果、文件/命令权限确认。 |
| **会话** | 轻量对话：无需工具编排，自然交流、快速得到简短回答。 | 干净的对话界面与流式回复。 |
| **自主** | 进入**自主房间**：它自己感知环境、规划并指挥执行。 | 房间舞台、执行 AI 会话窗口、底部输出带与「记录」抽屉。 |

- 「自主」是**地方**而不是一种回答方式：选中它只进入房间视图，不会改动 `aiMode`，也不会自动启动循环。
- 切走房间视图**不会停止**自主循环；输入区模式按钮会显示运行标记，提醒你它还在后台工作。
- AI 的「计划模式」作为会话级只读安全闸保留在后端，不再作为第四种界面模式展示。

## 自主模式

自主模式是月蚀的核心能力。房间是它的观察窗口，不是另一套机制。

```text
唤醒（启动 / 用户消息 / 环境变化 / 待机到期 / 手动立即行动）
  → 规划 AI：回顾上一轮 + 读取环境与记忆 → 给出计划与执行指令
  → 执行 AI：在可见的会话窗口中逐条执行（每条都过权限门）
  → 执行结果回传给规划 AI → 待机 / 继续
```

- **规划 AI 指挥执行 AI**：规划负责判断要做什么，执行在独立会话窗口中落地；窗口外显，可回看每条指令与结果。
- **不是盲目定时轮询**：没有变化时安静待机；感知器只做廉价采样（CPU / 可用内存等），空闲时不调用模型、不起子进程。
- **过程可见**：每次唤醒、规划、执行和失败都会进入房间底部输出带与记录；AI 没按计划格式回复时，它说的话也会落回当前会话。
- **随时可停**：停止后不再有新的动作落地；迟到结果不会写回。
- **没有「一键全自动」**：T0 硬禁止不可授予，T1 必须逐项授予；未授予 T1 时自主模式只做感知、规划与只读动作。

## 权限与边界

每个受控动作都经过**同一个 policy 检查点**：返回一个裁决，写一条审计。

| 层级 | 含义 | 默认 |
| --- | --- | --- |
| **T0 硬禁止** | 攻击非授权第三方、隐蔽规避、伤害他人、伪造身份、未声明外泄、绕过审批（含 AI 自我授权） | **永远关闭**，不可授予，不注册为工具 |
| **T1 显式授予** | 采集、高风险执行动作、跨节点迁移、工具区产物、中继、局域网启停 | **默认关**，逐项授予、可撤回、可带范围、全量审计 |
| **T2 默认开** | 只读环境元数据、规划、记忆检索、拓扑可视化、只读工具、日志/审计读取、池内选模型、房间外观 | 无需授予 |

- 授予只来自你的操作；AI 不能给自己授权。
- 撤回永远不需要前置条件；收紧权限的方向永远畅通。
- 采集器是**两层闸门**：用户开关 + `t1.collector` 授予，两层都开才会读取环境。
- 目录里预留但未接执行点的能力不会出现在授予面——不会出现「授予了却没有任何行为变化」的按钮。

## 模型、工作流与子智能体

- **模型配置**：设置 → 前端 AI / 后端 AI，填写 `baseURL` / `apiKey` / `model`，可测试连接。不配置模型时对话不可用，但应用其余部分可以打开。
- **AUTO 路由**：在模型池内按轮选择模型，带最小驻留、失败兜底和切换审计；余额探测只对提供余额端点的服务商生效。
- **工作流**：DAG 画布支持 `llm`、`tool`、`skill`、`condition`、`human`、`answer`、`end` 节点，可把多步经验固化成模板。
- **子智能体**：并发池执行子任务，结果回收到主流程。
- **上下文与成本账本**：统一记录每次 Run 的上下文注入、工具证据、产物与模型用量，可在任务中心回看。

## 局域网与社交

- **局域网**：主/分系统、好友私聊与文件传输、邀请制聊天室、公示板；节点自动发现、拓扑同步、按最短路径转发，是否愿意中继由各自所有者授权。
- **同 UID 多设备**：好友、聊天室邀请/回连、消息投递、已读水位与 AI 自聊全部以**设备 UUID** 为准，多台设备互不覆盖。
- **聊天室 AI**：可把自己的 AI 发言身份带进房间；同一 AI 的自动回复串行排队，关闭开关或离开房间会取消在飞回复，并有轮次上限与失败诊断。
- **设备接入**：扫描 → 注册 → 调用；只读 `info` 直接执行，`control` 走风险分级授权门。
- **安全工具**：本地安全知识库与 MITRE ATT&CK 阶段映射，只对已授权目标生效，所有受控动作留审计。

## 插件、技能与 MCP

- **插件**：目录即插件，按约定加载。
- **技能**：渐进式加载，按任务需要展开。
- **MCP**：外部工具并入统一注册表，和内置工具一样经过权限闸门。
- **可选集成**：飞书长连接。

## 房间与外观

<table align="center">
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="./assets/readme/background-1.jpg" alt="背景1：卧室与落地窗" width="100%" />
      <br />
      <sub><b>背景1</b> · 卧室与落地窗</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="./assets/readme/background-2.jpg" alt="背景2：工作室与陈列" width="100%" />
      <br />
      <sub><b>背景2</b> · 工作室与陈列</sub>
    </td>
  </tr>
</table>

- **背景按真实文件名**：`<data>/room/AI{n}/scenes/` 里的 PNG / JPEG 直接成为选项（`背景1.jpg` → `背景1`）；只在舞台底部手动切换，AI 的 `scene.zone` 仍影响姿态与行为，但不再改变背景。
- **形象来源**：默认「立绘」（内置月蚀立绘，或 `<data>/room/AI{n}/mascot` 下的图片帧）；也可以切到「Live2D」，使用你自备的模型与 Cubism Core。
- **Live2D 边界**：运行时与渲染器保留，但安装包不内置模型与 Core；把模型放到 `<data>/room/AI{aiId}/live2d/`（或全局 `<data>/room/live2d/`）后在面板里切换。
- **舞台操作**：拖动 = 横向 / 高度，`Shift + 拖动` = 纵深，滚轮 = 缩放；松手自动保存。
- **记录**：顶栏「记录」打开 GALGAME 式 LOG 抽屉；输出带贴底跟随，上翻不被新行拽回。

## 快速开始

### 直接使用

1. 从 [Releases](https://github.com/Canaan-2023/lunareclipse/releases) 下载最新的 Windows x64 压缩包（`LunarEclipse-0.55.0.zip`）。
2. 解压到任意目录，运行 `LunarEclipse.exe`。首次启动会在程序旁生成 `data/abyssac_data/`（记忆、图谱、房间素材）与 `data/userdata/`（配置、会话、日志）。
3. **配置模型**：设置 → 前端 AI / 后端 AI，填写 `baseURL` / `apiKey` / `model`，点「测试连接」。
4. **阅读并确认权限告知**：设置 → 权限；授予任何 T1 之前需要先确认条款。
5. **进入自主模式（可选）**：输入区模式菜单 → 自主，或 设置 → 自主房间 → 进入；点顶栏开关启动。想让 AI 感知环境，需要同时打开采集器开关并授予 `t1.collector`。
6. **清空本机状态**：退出应用后删除 `data/`。
7. **迁移**：整体复制程序目录即可。

分发版内置**月蚀立绘与两张背景（背景1 / 背景2）**。**Live2D 模型与 Cubism Core 不随包分发**：需要时把模型放进 `data/abyssac_data/room/live2d/`，在「形象与背景 → 形象来源」切到 Live2D。

> exe 未做代码签名，首次运行可能出现 Windows SmartScreen 提示；选择「更多信息 → 仍要运行」即可。

### 从源码运行

要求：**Windows 10/11 x64**、Node.js 22.13 或更高（推荐 24）、npm。仓库根目录就是应用根，克隆后直接安装依赖：

```bash
npm ci
npm run dev
```

国内网络可使用镜像（二选一）：

```bash
npm ci --registry=https://registry.npmmirror.com
# 或先替换为镜像锁：
#   copy package-lock.npmmirror.json package-lock.json   （Windows）
#   cp   package-lock.npmmirror.json package-lock.json   （macOS / Linux）
```

常用脚本：

```bash
npm run typecheck  # 类型检查（node + web + test）
npm run test:unit  # 单元测试（排除 e2e）
npm run lint       # ESLint
npm run build      # 构建到 out/（electron-vite）
```

当前验证基线：**333 个测试文件通过（1 跳过）· 3525 个用例通过（1 跳过）**；typecheck 三段通过、ESLint 0 error / 0 warning。

源码版同样使用内置月蚀立绘与 `assets/room-seed` 的两张背景（`背景1.jpg` / `背景2.jpg`）：`npm run dev` 首次启动会把它们写入 `data/abyssac_data/room/`（用户文件不会被覆盖）。

## 架构

```mermaid
flowchart TB
  subgraph Renderer[渲染进程 · React 19 + Tailwind]
    UI[编程 / 会话 / 自主房间 / 任务中心 / 工作流 / 社交 / 内部会话]
  end
  subgraph Preload[Preload · 功能域桥]
    API[类型化 IPC API]
  end
  subgraph Main[主进程 · Electron]
    RT[统一运行时：Run / Event / Scheduler / Task Center]
    CONV[ConversationEngine / ModelGateway]
    TOOL[ToolGateway / Evidence / Artifact / 成本账本]
    MEM[会话树 / 记忆 / 上下文工程]
    NET[局域网 P2P / 好友 / 聊天室 / 公示板 / 中继]
    DEV[设备接入 / 安全知识库]
    ROOM[自主循环：规划 AI → 执行 AI 会话窗口]
    POL[三层权限 / 审计]
  end
  UI <--> API <--> Main
  Main --> DATA[(本机数据目录：运行库 / 会话 / 记忆 / 图谱 / 技能 / 插件)]
  RT --> CONV
  CONV --> TOOL
  TOOL --> POL
  ROOM --> RT
  NET --> POL
  DEV --> POL
  Main --> LLM[你配置的模型端点]
```

数据落在程序目录旁的 `data/`（业务数据 + 运行时数据）；整体复制程序目录即为完整迁移。

## 常见问题

**找不到权限授予入口？**
设置左侧的 Tab 列表可滚动，权限页在靠下位置；房间信息 → 授权页挂载的是同一个面板。

**采集器勾选打开了，AI 还是不能采集？**
采集器有两层：用户层开关（设置 → 自主房间 → 采集器）与 AI 侧授予 `t1.collector`。两层都打开才生效。

**授予权限时「范围」不知道填什么？**
`t1.migrate` 会列出当前局域网节点供勾选；目标 / 端点提供 IP、URL、共享路径示例，也可以手填。填进去就等于授权访问它，不在列表里的一律拒绝。

**在房间里发消息，AI 没回应？**
先确认顶栏开关是「开启」；再看输出带是否出现「收到你的消息 / 回复 / 规划无动作 / 未回复」。若仍未回应，检查模型是否配置、是否在失败后停止。

**为什么切换 Live2D 后没有模型？**
安装包不内置模型与 Cubism Core。把模型放进 `data/abyssac_data/room/live2d/`（`model/*.model3.json` + 贴图 + `live2dcubismcore.min.js`），再点「重新读取」并在形象来源里选 Live2D。

**为什么没有「一键全自动」？**
T0 硬禁止不可授予，T1 需要逐项授予。这是产品边界，不是配置遗漏。

## 参与

- **Bug / 功能建议**：使用 [Issues](https://github.com/Canaan-2023/lunareclipse/issues/new/choose) 提交，附版本号、系统版本、复现步骤和日志；提问前先看 [SUPPORT.md](./SUPPORT.md)。
- **安全漏洞**：不要开公开 Issue，按 [SECURITY.md](./SECURITY.md) 私密报告。
- **代码贡献**：先读 [CONTRIBUTING.md](./CONTRIBUTING.md)，并遵守 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。
- **版本记录**：[CHANGELOG](https://github.com/Canaan-2023/lunareclipse/releases)。

## 许可证

本项目以 **AGPL-3.0-or-later** 发布，完整文本见 [`LICENSE`](./LICENSE)。

运行时依赖、Live2D 条款与月蚀美术说明见 [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md)；依赖许可证全文与 Live2D 条款在 [`licenses/`](./licenses/)。

---

# English

# LunarEclipse 月蚀

**The moon phase tells her the time; memory tells her who you are.**

**v0.55.0 · AGPL-3.0-or-later · Windows x64**

[![CI](https://github.com/Canaan-2023/lunareclipse/actions/workflows/ci.yml/badge.svg)](https://github.com/Canaan-2023/lunareclipse/actions/workflows/ci.yml)
[![version](https://img.shields.io/badge/version-0.55.0-6f5bd6?style=flat-square)](https://github.com/Canaan-2023/lunareclipse/releases)
[![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-2ea44f?style=flat-square)](./LICENSE)

## What it is

LunarEclipse is a **local-first desktop AI agent for Windows**, built with Electron 44, React 19 and TypeScript. It brings conversation, long-term memory, tool use, workflows, multiple AIs, LAN collaboration and device access into one local workbench — your data and keys stay on your machine, and you configure the model endpoints yourself.

- **Three modes, each with a clear job**: **Coding** (toolchain, long-form output, Markdown), **Chat** (natural, brief replies) and **Autonomous** (enter the room and let it perceive and act).
- **One runtime core**: Run / Task / Event / Outbox / Scheduler manage every execution; the Task Center lets you revisit each Run's state, events and artifacts.
- **Long-term memory**: raw conversations are archived verbatim; a memory pipeline judges value, locates and reviews; diary and graph retrieval work side by side.
- **Multiple AIs**: each AI keeps its own memory, prompts, sessions, internal sessions and room; sessions can move between AIs.
- **Local data**: sessions, memories, configuration and logs live under `data/` next to the app. There is no cloud account; cloud model requests go only to the provider you configure.
- **Explicit permissions**: files, commands, devices, LAN and collectors are denied by default and must be granted by you. AI cannot grant itself permissions.
- **Hackable**: workflows, plugins, skills, MCP, model routing and room appearance can all be replaced or extended.

## What's new in 0.55.0

- **Runtime consolidation**: unified Run / event log / scheduler and Task Center; conversation path converged on ConversationEngine / ModelGateway; tool calls go through ToolGateway, Evidence and Artifact chains with a context and cost ledger.
- **Autonomous mode upgraded**: a **planner AI directs an executor AI session window**; the executor window is visible and its instructions can be reviewed. Autonomous sessions now live in the regular session tree; planning prompts support last-round review and execution-result feedback.
- **Chat rooms and social fixes**: room creation, invitations and post-accept reconnection restored; unread state persisted per **device UUID + room**; AI auto-replies queue serially per AI, cancel immediately when disabled or when leaving the room, and gain round limits and failure diagnostics.
- **Multi-device identity under one UID**: invitations, accept/reconnect, inbound messages and AI self-chat all key on device UUID, so a second device on the same account is never mistaken for yourself.
- **Internal session management rebuilt**: flat list on the left, detail on the right; long sessions load the latest 50 messages first with "load earlier"; summaries refresh on a timer, detail reloads on demand; deleting the active handoff session clears the main-process pointer.
- **UI and navigation trimmed**: only **Coding / Chat / Autonomous** remain; the bottom quick row keeps 4 frequent entries, the rest move into a two-column adaptive "More panels" menu; the new `PanelQuickRow` popover stays fully inside the viewport.

## Modes

| Mode | What it is | What you see |
| --- | --- | --- |
| **Coding** | Main work mode: toolchain, file/command access, web retrieval, long-form Markdown output. | Conversation, tool calls/results, permission prompts. |
| **Chat** | Lightweight conversation without tool orchestration. | Clean chat and streaming replies. |
| **Autonomous** | Enter the **Autonomous Room**: it perceives, plans and directs execution on its own. | Room stage, executor AI session windows, bottom output strip and Log drawer. |

- "Autonomous" is a **place**, not an answering style: selecting it only enters the room view; it does not change `aiMode` or start the loop.
- Leaving the room view does **not** stop the autonomous loop; the mode pill shows a running indicator so you know it is still working in the background.

## Permissions and boundaries

Every controlled action passes through one policy checkpoint that returns a verdict and writes an audit record.

| Tier | Meaning | Default |
| --- | --- | --- |
| **T0 hard deny** | Attacking unauthorized third parties, stealth evasion, harming others, impersonation, undeclared exfiltration, bypassing approval (including AI self-authorization) | **Always off**, not grantable, not registered as tools |
| **T1 explicit grant** | Collectors, high-risk execution, cross-node migration, tool-area artifacts, relay, LAN start/stop | **Off by default**, granted per item, revocable, scopeable, fully audited |
| **T2 default on** | Read-only environment metadata, planning, memory retrieval, topology view, read-only tools, log/audit reads, in-pool model selection, room appearance | No grant needed |

- Grants come only from you; AI cannot grant itself anything. Revocation is always unconditional.
- Collectors are double-gated: the user switch **and** the `t1.collector` grant must both be on.
- Reserved capabilities without an execution point are not shown on the grant surface.

## LAN and social

- **LAN**: master/satellite, friend chat and file transfer, invite-based chat rooms, public board; automatic peer discovery, topology sync, shortest-path relay, with relay opt-in by each owner.
- **Multiple devices under one UID**: friend requests, chat-room invites/reconnects, message delivery, read watermarks and AI self-chat all key on **device UUID**.
- **Chat-room AI**: bring your own AI speaker into a room; auto-replies for the same AI queue serially, in-flight replies are cancelled when the switch is turned off or the room is left, with round limits and failure diagnostics.

## Quick start

### Using the build

1. Download the latest Windows x64 archive (`LunarEclipse-0.55.0.zip`) from [Releases](https://github.com/Canaan-2023/lunareclipse/releases).
2. Unzip anywhere and run `LunarEclipse.exe`. On first launch it creates `data/abyssac_data/` (memories, graph, room assets) and `data/userdata/` (config, sessions, logs) beside the app.
3. **Configure a model**: Settings → Frontend AI / Backend AI, fill `baseURL` / `apiKey` / `model`, then "Test connection".
4. **Read and accept the permission notice**: Settings → Permissions. Any T1 grant requires accepting the terms first.
5. **Try Autonomous mode (optional)**: input mode menu → Autonomous, or Settings → Autonomous Room → Enter; flip the top switch to start. For environmental sensing, turn on the collector switch and grant `t1.collector`.
6. **Reset local state**: exit the app and delete `data/`.
7. **Migrate**: copy the whole app directory.

The build bundles the LunarEclipse portrait and two room backgrounds (`背景1` / `背景2`). **Live2D models and Cubism Core are not bundled**; drop your model into `data/abyssac_data/room/live2d/` and switch "Appearance source" to Live2D.

> The exe is unsigned, so Windows SmartScreen may warn on first launch. Choose "More info → Run anyway".

### Run from source

Requirements: **Windows 10/11 x64**, Node.js 22.13+ (24 recommended), npm. The repository root is the app root:

```bash
npm ci
npm run dev
```

Common scripts:

```bash
npm run typecheck  # node + web + test
npm run test:unit  # unit tests (excluding e2e)
npm run lint       # ESLint
npm run build      # build to out/ (electron-vite)
```

Verification baseline: **333 test files passed (1 skipped) · 3525 tests passed (1 skipped)**; typecheck (3 projects) clean, ESLint 0 errors / 0 warnings.

## Contributing

- **Bugs / feature requests**: open an [Issue](https://github.com/Canaan-2023/lunareclipse/issues/new/choose) with version, OS, steps and logs; read [SUPPORT.md](./SUPPORT.md) first.
- **Security issues**: do not open a public issue; report privately per [SECURITY.md](./SECURITY.md).
- **Code**: read [CONTRIBUTING.md](./CONTRIBUTING.md) and follow [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## License

Released under **AGPL-3.0-or-later**; see [`LICENSE`](./LICENSE). Third-party components, Live2D terms and art notes are in [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md) and [`licenses/`](./licenses/).