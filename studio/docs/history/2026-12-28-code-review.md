# AMO Studio｜2026 年 12 月 28 日代码与界面变更清单

**今天新增了 1 个独立视图、6 个业务弹窗，另有 1 个设置页整体改版。** 最直观的变化是可以进 3D 办公室看机器人工作，在群聊里把方案变成任务，以及把项目产出保存为经验。新建任务前还可以分别决定允许做什么、工作目录里检出哪些文件。

审查范围为本机 `Lin/BaseBranch`，按北京时间和新加坡时间（UTC+8）从零点统计到 14:53:20 的提交 `52c340aa`。前一日最后提交为 `059f5e56`。共 20 次提交，涉及 328 个文件，其中新增 95 个、修改 233 个，净差异统计为增加 21,236 行、删除 1,415 行，包含测试、文档和原型。盘点开始时没有未提交改动，本报告不计入上述数字。

## 一、新增界面从哪里打开

按用户打开的窗口计数。同一弹窗内的编辑、预览和确认算一次。复用的确认框、侧栏、卡片、按钮和选项单独说明。

| 界面 | 从哪里打开 | 可以做什么 |
|---|---|---|
| **3D 机器人办公室** · 独立视图 | 设置 → 插件管理 → 内部插件，安装并启用「3D 机器人办公室」。回到机器人团队总览 → 打开 3D 办公室 | 按群组查看房间，切楼层、全景、跟拍或漫游。打开「群组与工位」或点成员进入「机器人工位」，看任务、待处理事项和交付快照。跨群成员只有一个主工位。停用插件后会话继续运行。[界面代码](../../packages/ui/src/bots/office/RobotOffice.tsx) |
| **按这个方案开工** · 弹窗 | 机器人群聊 → 普通群消息下已完成的成员文字回复 → 按这个方案开工。符合条件的本人消息也有「从这条消息交办」 | 选多条回复、填要求、选项目。可以追加到已有主控，或新建任务让成员带队、成员独立做、由本地主控负责。先预览「核对交办内容」再确认。[界面代码](../../packages/ui/src/bots/GroupWork.tsx) |
| **发到群里讨论** · 弹窗 | 已完成的会话回复或任务产出预览 → 发到群里讨论 | 选群和受邀成员，编辑公开内容，按需附已保存的图片快照。群里选一条意见「带回原对话」或「带回原任务」，先放进草稿，用户确认后再发。[界面代码](../../packages/ui/src/bots/GroupDiscussion.tsx) |
| **项目经验 / 留作经验** · 弹窗 | 看板 → 项目产出库 → 项目经验。也可从具体成果或已保存的结论点「留作经验」 | 搜索、编辑、停用、恢复历史内容，记录适用条件和验证依据，关联参与者、教给现有成员或培养新机器人。「参与作品与学习记录」复用同一窗口。[界面代码](../../packages/ui/src/bots/Experiences.tsx) |
| **起草项目技能** · 弹窗 | 打开已保存且启用的项目经验 → 起草项目技能 | 填写技能名称，可选一位机器人挂载。预览文件路径和正文，确认后写入项目的 `.agents/skills`。停用经验不会删除已导出的技能。[界面代码](../../packages/ui/src/bots/Experiences.tsx) |
| **执行权限** · 任务弹窗 | 会话下方权限菜单 → 调整本卡执行权限 / 调整下级执行卡。也可从执行权限设置页点「调整执行卡」 | 核对现有 Codex 开发卡的读写和联网变化，支持单卡固定、批量调整、预览、取消待生效修改和撤销。忙碌时等本轮及后台命令结束。主控自身和只读审核卡不随批次改变。[界面代码](../../packages/ui/src/task/ExecutionDialog.tsx) |
| **按需检出规则** · 弹窗 | 设置 → 项目与权限 → 工作树管理 → 工作树设置 → 选择具体 Git 项目 → 检出范围 → 编辑规则 | 设置文件组、始终包含的路径、受保护目录、文件数和体积上限。「所有项目」只选择默认检出方式。[界面代码](../../packages/ui/src/settings/SparsePolicyDialog.tsx) |

**找不到入口时可以按以下顺序核对。**

- 办公室需要插件处于就绪或运行状态，并获准安排工位（`office.layout`）。入口位于[团队总览](../../packages/ui/src/bots/view.tsx)，打开单个机器人后要先返回总览。
- 群聊先看「设置 → 功能开关 → 群聊交办」。关闭后已有任务仍能查看。普通群聊中，已关联任务的回复不再显示开工按钮。通过「发到群里讨论」送来的消息只提供意见回传。群里公开的内容对群成员可见，勾选成员只决定邀请谁回复。详见[群聊入口判断](../../packages/ui/src/bots/BotGroupChat.tsx)。
- 查看某位机器人学过什么，可从[经验档案](../../packages/ui/src/bots/PracticeArchive.tsx)选择执行项目，再点「参与作品与学习记录」。

