# Host 结构重排（2026-11-04 起）

> 状态：进行中。8a（2026-11-05 合进 master `fc6d7f10`，Studio 0.9.43）、8b 和 8c（2026-11-06 合进 master `10aed435`、`cc62e723`，Studio 0.9.45）做完；还剩：8c 留下的一组 feature 环没拆（`KNOWN_CYCLES`，见 8c），8b 留下的 19 处请求体 `as never`，8d 大文件拆分没开工。各块的「做到哪」、验证记录和逐条偏差 2026-11-06 删掉了，原文见 git 历史（提交 f46907f2 之前的版本）。

`plans/done/cleanup-2026-11.md` 的第 8 步。11-03 的审查结论：Host 都能跑，但最近两周一个接一个叠功能（远程会话、远程 Reviewer、中转进会话、值守、问题页、多账号），留下的是「下一个功能会更难加、更容易漏」的问题。每一块单独开 worktree 做，合并前用户点头；第 3 步（消息投递统一，`plans/done/message-delivery.md`）先合，它把 runtime 的公共部分提到了 `RuntimeBase`。

## 当前整理范围（2026-12-23）

用户定的方向是先整理现有模块，逐步解耦。保留 npm 工作区、静态注册、程序启动方式和存储格式。现阶段不引入插件框架、动态加载或新的包。后续是否开放外部插件另行决定。

| 边界 | 入口与职责 | 怎么核对 |
|---|---|---|
| 工单与任务 | `host/src/store/work-order.ts` 负责审批版本、成员、目录、换任、删除和巡视需要的查询。派工与成员登记共用事务。工单换任在主控任期事务内更新归属。平台适配和原单读写留在团队任务和猩球模块。 | 普通任务、原目录工单、旧工单、新共享树和隔离验收分别验证。等待异步操作后重读审批与目录。待接单、主控和巡视对归档的要求不同，不能共用一个“活跃”标记。 |
| 工程与验证 | `features/verification` 负责排队、取消、回执和过期。`resource-caller.ts` 结合任务权限与工单目录判断资格，避免共享存储反向加载工单逻辑。工程标记、构建目标、Editor 占用、诊断及证据检查在 `features/unity`。Host 在 `service.ts` 连接验证实现。工程与工单的操作说明各自在 `guidance` 下。 | 按任务范围处理混合仓库。保留候选、延后验证和终验的顺序，旧回执不可跨版本复用，主控和只读助手不接收执行说明。 |
| 模型与权限 | 协议层 `runtime-capabilities.ts` 声明六个本机运行时支持的能力。`host/src/runtime/permissions.ts` 分别解释主控、同级协作和受管派工权限。技能来源由 `runtime/skill-catalog.ts` 统一。 | 静态能力还要与实际渠道、型号和可调用的方法取交集。子会话不能越过调用方权限。远程副本、原生交接和具体协议仍由各自适配器处理。 |
| 程序启动 | Studio 仍由 `host-process.ts` 装配。独立 Reviewer 从 `@amo-studio/host/reviewer` 启动本地服务，复用文件、Git、批注和查看包。独立包从该入口追踪静态依赖。 | 独立版不启动模型、MCP、账号、工单和后台轮询。旧数据库中的任务与会话不对外提供。关闭前等待请求完成，启动失败释放句柄，Studio 内嵌版保留会话回传。 |
| 工作台与原单 | `shell/views.ts` 判定页面可用性。`settings/catalog.ts` 负责设置分组、搜索和固定入口。协议层 `team-board.ts` 保存猩球看板路径、帮助地址和原单格式。任务页共享一次原单查询，工作台与 Focus 共用工单提醒，聊天审批独立。 | 关闭功能后核对历史与返回。连接变更时旧入口立即失效，未确认解绑前保留同一任务已打开的原单。验证两组输入、窗口重开、列表复用与连接竞态。 |
| 数据与发行 | `store/kv-keys.ts` 汇合 `work-order-keys.ts` 和 `verification-keys.ts` 的声明。保留既有表名、键名、清理范围。共享样例放在 `testkit`，不由正式协议入口导出。 | 逐键核对归档清理。独立和便携目录都用 `scripts/check-package.mjs` 排除误入包的测试文件和缺失依赖。 |

### 静态装配边界（2026-12-23）

![AMO Studio 模块与装配关系](../docs/host-modules.svg)

