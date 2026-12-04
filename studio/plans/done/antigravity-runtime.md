# Antigravity（反重力）会话接入

> 状态：做完（2026-12-02）。用户已确认：渠道显示名 `Antigravity`、默认权限 `询问审批`、首版暂不做只读主控。本机已安装 `agy.exe` v1.5.22 并完成离线探针、Host/Protocol/UI 接入及自动化验证。

2026-12-04 用户决定开放所有本机模型作为主控。Antigravity 的只读主控接入见[机器人主控方案](../bot-topic-leads.md)。以下保留首版的接入记录。

## 为什么选 `agy acp`

Antigravity 提供三种外部调用形态，对比如下：

| 形态 | 协议 | 评估 |
| --- | --- | --- |
| **`agy acp`（推荐）** | ACP v1（JSON-RPC 2.0 over stdio） | 官方为外部编辑器/宿主提供的长会话协议；原生支持流式文本与思考、工具 diff、权限审批、提问、图片、取消、恢复会话和 HTTP MCP；与 Studio 现有的 DSH ACP 通道高度一致。 |
| `agy -p --output-format stream-json` | 单次 CLI NDJSON | 面向脚本/CI，一次执行后退出，缺少交互式权限审批和运行中插话，不适合工作台长会话。 |
| `google-antigravity` Python SDK | Python 进程内绑定 | 需额外维护 Python 环境与桥接进程，而 Host 是 Node.js/TypeScript，维护成本高于直接拉起 `agy acp`。 |

结论：以独立运行时 `antigravity` 接入，直接通过子进程运行 `agy acp`。

## 接入设计

### 1. 安装发现与登录
- **定位 `agy`**：新增 `runtime/antigravity/launch.ts`，优先从 `PATH` 查找 `agy`（Windows 兼容 `.exe`/`.cmd` 包装器，避免 shell 注入），找不到时把 profile 标为 `unavailable` 并在「设置 → 模型 → Antigravity」给出安装与登录提示。
- **不管登录、不改用户配置**：复用本机 Antigravity App / `agy` 已经通过系统凭据管理器保存的登录态（或用户环境里的 `GEMINI_API_KEY` / Google Cloud ADC）。Studio 不提供 Antigravity 登录框，也不修改 `~/.gemini/antigravity-cli/settings.json`。
- **认证失败提示**：收到 ACP `Authentication required`（`-32000`）时，在会话里给出明确提示：「先在终端运行 `agy` 或 `agy acp --login` 完成登录」。

### 2. 复用的 ACP 传输层
- 目前 [acp.ts](../packages/host/src/runtime/dsh/acp.ts) 已经实现了标准 stdio JSON-RPC 2.0 帧收发、请求回调、超时与日志落盘，但错误提示写死了 DSH。
- 做法：把它抽成公共 `packages/host/src/runtime/acp/connection.ts`（传入显示名称，如 `"DSH"` / `"Antigravity"`），DSH 与 Antigravity 共用，避免维护两套传输代码。

### 3. 会话进程、恢复与日志
- **每会话独立进程**：启动 `agy acp --process-per-session`（官方文档明确：客户端注入 HTTP MCP server 时需要 `--process-per-session`），工作目录设为 `Session.cwd`。
- **日志与状态**：stderr 与 `--log-file` 写入 `<数据目录>/antigravity/logs/<sessionId>.log`；进程空闲超时（沿用 DSH 的 20 分钟策略）自动回收，不常驻占内存。
- **冷恢复**：记录 ACP 返回的 `sessionId` 到 `Session.runtimeRef`。进程回收或 Host 重启后，下一条消息自动拉起新进程并调用 ACP `session/resume`（若不支持则回退 `session/load`），对话历史继续以 Studio 数据库为准。

### 4. 型号、思考强度与可用范围
- **动态拉取**：握手后读取 ACP 暴露的型号列表和思考强度选项（`Low` / `Medium` / `High` / `Extra` / `Max`），缓存到 Host `kv`（如 `antigravity:choices`），供新建任务页、会话切换器和「设置 → 模型 → 型号顺序与默认」使用。
- **手动刷新**：设置页提供「重新读取型号」按钮（冷启动一次离线探针，不消耗真实对话额度）。
- **第三方模型说明**：根据 Antigravity 官方 ACP 文档，Gemini 系列模型对所有 ACP 客户端开放；第三方模型（如 Claude）仅开放给白名单 IDE（Zed / JetBrains / Android Studio / Xcode）。因此 Studio 里预期只展示账号下可用的 Gemini 型号，在设置页简要说明即可。

