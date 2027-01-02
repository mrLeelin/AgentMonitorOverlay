# AMO Studio 责任链与验收 UI 清单

2026-12-30 · 当前源码版 · [外层责任树与交付](../plans/done/responsibility-tree-handoff.md) · [责任链基础](../plans/done/responsibility-chain.md) · [改版前实测](../screenshots/studio/live-acceptance-20261230-0931/index.html)

这份清单按用户看到的界面组织。**四类入口共用一个责任链面板**。原会话负责展示请求详情，交付与验收弹窗负责核对版本和证据。个人设备使用自己的界面。团队工单仅列现有挂载点，上轮未测试其业务流程。

## 1. 从哪里进入

| 界面 | 能看到和操作什么 | 显示条件与去向 | 源码 |
| --- | --- | --- | --- |
| 新建任务页 | 勾选「本人验收」 | 完整新建页显示，弹窗模式隐藏。创建前即可指定总交付需要本人确认 | [newtask/NewTaskPage.tsx](../packages/ui/src/newtask/NewTaskPage.tsx)、[newtask/draft.ts](../packages/ui/src/newtask/draft.ts) |
| 本地任务页 | 会话标题区「责任链」，无会话时也有入口 | 普通任务、主控和执行卡都可查看。归档卡、远程副本不显示此本地入口 | [task/TaskPage.tsx](../packages/ui/src/task/TaskPage.tsx)、[task/SessionHead.tsx](../packages/ui/src/task/SessionHead.tsx) |
| 机器人工位 → 主聊天 | 从原聊天直接处理权限、计划、问题和业务决定，查看回执及交付 | 只在有效联系会话里展示正文。其他聊天可从顶栏待办回到原处 | [task/ContactRequests.tsx](../packages/ui/src/task/ContactRequests.tsx)、[task/TaskPage.tsx](../packages/ui/src/task/TaskPage.tsx) |
| 机器人个人聊天 → 创建任务 | 选择项目和专题，核对执行方式与目录 | 普通讨论不建卡。补充要求需选定目标，已正式交付的任务按原流程退回或重开 | [bots/LocalBotTicket.tsx](../packages/ui/src/bots/LocalBotTicket.tsx)、[bots/HomeWorkComposer.tsx](../packages/ui/src/bots/HomeWorkComposer.tsx) |
| 机器人回复条 | 点击主体打开原会话，箭头展开详情。「回复」复用底部输入框 | 可分别改变引用和收件人。转给现有任务时追加到该任务，送达回执可定位目标 | [bots/BotRequests.tsx](../packages/ui/src/bots/BotRequests.tsx)、[bots/BotReplyComposer.tsx](../packages/ui/src/bots/BotReplyComposer.tsx) |
| 机器人群聊 | 从选中回复发起工作，打开「责任链」，在群里追加要求 | 同一群可管理多项工作。处理审批、问题时不会把内容发到群里 | [bots/BotGroupChat.tsx](../packages/ui/src/bots/BotGroupChat.tsx)、[bots/GroupWork.tsx](../packages/ui/src/bots/GroupWork.tsx) |
| 团队工单 → 机器人对话 | 底部「责任链」 | 已关联任务且未归档时显示。业务验收沿用工单流程 | [teamtasks/PlaneBotConversation.tsx](../packages/ui/src/teamtasks/PlaneBotConversation.tsx) |
| 顶栏 → 待你处理 | 按根任务合并提醒，点工作打开当前联系入口 | 点击时重新读取转交关系。找不到合适入口时回到任务 | [shell/TopBarActivity.tsx](../packages/ui/src/shell/TopBarActivity.tsx)、[shell/topBarActivityModel.ts](../packages/ui/src/shell/topBarActivityModel.ts) |
| Focus、会话通知、快捷入口 | 从待办、问题或异常跳回工作台 | 依据任务与当前管理关系定位，已经打开的工作避免重复打扰 | [focus/FocusApp.tsx](../packages/ui/src/focus/FocusApp.tsx)、[focus/managedAttention.ts](../packages/ui/src/focus/managedAttention.ts)、[lib/sessionNotify.ts](../packages/ui/src/lib/sessionNotify.ts)、[shell/WorkbenchShortcuts.tsx](../packages/ui/src/shell/WorkbenchShortcuts.tsx) |