`startHost` 和 `HostService` 接受由启动方决定的装配选项。正式 Studio 沿用完整装配。选项不会写入用户设置，也不会随工作台开关变化。当前只按进程启动时的选择决定是否创建实例和开放入口，源码及完整分发包仍包含适配器。

- `teamPlatform: false` 不构造猩球与团队任务服务，不启动轮询、群消息、工单恢复或专用重连。HTTP 初次装配、业务代码热更新和 MCP 都遵守这一选择。未接入平台的普通任务仍可建卡、开会话、派同卡助手和查询工作流。
- 已批准的任务范围用 `workOrder` 读取。旧执行卡、人工接单聊天、隔离验收卡与归档归属在 `store/work-order-identity.ts` 单独识别。它们即使没有现行审批，也不能按普通任务自动执行或清理。验收树的保护记录独立于运行队列加载。
- `unity: false` 不创建 Editor 队列、共享验收服务和对应工具，不对外提供运行、录制或证据路由。已批准的共享验收工单等待完整装配再继续。仍保留文件标记识别、占用保护和交付过滤。没有团队平台时可单独启用 Unity，普通任务只复用已登记的共享树。缺树时报告原因，不自动创建工作树。
- `features/unity/task-review.ts` 持有本机候选和共享队列，平台仅接入工单的版本与通知回调。历史运行记录和 `team_unity_verification`、`unity_editor_slot` 工具名称保持不变。共享 Git 目录与引用检查移到 `features/gitreview/review-repository.ts`。

### 运行时和渠道

协议层用 `runtime-capabilities.ts` 声明本机运行时、历史标记、执行清单入口和只读讨论能力，保留远程历史记录的显示。第三方端点单独登记在 `channels.ts`，模型页与添加弹窗的显示顺序各自保留。内置反重力使用本机 Antigravity，第三方反重力方案通过 Claude Code 调用 Anthropic 兼容接口。Host 的运行时装配、可用性和权限策略对本机运行时做完整性检查。模型的可用档位、实际授权和可调用方法仍由对应适配器核对。

### 后台工作与关闭

`core/lifecycle.ts` 记录 Host 拥有的清理操作。启动前登记，失败和正常关闭走同一入口。订阅 Host 事件用 `observe`，仅移除本实例安装的监听。停止时按登记的逆序通知所有模块，等待已接手的异步工作结束后才关库。一个模块清理失败仍继续其他清理。

启动未完成时，先断开本次建立的中继连接，解除等待上线的任务。外部注入的模型服务保留给原有调用方。正常交接沿用 `keepServers`。工作树删除、恢复和资源队列通知由 `PendingWork` 记录未完成的操作，退出后不再接收新工作。

### 工作台入口

Host 在设置快照和变更事件中返回只读的 `StudioSettings.modules`。旧 Host 缺少该字段时按完整装配处理。等待设置时不访问平台。组装信息只描述服务是否存在，仍要分别核对团队任务和机器人开关。

界面在 `shell/entries.ts` 统一计算入口可用性。工作台页面和设置目录引用 `enabledBy`，历史导航、固定入口、搜索、跨页跳转和机器人接单面板遵守同一组条件。关闭团队看板时，聊天审批和平台配置仍能使用。没有团队平台时隐藏平台设置和接单配置，机器人仍能收普通消息。只显示对应服务的回收设置，已经登记的工作树和保护记录继续展示。

### 存储与清理

`store/migrations.ts` 按全局版本号引用 `team-schema.ts`、`bot-schema.ts` 和 `topic-memory-schema.ts`。每种启动组合都使用同一序列，避免同一数据目录在不同工具之间切换时发生版本分歧。已发行迁移的 SQL、顺序和外键处理原样保留，新增迁移只在末尾追加。工单、编辑器和通用回执的键继续按原名、原范围处理。

`store/team-data.ts` 负责历史来源和指派的识别，工单删除仍在任务删除事务内。缺少平台时，同一检查覆盖预览、单项、批量与过期清理。历史链接可以留在库中，不推断这些本地任务都受工单管理。

`core/retention-schedule.ts` 串行调用已装配的清理方法，证据每小时一次，工单执行树每分钟一次。两者都缺席时不启用计时器。单装 Unity 时只处理任务、会话、项目和本地记录一致的证据。未接入的排队工单继续等待，运行中的 Editor 仍阻止清理。共享归档工作树只由完整装配处理。

### 后续拆分条件