### 5. 权限模式与主控边界
Antigravity ACP 支持细粒度审批回调、`--sandbox` 和 `--dangerously-skip-permissions`，计划映射为三档：

| Studio 权限 | `agy acp` 启动参数与行为 |
| --- | --- |
| **询问审批（默认）** | 不加跳过参数；通过 `session/request_permission` 在 Studio 弹批准卡片（允许 / 拒绝），同时尊重用户自己的 `~/.gemini/antigravity-cli/settings.json` 规则。 |
| **沙箱限制** | 追加 `--sandbox`，启用 Antigravity 终端沙箱，仍保留高危操作审批。 |
| **完全访问** | 追加 `--dangerously-skip-permissions`，自动放行全部工具调用。 |

- **只读与主控边界**：在实测确认 ACP 权限回调能严格拦截所有文件写和命令执行之前，首版**不伪装只读模式**，参考 Pi 的做法（[sessions/service.ts](../packages/host/src/features/sessions/service.ts#L863-L869)）：拒绝将其作为只读主控启动，也拒绝由只读/更窄权限的会话委派创建 Antigravity 子会话。若探针证实可严格只读，再在二期放开只读模式与主控。

### 6. MCP 注入与身份卡
- 复用 [mcp-launch.ts](../packages/host/src/runtime/mcp-launch.ts) 的 `acpServer()`，在 `session/new` / `session/resume` 时传入：
  1. **AMO MCP**（HTTP，每会话独立 bearer token + `MCP_SESSION_HEADER`，通过 MCP instructions 注入角色卡）；
  2. **「设置 → MCP」开启的额外 MCP**（stdio 解析绝对路径，HTTP 带上鉴权 header）。
- 凭据和 token 只通过子进程环境或按会话的临时配置传递，不写入项目目录或用户全局配置。
- `PROMPTED_WRITE_TOOLS`（需要人批准的画布写入工具）先按 DSH 策略处理，实测确认 `agy acp` 是否会针对 MCP 工具弹出审批后再决定是否放开。

### 7. 事件映射与交互体验
- **对话流**：将 ACP `session/update` 映射为 Studio `SessionItem`：
  - 文本块 / 思考块增量流式输出；
  - 工具调用与文件 diff 折叠条目；
  - 提问卡片（ACP elicitation → Studio `question` 条目，若首版格式与协议不完全一致可先降级为普通对话文本）；
  - 图片附件（经 ACP image content block 传入）；
  - 取消回合（`session/cancel`，超时兜底终止子进程，沿用 `STOP_GRACE_MS`）。
- **运行中发消息**：文档写明 `agy acp` 支持运行中插话（steering），但实际行为需探针确认；若原生支持插话则接 `steerable() => true`，否则沿用 Host 排队 +「立即发送」取消当前轮再发送的通用机制（与 DSH 一致），在派发前重核冻结输入与归属校验。
- **斜杠命令与技能**：ACP 提供 `/` 命令的名称和描述。Studio 另外读取实际工作目录所在仓库的 `.agents/skills` 和用户的公共、Gemini 技能目录，为首条消息和会话提供 `$` 补全与 `SKILL.md` 链接。发送已知的 `$技能` 引用时，ACP 提示附上相应的技能文件路径。

## 首版能力边界

| 能力 | 首版支持 | 说明 |
| --- | --- | --- |
| 基础对话、流式思考、工具与 diff | 是 | 核心闭环 |
| 动态型号列表与思考强度切换 | 是 | 沿用现有「型号顺序与默认」设置 |
| 审批卡片 / 沙箱 / 完全访问 | 是 | 默认「询问审批」 |
| 图片附件、中断、重发、冷恢复 | 是 | 会话历史由 Studio 持久化 |
| AMO MCP 与用户配置 MCP | 是 | 依赖 `--process-per-session` |
| 只读主控 / 只读子会话 | 否（二期评估） | 需先验证权限拦截是否无绕过 |
| 第三方自定义渠道（`ChannelKind`） | 否 | 反重力不是通用兼容协议，仅做内置渠道 |
| 终端接管（handoff / reclaim） | 否 | 会话头上隐藏入口 |
| 会话分支（fork） | 否 | 后续视 ACP 支持情况再看 |
| Goal 自动续跑 | 否（二期评估） | 待确认 `/goal` 是否通过 ACP 暴露状态 |
| 订阅额度栏显示 | 否（二期评估） | 待确认 `agy` 是否有无交互的额度查询接口 |

## 预计改动范围

| 模块 | 文件 / 位置 | 改动内容 |
| --- | --- | --- |
| **Protocol** | `packages/protocol/src/entities.ts` | `SessionRuntime` 增加 `"antigravity"`，`RUNTIME_LABELS` 增加 `"Antigravity"` |
| **Host · 公共 ACP** | `packages/host/src/runtime/acp/connection.ts`、`runtime/dsh/acp.ts`、`runtime/mcp-launch.ts` | 抽出通用 `AcpConnection`，去掉错误文案里的 DSH 硬编码 |
| **Host · Runtime** | `packages/host/src/runtime/antigravity/`（`launch.ts`、`antigravity-runtime.ts`、`transcript.ts`） | 进程启动、ACP 协议适配、事件转条目、MCP 注入、冷恢复、探针 |
| **Host · 装配与权限** | `runtime/profiles.ts`、`host-process.ts`、`bin.ts`、`features/sessions/service.ts`、`features/remote/grants.ts` | 注册内置 profile `antigravity`、接入 `RuntimeRouter`、测试环境变量 `AMO_STUDIO_TEST_AGY_AGENT`、权限与子会话边界 |
| **UI · 设置与展示** | `packages/ui/src/settings/ModelsPage.tsx`、`ChannelsSection.tsx`、`lib/TaskModels.tsx` | 设置 → 模型中的 Antigravity 说明与「重新读取型号」、卡片角标字母、隐藏不支持的按钮 |
| **测试与导航** | `packages/testkit`（复用 `fake-acp-agent`）、单测、隔离 Electron e2e、`docs/nav/studio.json` | Mock ACP 覆盖主流程与异常恢复；补充 `runtime.antigravity` 导航主题 |

## 实测探针结果（2026-12-02，本机 `agy.exe` v1.5.22）

已通过 `C:\Users\li182\AppData\Local\agy\bin\agy.exe acp --process-per-session` 实测确认：

1. **Windows 进程启动**：`windowsHide: true` 无 TTY 管道下稳定握手，`stdout` 纯净无杂音。
2. **静默登录**：直接复用本机 Windows Credential Manager 的 Google AI Pro 登录态，无需重复登录。
3. **选项结构**：`session/new` 同时返回 `models.availableModels`（带后缀如 `gemini-4-neon-high`）与 `configOptions`（`id: "model"`、`id: "thought_level"`、`id: "mode"`），支持按每个型号精确匹配各自支持的思考强度档位；`session/set_config_option` 与 `session/close` 均正常响应。
4. **HTTP MCP 互通**：连上本地 HTTP MCP 并正常携带 `Authorization` 与自定义 header，完成 `initialize`、`notifications/initialized`、`tools/list`；AMO MCP `amo_whoami` 集成测试通过。
5. **通知与窗口**：握手后推送 `available_commands_update`（含 `/compact`、`/plan` 等）与 `usage_update`（`size: 1048576`）。

## 验证策略

- **单元测试**：`launch.ts` 路径定位、权限映射、ACP 更新 → `SessionItem` 转换、缺失登录/进程异常退出处理。
- **集成测试**：扩展 `testkit/fake-acp-agent`，在不消耗真实额度的前提下测完整 Host 闭环（首轮、流式思考、审批允许/拒绝、中断、重发、冷恢复、MCP 注入、权限拦截）。
- **离线实机探针**：本机 `agy acp` 仅测 `initialize` 与选项读取，不触发模型推理。
- **UI 隔离 e2e**：使用 `AMO_STUDIO_TEST_AGY_AGENT` 启动隔离 Electron，验证设置页、模型选择、审批卡片、隐藏不支持入口，并截图检查深浅主题。

## 待确认项

1. **渠道显示名**：界面里叫「Antigravity」还是「反重力」（或「Antigravity · Gemini」）？
2. **默认权限**：首版默认用「询问审批」（更安全，配合 Studio 审批卡片），还是像 DSH 一样偏向低打扰的「沙箱限制」？
3. **是否需要只读主控**：如果主控任务也想选 Antigravity，我们在探针阶段就重点验证只读拦截；如果主要拿它做执行会话，首版按 Pi 的边界先落地会更快。
4. **本机 CLI 安装**：是否由你先装好 `agy` 并完成一次 `agy` 登录，随后我直接跑探针核对真实协议？