入口路由由 [App.tsx](../packages/ui/src/App.tsx) 和 [task/responsibilityNavigation.ts](../packages/ui/src/task/responsibilityNavigation.ts) 协调。任务页按工单、机器人、普通任务的顺序确定入口身份。**交办入口**保留最初来源，**目前联系**指现在接收提醒的位置，**直属主控**负责验收下级交付。三者可能不同。

### Focus 浮窗

普通任务和总主控按任务显示。机器人聊天、团队和工单各按当前联系入口合并，工单沿用自己的编号。持卡人、协作机器人和子会话不另占一行。转交后重新定位，入口失效时保留原任务入口。旧的下级置顶也跟随顶端显示。

运行中按独立工作计数，同一次机器人接力的多个步骤只算一次。「需要你」和任务栏角标逐项统计本人请求，包括建卡前的团队确认和已交付版本的补验。等待外部发起人只显示状态。未读聊天和交付版本另计。点击多待办行仅展开请求，选中后打开对应会话或责任链。个人授权仍在原有权限范围内处理。

## 2. 责任链面板

主组件 [task/ResponsibilityHub.tsx](../packages/ui/src/task/ResponsibilityHub.tsx)，窗口和分栏由 [task/ResponsibilityDialog.tsx](../packages/ui/src/task/ResponsibilityDialog.tsx) 管理。标题栏可切换「上方关系图」和「左侧分工树」，两种布局共用当前选中项和工作草稿。详情区较窄时改用「交付速览」「流转时间线」两个页签，各区块按当前工作状态出现。

| 区域 | 控件与内容 | 交互和状态 |
| --- | --- | --- |
| 入口按钮 | 责任链、待处理数量、异常图标 | 有待办显示数量，仅有异常时显示提示图标。窄栏可收起文字 |
| 标题栏 | 项目、工作总数、待处理数、布局切换、收起或展开分工、最大化、关闭 | 拖动标题栏移动窗口，双击最大化或还原。支持读取中、空列表、读取失败和重试 |
| 尺寸与分栏 | 拖动四边和四角，拖动分隔线调整关系图高度、分工树宽度和时间线宽度 | 右下角和分隔线支持方向键，按住 Shift 加大步长。双击恢复默认尺寸。布局选择、位置、尺寸和分栏偏好保存在本机 |
| 上方关系图 | 在图内滚动鼠标滚轮，以指针为中心缩放。拖动空白处平移 | 点比例恢复 100%，点「显示完整关系图」查看全图。收起后仍可横向切换工作 |
| 左侧分工树 | 按群组、机器人、实际请求和独立工作纵向展示，滚轮上下浏览，支持逐项折叠或全部展开 | 窄窗口中选中工作会收起侧栏。两种布局都将主控和全部下级合计为一项工作，咨询另计，关联任务的交办不重复计数 |
| 流转时间线 | 任务创建时间、交办要求、当前执行人、各版提交和最近更新 | 只列当前入口能看到的同一任务的交付，点击历史版可查看原版。最近更新沿用任务或会话更新时间 |
| 交办信息 | 工作标题、交办入口、目前联系、打开对应入口 | 发生转交后可对照原入口和现入口。具备跳转条件时提供链接 |
| 单次操作进度 | 正在执行、操作未确认成功、核对原会话、知道了 | 原申请被处理后仍保留进度和错误。关闭提示不会重试操作 |
| 等你处理 | 按来源列出审批、操作、问题、计划、决策 | 每张卡显示项目、任务、原会话入口。具体操作见第 3 节 |
| 进入主控系统 | 分工、层级、执行者、角色、项目、状态和异常原因 | 折叠或展开下级，点击任务标题定位对应会话。机器人显示头像和姓名，模型显示图标和思考等级 |
| 最近回复 | 最近一次工作回复、进入原会话 | 没有正式成果时展示可用的回复预览 |
| 交付速览 | 当前版本正文、验证记录、查看交付与验收、补验本版交付 | 同一任务、提交会话和版本匹配时复用交付阅读器的正文与文件链接。没有可用正文时显示摘要，依据报告状态选择只读、人工验收或补验 |
| 追加要求 | 输入框、发给负责人、重新开工并追加要求、确认重开并发送 | 最多 6000 字，空白不可发。切换分支时按任务和接收版本保留本次弹窗里的草稿，关闭后清空。已完成工作须确认重开。部分群任务回群追加 |
| 验收方式 | 完整新建任务页可选本人验收 | 责任树不逐项切换。已有要求和团队工单规则保留 |
| 转交联系入口 | 可选目标、转交原因、确认转交 | 原因必填，最多 500 字。只改变联系位置，不更换执行者或授予权限 |
| 审批与答复记录 | 申请时间、任务、类型、结果 | 展开加载，支持重试。点击一行回原会话核对详情 |
| 转交记录 | 时间、目标类型、当时的名字、头像与原因 | 后续改名不覆盖转交时记录 |
| 更换负责机器人 | 更换负责机器人 → 换任或持卡交接弹窗 | 按主控任命或普通持卡分别处理，保留原入口和历史 |
| 派工与验收记录 | 主控、下级交付、待验收数、问题与管理通知 | 展开复用工作流组件。可进入对应版本或任务 |
| 调整当前任务的直属主控 | 管理关系选择 | 在有合适主控或已有直属主控时提供。改变谁验收该卡 |

