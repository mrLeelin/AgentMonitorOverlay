# Host 结构重排（2026-11-04 起）

> 状态为进行中。2026-12-24 已完成内核独立类型检查、功能服务与目录循环清理、模块声明、按需加载、Host 分包、权限收窄和第三模块验证。8b 请求体类型化和 8d 大文件拆分仍是独立议题。

`plans/done/cleanup-2026-11.md` 的第 8 步。11-03 的审查结论：Host 都能跑，但最近两周一个接一个叠功能（远程会话、远程 Reviewer、中转进会话、值守、问题页、多账号），留下的是「下一个功能会更难加、更容易漏」的问题。每一块单独开 worktree 做，合并前用户点头；第 3 步（消息投递统一，`plans/done/message-delivery.md`）先合，它把 runtime 的公共部分提到了 `RuntimeBase`。

## 当前整理范围（2026-12-23）

用户定的方向是先整理现有模块，逐步解耦。保留 npm 工作区、静态注册、程序启动方式和存储格式。已编译的内置模块按需加载。内置模块不加载外部目录代码。外部插件通过单独的公共接口和隔离进程接入。

| 边界 | 入口与职责 | 怎么核对 |
|---|---|---|
| 工单与任务 | `host/src/store/work-order.ts` 负责审批版本、成员、目录、换任、删除和巡视需要的查询。派工与成员登记共用事务。工单换任在主控任期事务内更新归属。平台适配和原单读写留在团队任务和猩球模块。 | 普通任务、原目录工单、旧工单、新共享树和隔离验收分别验证。等待异步操作后重读审批与目录。待接单、主控和巡视对归档的要求不同，不能共用一个“活跃”标记。 |
| 工程与验证 | `features/verification` 负责排队、取消、回执和过期。`resource-caller.ts` 结合任务权限与工单目录判断资格，避免共享存储反向加载工单逻辑。工程识别在 `features/unityproject`，Editor 占用和回收保护在 `features/checkout`，构建目标、验收和诊断在 `features/unity`。`modules/unity.ts` 负责登记队列，`host-modules.ts` 接入交付规则，`service.ts` 只按已登记的提供方查回执。工程与工单的操作说明各自在 `guidance` 下。 | 按任务范围处理混合仓库。保留候选、延后验证和终验的顺序，旧回执不可跨版本复用，主控和只读助手不接收执行说明。 |
| 模型与权限 | 协议层 `runtime-capabilities.ts` 声明六个本机运行时支持的能力。`host/src/runtime/permissions.ts` 分别解释主控、同级协作和受管派工权限。技能来源由 `runtime/skill-catalog.ts` 统一。 | 静态能力还要与实际渠道、型号和可调用的方法取交集。子会话不能越过调用方权限。远程副本、原生交接和具体协议仍由各自适配器处理。 |
| 程序启动 | Studio 仍由 `host-process.ts` 装配。独立 Reviewer 从 `@amo-studio/host/reviewer` 启动本地服务，复用文件、Git、批注和查看包。独立包从该入口追踪静态依赖。 | 独立版不启动模型、MCP、账号、工单和后台轮询。旧数据库中的任务与会话不对外提供。关闭前等待请求完成，启动失败释放句柄，Studio 内嵌版保留会话回传。 |
| 工作台与原单 | `shell/views.ts` 判定页面可用性。`settings/catalog.ts` 负责设置分组、搜索和固定入口。协议层 `team-board.ts` 保存猩球看板路径、帮助地址和原单格式。任务页共享一次原单查询，工作台与 Focus 共用工单提醒，聊天审批独立。 | 关闭功能后核对历史与返回。连接变更时旧入口立即失效，未确认解绑前保留同一任务已打开的原单。验证两组输入、窗口重开、列表复用与连接竞态。 |
| 数据与发行 | `store/kv-keys.ts` 汇合 `work-order-keys.ts` 和 `verification-keys.ts` 的声明。保留既有表名、键名、清理范围。共享样例放在 `testkit`，不由正式协议入口导出。 | 逐键核对归档清理。独立和便携目录都用 `scripts/check-package.mjs` 排除误入包的测试文件和缺失依赖。 |

### 静态装配边界（2026-12-23）

![AMO Studio 系统总览](../docs/host-overview.svg)

