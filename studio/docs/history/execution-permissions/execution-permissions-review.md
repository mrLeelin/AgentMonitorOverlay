# 「执行权限」方案评审（历史稿）

历史存档，实际交付以[简版执行权限](../../../plans/done/execution-permissions.md)为准。状态为首轮评审完成，建议修订后复审。2026-12-28。评审对象为[产品方案](execution-permissions.md)、[现状核对表](execution-permissions-audit.md)和[交互原型](execution-permissions-prototype.html)。五个独立视角分别覆盖产品、交互、权限继承、运行时、迁移与并发。下文合并了重复意见，优先级按对用户的实际影响重新归类。

**结论**　保留「执行权限」名称、原位合并入口、主控与下级分行、本轮与下轮分列。暂缓按当前原型实施批量授权。最先处理现有 Host 的联网撤销不一致，然后解决批量操作中用户看见的范围和实际变更不一致的问题。

评审基于当时的工作区，包含未提交内容。产品方案、核对表和原型的 Git 文件对象短标识分别是 `8932c26e`、`d2b5b7a7`、`939a2af4`。以下行号以这三个版本为准。没有改动受评文件、产品代码、真实授权或运行中的服务。

## 1. 现有 Host 缺陷 · 优先单独修复

**P0　特定 Codex 机器人持卡时，查询和撤销都报告已断网，下一轮下发仍允许命令联网。**

在[派工测试夹具](../../../packages/host/src/features/taskplans/taskplans.test.ts)中临时追加内存用例。使用临时数据库、真实 Host 派工和本机模拟 Codex，未调用真实模型或尝试访问外网。对已经空闲的任务调用 `setNetworkAccess(id, false)` 后，向同一个执行会话发送第二条测试消息，检查模拟服务捕获的第二次 `turn/start`。三组中两组通过，一组失败，失败条件独立重跑可复现。

| 持卡机器人在已选项目内跟随的权限 | 派工时要求命令联网 | 撤销前下发 | 撤销后下轮预期 | 撤销后实际下发 |
|---|---|---|---|---|
| 工作区可写 | 开 | 开 | 关 | 关 |
| 帮我审批 | 关 | 关 | 关 | 关 |
| 帮我审批 | 开 | 开 | 关 | **开** |

失败组中，执行卡的派工职责是 `workspace-write`，实际持卡权限为 `auto-review`。撤销前查询和撤销调用都返回 `{enabled:false, eligible:false}`。实际命令沙箱参数前后均为 `networkAccess:true`。这证明配置和下发不一致，未证明某个进程实际发出了网络请求。