任务专属的换任、派工和管理关系控件另见 [bots/LeadLifecycle.tsx](../packages/ui/src/bots/LeadLifecycle.tsx)、[task/HolderTag.tsx](../packages/ui/src/task/HolderTag.tsx)、[task/TaskManagement.tsx](../packages/ui/src/task/TaskManagement.tsx)、[task/TaskWorkflow.tsx](../packages/ui/src/task/TaskWorkflow.tsx)。机器人、群聊、工单入口不一定显示这些控件。

## 3. 请求卡和原会话

统一容器 [task/ResponsibilityRequests.tsx](../packages/ui/src/task/ResponsibilityRequests.tsx)。处理结果写回提出请求的会话。重复点击、已转交或已过期的操作应提示重新核对。

| 类型 | 用户可做的事 | 复用界面 |
| --- | --- | --- |
| 原生权限审批 | 核对命令、理由和范围，允许或拒绝当次申请 | [chat/Transcript.tsx](../packages/ui/src/chat/Transcript.tsx) 中的 ApprovalCard |
| 主控单次操作 | 核对暂存、本地提交、快进合并、推送到远端或 Chrome 验收，确认或拒绝 | [chat/LeadOperationCard.tsx](../packages/ui/src/chat/LeadOperationCard.tsx) |
| 模型问题 | 选择答案、填写补充内容、提交，按卡片能力跳过或关闭 | [chat/questions/QuestionCard.tsx](../packages/ui/src/chat/questions/QuestionCard.tsx) |
| 计划待审 | 阅读计划，填写修改意见后退回，或在无修改意见时同意计划并开工 | [task/ResponsibilityRequests.tsx](../packages/ui/src/task/ResponsibilityRequests.tsx) |
| 业务决策与协作提问 | 从当前入口作答。转交后旧聊天保留历史，新问题到新入口 | [collab/DecisionPanel.tsx](../packages/ui/src/collab/DecisionPanel.tsx) |
| 排队消息与重发 | 查看等待、失效、未发送和未确认送达。恢复原范围后重发原消息 | [chat/Transcript.tsx](../packages/ui/src/chat/Transcript.tsx)、[task/Thread.tsx](../packages/ui/src/task/Thread.tsx) |

单次操作包含「待你确认、正在执行、已完成、已拒绝、未确认成功、已过期、已撤回」七种状态。重启后结果不明确时留在原会话核对，不自动重放。异步答复只有在收到相应回执后才结案。

## 4. 交付与验收

任务、机器人聊天与群聊从交付卡或顶部记录进入同一份交付。列表支持按项目、任务、提交人搜索和筛选待验收、未读。主控工作流按本版引用的下级交付 ID 展示证据，避免混入后续的修改。

工单对话与任务入口复用交付目录、字号和版本对照，编号取自猩球原单。查看历史版不会切换实际验收对象。查代码时，验收快照沿用服务端区分的正式文件与验收专用文件，在项目原目录执行的工单只展示该版记录的文件编辑。工作区批注和快照只读模式分别标明。责任链的关系图与时间线跟随工作台当前皮肤。

