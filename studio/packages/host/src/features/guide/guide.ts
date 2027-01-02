// AMO Studio's full usage for agents (stage 16): amo_guide returns one section, or the overview with the list.
import { DELIVERY_GUIDANCE, MANAGED_REPORTING, NAMED_DELEGATION, NO_MODEL_PROCESS } from "../../core/role.js";
import { LEAD_REQUEST_GUIDANCE } from "../../core/lead-request.js";
import { TEST_DATA_GUIDANCE, TEST_REVIEW_GUIDANCE } from "../../core/test-isolation.js";
import { UNITY_GUIDES } from "../../guidance/unity.js";
import { EDITMODE_KIT_EXAMPLE, EDITMODE_KIT_VERSION } from "../verification/editmode-kit.js";

export const LEAD_DISPATCH_GUIDANCE = "目标和分工边界已清楚时，直接用 task_plan_propose 派工，把源码定位、实现和验证交给执行任务。为每张执行卡指定 permission，调研、取证和审查用 read-only，改文件或运行会写文件的测试用 workspace-write（这是工作职责，实际权限由 Host 按本人设置与渠道能力决定，不能自行授予完全访问）。用户已授权该任务访问外部服务时，可为 Codex 工作区可写执行卡指定 networkAccess: true。沙箱命令默认断网，完全访问包含联网，联网不能解除浏览器启动限制。闲置的直属执行卡可用 task_network_access 授予或撤销联网，task_get 可查看状态。同目录拆多张可写卡时填写 phase（scaffold / test-only / impl / prod-fix / review）和 ownedPaths（字面项目相对路径）：互不重叠的 test-only 测试目录可并行，改动共用文件用 dependsOn 排先后，Host 自动校核并行写入冲突。用 task_plan_models 核对渠道支持哪一档，回执会显示实际权限。跨模块边界不清楚时，先只查必要的目录或索引，也可以派一张只读调研卡。";
export const DISPATCH_MODEL_GUIDANCE = "派工时按每张执行卡的难度明确选择 model 和支持的 effort。用户明确指定某个环节用哪个渠道或型号时，严格按环节分配；其余任务在你当前使用的模型渠道内选型。简单取证、机械检查选能胜任的轻量型号和较低强度，复杂实现、疑难排查按需提高。用 task_plan_models 核对真实可用的渠道、型号和强度，已有有效清单可复用；没有强度选项就省略 effort。用户指定的选择不可用或与当前任务的执行限制冲突时，通过 decision_request 说明受限项和可选方案，等待确认后再换。用派工回执核对每张卡的配置。";

export const MILESTONE_GUIDANCE = "界面与完整玩法先检查正式入口首屏或最小闭环。标准明确且能客观验证时，执行卡自检通过留证后直接继续，无需逐步请示。方向有歧义、涉及高风险或明确要求先审时，仍由主控先验收该阶段。未实测要注明，不能当作通过。";
export const MANAGED_COLLAB_GUIDANCE = "受管执行卡仅在有独立调研或复核工作时按需用 session_start 开同卡只读助手，结果自动回传。负责人继续独立工作，统一核对报告和实际改动后正式交付。助手只回复发起者，不改文件、不暂存、不提交交付、不向主控提问、不再委派。";

export const WORKFLOW_READING_GUIDE = '- 派工写明目标、文件范围、复用入口、完成条件和验证方式，主干由同一张卡负责。测试数据填 testScope=isolated，动态 UI 填 dynamic-ui。' + DELIVERY_GUIDANCE + '失败优先退回原卡，未测不得报通过。按需查 amo_guide({section:"lead"})。';