- [任务服务 819–851](../../../packages/host/src/features/tasks/service.ts#L819)对 `auto-review` 直接返回关闭，撤销时判断目标值相同就提前返回，原联网记录没有被清除。[task_get](../../../packages/host/src/mcp/read-model.ts#L200)读取同一结果。[任务管理面板](../../../packages/ui/src/task/TaskManagement.tsx#L48)在这种情况下会隐藏开关。
- [Codex 回合参数](../../../packages/host/src/runtime/codex/codex-runtime.ts#L2169)仍读取卡上的联网记录。[线程策略缓存键](../../../packages/host/src/runtime/codex/codex-runtime.ts#L2225)对这一类持卡只记权限名，未含网络位。
- **修订要求**　由同一个权限结果驱动查询、撤销、角色提示、缓存和实际下发。允许联网的模式必须能撤销真实授权。若产品选择不支持这组组合，则建卡前拒绝，存量授权仍须可撤销。撤销后检查原线程、下一轮、冷恢复和换人路径。
- **影响范围**　2026-12-28 01:32 左右只读核对源码版本机数据库，未归档的本地受管卡中，符合上述持卡设置、直属主控和显式联网条件的记录为 0。SuperCards 原案例没有持卡机器人，它的 Chrome 启动失败仍按普通受管命令沙箱问题处理。

## 2. 交互原型 · 已在本机 Chrome 复现

以下操作均在离线原型、临时浏览器配置中完成。结果指模拟授权。P1 为进入实施前应修订的范围或回执问题，P2 为一并改进的交互。

| 优先级 | 复现路径与结果 | 修订和通过条件 |
|---|---|---|
| P1 | [统一开发权限](execution-permissions-prototype.html#L270)同时勾选原卡和主控，确认后[撤销待生效修改](execution-permissions-prototype.html#L393)。7 张原卡的待生效值清空，但后续开发卡和主控无冲突时仍跟随完全访问。历史却写“后续派工规则恢复原状” | 将按钮写成“仅取消 7 张待生效卡”，列出仍有效的授权。另提供整批回退，按原值和版本复核，不能覆盖之后的人工修改 |
| P1 | 先单独把大厅开发改为越界时询问、命令断网并模拟生效，再[统一纳入已有卡](execution-permissions-prototype.html#L258)。仍纳入全部 7 张，大厅也升到完全访问。与[固定例外保护](execution-permissions.md#L128)冲突 | 明确区分跟随、取一次当前值、本人固定。单独限制默认固定，批量预览排除固定卡，允许直接排除断网卡。覆盖固定值碰巧等于默认的情况 |
| P1 | 主控先选只读，再勾选[主控也跟随开发权限](execution-permissions-prototype.html#L266)。主控变为无冲突时完全访问。与[只改变获准后的执行方式](execution-permissions.md#L140)不符 | 分别保存“可否亲自写”和“写时用哪一档”。只读时不能用跟随复选框顺带打开写入。要同时改变两项必须明确列出旧值与新值 |
| P1 | 项目允许命令联网，任务树固定关网且均限工作目录。点[恢复项目规则](execution-permissions-prototype.html#L410)，前后都是同一权限名，未列出联网从关变开。[只改联网](execution-permissions-prototype.html#L359)时，确认与历史也漏掉网络变化 | 比较文件、审批、命令网络、工具和影响范围。即使档位名称相同，也需列出每项变化和生效时间。不能承诺完全访问时仍强制断网 |
| P1 | 先勾选后续新卡沿用，确认后撤销，再点[仅浏览器相关的 3 张](execution-permissions-prototype.html#L390)。后续新卡仍勾选，第二次预览包含未来派工 | 撤销清空未提交范围。“仅 3 张”明确重置后续派工。验收时勾选数与真正受影响的范围一致 |
| P2 | 为任务树单独设限目录、关闭网络，再把项目统一为完全访问。[成功回执](execution-permissions-prototype.html#L282)声称下级跟随项目，但该任务树的优先规则依然生效 | 回执分开显示项目新卡、这棵树新卡、已选旧卡、主控和例外。仅改后续派工时直接展示目标规则，不显示“0 张卡等待生效”作为主要结果 |

**推荐共用一份变更清单。** 每项保留对象、角色、作用范围、原规则及来源、目标规则、实际生效值、何时切换、不能应用的原因和版本。预览、确认、执行、撤销和历史均使用这份清单。明确区分“已保存的项目默认”“本任务树例外”“本卡等待下轮”“本轮实际权限”。

## 3. 首版必须写清的执行条件

以下是将[方案](execution-permissions.md)与当前工程对照后发现的设计缺口。尚未用真实设备或正式新功能复现，不把它们算作已发生的事故。

| 检查点 | 为什么现有设计还不够 | 最小实现和验收 |
|---|---|---|
| 本人、本机和设备来源 | [设备直发](../../../packages/host/src/features/devices/actions.ts#L184)及[带附件发送](../../../packages/host/src/features/devices/mobile.ts#L75)在检查发送、派工等授权后也使用 `fromPerson:true`。[主控自动写判定](../../../packages/host/src/features/taskfiles/lead-patch-scope.ts#L147)不能单靠这一位识别本机 | Host 记录可信入口、发起人、委托链和授权版本。对设备直发、附件、转述、排队重试分别验证。缺少来源时不能自动取得本机的扩大授权 |
| 运行中追加与撤权 | [追加输入](../../../packages/host/src/runtime/codex/codex-runtime.ts#L647)能进入现有回合，未经新的 `turn/start`。[停止超时](../../../packages/host/src/runtime/codex/codex-runtime.ts#L1474)可先把本地状态标成空闲 | 追加、重试、旧审批、终端接管和自动续轮都核验授权。较窄来源的工作单独排队。撤销后先停止接收新工作，原生回合和后台未确认结束时保持“撤销中”，不能交出工作目录 |
| 单次审批的真实范围 | [单条命令](../../../packages/protocol/src/codex/v2/CommandExecutionRequestApprovalResponse.ts)响应与[权限请求](../../../packages/protocol/src/codex/v2/PermissionsRequestApprovalResponse.ts)不同，后者的[授权期](../../../packages/protocol/src/codex/v2/PermissionGrantScope.ts)只有回合或会话。[当前响应逻辑](../../../packages/host/src/runtime/codex/asks.ts#L159)对非表单请求统一返回决定 | 首期仅将可核实的单条命令展示为“仅本次”。按请求类型分别校验命令、目录、环境、关联回合和具体范围。严格断网与沙箱外执行冲突时不得放行。拒绝、重发、改脚本和过期请求逐项回归 |
| 原卡能否真的换权限 | [原线程重载](../../../packages/host/src/runtime/codex/codex-runtime.ts#L428)只接受只读和工作区写入，审批策略写死禁止申请。[恢复校验](../../../packages/host/src/runtime/codex/codex-runtime.ts#L1920)也有同样假设。[回合启动回执](../../../packages/protocol/src/codex/v2/TurnStartResponse.ts)没有回显沙箱 | 分开记录“已保存、线程已核对、回合参数已下发、行为已验证”。不能确认强制限制时禁止开工。首次启动、旧线程恢复、重新连接、终端接管都要测允许和拒绝 |
| 旧派工与断网要求 | [旧接口](../../../packages/host/src/features/taskplans/mcp.ts#L113)约定省略联网即关闭。[建卡记录](../../../packages/host/src/features/taskplans/service.ts#L355)仅保存显式开启。旧数据无法区分未指定和明确关闭 | 新协议分开表达职责、执行方式、网络跟随或固定。旧记录保留旧限制。不得将旧可写标志或未选入的机器人自动提升为完全访问 |
| 排队、转交和换目录 | [待启动队列](../../../packages/host/src/features/taskplans/service.ts#L614)保存旧选项，[启动时](../../../packages/host/src/features/taskplans/service.ts#L895)仍用它匹配会话。[改上级](../../../packages/host/src/features/tasks/service.ts#L753)后已运行的子树可能保留原目录 | 配置变化时使旧排队快照失效，在检出完成和下发前重算。权限还须绑定管理根、祖先任职代次、持卡代次及实际检出身份。测试转走再转回、同路径重建和待办卡首次开工 |
| 恢复失败与交付权 | [执行主会话](../../../packages/host/src/store/execution-owner.ts#L4)优先取最早的合格会话，[交付入口](../../../packages/host/src/features/orchestration/service.ts#L943)只认该会话。旧会话留作历史却仍然有效时，新开的会话可能不能交付 | 明确交接主会话身份和提交权。保留旧对话只读，让新会话能交付，旧会话不能重复交付 |
| 未适配的渠道 | [DSH](../../../packages/host/src/runtime/dsh/dsh-runtime.ts#L680)提示旧原生会话不一定能收紧。切换完全访问时，[DSH](../../../packages/host/src/runtime/dsh/dsh-runtime.ts#L714)与[Antigravity](../../../packages/host/src/runtime/antigravity/antigravity-runtime.ts#L984)会处理等待中的审批。[Claude](../../../packages/host/src/runtime/claude/claude-runtime.ts#L691)切换失败存在仅记录日志的路径 | 首期不能可靠切换就停用该操作并给出新开或交接入口。所有渠道都不得借改变默认值批准旧命令，不得把保存成功显示为已生效 |
| 首发和回退 | [分期](execution-permissions.md#L267)把设置页归并和旧数据迁移排在第三批，前两批却承诺能改旧卡。[旧数据库版本检查](../../../packages/host/src/store/store.ts#L153)可能拒绝整个库，单独增加配置又不能保证旧服务读懂 | 原位置更名、旧主控四项兼容、旧卡迁移、协议版本门槛和不兼容时阻断接管须进首发。真实回归包含收紧权限后回退旧版本、接管和断线恢复 |

### 现状表需要更正

我在[现状表第 56 行](execution-permissions-audit.md#L56)和[方案第 212 行](execution-permissions.md#L212)把 Claude 的受管只读工作流概括为计划模式，表述有误。[实际适配器](../../../packages/host/src/runtime/claude/claude-runtime.ts#L1004)对主控及符合条件的受管只读卡使用 SDK `default` 配合[读取工具清单](../../../packages/host/src/runtime/claude/claude-runtime.ts#L1123)和[实时检查](../../../packages/host/src/runtime/claude/lead-policy.ts#L41)。普通 `plan` 会话另算。界面的权限名、会话存储值与原生运行时参数需要分栏说明。

## 4. 建议的修订顺序与复审条件

1. 单独修复机器人跟随自动审批时的联网撤销，保留上面的三组回归，并加上恢复、换人和变更后查询。
2. 修改授权预览和回执。明确固定与继承、允许主控写入的前提、命令网络、受影响名单，以及撤销后仍有效的授权。逐个重走第 2 节的六个场景。
3. 将来源、审批范围、撤权中状态、旧卡迁移和交付权交接写入第一版。把命令权限与业务授权分开。完全访问能影响本机账号可访问的其他文件，即使 Studio 没有额外开放插件或发送接口。
4. 复审 SuperCards 的主流程。浏览器出错旁直接给出本卡原因及“申请单次复测”入口，默认仅选当前卡，明确扩大范围后才选三张或整棵树。原卡负责提交可审批命令。没有可用请求时给出具体阻塞原因。验证驱动启动、Chrome 通信、正式页面、实际点击和证据回传，并核对同批未选卡与其他项目权限没有变化。

本轮评审没有执行真实命令放行、远程设备操作或游戏验收。旧测试通过只能说明原有覆盖项符合既有行为。新增的联网撤销断言已失败，需要独立修复后复测。
