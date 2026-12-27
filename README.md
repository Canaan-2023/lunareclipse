<div align="center">

<img src="./assets/brand/lunar-eclipse-mark.png" width="92" alt="月蚀" />

# 月蚀 · LunarEclipse

**v0.55.8 · AGPL-3.0-or-later · Windows x64**

[下载](https://github.com/Canaan-2023/lunareclipse/releases) · [问题反馈](https://github.com/Canaan-2023/lunareclipse/issues)

</div>

## 月蚀是什么

月蚀是一个运行在 Windows 上的桌面 AI 助手。你在这个窗口里和 AI 对话，AI 可以直接在你的电脑上动手：读写文件、运行命令、写代码并跑起来看结果、上网查资料、按步骤编排并执行一项任务、把聊过的内容记下来以后再用，还能和局域网里其它装了月蚀的电脑通信。

它不依赖任何云端账号。对话、记忆、配置、日志都保存在程序旁边的 `data/` 目录里；模型由你自己填，任何一个 OpenAI 兼容的接口都可以。

## 它能做什么

**对话**
和 AI 聊天，它回答时会流式输出，支持 Markdown。长对话可以随时回看，旧会话不会被截断丢失。

**操作电脑**
AI 可以读写你指定的文件、搜索文件内容、运行命令、启动程序、操作剪贴板、生成图片、视频、语音。这些能力在聊天区的「工具配置」里由你决定开哪些；执行命令、删除文件这类有风险的操作默认关闭，打开后每次仍会经过权限检查并留下记录。

**代码工坊**
一个内置的编辑器：左边写代码，右边直接运行看输出，也可以预览文本、图片、PDF 和整个文件目录。

**联网**
AI 可以搜索网页、读取网页内容，也可以在它内置的浏览器里打开页面、截图。

**记忆**
聊天原文会逐字保存，随时可以检索。重要内容会被整理成长期记忆，下次对话时自动带进来。还有一个后台流程负责判断哪些内容值得记、记到哪，以及每天自动写日记。你可以分别开关「记忆注入」「记忆工作流」「日记工作流」。

**多个 AI**
每个 AI 有自己的名字、人设、记忆和房间。你可以创建新的 AI，会话可以在不同 AI 之间转移。

**自主模式**
给 AI 一个目标，它会自己拆解任务、一步步执行，过程显示在房间里可见。你可以随时叫停。

**工作流**
在画布上把多个步骤（调用模型、运行工具、加载技能、条件判断、人工确认）连成一张流程图，保存成模板反复使用，也可以导出成文件分享给别人。

**团队协作**
一个 AI 可以派出多个子 AI 并行处理子任务，再把结果汇总回来。

**局域网**
同一局域网里装了月蚀的电脑可以互相发现、加好友、聊天、传文件，也可以建聊天室（你的 AI 可以一起进来发言）或使用公示板。每台电脑用一个设备 ID 区分，可以复制或随机生成。

**定时任务**
让 AI 在指定时间或按固定间隔执行任务。

**扩展**
支持插件、技能（Skill）、MCP 服务器；还可以接入飞书，在外部通过消息和 AI 对话。

**形象**
AI 有像素风的立绘和房间，可以换背景、拖动位置，支持 Live2D（模型需要你自己提供）。

## 安装

1. 到 [Releases](https://github.com/Canaan-2023/lunareclipse/releases) 下载 `LunarEclipse-<版本>.zip`，解压到任意目录。
2. 双击 `LunarEclipse.exe`。程序没有代码签名，Windows 第一次可能弹出提示，点「更多信息 → 仍要运行」。
3. 创建本地账号并登录。
4. 打开设置 → 前端 AI，填模型的 `baseURL`、`apiKey`、`model`，点「测试连接」。后端 AI（用于记忆整理）可以跟随前端，也可以单独配。
5. 回到对话，开始使用。

要求 Windows 10/11 64 位。整个目录可以随意搬动，卸载就是删掉目录。

## 数据放在哪

所有数据都在程序目录下的 `data/` 里：

- `data/userdata/config.json`：全部设置，包括模型接口和密钥。
- `data/userdata/`：会话、日志。
- `data/abyssac_data/`：记忆、工作流、技能、插件、房间素材等。

备份或迁移就是复制整个目录；想从零开始就删掉 `data/`。

## 从源码运行

需要 Node.js 22.13 以上（或 24）和 npm。

```bash
npm ci
npm run dev
```

常用命令：`npm run build`（构建）、`npm run test:unit`（单元测试）、`npm run typecheck`（类型检查）、`npm run lint`（代码检查）。

代码结构：`electron/` 主进程，`src/` 界面，`shared/` 前后端共用，`test/` 测试。

## 参与与许可

- 反馈问题：[Issues](https://github.com/Canaan-2023/lunareclipse/issues/new/choose)，请附版本号、操作步骤和日志。
- 安全问题请私下报告，见 [SECURITY.md](./SECURITY.md)。
- 贡献代码：[CONTRIBUTING.md](./CONTRIBUTING.md)。
- 许可证：[AGPL-3.0-or-later](./LICENSE)。第三方组件与素材的许可说明见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