## 二、哪些已有界面变了

| 位置 | 今天的变化 |
|---|---|
| [设置 → 项目与权限 → 执行权限](../../packages/ui/src/settings/ExecutionPermissionsPage.tsx) | 原「主控读写权限」改版，沿用 `lead-permissions` 入口。全局和项目可选只读、标准开发、完全访问，查看项目例外、主控读写及跟随项目的机器人。改默认值不会自动给已有卡放权。 |
| [模型与渠道](../../packages/ui/src/settings/ModelDefaultsSection.tsx)、[常用预设](../../packages/ui/src/settings/PresetsSection.tsx)、[会话选项](../../packages/ui/src/chat/SessionOptionsBar.tsx) | 移除两处重复的权限设置。切型号、换渠道或套用预设仍受执行权限约束。会话里只列可用选项，不支持时提示。设备端也更新了切换渠道和机器人聊天权限说明。 |
| [机器人档案](../../packages/ui/src/bots/BotProfileFields.tsx)和[机器人设置](../../packages/ui/src/bots/BotsPage.tsx) | 分开显示聊天与接单权限。接单可跟随指定项目，完全访问需确认。新增「仅由我指派」，防止主控自动选择该成员。群组管理支持改名。 |
| [机器人群聊](../../packages/ui/src/bots/BotGroupChat.tsx)、[任务产出](../../packages/ui/src/bots/OutcomeLibrary.tsx) | 群内增加任务卡、进度、追加要求和「去验收」，群信息列出关联任务。追加要求只发给原任务主控，保留普通聊天草稿。任务产出区增加「本次经验」，区分待提供、已提供、已采用、已验证和版本失效。 |
| [工作树设置](../../packages/ui/src/settings/WorktreesSettingsPanel.tsx)和[工作树详情](../../packages/ui/src/settings/SparseCheckoutDetails.tsx) | 设置增加全局默认和项目覆盖。已有详情弹窗在按需工作树中增加检出面板，可按路径或正文搜索当前提交、查看本地状态、按文件组或路径预览并追加。搜索不含未提交的新内容。 |
| [新建任务 / 专题主控](../../packages/ui/src/newtask/NewTaskPage.tsx)、[快速新任务](../../packages/ui/src/newtask/QuickStart.tsx)、[团队接单](../../packages/ui/src/teamtasks/PlaneBot.tsx) | 沿用「分支与工作树」和接单选项目弹窗，开启独立工作树后可选跟随设置、完整检出、按需检出。快捷新建保留草稿里的分支和工作树选择，需要核对时展开完整页面。新建主控可选「优先从群里找人」。 |
| [任务顶栏](../../packages/ui/src/shell/TopBar.tsx)和[专题画布](../../packages/ui/src/canvas/task-flow.ts) | 跨项目、跨专题打开任务后，看板和画布跟随当前任务。无专题时禁用画布，直接打开引用卡可返回来源画布。执行中连线流动，待主控验收时静止，验收受阻显示橙色虚线和原因，主控卡汇总下级进度。 |

## 三、后台改动和使用影响