1. 后续优先拆开协作、审查、会话和任务的循环依赖。涉及旧表或原单来源时，保留原协议和历史读取能力。
2. 用已经具备独立入口的 Reviewer 作对照。若要裁剪 Studio 的其他模块，必须能证明关掉模块后不会创建依赖实例、注册相关路由或启动后台任务，还要覆盖中途启动失败和关停。现有工作台开关只控制指定的功能行为。
3. 有第二个真实接入需要替换同一实现时，再按双方实际需求定义接口。若将来决定开放第三方插件，还要单独决定接口版本、权限、故障隔离、升级回退与数据迁移。现阶段维持静态能力表和明确的装配入口。

扫描口径和隔离验证见 [工作台与独立工具验证](../e2e/host-structure-verification.md)。

## 以后加 feature、路由要守的规则（8a–8c 定下的）

- **控制跨层依赖**。`src/host-dependencies.test.ts` 检查 `core`、`runtime`、`guidance` 指向 `features` 的相对导入，以及通用代码直连团队任务、猩球、Unity 和工单存储的路径。包含类型引用、路由、MCP、转发和字面量动态导入。已有引用按文件列在 `existing`，移除时同步删掉对应项。测试也检查存储和平台模块以外直接写在字符串中的常见工单 SQL。回调、跨片段拼接查询和动态路径仍需单独核对。
- **路由**：`route("GET /api/xxx", handle, options?)`（`http/route.ts`），键必须是 protocol `HostRoutes` 里有的；`ctx.params` 按路径里的 `:名字` 有类型；handler 的返回值必须是声明的 `res`（声明为 `Blob` 的返回 `FileReply`），或者 `JsonReply`（自带状态码的回答）。**请求体是 `unknown`**：它来自外面，handler 用 `obj` / `str` 自己检查，类型上不假装它已经是 `req`。`untypedRoute(method, path, …)` 只给需要一条 `HostRoutes` 里没有的路由的测试用。
- **路由声明放在主题自己的 protocol 文件里**：有自己 protocol 文件的主题导出 `XxxRoutes`（`RemoteRoutes`、`DutyRoutes`、`McpRoutes`、`CanvasRoutes`……），`HostRoutes` `extends` 它们，`api.ts` 只留公共的（state、health、项目、设置、任务、会话等）。新功能在自己的 protocol 文件里加 `XxxRoutes` 并加进 `extends`，**不要再在 `api.ts` 末尾追加 `interface HostRoutes {…}`**。
- **远程副本能走哪些路由，写在路由旁边**：`RouteOptions.remoteCopy: "forward" | "local"`。`forward` = handler 会转给任务所在的电脑，`local` = 在这台电脑上做（比如批注）；两者在 HTTP 层一样放行，写出来是给下一个人看去向。没写就拒绝（`guardRoute`），所以加一条会话路由时漏了不会悄悄在本机执行。HTTP 层本身不转发：真正发到 A 的是 `RemoteRuntime`（消息、打断、审批、改名、归档）和 `TasksFeature`（新会话、任务改名、归档任务）。
- **远程副本是 Router 里的一个 runtime**：`features/remote/runtime.ts` 的 `RemoteRuntime` 注册成 `remote`（`RuntimeRouter.register`），会话的 `runtime === "remote"` 就走它；副本的模型 id（`remote:<设备>:<id>`）由 Router 按 `parseRemoteProfileId` 交给它。测试给 `HostService` 一个裸 runtime 时，用 `RuntimeRouter.around(store, runtime)` 包一层再注册。按会话判断是不是副本，用 `core/shared.ts` 的 `isRemoteCopy(session)`，不要再手写 `runtime === "remote"`。MCP 工具那层（`mcp/tools.ts` 的 `keepOffRemoteCopies`）另管，不是路由。
- **团队账号是 `core/teamlink.ts`（`TeamLink`）**：account.json / device.json 的读取和监视、`login()`、改设备名。remote、teamrelay、issues 都只依赖它（`this.teamLink`），teamrelay 不依赖远程开没开。`host-process` 的 `teamLink` 选项启动它和 teamRelay，`remote` 选项只管远程。`RemoteFeature` 听 teamLink 的 `account` / `device` 事件连接、改名；没人启动 teamLink 时（单测）`remote.start` 替它启动、`remote.stop` 再停掉，所以远程的单测照旧用 `remote.start({ env, protector, … })`，teamrelay、issues 的单测直接 `teamLink.start(...)`。
- **feature 声明它用到的 feature**（`core/feature.ts`）：`class DutyFeature extends Feature<"sessions" | "tasks">`，`this.f` 是 `Pick<HostService, D>`，`this.host` 是 `FeatureHost<D>`（Host 去掉所有 feature，再加上 `D`），用了没声明的编译不过。Host 自己的方法（`on`、`allProfiles`、`profileByRef`、`profiles`、`requireProfile`）走 `this.host`。feature 文件夹里不是 feature 的模块要用 Host 时收 `FeatureHost<…>`，**不要 import `HostService`**（API 文件 routes.ts / mcp.ts 除外，它们拿整个 Host）。新加 feature 要加进 `FeatureName`（`service.ts` 末尾有类型检查保证它和 HostService 的 feature 字段一一对应），HostService 上的 feature 字段写明类型（互相引用，推不出来）。
  - 为什么不是「构造时把用到的 feature 传进去」：feature 是 HostService 的字段，互相有环，构造 tasks 时 sessions 还没有。所以仍然传 Host，只是按声明收窄它的类型，效果一样。