| 界面 | 主要内容和动作 | 源码 |
| --- | --- | --- |
| 顶部左胶囊 | 任务显示会话和模型设置，机器人显示身份和聊天类型，群聊显示成员及团队信息 | [任务](../packages/ui/src/task/SessionHead.tsx) · [机器人](../packages/ui/src/bots/BotChatHeader.tsx) · [群聊](../packages/ui/src/bots/BotGroupChat.tsx) |
| 顶部右胶囊 | 责任链待办和待验收分开计数。单项任务直达交付。列表中点正文打开详情，点右侧箭头回到对应聊天并高亮该版交付卡，必要时加载更早的对话 | [交付入口](../packages/ui/src/task/DeliveryInbox.tsx) |
| 聊天交付卡 | 按提交回合或时间展示摘要、产出、检查数、退回修改与查看交付。重新提交保留旧版只读入口。群聊仅本人可见 | [聊天定位](../packages/ui/src/chat/deliveryTimeline.ts) · [交付卡](../packages/ui/src/task/DeliveryInbox.tsx) |
| 交付与验收弹窗 | 交付摘要、验证记录、逐项条件、阻断原因、下级证据、产物及可用的变更信息 | [task/RootDeliveryReview.tsx](../packages/ui/src/task/RootDeliveryReview.tsx)、[task/RootDeliveryEvidence.tsx](../packages/ui/src/task/RootDeliveryEvidence.tsx) |
| 本人验收 | 查看当前版本，确认完成或填写原因退回修改。独立任务回提交会话，主控任务回现任主控。确认前显示接收人、模型和执行目录，可附最多 10 张图片。目标变化须重新核对 | [task/RootDeliveryReview.tsx](../packages/ui/src/task/RootDeliveryReview.tsx)、[task/DeliveryReturn.tsx](../packages/ui/src/task/DeliveryReturn.tsx) |
| 同版补验 | 列出依赖该版本的工作，核对后确认补验。依赖变化时重新读取 | [task/RootDeliveryReview.tsx](../packages/ui/src/task/RootDeliveryReview.tsx)、[task/prerequisites.ts](../packages/ui/src/task/prerequisites.ts) |
| 历史交付 | 切换版本，查看原证据和确认记录。重开后保留原版只读记录 | [task/RootDeliveryReview.tsx](../packages/ui/src/task/RootDeliveryReview.tsx) |
| 主控工作流 | 展开下级报告、管理通知、问题和交付结果，检查退回及复验 | [task/TaskWorkflow.tsx](../packages/ui/src/task/TaskWorkflow.tsx)、[bots/LeadWorkflow.tsx](../packages/ui/src/bots/LeadWorkflow.tsx) |
| 群内工作与验收 | 从群工作卡查看进度、进入对应任务或打开复用的验收窗口 | [bots/GroupWork.tsx](../packages/ui/src/bots/GroupWork.tsx)、[bots/BotGroupChat.tsx](../packages/ui/src/bots/BotGroupChat.tsx) |

| 状态 | 对本人意味着什么 |
| --- | --- |
| 自动核对中 | 等待提交回合结束并核对依据。暂不产生本人待验收提醒 |
| 需关注 | 原回合中断、证据缺失、操作结果未确认或归属变化。回原会话核对 |
| 待直属主控验收 | 下级报告由其直接上级处理，不计入本人终验 |
| 已交付 | 本地自动核对完成。没有本人签字，不自动获得发布或续办授权 |
| 待本人验收 | 查看当前报告，决定确认完成或退回修改 |
| 等待补验 | 后续任务需要当前版本的正式签收，确认后再核对依赖 |
| 已验收 | 查看签收主体。下级由主控验收，总交付本人确认才写本人记录 |
| 已退回或重开 | 原版留存，修改后重新提交，按新版本核对 |

## 5. 联动界面