[打开 Host 内部依赖图](../docs/host-dependencies.html) · [功能全景](../docs/host-dependencies.html#dag) · [全部直接依赖](../docs/host-dependencies.html#matrix-view) · [宿主回调与跨层引用](../docs/host-dependencies.html#boundaries)

图中数据是 2026-12-24 的源码快照。48 个功能目录中，42 个登记 HTTP 或 MCP 入口，另外六个提供内部能力。按 `feature-deps.test.ts` 的口径共有 104 条直接依赖、零循环。功能图不含宿主注入的回调、普通辅助文件和 API 入口。例如，`sessions` 依赖 `tasks`，而任务发送首条消息通过宿主交给会话。需要核对文件引用时，切换到「源码导入」。

在 `studio/` 运行 `npm run diagram:host` 复核图中内嵌的依赖数据。运行 `npm run diagram:host -- --write` 可刷新数据。脚本和单测共用功能图与跨层引用分析，入口从构建后的实际清单读取。图的位置、模块说明与回调示例需要人工核对，新增目录也要安排全景图位置。

### 功能目录和按需加载

2026-12-24 核对了 450 份 Host 生产源文件。48 个功能目录之间有 49 条静态导入关系，零循环。这里包括路由、MCP 和辅助文件，排除整条 `import type`、`export type` 和动态加载。编译配置保留 `import { type A }` 和 `export { type A }` 的模块加载。把只涉及类型的 3 对目录也算上，目录间共有 52 条引用，其中 11 条与服务图的 104 条依赖同向重合。`combinedGraph()` 将服务声明与目录导入、类型、转发、字面量动态导入合并，按有向目录对去重后共 145 条（104 + 52 − 11），零循环。它能拦住机器人通过服务使用会话、会话又从机器人目录导入辅助文件的混合循环。宿主注入的回调和进程间通信另列。

过去 `bots`、`config`、`sessions`、`taskfiles`、`taskplans`、`unity`、`worktrees` 七个目录通过建树、回收和工程识别相互引用。现在 `features/worktrees` 负责工作树服务与路由。`features/checkout` 负责建树、引用检查、快照和占用，`checkoutFree()` 统一核对可删除状态和编辑器占用。`features/repository` 负责 Git 仓库操作和会话基准，`features/unityproject` 提供共用的工程识别与布局判断。`features/botdata` 只处理资料、文件、经验、技能和任务摘要，不调会话服务。`taskfiles/actions.ts` 把文件操作提供给原有任务和会话入口，保留 HTTP 路径、参数和权限。工单和 Unity 共同使用的输入校验和交付契约归 `features/verification`。`order-contract.ts` 显式声明 14 项操作，两个可选模块没有互相导入类型或实现。历史交付的 PlayMode 范围规则归 `features/orchestration`。

程序包只声明布尔值。入口路径和所属功能目录由 协议层 `studio-modules.ts` 固定。加载器通过 Node 的 `createRequire` 同步加载选中的 ESM 入口，保留直接构造 `HostService` 的用法。入口及其依赖不能包含顶层 await。Vitest 通过测试专用映射读取同一套 TypeScript 实现，实际按需加载另在全新 Node 进程和 Electron 程序包中验证。

| Studio 打包参数 | 可用的 Host 入口 | 默认登记数量 |
|---|---|---|
| `--host-modules=none` | 只保留常驻功能 | 39 |
| `--host-modules=unity` | 常驻功能和 Unity 验收 | 40 |
| `--host-modules=teamPlatform` | 常驻功能、团队工单和猩球 | 41 |
| 不传或 `--host-modules=unity,teamPlatform` | 完整装配 | 42 |

在 `studio/` 里先运行 `npm run build`。例如用 `node scripts/package-portable.mjs test-results/studio-local --only studio --host-modules=none` 构建不含两个可选 Host 实现的程序目录。选择空闲输出路径，打包会替换该输出路径下的同名程序目录。用 `node scripts/verify-host-modules.mjs "test-results/studio-local/AMO Studio"` 检查这个程序包，不传路径则检查源码版构建。检查器核对目录和清单并追踪冷启动加载。把同一布局的四种程序目录分别放在 `full`、`none`、`unity`、`teamPlatform` 下，可用 `node scripts/verify-host-reattachment.mjs <父目录>` 核对跨包重开临时数据库。用 `node e2e/verify-host-diagram.mjs` 复核离线图的四种装配预览。

裁剪针对 Host 的模块入口和所属功能目录。界面、协议、数据库迁移、历史回执校验、混合仓库识别和工作树保护仍然共用。关闭启动项不会从完整包删除文件。本进程中已加载的代码也不会随另一个 Host 实例关闭而卸载。

### 内核如何接入业务

`packages/host/tsconfig.kernel.json` 单独编译检查 `core/`、`runtime/`、`guidance/`、`store/` 及其使用的 MCP、终端契约。它由 `npm run typecheck` 调用。内核不导入 `features/` 的类型或实现，也不能通过其他文件间接加载功能代码。内核和工作台仍一起发布，存储仍按原顺序迁移全部表。

| 使用方 | 可调用的接口 | 绑定位置 |
|---|---|---|
| 角色规则 | `RoleStampHost.routingGroupSignature` | `service.ts` 接入派工配置。 |
| 六个运行时和会话路由 | `RuntimePolicy` 与执行者核验 | `host-runtimes.ts` 接入机器人权限、工作树保护、交接与 Git 基线，`host-router.ts` 接入执行者检查。 |
| 功能服务 | `HostCore` 与显式选择的 `FeatureServices` | 业务服务名由 `service.ts` 声明。共享契约不暴露验收实例、队列登记和工作流启停。 |
| 编辑器队列 | `QueueHost` | `verification/resource-queue.ts` 将交付查询和收件箱操作包装成函数。编辑器队列可以读写存储，无须持有会话或编排服务。 |
| 团队工单 | `OrderVerification` | `unity/task-review.ts` 的 `forOrders()` 按 `verification/order-contract.ts` 返回候选、运行、证据和媒体操作。只能连接一次工单回调，接口不提供队列启停和回收。 |

从 `store/lead-turn.ts` 和工作树登记处都能调用 `core/worktree-path.ts` 的同一路径归一化规则。运行时读取 MCP 指引和工具结果类型时，只需 `mcp/instructions.ts` 与 `mcp/tool-contract.ts`，不加载整份功能清单。

`startHost` 和 `HostService` 在打开模块前核对发行清单和启动选项。标准版沿用完整装配，精简包默认启用随包提供的模块。启动方可进一步关闭可用模块。显式请求已裁掉的模块会报错，`startHost` 在建立数据目录和锁之前拒绝。选择不会写入用户设置，也不会随工作台开关变化。

- `teamPlatform: false` 不构造猩球与团队任务服务，不启动轮询、群消息、工单恢复或专用重连。HTTP 初次装配、业务代码热更新和 MCP 都遵守这一选择。未接入平台的普通任务仍可建卡、开会话、派同卡助手和查询工作流。
- 已批准的任务范围用 `workOrder` 读取。旧执行卡、人工接单聊天、隔离验收卡与归档归属在 `store/work-order-identity.ts` 单独识别。它们即使没有现行审批，也不能按普通任务自动执行或清理。验收树的保护记录独立于运行队列加载。
- `unity: false` 不创建 Editor 队列、共享验收服务和对应工具，不对外提供运行、录制或证据路由。已批准的共享验收工单等待完整装配再继续。仍保留文件标记识别、占用保护和交付过滤。没有团队平台时可单独启用 Unity，普通任务只复用已登记的共享树。缺树时报告原因，不自动创建工作树。
- `features/unity/task-review.ts` 持有本机候选和共享队列，平台仅接入工单的版本与通知回调。历史运行记录和 `team_unity_verification`、`unity_editor_slot` 工具名称保持不变。共享 Git 目录与引用检查移到 `features/repository/review-repository.ts`。

### 插件化设计的边界（2026-12-24）

![AMO 内置模块的接入方式与外部插件设想](../docs/host-modules.svg)

**内置模块可以单独打包和加载。** 协议层 `studioCatalog` 定义默认开关、显示名、功能目录、顺序、附加工具和可选数据版本。模块入口按标识推导。`module-ports.ts` 授予两个历史集成需要的操作。新模块默认只收到空的授权对象及自己的 `ModuleContext`。各模块在同一进程内运行，适用于可信内置代码。

以编辑器排队为例，`UnityEditorSlots` 继承 `ResourceQueue`，后者实现 `core/resource-endpoint.ts` 定义的 `ResourceEndpoint`。Unity 工厂在 `register()` 中调用 `host.registerQueue(editor)`，由授权适配器转交 `HostService.registerResourceQueue`。Host 检查队列标识是否冲突，登记队列及其退出动作。任务服务通过 `holdsTask()` 查询任务是否仍有有效的排队请求。有请求仍在等待，就暂缓自动转入待审。已取得资源的请求不计入这项检查。任务服务无需知道具体引擎名称。

假设以后要加 **Godot 验收队列**，当前需要以下工作。图中的虚线只说明设想。

| 要接入的部分 | 可复用的实现 | 仍需开发者完成 |
|---|---|---|
| 编辑器队列 | `ResourceEndpoint`、排队、唤醒、等待状态与回执检查 | 实现 Godot 工程识别、运行、证据和队列策略，使用独立标识和存储键。原有 Unity 验收不能直接代用。 |
| 作为独立可选模块启动 | `installModules()` 和 `ModuleHooks` | 在协议层 `studioCatalog` 增加声明。模块入口扩展 `Builtins` 并实现工厂和功能，按需提供界面与升级步骤。 |
| 向用户或 Agent 暴露能力 | `FEATURES`、`requires`、现有角色与权限检查 | 按需登记工具、路由，在工作台登记可见入口，标注存储归属。重新构建并验证模块启用和缺席两种情况。 |

2026-12-24 用户决定先做内部插件，不做商店。发行时仍可按 Unity 和团队平台裁剪 Host 适配器及对应的插件代码。运行时，[内部插件 SDK v1](done/internal-plugins.md) 独立管理数据统计、机器人自动化、智能记忆、远程控制、桌面助手、Unity 验收、猩球办公连接器、团队工单和猩球机器人聊天。内部插件随工作台提供，可启停，不支持单独安装或卸载。宿主按授权提供字段，管理队列、凭据、操作回执和持久化。每个启用的插件按需启动独立进程，常驻服务负责回收。随后开放了[外部插件 SDK v1](done/external-plugins.md)。本地插件通过独立进程中的 Wasm 解释器运行，不能拿到内置模块的宿主接口。

### 内置模块的接入方式（2026-12-24）

从 `studio/` 运行 `npm run verify:modules` 一次检查构建、冷启动、第三模块接入和依赖图。程序包内 `modules/` 只放登记过的模块入口，私有辅助文件放到各自的功能目录。

1. 在 `packages/protocol/src/studio-modules.ts` 的 `studioCatalog` 登记标识、`enabled` 和所属功能目录。可用 `after` 约束顺序，前序模块可以缺席。设置返回值保留声明顺序。启动时再与发行范围取交集。只有旧版原本就有的功能才标 `legacy`。新版界面收到缺字段的旧 Host 响应时，不会把新入口误当成已安装。
2. 在 `packages/host/src/modules/<标识>.ts` 扩展 `Builtins`，导出 `create` 和 `features`。在 `features/<功能名>/` 放实现。工厂同步构造对象，副作用放在已登记清理的生命周期阶段。使用 `ModuleLifecycle.start` 和 `onStop`，名称按模块隔开。模块不持有整个生命周期对象。后台服务的注册、队列恢复前后动作仍按原顺序执行。
3. 路由使用协议层 `HostRoutes` 和 `route`。可扩展常驻功能的工具由 `toolsFor` 和 `extraTools` 配对。HTTP 首次启动和业务换版都投影授权，拒绝同一方法的重复匹配模式。MCP 沿用功能、身份和角色筛选，拒绝同一调用者可见的重名工具。授权表按用途分开。工单与聊天得到各自的服务和单次推理接口，聊天凭据只允许看板与机器人两项。Unity 得到队列服务及两个登记操作。两个已有集成仍使用 Store，接口收窄不能隔离恶意代码。
4. 有界面时，在 `packages/ui/src/modules/` 声明视图和设置，汇入该目录的 `index.ts`。扩展 `ModuleViews` 可增加页面参数类型。入口所有者由 `moduleUi` 自动补上。工作台在设置返回前隐藏集成入口，之后同时检查 Host 装配和个人开关。团队看板可关闭，聊天审批仍可用。界面与 Host 分开构建，精简包仍带界面资源。
5. 需要独立设置时声明正整数 `dataVersion`，并导出等长 `upgrades` 数组。首个函数从空字符串初始化，之后每步同步返回一个新字符串。Host 为每个模块保存一个 `module.state:<标识>` 文档。工厂、HTTP 和 MCP 的第二个参数是同一实例的 `ModuleContext`，通过 `state.read()` 和 `state.write(value)` 读写。不要存凭据。所有选中模块在创建工厂前共用一次升级事务，升级失败整体回滚，数据损坏或版本过高时拒绝覆盖。工厂启动后的外部副作用不属于该事务。停用和裁剪不读写该模块文档，重启再启用时续用。旧工单、验收和共享回执继续使用原有表、键和清理规则。

在 `studio/` 执行 `npm run build` 后运行 `node e2e/verify-module-extension.mjs`。检查器只在本次测试进程中叠加第三个计数模块、接口和界面声明。它检查 Host 和 UI 的生产源码类型，经过原加载器、HTTP、工具列表、界面登记和 SQLite 重开路径。隔离样例见 `e2e/fixtures/module-extension/`。新增普通模块无需改内核。新增特权操作需要在宿主明确授权，涉及特定业务的回调、导航和历史数据保护仍需单独设计。

### 业务换版与独立打包（2026-12-24）

- 启动选项决定本次运行有哪些服务。源码版兼容更新只替换随应用编译的业务文件。可换版的九个无状态服务在 `restart-signature.ts` 的 `businessServices` 中列明。项目、审查、提示模板、便签、专题文档、斜杠命令和统计继承 `Feature`，附件和查看包继承 `WorkspaceFeature`。二者不可互换。服务新增自有字段、变更基类、改动路由的权限或上传规则时需要完整交接。
- `http/business.ts` 在确定安装目录和模块清单后准备候选对象，核对换版前后的摘要。常驻进程在候选监听成功后才确认换版。失败时恢复旧服务与路由，重新绑定原端口。会话、运行时、数据库与后台任务不放进可替换对象。
- Studio 的团队平台和 Unity 由 `scripts/host-module-files.mjs` 按发行清单过滤，完整分发包仍包含相应实现。独立 Reviewer 则通过 `scripts/reviewer-host-files.mjs` 从本地入口递归确定 Host 文件，限制可共享的功能目录。项目只共用登记路由，Git 审查只共用本地操作和预览。新增共享功能时需检查实际传递依赖，并用独立包验证文件和模型依赖。

### 运行时和渠道

协议层用 `runtime-capabilities.ts` 声明本机运行时、历史标记、执行清单入口和只读讨论能力，保留远程历史记录的显示。第三方端点单独登记在 `channels.ts`，模型页与添加弹窗的显示顺序各自保留。内置反重力使用本机 Antigravity，第三方反重力方案通过 Claude Code 调用 Anthropic 兼容接口。Host 的运行时装配、可用性和权限策略对本机运行时做完整性检查。模型的可用档位、实际授权和可调用方法仍由对应适配器核对。

`host-runtime-catalog.ts` 按运行时配对可用性探测和构造方法。五个受管适配器在各自创建后立即登记清理，后续工厂抛错也能释放。Codex 保留外部服务与中继的所有权约定。用 `@amo-studio/host` 对外导出的运行时或使用宿主装配类，内部抽象类要求实现调用策略。

### 后台工作与关闭

`core/lifecycle.ts` 记录 Host 拥有的清理操作。启动前登记，失败和正常关闭走同一入口。订阅 Host 事件用 `observe`，仅移除本实例安装的监听。停止时按登记的逆序通知所有模块，等待已接手的异步工作结束后才关库。一个模块清理失败仍继续其他清理。

HTTP 空闲退出通过 `ModuleHooks.keepsHostAlive` 查询已启用的模块。工作流结果详情只在两个模块同时就绪时通过 `verifiedChecks` 获取匹配的验收记录。同一 Host 的关停请求共用一个结果，包括模块停止回调再次请求关停的情况。DSH 和 Claude 的统计补录在会话间等待结束时检查关停状态，避免再读下一条记录。会话初始 Git 基准由运行时异步采集，解除运行时订阅时等已启动的读取完成。Git 探测沿用原来的超时，慢仓库可能让关停多等一段时间。

启动未完成时，先断开本次建立的中继连接，解除等待上线的任务。外部注入的模型服务保留给原有调用方。正常交接沿用 `keepServers`。工作树删除、恢复和资源队列通知由 `PendingWork` 记录未完成的操作，退出后不再接收新工作。

### 工作台入口

Host 在设置快照和变更事件中返回只读的 `StudioSettings.modules`。旧 Host 缺少该字段时按完整装配处理。等待设置时不访问平台。组装信息只描述服务是否存在，仍要分别核对团队任务和机器人开关。

界面在 `shell/entries.ts` 统一计算入口可用性。工作台页面和设置目录引用 `enabledBy`，历史导航、固定入口、搜索、跨页跳转和机器人接单面板遵守同一组条件。关闭团队看板时，聊天审批和平台配置仍能使用。没有团队平台时隐藏平台设置和接单配置，机器人仍能收普通消息。只显示对应服务的回收设置，已经登记的工作树和保护记录继续展示。

### 存储与清理

`store/migrations.ts` 按全局版本号引用 `team-schema.ts`、`bot-schema.ts` 和 `topic-memory-schema.ts`。每种启动组合都使用同一序列，避免同一数据目录在不同工具之间切换时发生版本分歧。已发行迁移的 SQL、顺序和外键处理原样保留，新增迁移只在末尾追加。工单、编辑器和通用回执的键继续按原名、原范围处理。

`store/team-data.ts` 负责历史来源和指派的识别，工单删除仍在任务删除事务内。缺少平台时，同一检查覆盖预览、单项、批量与过期清理。历史链接可以留在库中，不推断这些本地任务都受工单管理。

`core/retention-schedule.ts` 串行调用已装配的清理方法，证据每小时一次，工单执行树每分钟一次。两者都缺席时不启用计时器。单装 Unity 时只处理任务、会话、项目和本地记录一致的证据。未接入的排队工单继续等待，运行中的 Editor 仍阻止清理。共享归档工作树只由完整装配处理。

### 后续拆分条件

1. 新增能力时先核对功能依赖图。合作双方共用的读写规则由对应领域持有，少量反向通知由 Host 装配。涉及旧表或原单来源时，保留原协议和历史读取能力。
2. 用已经具备独立入口的 Reviewer 作对照。若要裁剪 Studio 的其他模块，必须能证明关掉模块后不会创建依赖实例、注册相关路由或启动后台任务，还要覆盖中途启动失败和关停。现有工作台开关只控制指定的功能行为。
3. 有第二个真实接入需要替换同一实现时，再按双方实际需求定义接口。外部插件通过受控能力接入，不能注册宿主资源队列或使用内置模块的工厂授权。

扫描口径和隔离验证见 [工作台与独立工具验证](../e2e/host-structure-verification.md)。

## 以后加 feature、路由要守的规则（8a–8c 定下的）

- **控制跨层依赖**。`src/host-dependencies.test.ts` 检查内核直接引用与传递加载，并按文件核对团队平台、Unity 和工单存储的跨层引用。团队平台内部引用和工单存储单独处理。两个可选模块不能互相导入实现或类型。已有引用按文件列在 `existing`，移除时同步删掉对应项。测试还检查存储和平台模块以外直接写在字符串中的常见工单 SQL。宿主回调、跨片段拼接查询和动态路径还需单独核对。
- **路由**：`route("GET /api/xxx", handle, options?)`（`http/route.ts`），键必须是 protocol `HostRoutes` 里有的；`ctx.params` 按路径里的 `:名字` 有类型；handler 的返回值必须是声明的 `res`（声明为 `Blob` 的返回 `FileReply`），或者 `JsonReply`（自带状态码的回答）。**请求体是 `unknown`**：它来自外面，handler 用 `obj` / `str` 自己检查，类型上不假装它已经是 `req`。`untypedRoute(method, path, …)` 只给需要一条 `HostRoutes` 里没有的路由的测试用。
- **路由声明放在主题自己的 protocol 文件里**：有自己 protocol 文件的主题导出 `XxxRoutes`（`RemoteRoutes`、`DutyRoutes`、`McpRoutes`、`CanvasRoutes`……），`HostRoutes` `extends` 它们，`api.ts` 只留公共的（state、health、项目、设置、任务、会话等）。新功能在自己的 protocol 文件里加 `XxxRoutes` 并加进 `extends`，**不要再在 `api.ts` 末尾追加 `interface HostRoutes {…}`**。
- **旧远程副本只读**。保留 `RouteOptions.remoteCopy` 和 MCP 工具的访问限制。历史会话由 `service.ts` 把 `remote` 登记到 `runtime/archived.ts` 的 `ArchivedRuntime`，不连接旧服务，也不能转给本机模型执行。
- **会话路由**。测试给 `HostService` 单个运行时时，用宿主绑定的 `RuntimeRouter.around(store, runtime)` 包装。按会话判断历史副本时使用 `core/shared.ts` 的 `isRemoteCopy`。
- **平台接入**。团队看板、聊天和工单由 `teamPlatform` 模块装配。其他独立服务沿用各自授权，不依赖统一团队账号。
- **声明功能依赖**。例如 `DutyFeature extends Feature<"sessions" | "tasks">`，`this.f` 只能访问声明的两项服务。其余公共能力见 `HostCore`。业务辅助文件按需接收 `FeatureHost<D>`，禁止直接拿整个 `HostService`。HTTP 与 MCP 入口负责适配请求，允许接触宿主。新增功能需在 `service.ts` 上显式声明字段并登记到 `RegisteredFeatures`，类型检查保证服务和目录声明一致。
  - Host 依次创建实例，构造期间只保存依赖。首条消息投递与回报失败转留言通过必填函数传入，在调用时读取当前服务。
- **依赖图由单测守着**。`src/features/feature-deps.test.ts` 核对 `Feature` 和 `FeatureHost` 声明以及解析后会触达功能服务的相对值导入，覆盖转发、仅有副作用的导入和字面量动态导入。普通工具、纯类型导入、测试和 `routes.ts`、`mcp.ts` 入口单独处理。用 TypeScript 解析本地类型的来源，记录跨文件别名授予的功能。拒绝通过工具上下文取得整个 Host。每条依赖都要与 `GRAPH` 相符，形成任何跨功能循环都失败并列出涉及的文件。此图描述功能模块的静态依赖，Host 回调及运行时消息往返另用集成测试验证。
- **共用规则**。`sessionMoving` 和 `isRemoteCopy` 在 `core/shared.ts`，角色判断在 `core/role.ts`。需要配置或机器人等业务数据时，由宿主传入明确的操作。

## 8a 远程副本与团队连接的早期拆分（历史记录）

下文保留当时的实现依据。当前远程副本按上方只读规则处理。

为什么先做：远程这条线改得最频繁，每加一个会话路由都要记得改白名单，最容易漏。审查时 `features/remote` 之外有约 40 处 `.remote` / `runtime === "remote"` 判断，拦截分四层（HTTP 层的路由字符串白名单 `COPY_ROUTES`、包在 Router 外的 `RemoteAwareRuntime`、MCP 工具外面一层、各 feature 自己写 if）；团队账号登录放在 `RemoteFeature` 里，teamrelay 和 issues 借 `this.f.remote.teamLogin()`，只有开了远程 teamRelay 才启动。

做成的样子见上面的规则（`TeamLink`、`RemoteRuntime`、`remoteCopy`、`isRemoteCopy`）。和原方案不同的地方：原方案想让 HTTP 层按元数据转发，核对后发现 HTTP 层本来只是放行，所以元数据只决定放不放行；`"deny"` 没做成一个值，没写就是拒绝（原来白名单外的也都拒，这次的收获是声明挪到路由旁边，不会漏改另一个文件）。按任务的 `task.remote` 是字段，还要读 `.remote.name`，没改成函数。

## 8b 路由有类型（做完，留一项）

为什么：原来 `route(method, path, handle)` 没有类型，请求体靠 `obj(body)` 手动解析，protocol 的 `HostRoutes` 都有声明但编译器不拦漂移；`api.ts` 一直在末尾追加；`codex-runtime.ts` 的 `as never` 是生成的 Codex 协议类型旧了（0.161.0 对本机 0.166.0）。

做成的样子见上面的规则。另外：

- Codex 协议类型用 `npm run gen:codex` 从本机装的 Codex 重新生成。生成的只是类型，Studio 照旧跑用户自己装的 Codex，版本旧的也一样。挡路的是 Host 自己的辅助函数类型写得宽：线程的 `config` 是 `CodexConfig`（`runtime/profiles.ts`，即 `ThreadStartParams["config"]`），turn 的输入是 `codex.v2.UserInput[]`，沙箱策略是 `codex.v2.SandboxPolicy`，`reviewTarget` 是 `codex.v2.ReviewTarget`。`rpc-client.ts` 的 `ResponseMap` 只列 Host 用的方法，几处响应用 `as unknown as` 取 Host 读的那几个字段，测试里的 `as never` 没动。
- 类型检查只说明「结构上兼容」：Host 多返回的字段 TypeScript 不拦（只有对象字面量才拦）。
- 问题页（issues）没有 Host 路由（只有 MCP 工具，HTTP 在中转服务上），所以没有 `IssuesRoutes`。
- 没做原方案的「新旧写法并存、一次一个 feature」：改写法只是把前两个参数合成一个键，一次改完，类型检查就是逐条核对。

**待单独处理**。部分路由仍将 `unknown` 请求体断言为 `never` 后交由对应服务校验。请求体类型化要同时核对 `RouteRequest<K>` 和各服务的实际校验范围。

## 8c feature 之间的依赖（已拆除已知循环）

为什么：每个 feature 通过 `this.f` 拿到整个 HostService，谁都能调谁；tasks ↔ sessions、sessions ↔ collab 互相调；`sessionMoving` 写在 `tasks/service.ts` 却被 duty 和 http 引用；`guide/role` 被好几个 feature 引用。做法是先只做声明和检查（单测列出依赖图、禁止新增环），再逐步把公共判断挪到 `core/`，不追求一次拆干净。

做成的样子见上面的规则。核对时发现跨 feature 的路不止 `this.f`：远程的部件（grants、copies、views、uploads、requests、create、usage、comments）通过 context 拿整个 HostService，`guide/role.ts` 的函数收 HostService，`SessionInbox` 通过 `this.f.sessions` 调回它所在的 feature，`this.f` 上还用了 Host 自己的方法。这些都一起收了（远程 context 是 `FeatureHost<RemoteUses>`，`SessionInbox` 构造时直接拿 `SessionsFeature`），否则声明了也漏。

2026-11-28，专题挂载由机器人任命处理，任务服务已没有到专题服务的调用。Plane 带队调用同一个任命入口建立专属根。

拆掉的：relays、sessions、taskplans 不再依赖 guide（角色判断挪进 `core/role.ts`）；config ⇄ claudeaccounts（账号变化时发 `settings.updated` 挪到 `ConfigFeature.watchClaudeAccounts()`，HostService 构造时调，仍在 microtask 里，时机不变）。issues 对 duty 只有 `import type`，接值守靠 `service.ts` 里的 `duty.registerCheck(issues.dutyCheck())`。当前的依赖图以 `feature-deps.test.ts` 的 `GRAPH` 为准。

### 会话相关的单向依赖（2026-12-24）

| 依赖方向 | 规则归属 | 保留的调用行为 |
|---|---|---|
| 审查 → 会话 | `core/annotation-refs.ts` 共用同一会话的编号与引用校验 | 输入框引用和批量发送复用相同规则。发送被接受后写入时间并广播，失败时不改写。 |
| 协作 → 会话 | `features/sessions/reports.ts` 负责回合判定与去重，Host 接入留言回退 | 先登记回报监听，再监听收件箱。快速完成时补查。收件人已归档时仍可读到留言。 |
| 会话 → 任务 | 任务持有启动上下文和目录复查。图片检查归附件，派工权限归配置 | Host 连接首条消息的发送入口。来自人的请求、提前确认与提交前复查随请求传递，内部通知无法伪造本人来源。 |

主控的单次文档修改和任务 Git 操作归 `features/taskfiles`。原 HTTP 与 MCP 入口保持原路径，内部改用声明范围的 `FeatureHost`。权限检查仍需读取主控任期、交付、Bot、任务、计划和工作树。验收和排队的历史授权不变。执行清单工具只取得存储、事件发布和调用方信息。

启动依然要等待首条消息处理结果。任务和会话互相发起业务操作时，服务只能直接访问自己声明的依赖。这里的单向关系不限制事件和回执的方向。

## 8d 大文件（没开工）

- `dsh-runtime.ts`（2026-11-06 约 1300 行）：文件夹 ACL（`setupFolder` / `revertFolder` / `scanFolder` / `autoScan` / `fixFolderAccess` 和 kv `dsh-folder:`）、账号和 Key 的启动配置拆出去，照 Claude 已经拆出 live、asks、messages 的样子。
- `claude-runtime.ts`：多账号的 home 解析和切换挪进 `accounts.ts`；`homeOf` / `newHome` / `claude.login:` 三套「用哪个配置目录」的机制合成一处（注意 `ClaudeLogin = "token"` 是 API Key 渠道在用的，不是死代码）。
- 中转服务 `store.ts`（约 1200 行）和 `server.ts`：照 issues、todo、devices 已有的样子把 tasks、files、admin 拆出去；数据库加 `PRAGMA user_version` 顺序迁移，替掉每张表各自的 `PRAGMA table_info` + ALTER（部署会重启中转，先问用户）。

## 顺序

涉及 8d 的大文件时，一次处理一处明确的调用关系，在分配的共享工作树内核对。