- **依赖图由单测守着**：`src/features/feature-deps.test.ts` 从源码读每个文件夹的声明和对别的 feature 文件的值 import（`import type`、routes.ts / mcp.ts、测试不算；import 一个本身不碰任何 feature 的文件也不算，比如 `gitreview/git.ts`、`sessions/setups.ts`），得出按文件夹的依赖图，和其中的 `GRAPH` 对账：多了一条依赖、少了一条、声明了没用到、feature 文件 import `HostService` 都失败。**新的环不能加进 `KNOWN_CYCLES` 白名单**，要改成单向；白名单里的环拆开了，测试也会提醒更新。
- **几个 feature 都要用的判断放 `core/`**：`sessionMoving`、`isRemoteCopy`（`core/shared.ts`）；角色的判断和「上次告诉会话的角色」（`core/role.ts`，只要 store）。`guide/role.ts` 只留角色卡的文字，把 core 的再导出一遍。

## 8a 远程副本收成一个 runtime，团队连接独立出来（做完）

为什么先做：远程这条线改得最频繁，每加一个会话路由都要记得改白名单，最容易漏。审查时 `features/remote` 之外有约 40 处 `.remote` / `runtime === "remote"` 判断，拦截分四层（HTTP 层的路由字符串白名单 `COPY_ROUTES`、包在 Router 外的 `RemoteAwareRuntime`、MCP 工具外面一层、各 feature 自己写 if）；团队账号登录放在 `RemoteFeature` 里，teamrelay 和 issues 借 `this.f.remote.teamLogin()`，只有开了远程 teamRelay 才启动。

做成的样子见上面的规则（`TeamLink`、`RemoteRuntime`、`remoteCopy`、`isRemoteCopy`）。和原方案不同的地方：原方案想让 HTTP 层按元数据转发，核对后发现 HTTP 层本来只是放行，所以元数据只决定放不放行；`"deny"` 没做成一个值，没写就是拒绝（原来白名单外的也都拒，这次的收获是声明挪到路由旁边，不会漏改另一个文件）。按任务的 `task.remote` 是字段，还要读 `.remote.name`，没改成函数。

## 8b 路由有类型（做完，留一项）

为什么：原来 `route(method, path, handle)` 没有类型，请求体靠 `obj(body)` 手动解析，protocol 的 `HostRoutes` 都有声明但编译器不拦漂移；`api.ts` 一直在末尾追加；`codex-runtime.ts` 的 `as never` 是生成的 Codex 协议类型旧了（0.161.0 对本机 0.166.0）。

做成的样子见上面的规则。另外：

- Codex 协议类型用 `npm run gen:codex` 从本机装的 Codex 重新生成。生成的只是类型，Studio 照旧跑用户自己装的 Codex，版本旧的也一样。挡路的是 Host 自己的辅助函数类型写得宽：线程的 `config` 是 `CodexConfig`（`runtime/profiles.ts`，即 `ThreadStartParams["config"]`），turn 的输入是 `codex.v2.UserInput[]`，沙箱策略是 `codex.v2.SandboxPolicy`，`reviewTarget` 是 `codex.v2.ReviewTarget`。`rpc-client.ts` 的 `ResponseMap` 只列 Host 用的方法，几处响应用 `as unknown as` 取 Host 读的那几个字段，测试里的 `as never` 没动。
- 类型检查只说明「结构上兼容」：Host 多返回的字段 TypeScript 不拦（只有对象字面量才拦）。
- 问题页（issues）没有 Host 路由（只有 MCP 工具，HTTP 在中转服务上），所以没有 `IssuesRoutes`。
- 没做原方案的「新旧写法并存、一次一个 feature」：改写法只是把前两个参数合成一个键，一次改完，类型检查就是逐条核对。

