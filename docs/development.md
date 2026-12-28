# 开发、验证与发布

[English README](../README.md) · [中文主页](../README.zh-CN.md) · [贡献指南](../CONTRIBUTING.md) · [使用参考](reference.md) · [配置](configuration.md) · [更新记录](changelog.md)

## 从源码安装

先核对[兼容性](../README.zh-CN.md#兼容性)。仓库不提交 `dist/`，不能把 `github:` 地址当作已构建的插件安装。以下为 POSIX shell 示例，按需替换 `web`：

```sh
git clone https://github.com/AlaIchhe/dsh-antigravity-acp.git
cd dsh-antigravity-acp
npm ci
npm run build
dsh plugin --profile web add "file:$PWD"
```

按安装提示重载 DSH，然后[连接账号并开始对话](../README.zh-CN.md#快速开始)。客户端使用宿主提供的 React，`dsh-provider-ui` 随客户端一起打包，用户无需额外安装。

## 项目结构

| 入口 / 目录 | 职责 |
|---|---|
| [`src/index.ts`](../src/index.ts) | 纯装配根（Composition Root）：Cordis 注入、事件接线与卸载闭环 |
| [`src/settings.ts`](../src/settings.ts) | 唯一配置 Schema（`Config`）与 `liveHostConfig` |
| [`src/core/`](../src/core/) | 底层通用原语：统一错误码（`errors.ts`）、运行时类型守卫（`guards.ts`）、取消原语（`abort.ts`） |
| [`src/shared/`](../src/shared/) | Host + Client 共享契约（零 Node 依赖）：单一声明式 Typert RPC、事件流与结构化 i18n 消息契约（`rpc-contract.ts`）、模型分组与家族折叠（`model-groups.ts`、`model-families.ts`）、纯守卫与重试/单飞（`guards.ts`、`retry.ts`） |
| [`src/storage/`](../src/storage/) | 统一原子文件写入原语（`atomic-fs.ts`）与目录互斥锁（`dir-lock.ts`） |
| [`src/accounts/`](../src/accounts/) | 账号目录隔离（`isolation.ts`）、`agy >= 1.5.28` 登录与登录态探测（`agy-auth-driver.ts`）、事务化 RT 导入与解析（`auth-tx.ts`、`rt-parser.ts`）和账号状态管理（`manager.ts`、`store.ts`） |
| [`src/protocol/`](../src/protocol/) | ACP v1 stdio JSON-RPC 链路（`agent-link.ts`）、缓冲流（`agent-stream.ts`）与扩展类型（`acp-types.ts`，对齐 `@agentclientprotocol/sdk@1.4.0`） |
| [`src/bridge/`](../src/bridge/) | 私有 loopback 多作用域并发 MCP 桥（`mcp-bridge.ts`、`mcp-scope.ts`、`mcp-types.ts`）及纯工具 Schema/RE2 清理与动态路由规划（`tool-schema.ts`、`re2-sanitizer.ts`、`tool-router-plan.ts`、`tool-args.ts`） |
| [`src/session/`](../src/session/) | 核心领域：`adapter`（单回合、工具续轮与热更新交接编排）、`session-lifecycle`、`session-coordinator`、`session-reuse`、`session-store`、`turn-registry`、`turn-runner`、`upstream-errors`、`catalog-store`、`model-router`、`usage-accounting`、`transcript`、`prompt-blocks`、`permission`、`media-path-guard`、`reload-handoff`、`replay-access`、`request-account` |
| [`src/runtime/`](../src/runtime/) | `acp-runtime`（方案 A 共享进程与事务化冷启）、`custom-agent`、`isolated-cli-settings`、`binary`、`process-env`、`proxy`、`cli-runner`、`account-refusal`、`agy-usage`、`agy-conversations`、`agy-cli`（汇总出口）、`agy-cli-install`、`agy-paths`、`integrity`、`redact` |
| [`src/remote/`](../src/remote/) | `remote:antigravity` 宿主 Typert 服务与 `watchEvents` 事件流广播 |
| [`src/client/`](../src/client/) | TypeScript + JSX Web Client（`dsh-provider-ui@2.0.0` 随客户端打包，React 与宿主共享；`hooks.ts` 实时订阅、`i18n.ts` 双语词典与 `settings/*` 分页，`scripts/build-client.mjs` 经 rolldown 打包至 `dist/client.js`） |

## 常规贡献者构建与离线验证

普通开发与提交 PR **不需要安装本地 `agy` 二进制，也不依赖任何外部反编译目录**。在已执行 `npm ci` 的仓库根目录（Linux / macOS / Windows 均支持）运行：

```sh
npm run lint                # Biome 静态检查（src/、scripts/）
npm run typecheck           # Host + Web 类型检查
npm run build               # tsc -p tsconfig.build.json + Web Client 打包
npm run check               # 类型检查及构建
```

团队分支的功能探针随上游整合临时执行，不随包保留。用整合工具在旧上游基线、团队版本、原厂新版与合并结果上分别验证。没有实际请求结果时，不把离线检查视为账号或模型可用。

## 发布

- 本仓库通过 [`.github/workflows/publish.yml`](../.github/workflows/publish.yml) 自动发布到 npm（附带 SLSA `--provenance` 溯源证明）并同步创建 GitHub Release：推送匹配 `package.json` 版本号的 `v*` 标签（例如 `v2.5.2` 或预发布 `v2.6.0-rc.1`）后，CI 会自动校验标签版本、运行 `npm run check`、按版本号选择 `latest` 或对应 dist-tag 发布 npm，并通过 [`scripts/extract-release-notes.mjs`](../scripts/extract-release-notes.mjs) 从 `docs/changelog.md` 提取对应版本段落创建 GitHub Release。
- **不要在本地手动执行 `npm publish`**，否则会与 CI 触发的发布产生 `E409` 竞态冲突，且发出的包缺少 provenance 证明。`package.json` 已通过 `prepublishOnly` 护栏默认拦截非 CI 环境的 `npm publish`（仅在应急时可显式传 `ALLOW_LOCAL_PUBLISH=1` 覆盖）。
- 标准发版流程：更新 `package.json`、`package-lock.json`、`docs/changelog.md` 与 `CHANGELOG.md` → 本地 `npm run check` 通过 → 提交并打 annotated tag `v<version>` → `git push origin main v<version>` → 等待 `Publish package` workflow 自动完成 npm 发布与 GitHub Release 创建。