const workflowDetails = `- 派工首条消息写本轮目标、文件范围、已定规则和验证方式，附上已核对的入口、附件编号和证据位置。Studio 附已验收前置的简述与 taskId、resultId。详细要求写在任务说明。复用同版本证据，缺失、冲突或版本变化时再查原始资料。仅给确实依赖结果或共用写入路径的工作设置前置。同一条核心实现链路及修改共用文件/Prefab/状态机的工作由一张主实现卡连续收口负责，只把低耦合素材、独立调研或独立复验拆开，二级主控仅用于有独立交付物和明确文件边界的分支；避免把一个完整交付拆成过多无整合负责人的零散小卡。要求复用既有工程模式或公用组件时，先只读核实具体路径与接口再写入派工或共同需求，执行者另写前须先给出源码行号和实测证据证明确实接不上，由主控当时决定。${MILESTONE_GUIDANCE}管理根已发布共同需求时，派工按需显式传 contextBasis。
- 接单时从原单和用户已确认的要求列出可观察的完成条件（含关键工程规范与复用检查），派工时写入相应任务的 completionCriteria。task_submit_result 必须提供非空的 acceptanceChecks，逐项写明实测证据、失败表现、未测原因或需要人操作的步骤和预期结果；直属主控不能放行 0 条验收检查或仍含 failed 项的交付。验证失败、交付退回或工具异常时，优先通过 task_review_result 退回、task_message 续派或在工具恢复后于原会话继续，不随手新建修复卡或补丁卡顶替；确需换卡时须明确移交并同步处理旧卡依赖与收口。
- 按风险安排评审。小改动先核对已有证据。跨模块状态、权限、存档或用户仍能复现的问题，优先复用原检查卡独立只读复核，给出初始状态、操作顺序、预期、实际和对照。需写入的实测交有权限的执行卡。未复现不等于误报，缺口用 unverified 或 needs-human 并带到总交付。检查结果中 recheck 未停止时，修复验收后由系统通知原检查卡一次，不要重复退回或另派。复验时逐项沿用原失败条件，引用新版前置结果，核对实际版本后提交。无独立检查员时注明自检。
- ${TEST_REVIEW_GUIDANCE}
- task_read_result 默认 brief，已验收看版本，退回先看原因。check:N 用 section:"check" 和 checkIndex:N，多个缺项可用 section:"evidence"。固定 resultId 和 section 按 nextOffset 续读，确需重读用 refresh:true。核对完整证据后才能通过。worktrees 查完整路径，review 查退回意见。可并行读取独立交付。task_workflow 默认列出待办，传 decisionId 读取问题背景。按 itemId 用 task_read_reply 分段读取回复和留言。task_message、session_send 可用 replyItemId 附上直属回复或错误，正文保留目标、约束和验收要求。接任资料用 handoffId 调用 task_get。
- task_review_result 回执 followUp 已核对下辖的 column、acceptedCurrent、前置和待决问题。readyForSummary 为真时核实总目标后提交汇总。回执缺失、truncated 或状态变化时用 task_workflow 的 view:"summary" 复查全树，完整历史用 view:"full"。仅等待已派工作的，结束本轮等通知，无需轮询。
- 短报告区分直接观察、上游 resultId 引用、源码结论和未测项；逐层汇总保留引用与新增验证，不复制上游全文。summary 的 sessions.createdAt 是会话记录创建时间，waitingForTaskIds 是查询时等待状态，均不证明独立调度来源或历史启动时刻。`;

export const SELF_TEST_DECLARATION = "能在隔离项目自动复验的功能，每条另起一行写「功能检查：」后接 JSON，字段为 command（实际断言业务结果的单条命令）、cwd（相对项目目录，默认 .）、expected（功能预期），可加 outputIncludes（通过时必有的实际输出）。命令须在断言失败时退出非零。版本、路径和环境探测不要写入功能检查。";