**还没做**：请求体没有类型化（`Ctx<K>.body` 是 `unknown`）。各 feature 的 routes.ts 里还有 19 处 `obj(body) as never`（或 `(body ?? {}) as never`）把请求体直接交给 service（tasks、marks、topicdocs、taskplans、prompttemplates、gitreview 等），service 自己检查字段。要改成按 `RouteRequest<K>` 校验得动 service 的签名，原来留到 8c 之后。

## 8c feature 之间的依赖（做完声明和检查，环没拆完）

为什么：每个 feature 通过 `this.f` 拿到整个 HostService，谁都能调谁；tasks ↔ sessions、sessions ↔ collab 互相调；`sessionMoving` 写在 `tasks/service.ts` 却被 duty 和 http 引用；`guide/role` 被好几个 feature 引用。做法是先只做声明和检查（单测列出依赖图、禁止新增环），再逐步把公共判断挪到 `core/`，不追求一次拆干净。

做成的样子见上面的规则。核对时发现跨 feature 的路不止 `this.f`：远程的部件（grants、copies、views、uploads、requests、create、usage、comments）通过 context 拿整个 HostService，`guide/role.ts` 的函数收 HostService，`SessionInbox` 通过 `this.f.sessions` 调回它所在的 feature，`this.f` 上还用了 Host 自己的方法。这些都一起收了（远程 context 是 `FeatureHost<RemoteUses>`，`SessionInbox` 构造时直接拿 `SessionsFeature`），否则声明了也漏。

2026-11-28，专题挂载由机器人任命处理，任务服务已没有到专题服务的调用。Plane 带队调用同一个任命入口建立专属根。

拆掉的：relays、sessions、taskplans 不再依赖 guide（角色判断挪进 `core/role.ts`）；config ⇄ claudeaccounts（账号变化时发 `settings.updated` 挪到 `ConfigFeature.watchClaudeAccounts()`，HostService 构造时调，仍在 microtask 里，时机不变）。issues 对 duty 只有 `import type`，接值守靠 `service.ts` 里的 `duty.registerCheck(issues.dutyCheck())`。当前的依赖图以 `feature-deps.test.ts` 的 `GRAPH` 为准。

**还没拆的环**（`KNOWN_CYCLES`）包含 collab、review、sessions、tasks。按调用关系逐项处理。

- sessions ⇄ review：`referencedAnnotations` 只读 store、写批注，挪进 core 或 sessions 后 review 只剩单向。
- sessions ⇄ collab：sessions 只在报告送不进收件箱时退回成留言（`collab.sendMail`），可以改成回调。
- tasks ⇄ sessions 负责开会话和创建任务，等前两条拆完再看。

## 8d 大文件（没开工）

- `dsh-runtime.ts`（2026-11-06 约 1300 行）：文件夹 ACL（`setupFolder` / `revertFolder` / `scanFolder` / `autoScan` / `fixFolderAccess` 和 kv `dsh-folder:`）、账号和 Key 的启动配置拆出去，照 Claude 已经拆出 live、asks、messages 的样子。
- `claude-runtime.ts`：多账号的 home 解析和切换挪进 `accounts.ts`；`homeOf` / `newHome` / `claude.login:` 三套「用哪个配置目录」的机制合成一处（注意 `ClaudeLogin = "token"` 是 API Key 渠道在用的，不是死代码）。
- 中转服务 `store.ts`（约 1200 行）和 `server.ts`：照 issues、todo、devices 已有的样子把 tasks、files、admin 拆出去；数据库加 `PRAGMA user_version` 顺序迁移，替掉每张表各自的 `PRAGMA table_info` + ALTER（部署会重启中转，先问用户）。

## 顺序

按开头的整理范围推进。涉及 8d 的大文件和 `KNOWN_CYCLES` 时，一次处理一处明确的调用关系，在分配的共享工作树内核对。