| 模块 | 主要改动 | 对应提交 |
|---|---|---|
| [权限策略](../../packages/host/src/store/execution-policy.ts)与[执行卡](../../packages/host/src/features/taskplans/execution-access.ts) | 创建会话、换渠道、派卡和交接时核对授权，迁移旧模型偏好。渠道能力不够时收紧到只读或提示改用兼容渠道。修复撤销联网后下一轮仍能联网的问题。 | `9cccbbd8` `d25acca1` `d78f115c` `38f51063` `4424f45d` |
| [Git 检出](../../packages/host/src/features/checkout/)和[工单接入](../../packages/host/src/features/teamtasks/plane-bot-jobs.ts) | 新树按本次选择、项目、全局依次取值，均未设置时默认完整检出。已有树保留原范围，接单时保存选择供重试。建树前核对基准和预算，追加前复查归属和文件，失败遇到本地改动时保留现场。派卡的 `requiredPaths` 只声明需要的输入。 | `c9c51c64` `9ee88456` `3d8fc789` `b3e8b12b` |
| [群组派工](../../packages/host/src/features/botleads/group-work.ts)、[讨论](../../packages/host/src/features/bots/discussion.ts)和[经验](../../packages/host/src/features/bots/experiences.ts) | 复查消息、项目、当前主控与成员资格，重复确认返回原任务。可优先找群成员或借用经验和技能。按任务记录经验版本、实际送达、采用与验证，导出时查文件冲突。 | `93a8485f` `41086562` |
| [办公室插件](../../packages/host/src/plugins/packages/robot-office.ts)与[交付快照](../../packages/ui/src/bots/office/evidence.ts) | 按群组和既有选择安排唯一主工位，交付预览关联任务和结果版本。走动和休息是动画，实际工作状态看名牌。 | `eceeb2d6` |
| [Unity 后台验收](../../packages/host/src/features/unity/external-editmode.ts) | 个人验收可选 HEAD 或指定业务文件，另附独立 EditMode 测试源码。脚本、程序集和元数据只进临时验收快照，按程序集和具体用例核对 NUnit 结果，并处理失败和中断后的清理。团队工单仍按冻结候选验收。 | `78e99ea8` |
| [共用协议](../../packages/protocol/src/)和[跨项目导航](../../packages/ui/src/shell/views.ts) | 扩展权限、工作树、群组交办、经验与插件接口。同步任务归属、导航历史与画布状态。 | `9c03f7d7` `ee1e4608` `109292bb` |

其余 4 次提交同步说明和归档设计，分别为 `2ac0eb00`、`e910f917`、`0d8f4067`、`52c340aa`。

## 四、审查发现

### 界面规范与可维护性

1. **群聊交办可能显示与实际启动不同的模型或思考等级。** 当机器人没有单独指定型号或思考等级，且用户为渠道设置了有效偏好时，[选人和确认界面](../../packages/ui/src/bots/GroupWork.tsx)第 47–53、224、245 行读取机器人和渠道基础配置，未指定强度时显示「默认强度」。[带队启动逻辑](../../packages/host/src/features/botleads/service.ts)第 1240–1258 行会另读用户偏好，并按[可用型号和强度](../../packages/host/src/core/model-prefs.ts)补齐。建议让预览和启动共用解析结果，分别核对机器人明确指定、继承渠道偏好两种情况。这是源码审查发现的风险，尚未在界面复现。
2. **执行权限页维护建议。** [页面主组件](../../packages/ui/src/settings/ExecutionPermissionsPage.tsx)从第 99 行起约 590 行，集中处理配置保存、项目筛选、执行卡和机器人列表。后续可按这些职责拆分，降低调整单一区块时影响其他设置的风险。

### 功能与方案

对照[机器人交办](../../plans/done/bot-discussion-to-task.md)、[办公室](../../plans/done/robot-office.md)、[执行权限](../../plans/done/execution-permissions.md)、[按需检出](../../plans/done/sparse-worktrees.md)和[工作树默认选择](../../plans/done/worktree-and-acceptance.md)检查了正式入口，未发现上述清单中有只写了组件却未接入的界面。群内「去验收」复用原有交付验收窗口，「培养新机器人」复用新建机器人窗口。

## 五、审查范围和验证

- **文件分布**　Host 159 个、UI 91 个、共用协议 13 个、Studio 应用包 1 个（仅更新说明）、端到端测试及辅助文件 26 个、方案 17 个、文档目录 15 个、脚本 2 个、其余说明和技能文件 4 个。独立 Reviewer 和便签包本次没有变更。
- **原型边界**　[权限评审稿](execution-permissions/)、[办公室演示](../../plans/robot-office/)、[工作树与验收初稿](../../plans/worktree-and-acceptance.html)和[精简稿](../../plans/worktree-simple.html)仅供对照。权限试算器、独立浏览器验收程序、独立的工作树与验收设置页均未计入。Unity 报告面板与侧栏原型是 12 月 27 日的基线提交。
- **本次实测**　对当天变更的 UI 和协议层全部 10 个单测文件运行 Vitest，51/51 通过。覆盖办公室布局与交付证据、画布状态、模型选项、设置目录、工作树设置、导航历史和权限规则。检查了新增界面在正式代码中的调用位置及原有窗口的复用关系。
- **未验证**　本次没有启动或重启 Studio，没有实点界面、做视觉验收、运行全量 Host 测试、Electron 端到端测试或 Unity 实测。上述入口代表该提交的源码状态，正在运行的实例是否已加载这些改动未核实。

可在仓库根目录复查本次快照。

```powershell
git log --reverse --oneline 059f5e56..52c340aa
git diff --stat 059f5e56...52c340aa
git diff --name-status 059f5e56...52c340aa -- studio/packages/ui/src
```