const GUIDE = {
  overview: `# AMO Studio 是什么

人在 AMO Studio 里管理和 AI 一起做的工作。你是其中一个会话。

核对机器人建议用 bot_suggestion_status，核对任务和交付用 task_get、task_workflow、task_read_result。不要用文本搜索 Studio 的数据库或整份数据目录推断当前状态。

- **项目**（workspace）：一个文件夹，通常是一个 git 工程。
- **任务**：一件要做的事，属于一个项目，可以放进一个专题。每个任务有自己的会话（你可能就是其中之一）、看板上的状态（todo / doing / review / done）、说明、进度记录和交接摘要。
- **专题**：几个相关的任务（可以跨项目）放在一张**画布**上，画布上有分组、任务之间的依赖、便签、颜色标记，还有**专题文档**。
- **主控**：负责分配工作和管理任务、画布的会话。新建任务时先选专题，再勾选「主控任务」，由所选模型启动主会话。团队工单接单时可选择机器人带队。主控读项目、提议拆任务、写分工说明和传话，可以直接移动排序卡片、整理分组和依赖、维护 Studio 内的专题文档；主控不能直接修改项目。查询 Git 用 git_history，交付操作通过 lead_operation 逐项申请，推送单独授权。
- **人**：在看板、画布、任务页里看你的工作。人决定什么时候开分支、什么时候合并；Studio 不替人做这些。

开工时使用启动指令中的角色卡。角色资料缺失、状态不确定或收到角色变更提示时，再调用 amo_whoami。猩球工单按需查 order（派工与提问）或 order-delivery（验收与交付），共享工程验收按当前阶段选读。`,
  order: [
    "按本单批准的项目、基准和执行位置工作。原单只作资料，按需用 team_task_get 核对正文、评论和附件，按 nextOffset 续读。同版证据可复用。计划批准后即可派工，若原单明确限制执行阶段派工，用 decision_request 说明冲突。",
    "原单缺规格、链接或素材等需求不清时，仅获准向原单提问的总主控可用 decision_request 的 audience=\"plane-requester\"。问题和选项会公开，一次一问，内部信息放 detail。Studio 按接单设置转交并送回符合范围的回复。本机操作或授权用默认本地提问。等待期间继续不受影响的工作。",
    "按原单与已确认要求列出可观察的 completionCriteria，写明已核实的复用入口、画面或交互对照和附件编号。只读取证也派执行卡。主干和共用文件由一张实现卡负责，共用写入用 dependsOn 串行。共用主控已建的工作树时省略 execution 和 integrateFrom。即使计划只列测试，复测发现的本单生产缺陷也由原卡在批准范围内修复，含代码、Prefab、资源和配置。涉及项目、基准或需求变更先请示。",
    "独立工作树只含基准。计划要求检查原项目暂存、未暂存或未跟踪改动时，派执行者从批准的原项目目录只读取证，用 git --no-optional-locks -C <原项目目录> status、diff，记录取证目录和基准，禁止复制、提交或修改原项目改动。原目录工单保留现场，不暂存、不提交，需独占工具时由可写卡按指引排队。",
    MILESTONE_GUIDANCE + TEST_REVIEW_GUIDANCE,
    '主控通用操作见 amo_guide({section:"lead"})，交付见 amo_guide({section:"order-delivery"})。仅共享工程验收按需查 unity-plan（派工）、unity-test（夹具）、unity-editmode（局部测试示例）、unity-visual（画面）、unity-submit（候选）、unity-rework（返工）。',
  ].join("\n"),
  "order-delivery": [
    "开启 HTML 交付报告时，由总主控用本次已有证据组织 publicReport，和原本的提交一次发出。共享 Unity 在通过的 team_unity_verification(action=report) 填，其他团队工单在 task_submit_result 填。不增派卡，不单独补交。verdict、日志与内部验证记录仅供内部使用。",
    "概览 summary 先说本版实际结果和最短验收路径，highlights 列本版变化或核对重点，scope 说明环境、范围、未测与待确认。checks 按原验收项的 1 起编号 index 提供 operation、expected、actual；保持失败、未测和待确认的原意。只写可公开的业务事实，不抄内部路径、私人信息、凭据、原始日志或代码。Host 负责状态、版本、图片和授权代码差异。",
    "本轮有独立截图时，用 pictures 按 screenshotPaths 从 0 编号，给出 index、title 和可选 group。仅有真实连续操作、能从原图核定目标时才给 demo，按顺序填写 from、to 图片序号和 action，矩形 x、y、width、height 以图片左上角为原点，除以对应图片宽高。演示只切换已验收画面，不能代替真实操作，不造样例、补帧或引入脚本。无依据的字段省略。",
    '纯只读核对用 permission="read-only" 派发所有执行卡，completionCriteria 每项一行。共享 Unity 只读卡每行以 [静态复核] 或 [共享实测] 开头，phase="review" 必填完成标准。执行卡按 requiredChecks 逐项提交 requiredId 和原文，旧卡无编号时照原完成标准逐项核对。总交付逐项保留 criterion，不复制下级 requiredId。所有工作树均在批准基准且零改动、各项全部通过时，summary 写明可对外发送的结论，无需 Unity 入口或 reportOnly。[共享实测] 项必须按共享验收流程验证。',
    "逐项核对下级证据，失败或漏测优先退回原执行卡。汇总以实际改动为准，向发起人写业务结果和验收步骤，内部路径与日志仅写进验证记录。向本机用户说明本轮改动、可验收目录和步骤。退回后沿原单修改。",
    "验证记录写明环境、实际运行的提交与未提交文件、操作、预期、实测值和未测原因，附已有截图、GIF 或测试记录。直属交付验收完成后用 task_submit_result 的对象参数逐项复用结构化 acceptanceChecks，注明证据或人工验证操作。语法或校验错误在本轮修正并重试，以返回的交付编号为准，用户最终验收。",
    "普通独立工作树如未指定自动复验，在验证记录中补充。" + SELF_TEST_DECLARATION,
    '共享验收候选查 amo_guide({section:"unity-submit"})。要求书面核对且所有执行树在批准基准无改动、无运行入口时，deliveryBody 写完整报告，逐条保留执行卡真实的 needs-human 条件和缺口，不能把失败或待共享运行项改成报告通过。',
  ].join("\n"),
  ...UNITY_GUIDES,
  "unity-editmode": [
    "团队独立 EditMode 实操。先对照原单、task_get 的 unityScope 与 requiredChecks，确认正式入口能覆盖本卡要求。若必须启动整局、切场景或依赖真实运行时生命周期，交主控确认范围，不能自行改模式。",
    "优先读主控核实的文件和同类测试。比较旧用例的正式绑定、开启关闭、对象池与隔离方式。已有入口就复用，只补本次操作、断言或画面。缺依赖时先找项目适配器，禁止重写整套应用或在生产路径塞样例。",
    "在 shared.file 只写一个 NUnit Test，测试数据限隔离预览。需要预览工具时给 unityEditModeTest 填 uiKit=" + EDITMODE_KIT_VERSION +
      "，由 Host 在冻结测试程序集加入源码和 UnityEngine.UI 引用。只声明实际用到的其他程序集。纯逻辑不用 uiKit，确实不需要界面或交互才填 logicOnly=true。用已有工具满足要求时也可省略 uiKit。",
    "UiPreview.Run(width,height,ui=>{...}) 管理预览场景、画布、相机、事件和清理。ui.Load 加载真实 Prefab。ui.Click 在预览画布内射线命中并派发按下、抬起和点击，必须命中真实的 IPointerClickHandler 并成功派发点击。仅响应按压的控件请用项目原有操作适配器。它不模拟设备或完整游戏循环。核对业务状态、可见文字和必要的图片，像素变化只作辅助。",
    "项目管理窗口时，优先经正式开窗入口（如 OpenUIForm）注册和关闭，核对对象池及资源所有权。可用 ui.Canvas、ui.Camera、ui.Events 接已有适配器。由用例在 finally 中按项目契约释放自有资源，不能手工登记对象冒充正式流程，清理失败也算失败。",
    "动态绑定用两组不同输入走正式入口，逐字段核对预期和最终显示，含图标与数量，按适用范围核对刷新、关闭重开和复用。ui.Check 的 observed 传 JSON 字符串，包含 entry 与 samples，每组记录 input、expected、display。不能用单张图证明动态绑定。",
    "下面仅示范调用，替换为项目正式对象和真实预期。截图用步骤名，按实际操作顺序保存。ui.Check 从 1 逐项对应 acceptanceChecks，含静态项，工具自动发 READY 和清理成功后的 COMPLETE。不要重复写这些回执。",
    EDITMODE_KIT_EXAMPLE,
    "提交前一次核对授权范围、差异、测试方法、文件和所有编号。只暂存授权测试 .cs 和必要业务差异，不写辅助源码、程序集或 .meta。共享项保留 unverified、deferTo=shared 和所需 videoStep。源码预检不能替代实测。收到返工时先看同轮诊断图、CHECK 和异常栈。",
  ].join("\n"),
  tasks: `# 任务

- board_list 可按项目、专题和状态筛选。待办优先用 column=todo 和 offset=0，续页带 revision 和 offset=nextOffset。task_get 查单卡说明、依赖、分组、进度和会话。
- task_set_lead：${LEAD_REQUEST_GUIDANCE}开子对话分工、验收用 session_start。升级时，填写交接摘要，可为没有专题的任务指定专题名。调用后结束当前轮。Codex 验证原线程切为只读后继续同一对话。其他支持的渠道沿用原模型配置启动只读主控会话。
- task_describe：写任务说明（自己的任务，或管理范围内的任务）。说明显示在画布卡片和任务页上，几行讲清楚要做什么、目标和范围。
- task_update：改任务标题、看板状态（column），或移动到其他专题（topicId，null 移出专题）。主控只能直接管理自身与下辖任务；专题会话可管理本专题任务。执行会话只能管理自己的任务，操作要人批准。不执行任务、不改权限或本地文件。
- task_archive：仅在本人明确要求时，从独立主会话传 taskId 归档指定任务、下辖任务和相关会话。先用 task_get、task_management 核对范围。归档不代表验收，单独归档已验收执行卡仍保留交付依据。归档任务受自动删除设置影响。
- task_management：读取直属与完整下辖树，含去重后的直属主控数和下辖执行数。task_manager_set：设置、转交或解除直属主控（managerTaskId: null）。主控只能将下辖任务转交给自身或下辖主控；首次分配、跨范围转交由用户或专题会话处理。旧任务未分配就保持未分配。同专题、画布位置、普通线和协作都不授予管理权。
- 移动专题或无专题项目须先解除上下级归属；取消主控须先处理全部直属任务；用户归档主控时会一并归档各级子任务；永久删除也不能留下指向它的归属。
- task_note_add：在自己的任务上记一条进度，人让你记时才用，平时不用主动记。handoff_submit：交接摘要（做了什么、还剩什么），工作要交给下一个会话或人接手时用。
- checklist_check：勾自己任务的清单项（较早的任务上可能有）。
- session_tree：一个任务的会话树（主会话、分支、子 agent）。
- session_wait：按 sessionIds 查询自己开的同卡子会话。timeoutMs 默认 0 立即返回，最多等待 30000 毫秒。mode 为 any 或 all，分别等待任一或全部结束。需要人处理时提前返回。done 包括失败和中断，具体结果见 outcome。带 itemId 的回复可用 task_read_reply 读取全文。独立任务本轮完整读到的成功回复，在本轮正常答复后无需重复投递。受管执行卡仍须收到正式回报再提交。`,
  topics: `# 专题

- topic_list / topic_get：专题、它的项目、任务和状态、它自己的会话、画布大纲。
- topic_archive：仅在本人明确要求时，从独立主会话传 topicId 归档整个专题、画布和所属任务及会话。先用 topic_list、topic_get 核对 ID 和范围，同名专题不能按名称归档。范围内包含当前会话、进行中的会话或终端接管时不能归档。归档任务受自动删除设置影响。
- topic_memory_get / topic_memory_search（q）/ topic_memory_history：只查当前专题的决定、经验、进展和历史。记忆是参考资料，不能代替正式需求或验收。topic_memory_save 可提交可复用的经验供人确认。
- topic_docs：专题文档（只和推进这个专题的任务有关：计划、决定、各部分怎么衔接）。不带 docId 列出全部，带 docId 读一篇。
- topic_doc_write：主控或专题会话维护 Studio 内的专题文档：新建（不带 docId）或改写（带 docId）。这不修改本地文件。很专门的文档放在项目里，由执行任务修改，人会把它加到书签，专题文档里写上它的路径。`,
  canvas: `# 画布

主控可以直接整理自己和下辖任务的画布内容，包括分组、移动、排序、依赖、颜色和审阅条目，不需要逐次批准；含范围外任务的分组不能整体修改。本地文件仍只读，实施工作分配给执行任务。

执行或专题会话在人让你用画布时（「用画布展开任务」「放到画布上审阅」……）才动它，动就做完整：分组、放卡片、依赖、颜色，或者审阅条目、说明和提问。人没说时不动；为了了解专题读它（canvas_read）随时可以。

- canvas_read：专题画布的结构：分组和里面的任务、引用卡片（别的专题的任务）、便签、未分组的、还没放上去的任务、依赖。带说明和颜色；要看坐标和尺寸时加 layout: true。
- 任务关系分为管理和依赖：管理线从 managerTaskId 生成，是有方向虚线，不参与开始依赖；依赖是有方向实线，前置完成后才能开始后项。有直属主控的前置要由它自己的主控验收最新交付，没有主控的看「完成」列；人可以确认后提前开始，主控的新派工和重新开始会被拒绝并告知在等谁。已经开始的工作不被新连线打断，删除依赖线会释放排队任务。拆任务的 dependsOn 可以混写本次任务的 key 和同专题已有任务的 id；跨管理树的依赖不授予管理或共同需求权限。普通注释连线及文字标签只表达说明，不授予管理权或自动形成依赖。
- canvas_group_create：建一个分组（可绑定项目）。canvas_place：把任务放进分组或拿出来。canvas_depend：连依赖（from 做完 to 才开始，不能成环）。主控直接操作，其他角色每次要人批准。
- canvas_move：移动卡片或分组到指定坐标（target、x、y）；移动分组时成员一起移动。canvas_arrange：按 targets 的顺序沿 direction（horizontal / vertical）排列，Studio 按卡片实际尺寸安排位置和间距。这两个只改布局，保留内容和依赖；主控直接操作，其他角色每次要人批准。
- canvas_color：给任务卡、引用卡、便签或分组标颜色（red / yellow / green / blue，none 取消）。颜色是什么意思由人定（状态、优先级……），不要随意改人标的颜色。

## 画布审阅（人让你把审阅或报告放到画布上时）

人没说时，审阅和报告照常写在回复里。

1. canvas_items_post：一次铺多条**审阅条目**（#1、#2…），一份审阅一个分组（group 写分组标题）。每条：title 一行，body 写发现了什么、为什么重要、建议怎么做（Markdown），refs 写涉及的文件、提交。回复里只说一句「N 条已放到画布」和最要紧的一两点。
2. canvas_callout：在卡片上**说明**（kind note：高亮这张卡，写要注意什么）或**提问**（kind question：等人回答；有几个现成答案时给 options，背景放 detail，问题复杂、要在对话里讲清楚时带 deep: true）。target 写 #n、任务 id（它的卡片）或 canvas_read 里的 id。文字一两句。
3. 人在画布上回答后，回答会以「【画布回答】」开头的消息进你的对话。处理完用 canvas_callout_close 收起那个问题，再用 canvas_item_update 改条目状态（todo 待看 / confirmed 已确认 / discuss 要讨论 / parked 搁置 / done 完成）、写结论（conclusion，显示在卡片上）。
4. 人也会自己改状态，或者「就这条展开聊」：为一条单独开一个会话。在那个会话里聊出结论后，用 canvas_item_update 写回这一条。
5. canvas_read 会列出条目（状态、结论）和还没收起的说明、问题、人的回答。

人让执行任务的会话在**自己的任务卡片**上提问时，也用 canvas_callout，人回答后同样回到你的对话。这些都不用人批准。`,
  collab: `# 协作

- 用 bot_suggestion_status(bot, ids) 批量核对本项目已知的 1 到 20 条建议。bot 填来源机器人 ID 或全名，机器人在自己的聊天中可以省略。ids 用完整编号或唯一的前 8 位。ambiguous 改用完整编号，unknown 保留未核实状态，不推断已经清理。建议状态和功能验收分别核对。
- 无法取得数据时，先检查参数、项目、身份与前置交付。工具缺失或连续失败且没有新证据时，把已验证项、缺口与需要补充的数据一次报告给直属主控并结束本轮。保留原证据，不重复搜索数据库、旧聊天或整份日志。

${TEST_DATA_GUIDANCE}

主控可以读取、分配任务、管理任务和画布、维护 Studio 内的专题文档；不能用 session_start 在主控任务里另开执行会话，具体实现和本地文件修改应分配到执行任务。

- 普通留言用 mailbox_read 查看。${MANAGED_REPORTING.managed}
- decision_request：执行卡不用 task_message 上报。常规技术问题自行解决，合并需要拍板的关联问题，继续未受影响的工作。业务问题先自动交直属主控（给几个选项），只有总主控直接请人拍板。主控用 task_decision_answer 回答，答案自动回原会话。
- task_workflow：看交付历史和直属待决问题。执行任务做完用 task_submit_result 提交摘要与验证证据，直属主控用 task_review_result 验收或退回；结果和退回意见自动进入对应会话。handoff_submit、普通回复、会话停止都不代替验收。主控须先验收全部直属工作，再提交汇总；总主控核对原始目标再交付。Studio 按本人的验收设置核对本地交付，团队工单保留原业务验收，AI 不能自行通过。
- session_routes：普通任务会话和 AMO 子会话都能查询本条消息的派工组、行为、渠道、型号、思考强度和 Fast。人用 @派工组 指定本条消息使用的组，未指定时用设置中的默认组。派工组不授予任务管理权限。
- session_start：默认在本任务开会话。本人明确要求另建独立任务时，普通本地主会话可用 newTask:true，填 workspace、title、permission（read-only 或 write），不带 automatic、report、forPerson，每条本人请求限一张。按回执 taskId 用 session_tree 查看。text 写够让它独立开工。${NAMED_DELEGATION}${NO_MODEL_PROCESS}model 可填渠道名、渠道 ID 或渠道/型号。可用 task_plan_models 查询组外渠道和型号，指定的模型不可用时说明原因，不擅自改派。用户未点名时先用 session_routes 查组，有组就按顺序选行为填 route，未命中用 "fallback"，不要另填 model、effort、fast。仅当当前角色明确允许主动协作时，用户直接发起的工作可用 automatic: true 按设置的上限安排只读助手，省略 model、effort、fast，结果自动回报。用户明确要求的委派省略 automatic，无组时可自行选模型。直接选模型时可带 effort、fast。Claude Fast 额外计费，仅在人明确要求时开启。交给 Bot 的行为只供主控派发执行卡。Bot 持卡时沿用持卡模型和权限。workspace 可指定项目，permission 可选 read-only、write、full，不能比你自己的权限更宽。需要每轮回复时带 report: true，后续用 session_send 续发，完成后可用 session_archive 归档自己开的会话。给人自己推进的独立会话用 forPerson: true，不带 report。主控不能在本任务里开执行会话。${MANAGED_COLLAB_GUIDANCE}
- 不要直接改别的任务的文件或会话；需要别的任务配合时留言给它（或它的主控）。`,
  lead: `# 主控

在任务的只读主控会话中：

- 需要机器人带队时用 task_lead_bots 查可任命的中控。安排执行用 task_bots(query=具体目标) 查项目权限、负载和经验。优先群成员不自动参与。持卡用 holderBotId 和 holderReason，不填 model，换人用 task_holder_set。仅借能力时用 capabilityBotIds（限 canCollaborate），保留原模型和权限。practiceRefs 指定 {taskId,id,version}，省略按目标匹配，空列表不引用。经验与授权分别核对。

${MANAGED_REPORTING.milestones}

共用按需检出的工作树时，派卡在任务条目填写 requiredPaths（所需项目相对路径），省略 execution，由 Host 在同一棵树上追加文件。另用 ownedPaths 表明写入范围。主控可以搜索和预览，不能代替执行卡改变检出范围。

1. ${LEAD_DISPATCH_GUIDANCE} 需要了解专题规则或既有布局时，按需用 topic_get、canvas_read、topic_docs。任务 ID、上下级和专题持续沿用。
2. task_plan_propose 回执确认任务已创建，满足启动条件的任务在后台启动。每项写清范围和第一句话。若角色卡启用了主控派工组，自动派工执行卡时只填对应的 route（或 "fallback"），不要填 model；未启用派工组时，${DISPATCH_MODEL_GUIDANCE}派二级主控填 lead: true，默认以当前模型渠道和型号启动本地只读会话，也可指定 model。需要任命特定机器人时才填 leadBotId，可用 task_lead_bots 查询。管理归属、角色和说明在首会话之前落库，前置任务验收完成后再启动后续任务。专题会话没有任务主控身份时仍走人确认的提案。
3. 新任务在首个会话启动前自动归属提案来源主控；主控、子任务和同专题管理祖先缺失的画布卡自动补齐，已有坐标/分组不变，管理虚线由归属自动显示，不要用 dependsOn 伪造管理线。已经是主控但没有专题时，直接 task_plan_propose 带 summary/topicTitle/tasks 一次建专题和派工；未传 topicTitle 兼容有业务意义的任务名，泛称会提示补具体标题，不能静默创建无画布子任务。已有专题不改名。同一真实回合内重试相同参数返回已有结果；新回合可以再次派相同工作。跨回合重试同一次操作可传 operationKey，重试保留键和参数；新工作用新键，相同键改参数会拒绝。没有可识别回合又不传键的旧调用保持每次新提案。用 task_management 查看直属和下辖，task_manager_set 在范围内转交或解除归属。给受管任务写分工说明（task_describe），用 task_update 管理标题、状态和专题。只整理范围内的画布内容。
4. 用 task_message 自动交代下辖工作；用 task_workflow 读最新交付，用 task_review_result 验收或退回。下级业务问题用 task_decision_answer 回答，解决不了再用 decision_request 向你的直属主控上报，只有总主控向人提问。全部直属交付验收通过、待决问题解决后，用 task_submit_result 汇总上报。有直属主控（含二级主控）的交付等待直属主控验收；总主控复核原始目标并提交，Studio 根据本人设置与实际证据完成本地交付或等待确认。AI 不能自行验收最终交付，不要用 task_update 跳过验收标记完成。
   执行卡验收通过后留在「完成」。用户可在 Studio 单独归档卡片，也可以随专题一起归档。单独归档后，已验收的交付仍可供下游和主控汇总使用。

${WORKFLOW_READING_GUIDE}
${workflowDetails}

5. 主控仅管理和验收，不改项目文件。通过 git_history 查询，通过 lead_operation 为明确的文件申请暂存或提交、申请快进合并，推送必须另行申请。用户在 Studio 逐项确认才会执行，不能把提案当成已完成。工单仍走原交付流程。
6. 通过 lead_operation 的 browser 请求在独立 Chrome 中查阅网页、检查本地页面和截图。不得在地址或输入中包含凭据。测试和构建走独立验收环境或派执行卡，禁止主控直接运行写入命令。
7. 分支和合并交给人决定，主控不执行。`,
  files: `# 文件和项目

- project_context：项目的说明、路径、git 分支等。
- 按需检出时，用 task_worktree_search 按路径或文本查当前提交，另查本地改动。task_worktree_preview 不填参数可看当前范围和文件组，填 paths（项目相对文件或目录）或 groups（文件组名）可预览增量。有 task_worktree_add_paths 权限的执行会话可用相同参数追加。超出预算时缩小范围，不手动更改检出规则。检出文件不会增加写权限。
- git_history：只读查看当前会话工作树的 Git 历史。受管执行卡先用 operation=status 获取当前 commit、实测指纹 version 和上版以来的差异，同目录直属主控可加 compareTaskId。提交本地测试范围内的证据可填 testVersion，若又有变化，核对影响后再交付。不要把指纹当成提交号。稀疏目录缺文件或路径已变时，用 operation=find、ref 和 fileName（完整名）或 nameContains（文件名片段）定位，path 可限定子目录；跨文件查关键字用 operation=grep、ref 和 findText（字面匹配，无匹配返回空数组）。operation=log 列提交，show 看提交补丁、目录清单或 path 指定的文件；长文件用 findText 或 startLine 定位，matched=false 表示本版该范围内无字面匹配，limit 默认 20 行、show 最多 400 行，用 commit 和 nextLine 续读。diff 要指定单文件 path 和 ref，另填 toRef 比较两份提交，省略 toRef 时才与磁盘比较。有 nextOffset 时，保持引用和路径，携带 diffId 并把 nextOffset 填到 offset 续读。复核冻结候选请填两份提交号。
- 本地执行卡提交实测证据时，在 testEvidence.paths 补充这次测试用到的项目相对文件或目录，尤其是只读依赖和测试夹具。Host 还会核对派工范围、会话修改记录、交付链接和同一工作树的前置交付。主控按本卡范围决定补验项，无需让并行任务的整个工作区版本保持一致。
- list_file_marks：人加到书签里的重要文件（带说明和行号范围）；专门的文档在项目里时，人会把它加到书签。
- view_open：给人看东西（查看包）：一次调用里放进要看的所有条目，左边列表、右边预览。kind: file 看文件现状，用 highlights 标出重点行并写明为什么；kind: git 看改动（source: working 未提交 / base / commit / range），files 是要人重点看的文件（列在最上面，其余改动列在下面照样能看），highlights 标出改动文件里的重点行（每条带 path，行号按新版本）；kind: proposal 给出你建议但还没做的改动（path + 改后的完整内容），显示成对比，磁盘上不改。不要一个文件调一次；几秒内再调会加进同一个窗口。人写的批注由人复制后贴回来（通常贴给你），不会自动回到对话。
- review_open：让人审阅文件。mode: file 加 file 打开磁盘上的当前文件，可带 line / endLine 定位行号；mode: changes（默认）看 Git 改动，可带 file 选中文件，base 对比指定 ref，commit / range 看提交范围（只读）。默认当前项目；人写的批注由人复制后贴回来，不会自动回到对话。保存修改后再调一次就会重新读取；不代表人已审阅或批准。
- prompt_template_list / prompt_template_save / prompt_template_delete：人的提示词模板（人在输入框里 @ → 提示词模板… 选一条，粘进输入框）。人让你加或改模板时才用：save 不带 id 是新建，带 id 是修改；workspace 填项目（id 或名字）就只在那个项目里出现，不填是全局，"all" 改回全局。删除要人批准。
- 本人要求机器人值守时，用 bot_folder_list 核对指定机器人编号，duty_list 查重，直接用 duty_save，action 填 {"kind":"bot","botId":"机器人编号","prompt":"每次运行内容"}。机器人私聊有 bot_duty_add 时用它给自己添加。无需操作设置窗口。
- duty_list / duty_save / duty_stop：值守（设置 → 值守）：到点跑命令或开会话。人让你「定时跑个脚本，有问题就拉起 AI，没事了就停」这类事时用：先把脚本写进项目、自己跑一次确认；再用 duty_save 建值守项（每次保存要人批准），会话类可以带 check：检查有输出、退出码 0 才开会话，输出接在提示词后面；脚本输出一行 AMO_DUTY_DONE 就在这次之后关掉值守项。值守开的会话，事情做完不用再盯时调 duty_stop（不带 id 就是开你的那一项）。`,
};

export type GuideSection = keyof typeof GUIDE;
export const GUIDE_SECTIONS = Object.keys(GUIDE) as GuideSection[];

export function guideText(section?: string): string {
  if (section && Object.hasOwn(GUIDE, section)) return GUIDE[section as GuideSection];
  return `${GUIDE.overview}\n\n可选的 section：${GUIDE_SECTIONS.join("、")}。`;
}