| 位置 | 跟随变化的内容 | 源码 |
| --- | --- | --- |
| 看板、任务导航 | 主控树、任务归属、待审和完成状态、下级进度 | [board/Board.tsx](../packages/ui/src/board/Board.tsx)、[board/leadTree.ts](../packages/ui/src/board/leadTree.ts)、[board/navTasks.ts](../packages/ui/src/board/navTasks.ts) |
| 专题画布 | 任务节点和工作流状态。画布连线不授予审批权限 | [canvas/task-flow.ts](../packages/ui/src/canvas/task-flow.ts) |
| 机器人活动与办公室 | 工作提醒、交付摘要、验证记录、打开原任务。区分自动交付与人工验收 | [bots/BotActivity.tsx](../packages/ui/src/bots/BotActivity.tsx)、[bots/office/evidence.ts](../packages/ui/src/bots/office/evidence.ts) |
| 切换电脑 → 跨设备待处理 | 按设备进入对应任务。自动核对期间隐藏该项误提醒，普通待审仍可见 | [devices/DeviceSwitch.tsx](../packages/ui/src/devices/DeviceSwitch.tsx)、[devices/desktopModel.ts](../packages/ui/src/devices/desktopModel.ts) |
| 远端任务 → 交付与决策 | 核对报告和可操作权限，具备验收授权时可确认或退回 | [devices/DesktopTask.tsx](../packages/ui/src/devices/DesktopTask.tsx)、[devices/TaskInfo.tsx](../packages/ui/src/devices/TaskInfo.tsx) |
| 远端会话与待办卡 | 普通任务按授权回答或审批。电脑专属任务提示回工作电脑，允许编辑草稿，禁止发送 | [devices/Conversation.tsx](../packages/ui/src/devices/Conversation.tsx)、[devices/Content.tsx](../packages/ui/src/devices/Content.tsx)、[devices/useDevices.ts](../packages/ui/src/devices/useDevices.ts) |
| 配对端机器人设置 | 新建和换渠道默认只读，原渠道改名保留权限 | [devices/Robot.tsx](../packages/ui/src/devices/Robot.tsx) |

## 6. 对照截图

### 责任树与单聊改版

以下来自本机隐藏 Electron 测试，使用隔离数据和模拟模型。当前版本和历史版本的交付、审批及回复都通过正式界面操作。[本机截图对照页](../screenshots/studio/rc-1230/index.html) · [逐项复核记录](../screenshots/studio/rc-1230/verification.md)

| 操作 | 截图 |
| --- | --- |
| 原聊天处理审批 | [改前](../screenshots/studio/rc-1230/before-home-approval.png) · [改后](../screenshots/studio/rc-1230/home-approval.png) · [切到临时聊天](../screenshots/studio/rc-1230/other-chat.png) · [回执](../screenshots/studio/rc-1230/approval-receipt.png) |
| 责任树 | [改前](../screenshots/studio/rc-1230/before-tree-approval-light.png) · [改后](../screenshots/studio/rc-1230/tree-approval-light.png) · [窄窗口](../screenshots/studio/rc-1230/tree-narrow.png) · [进入主控系统](../screenshots/studio/rc-1230/inside.png) |
| 独立交办 | [改前](../screenshots/studio/rc-1230/before-independent.png) · [自动交付](../screenshots/studio/rc-1230/independent.png) · [指定原任务](../screenshots/studio/rc-1230/continue.png) · [只读目录确认](../screenshots/studio/rc-1230/confirm-project.png) |
| 退回和再交付 | [退回第一版](../screenshots/studio/rc-1230/return-independent.png) · [收到意见](../screenshots/studio/rc-1230/return-message.png) · [第二版待验收](../screenshots/studio/rc-1230/return-v2.png) · [第一版只读](../screenshots/studio/rc-1230/return-history.png) · [第二版已验收](../screenshots/studio/rc-1230/return-accepted.png) |
| 回复和转交 | [选择收件人](../screenshots/studio/rc-1230/reply-options.png) · [引用并发给任务](../screenshots/studio/rc-1230/reply-task.png) · [咨询记录](../screenshots/studio/rc-1230/reply-tree.png) · [记忆保存回执](../screenshots/studio/rc-1230/memory.png) |

### 左右胶囊与交付卡

