# AMO Studio

由人主导、agent 也能参与的项目推进工作台。看板管任务，画布看全局，每个任务下面是若干个和模型的会话（Codex、Claude、DeepSeek、Pi），你在工作台里对话、审阅、批注，需要时一键交给原版终端。

- 愿景与架构：[../docs/next-gen-vision-architecture-2026-10.md](../docs/next-gen-vision-architecture-2026-10.md)；实际实现：[design/architecture.md](design/architecture.md)
- 已确认的交互：[design/interaction-notes.md](design/interaction-notes.md)
- [责任链与本人验收](docs/机器人模块改动说明.md#从原入口跟进责任链)可从最初交办的聊天或任务跟进分工、处理审批和追加要求。
- Unity 验收：[个人与团队操作手册](docs/unity-acceptance.md) · [优化路线图与耗时基线](plans/unity-acceptance-roadmap.md)

## 工具版本、更新与分发

从 [GitHub Releases](https://github.com/mrLeelin/AgentMonitorOverlay/releases) 下载目标工具名下以 `-standalone-win.zip` 结尾的独立包，解压后启动该工具的 exe。保留这个入口，后续版本安装到本机独立目录。新版不修改旧安装或旧登录文件，也不需要团队账号。历史 0.9.47 测试版使用旧包格式，不能直接转成独立安装。

- 在 Studio 的「设置 → 环境与维护 → 工具检查」选择稳定版或测试版。发现新版本后可从右下角通知进入。下载显示实际字节和百分比，解压后显示校验文件数。重启由人确认，有会话运行时不能切换版本。可在同一页切回上一个保留版本。
- 点窗口的 × 可隐藏到托盘。右键托盘选择「退出 Studio（会话继续）」会关掉 Studio 的窗口和托盘，后台继续工作。再次启动即可查看回复、处理审批。没有活动会话、值守或其他后台工作时，连续空闲 5 分钟后后台也会退出。选择「停止后台并退出」并确认会中断运行中的工作。
- 托盘「重启 Studio」在使用默认数据目录的源码版调用根目录的 `restart-amo.bat`，其他版本重开桌面。退出桌面后也可双击脚本重新构建并打开工作台。兼容的业务模块、工作台 Host 和界面可以在会话运行时更新。第一次从旧版启用需等空闲后重启。
- 执行服务变更时，新版先在数据库副本上验证。已托管的 Codex 会话可以跨版本交接，其他模型或不兼容的版本会等工作结束。等待时在脚本窗口按 Ctrl+C 可取消。构建或预检失败保留原版。已升级的数据库不会自动降级。详见[常驻执行服务与工作台重启](plans/done/resident-runtime.md)。
- 单独安装的 Reviewer 和便签提供各自的版本更新。Studio 自带的便签和 Reviewer 由 Studio 一起更新。
- Studio 独立版首次启动优先沿用旧数据目录，以后从 `%APPDATA%\AMO\studio.json` 读取选择。猩球和模型渠道的授权照旧。便签待办保存在本机，可在便签设置按需导入旧缓存。旧远程会话保留本地历史，不再与旧服务通信。
- 只有源码版提供「版本发布」。在同一页核对仓库、分支和版本，再确认对外说明。GitHub 测试版对公众可见，下载免登录。发布只打包已经推送的提交，fork 只用自己的 origin。验收后沿用同一批附件转正式版。
- 日志存放在数据目录的 `logs/releases/`。失败会自动展开并定位首条错误，支持查看失败用例、进程异常、复制全文和回看历史。对外分享前注意本机路径和项目内容。
- 本地 ZIP 可从当前工作区生成便携包，包含未提交的代码。它只写本地目录，便携版更新可另行安装独立版。

完整发布和验收流程见 [发布说明](plans/release.md)。另一台 Studio 或 Android 可从「设置 → 工具与自动化 → 设备连接」配对。在桌面窗口左上角切换电脑，或从「跨设备待处理」进入对应会话。详见 [内网连接和 Android 构建](android-direct/README.md)。

## 安装与首次启动（Portable）

发布时有三个下载，都是解压即用，不需要安装（开发者用 `npm run package:portable` 生成在 `studio/release/`，`npm run smoke:portable` 把三个都解压跑一遍）：

| 下载 | 内容 |
|---|---|
| `AMO-Studio-<版本>-portable.zip` | 整个工具：Studio，带 AMO 便签和 Git Review / 查看器 |
| `AMO-Reviewer-<版本>-portable.zip` | 独立的 AMO Reviewer：`"AMO Reviewer.exe" <文件夹> [--mode file --file 路径 --line 行号]`，不带模型，其他工具和模型都能用 |
| `AMO-Notes-<版本>-portable.zip` | 独立的 AMO 便签：托盘程序，全局快捷键 |

Studio 包不带 Claude Code（它是 Anthropic 的程序，也占了一半体积）：Claude 订阅、智谱 GLM 和「Claude 方案」的第三方渠道用你本机装的 Claude Code（`irm https://claude.ai/install.ps1 | iex` 或 `npm i -g @anthropic-ai/claude-code`）。Studio 依次找 `AMO_STUDIO_CLAUDE`、SDK 附带的那份（只有源码运行才有）、PATH 上的 `claude`、`~\.localin\claude.exe`、npm 全局安装的那份；都没有时这些渠道在 设置 → 模型 里标「不可用」，渠道页写着怎么安装，装好后点「重新检测」，不用重启。

每个 zip 里都有 `使用说明.txt`。便签的设置和页面在 `%APPDATA%\AMO Notes`，Studio 带的和独立版共用一份；独立 Reviewer 的批注记录在 `%APPDATA%\AMO Reviewer`。

Pi 使用本机安装的 `pi`（`npm i -g @earendil-works/pi-coding-agent`，已验证 1.4.0）。在 Pi 中登录或配置模型后，Studio 的「Pi」入口会读取这些型号；设置 → 模型 → Pi 可重新读取型号。会话保存在 Studio 数据目录，Pi 的个人配置不变。Pi 暂只支持完全访问，不能用作只读主控；暂不支持终端接管和分支。

Studio 的首次启动：

1. 拿到 `AMO-Studio-<版本>-portable.zip`。
2. 解压到一个可写的文件夹，双击 `AMO Studio.exe`。不需要安装，也不写注册表。
3. 第一次打开会出现**首次设置**：
   - **数据目录**：默认是 exe 旁边的 `data` 文件夹（整个文件夹拷走，数据就带走了）；也可以选别处。选择记在 exe 旁边的 `amo-studio.json`。
   - **环境检查**：本机的 `codex`（`npm i -g @openai/codex`）和 Claude Code，以及 Windows 凭据管理器里 DeepSeek / GLM 的凭据（只检查有没有，不显示密钥）。缺的不影响打开，对应的模型暂时不能用。
4. 点"开始使用"，Studio 会重启一次，之后直接进入工作台。

开发时在 `studio` 下 `npm start`（数据在 `studio/.data`）；`npm run host:stop` 停止后台的 Host。

换一台机器用开发版：装好 Node（24 LTS）和 Git，`git clone`（`master`）后双击 `studio/start-studio.cmd`。它会在依赖缺失或 `package-lock.json` 变了时 `npm ci`，再构建并打开 Studio；`start-studio.cmd -Install` 强制重装依赖，`start-studio.cmd -Stop` 停掉 Host。Codex 模型还要 `npm i -g @openai/codex`；Claude 订阅默认用本机 Claude Code 的登录（先在终端运行 `claude` 登录一次）；各通道的 Key 在 设置 → 模型 里填。

## 随 Studio 一起的两个小程序

- **AMO 便签**（`packages/notes`）：独立进程，托盘图标，全局快捷键（默认 Ctrl+Shift+F12）。Studio 启动时会把它带起来（Portable 里是 `AMO Studio.exe --amo-app=notes`）；单独启动 `npm run notes`。设置在它自己的托盘菜单里。
- **AMO Reviewer**（`packages/reviewer`）：Git Review 和查看器，不需要 Studio，任何工具或模型都能用：`amo-review <文件夹> --reviewer [--mode file --file 路径 --line 行号]`，或 `npm run reviewer -- <文件夹>`。批注用「复制注释 / 复制并关闭」，贴到需要的地方。

## 日常怎么用

| 想做的事 | 在哪里 |
|---|---|
| 登记一个工程 | 左栏"+ 登记工作区" |
| 大型 Git 项目只取本次需要的文件 | 设置 → 工作树管理 → 工作树设置，选中具体项目，在「检出范围」选择「按需检出」。点「编辑规则」可设置文件组、必带文件、受保护目录和整树上限。新设置只影响之后新建的树。 |
| 在已有的按需工作树里找文件 | 设置 → 工作树管理 → 工作树列表，点「按需检出」。可按路径或正文搜索当前提交，选择文件或文件组，点「预览范围」核对数量和大小，再点「追加检出」。共享树的所有成员都会看到新增文件。 |
| 开始一件事 | 顶栏"+ 新任务"：一句话、选工作区（或"跨工作区"）、选模型。第一句话里打 `/`，选「提示词模板…」可以粘一条存好的提示词 |
| 和模型对话 | 任务页中间；生成中可以继续发（Codex 插进当前回合，Claude 在下一次工具调用后或本轮结束后读到） |
| 批准命令 / 文件修改 | 对话里的审批卡片；Focus 悬浮窗也能直接批准 |
| 审阅长回复 | 回复按 markdown 渲染，右上角上下跳转；选中文字右键"批注"，攒够后"发回会话" |
| 换个模型再试 / 另开思路 | "分支"（fork），或左栏"+ 新会话"选别的模型 |
| 用原版 CLI | 对话顶部"在终端打开"：Codex 用 `codex --remote` 共享同一个会话；Claude 交给终端期间工作台只读，关掉终端自动收回 |
| 看全局 | 顶栏"画布"：分组（可绑定工作区，显示空闲/忙碌）、依赖箭头、便签；侧栏有专题记忆、沟通、文档、书签和 agent 视角 |
| 接着上次的决定做 | 画布 → 专题记忆，默认每 5 分钟在本机提取。到「设置 → 模型与会话 → 专题记忆」选择整理间隔、渠道和型号，也可以在画布单独设置当前专题。输入「记住：……」可直接记录。 |
| 现在有什么要我处理 | 顶栏"需要你"，或桌面角落的 Focus 悬浮窗（顶栏"Focus 开/关"） |
| agent 之间交接 | 任务页右栏：进度和交接摘要、留言（由你决定是否转进对话）、待决策 |
| 常用的提示词 | 输入框里打 `/`，在「AMO 扩展功能」里打开「提示词模板…」，搜索或预览后按回车粘进输入框。模板可以全局用或只在某个项目里出现，也可以让 AI 帮你存（「把下面这段存成提示词模板」） |

**左栏排序**：项目和专题的条目可以拖到目标行上方或下方；选中一行后也可用 `Alt + ↑/↓` 调整。置顶项仍在前面，置顶组和普通组分别排序。拖动「项目」「专题」的标题还可以交换两个模块的上下位置。顺序保存在本机，刷新或重新打开同一 Studio 实例后沿用，改名后位置不变。

**团队工单的交付设置**

进入「设置 → 插件管理 → 团队工单 → 交付设置」。开启「随工单附上 HTML 报告」后，送审时会上传一份可以离线打开的报告，核对附件内容后再提交文字摘要。已有的送审和验收条件保持不变。报告与代码分享默认关闭。

「报告包含代码差异」会让所有能下载工单附件的人看到本次推送的代码。只在允许分享源码时开启。未推送、未确认归属的本地编辑不会附上。关闭报告时也会关闭代码分享。

**从浏览器打开交付报告中的代码改动**

在下载的 HTML 报告中点「在 AMO 中查看」，允许浏览器打开应用。Review 只显示报告中的代码快照。报告移出下载目录后，可按提示选择原文件。浏览器显示「未检测到 AMO」也可能是链接尚未关联或浏览器没有允许打开应用。

Windows 源码版默认不注册 `amo-review://`。在团队工单的交付设置中打开「允许浏览器唤起 AMO」，关联只对当前 Windows 用户生效。移动源码目录前可关闭此开关。已有其他程序或源码目录接管时会保留原关联。开发时也可在 `studio/` 完成 `npm run build` 后运行 `npm run report-links` 查询，用 `npm run report-links -- enable` 启用或 `npm run report-links -- disable` 撤销。

链接优先交给正在运行的 Studio。当前源码版 Studio 未启动时会启动它，旧版 Studio 正在运行且无法接收报告时则使用独立 Reviewer。用 AMO 查看器直接打开 HTML 文件也能查看差异，无需注册浏览器链接。

**从其他工具打开 Review**：AMO Studio 开着时，别的 harness 或脚本可以让它打开某个文件夹的 Git Review（文件夹还不是项目时自动登记）。

```
studio\amo-review.cmd G:\PROJECT\game                          未提交的改动
studio\amo-review.cmd G:\PROJECT\game --base main              工作区对比 main（含未提交的改动，可以写批注）
studio\amo-review.cmd G:\PROJECT\game --commit HEAD~1          某个提交（只读）
studio\amo-review.cmd G:\PROJECT\game --range main...agent     agent 分支离开 main 以来的改动（只读；A..B 是 B 对比 A）
studio\amo-review.cmd G:\PROJECT\game --mode file --file src\Drop.cs --line 24 --end-line 36
                                                            当前文件全文，定位第 24–36 行（不要求 Git 或文件有改动）
   可选：--file 路径（先选中这个文件，提交和范围也支持）、--session 会话id（「发给会话」默认发到这里；id 在会话栏点 # 复制）、--json
```

退出码 0 请求已接收、1 被拒绝（会说原因）、2 Studio 没在运行。也可以直接调 Host：`POST <host.json 的 url>/api/review/open`，头 `Authorization: Bearer <数据目录里 host-token 的内容>`。正文用 `path`（项目目录）或 `workspaceId` 选项目，其他字段见下表。开发版的数据目录是 `studio/.data`，Portable 版用 `--data` 指给它。

| 字段 | 含义 |
|---|---|
| `mode` | `changes`（默认）看 Git 改动；`file` 看当前文件全文 |
| `file` | 项目内的绝对路径或相对路径；全文模式必填，改动模式省略时看整个项目 |
| `line`, `endLine` | 全文模式的起止行（从 1 开始），结束行不能早于起始行 |
| `base` | 工作区对比这个 ref；也可与 `commit` 一起比较两个提交 |
| `commit` | 指定提交的改动，只读 |
| `range` | `A..B` 或 `A...B`，只读；不能与 `base` / `commit` 混用 |
| `sessionId` | 批注的默认接收会话 |

全文模式不带 `base` / `commit` / `range`。指定文件在比较范围内没有改动时返回 404，查看当前内容可改用全文模式。文件删除后的差异仍能在改动模式查看。重复打开会重新读取已保存的内容；成功响应表示已向窗口发送打开请求，不代表人已审阅。

**在 AMO 对话中让模型打开**：受管会话自带 MCP 工具 `review_open`。例如“打开 src/Drop.cs 的 reviewer，定位到 24–36 行”对应 `{ "mode": "file", "file": "src/Drop.cs", "line": 24, "endLine": 36 }`；“改完后让我看这个文件的差异”对应 `{ "file": "src/Drop.cs" }`。默认使用发起会话的项目，批注默认发回该会话；跨项目可传 `workspaceId`，无需模型提供会话 id 或读取 Host token。随项目保存的 skill 在 [skills/amo-review/SKILL.md](skills/amo-review/SKILL.md)，供后续接入 skill 加载器或外部 harness 使用。

**agent 能做什么（AMO MCP）**：受管的会话自动带上 AMO MCP。读：看板、任务、会话树、工程、画布、提示词模板。写：只能写自己任务的进度、交接、清单，给别的会话留言，向你提问；画布写入每次都要你批准；调度会话只能提案。agent 不能移动看板列，也不能自己开会话。

**回答 agent 的问题**：Claude、GPT/Codex、DSH 通过 AMO `decision_request` 提问时，共用对话上的问题弹窗，可以收起或关闭，之后从上方的待决策提示重新打开；选项和未提交的文字会保留。来源标记为「跨工具请求 · AMO MCP」，并标「非阻断 · 留言返回」：当前回合可以继续做其他事，答案作为留言返回。Claude/Codex 的原生同步提问标「阻断式 · 等待回答」；Codex 原生异步提问标「非阻断 · 下一条消息返回」。MCP 表单标来源为跨工具请求，但其本身仍是阻断式，两者分别标识。DSH 当前接入的 ACP 没有原生问答通道，需要提问时使用 AMO MCP；Focus 保留选项快捷回答和「在工作台回答」。

## 常见问题

- **数据在哪里？** Portable 版在首次设置选的目录（默认 exe 旁边的 `data/`）；里面有数据库、日志、Studio 自己的 Claude/Codex 配置。Studio 不改你的 `~/.codex/config.toml` 和 `~/.claude`。
- **换电脑**：把整个 `AMO Studio` 文件夹拷过去即可；新机器上要有 codex 和对应的凭据。
- **Host 是什么？** 后台常驻的服务，管会话和数据；关掉窗口它还在，会话不会断。开发时用 `npm run host:stop` 停掉。
- **密钥放哪？** Windows 凭据管理器。Studio 只读取，并且只传给模型进程，不写日志、不出现在命令行；agent 运行的命令读不到这些密钥。
- **GPT 订阅** 用你本机 Codex 的登录和默认模型，不用另外设置。**Claude 订阅** 默认用你本机 Claude Code 的登录：在终端运行 `claude` 登录一次即可，Studio 的 Claude 会话和终端共用账号与额度。也可以在 设置 → 模型 改用长期令牌（`claude setup-token` 生成，粘贴后存进凭据管理器，是 Studio 唯一会写入那里的一项，可以随时删除）。
- **型号、思考强度、权限**：新建任务或会话时选；会话里点输入框左下角的「型号 · 强度 · 权限」随时切换（Claude 立即生效，Codex 下一轮生效）。常用组合在 设置 → 常用预设 里保存，之后一键切换。
- **命令权限**：Codex 会话里，agent 要运行的命令（除了少数已知安全的只读命令）都会先弹批准卡片；命令不在 Windows 沙箱里运行（你的 Codex 配置用的 unelevated 沙箱会让命令全部失败）。

## 开发者文件导航

| 文件 | 用途 |
|---|---|
| [../AGENTS.md](../AGENTS.md) | 项目说明：有哪些工具和包、架构约束、怎么干活 |
| [HANDOFF.md](HANDOFF.md) | 当前状态和还开着的事，新会话先读（改动看 git log 和各包 CHANGELOG） |
| [plans/](plans/) | 各个主题的方案（开头写状态，正文只留决定和原因）；做完的在 [plans/done/](plans/done/) |
| [docs/nav/](docs/nav/) | 导航索引：`node scripts/nav.mjs --query 关键词` 查功能在哪、要改哪几处 |
| [design/](design/) | 早期架构文档（2026-10-13，部分已过时，文件开头有标注） |
| [docs/history/](docs/history/) | 11-06 之前 HANDOFF「最近的改动」的原文（10-13 到 11-06） |
| [docs/archive/](docs/archive/) | /loop 自动迭代时期的 STATUS、NEEDS_YOU、ROADMAP、LOOP_RULES、LOOP_LOG（停在 10-23） |
| [spikes/RESULTS.md](spikes/RESULTS.md) | 预研结论（协议行为、打包等） |
| [budget.json](budget.json) | 真实模型调用预算与已用量 |

常用命令：`npm run verify`（类型检查、单测、构建）、`npm run e2e`（端到端，测试窗口在屏幕外、不抢焦点）、`npm run package:portable`、`npm run smoke:portable`。
