# 代码生成文档目录

本目录文件全部由 `app/scripts/generate-runtime-docs.mjs` 自动生成，**请勿手工编辑**：

- [工具目录](./工具目录.md) — 静态内置工具元数据、分类/风险等级统计与完整表
- [入口图](./入口图.md) — HTTP、WebSocket、IPC 入口扫描与架构拓扑
- [状态机](./状态机.md) — Run 7 态迁移表、终态、Mermaid 图与 RunKind Guardian 默认映射

更新方式：在 `app/` 执行 `npm run docs:generate`；
防漂移测试：`test/generated-docs-sync.test.ts` 每次跑全量 vitest 校验内容与代码真源逐字一致。