| 入口 | 当前工作台截图 |
| --- | --- |
| 任务 | [提交后继续聊天](../screenshots/studio/delivery-task-continued.png) · [退回后提交第二版](../screenshots/studio/root-delivery-notice-dark.png) |
| 机器人 | [主聊天](../screenshots/studio/bot-capsules-home.png) · [交付列表](../screenshots/studio/bot-capsules-inbox.png) · [确认完成](../screenshots/studio/bot-capsules-accepted-light.png) |
| 群聊 | [两项交付与后续消息](../screenshots/studio/delivery-group-continued.png) · [待验收列表](../screenshots/studio/delivery-group-inbox.png) · [窄窗口](../screenshots/studio/delivery-group-narrow.png) |

以上来自独立测试工作台。任务等待本人验收期间的普通追问保留原版，明确退回后才重新交付。顶部待办数量与待验收数量分开显示。

### 早期责任链验收

现场图来自真实工作台、Chrome 和实测专题的独立只读视图。其他交错操作使用临时工作台和受控模型。截图保存在本机验收目录，仓库副本可能不含这些图片。

| 场景 | 图片 |
| --- | --- |
| 真实任务 | [审批](../screenshots/studio/live-acceptance-20261230-0931/01-approval.png) · [Chrome 原图](../screenshots/studio/live-acceptance-20261230-0931/02-browser-result.jpg) · [最终交付](../screenshots/studio/live-acceptance-20261230-0931/04-final.png) · [派工与验收](../screenshots/studio/live-acceptance-20261230-0931/05-workflow.png) |
| 追加和答复 | [排队](../screenshots/studio/live-acceptance-20261230-0931/verified-b-2-held.png) · [失效](../screenshots/studio/live-acceptance-20261230-0931/verified-b-2-expired.png) · [未发送](../screenshots/studio/live-acceptance-20261230-0931/d-final-03-initial-response.png) · [迟到确认](../screenshots/studio/live-acceptance-20261230-0931/verified-b-6-confirmed.png) |
| 转交 | [确认](../screenshots/studio/live-acceptance-20261230-0931/f-09-02-transfer.png) · [旧入口](../screenshots/studio/live-acceptance-20261230-0931/f-09-03-history-only.png) · [新入口](../screenshots/studio/live-acceptance-20261230-0931/f-09-04-current-inbox.png) · [改名后历史](../screenshots/studio/live-acceptance-20261230-0931/d-final-17-restored.png) |
| 交付异常 | [中断](../screenshots/studio/live-acceptance-20261230-0931/a-01-interrupted.png) · [操作失败](../screenshots/studio/live-acceptance-20261230-0931/12-failure.png) · [同版补验](../screenshots/studio/live-acceptance-20261230-0931/a-04-confirm-original.png) · [依赖变化](../screenshots/studio/live-acceptance-20261230-0931/a-07-stale-expanded.png) |
| 机器人 | [原聊天](../screenshots/studio/live-acceptance-20261230-0931/d-final-08-original.png) · [办公室自动交付](../screenshots/studio/live-acceptance-20261230-0931/c-fixed-14-office-auto.png) · [人工验收](../screenshots/studio/live-acceptance-20261230-0931/c-fixed-14-office-human.png) |
| 个人设备 | [核对中](../screenshots/studio/live-acceptance-20261230-0931/c-fixed-13-auto-inbox.png) · [普通待审](../screenshots/studio/live-acceptance-20261230-0931/c-fixed-13-ordinary-inbox.png) · [签收](../screenshots/studio/live-acceptance-20261230-0931/c-fixed-13-human-accepted.png) · [受限审批](../screenshots/studio/live-acceptance-20261230-0931/13-computer-only.png) · [普通答复](../screenshots/studio/live-acceptance-20261230-0931/13-ordinary-question.png) |

## 7. 界面回归入口

- [责任链与原会话](../e2e/studio/responsibility.spec.ts)覆盖跨层申请、拒绝、群工作恢复、异常回执和本人验收。
- [交付切换与补验](../e2e/studio/responsibility-filing.spec.ts)覆盖中断、历史签字、补验和依赖。
- [本地聊天开单](../e2e/studio/local-bot-ticket.spec.ts)、[群内交办](../e2e/studio/bot-group-work.spec.ts)覆盖来源与回跳。
- [人工验收](../e2e/studio/user-review.spec.ts)、[重开](../e2e/studio/root-completion.spec.ts)覆盖版本、退回、拖动及历史记录。
- [设备配对与权限](../e2e/studio/devices.spec.ts)覆盖跨端审批、答复、连接恢复和草稿。
