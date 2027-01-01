import { MIXED_PROJECT_GUIDANCE, SHARED_CANDIDATE_GUIDANCE } from "../core/test-isolation.js";

// Only the scope and the relevant lookup travel with a task. Guide sections contain no ticket data or grants.
export const SHARED_UNITY_WORKER_INSTRUCTION = '只用已分配的工作树，不另建工程或直接启动 Unity。涉及共享验收时，写测试和交付前查 amo_guide({section:"unity-test"})。';
export const SHARED_UNITY_INSTRUCTION = "本单沿用原有的单张执行卡和稀疏工作树，用 execution.sparsePaths 声明路径。静态检查与待实测项分列，完整工程由 Studio 共享验收，禁止自行建树或启动 Unity。";
export const UNITY_REWORK_INSTRUCTION = '按 amo_guide({section:"unity-rework"}) 核对本次日志、报告和修复路径，确需返工时重开原卡。';
export const REVIEW_QUESTIONS = "先看本版报告、失败日志、冻结提交和相关源码。说明已有证据证明了什么、最早异常在哪里、下次实测如何区分可能原因、还有哪些确定阻断和未验证项。覆盖本卡要求且足以指导下一步就结束，一并报告已发现的独立阻断，不穷举无关依赖。";

export const botUnityInstruction = (leadTree: boolean) =>
  (leadTree ? "" : "首次派卡用 execution.sparsePaths 初始化共享执行树，后续复用。") +
  '涉及 Unity 工程或范围不明时，派工前查 amo_guide({section:"unity-plan"})。';

const kit = "验收由本机插件选路。前台只读符合要求且已打开的原工程，不碰正在播放的实例。无法核验冻结版本或取得证据时，等本机用户在插件决定是否改后台。禁止自行切换或重启。公共框架由插件在数据目录首次准备或按版本更新，同版不重装。仅用已有适配器，禁止在工程或执行树写入框架、包和引导代码。";
const visual = '涉及画面或交互时查 amo_guide({section:"unity-visual"})。';

export const UNITY_GUIDES = {
  "unity-plan": [
    '仅查版本、读文件等无需运行的工单，所有执行卡用 permission="read-only"，completionCriteria 每项一行，按 order-delivery 逐项交付。需共享运行的条件标 [共享实测]，不能通过只读检查标为已验证。',
    MIXED_PROJECT_GUIDANCE,
    "总主控派工前用 team_unity_verification(action=plan) 规划批次。简单单优先一张可写卡，completionCriteria 每项一行。按 fixtures.fixturePaths 确认隔离目录，从 fixtures.ownedPaths 选取目录和同级 .meta 授给原卡。firstMessage 一次给出已核实的业务入口、相关文件、基准及 fixtures.recommendations 的提交、程序集、文件和方法。无匹配再传同版 assemblies、sources 线索，注明缺口。history 仅供定向只读参考。通过后核图并按 status 指引交付。",
    "主干界面和玩法由同一张卡完成，正式入口同分辨率首屏对齐列为首项，最终核对整局操作、同分辨率画面和实际复用入口。多步交互对照原文、附件列出操作和可见结果，逐项标 videoStep 并保留 deferTo。共用文件按依赖串行。" + visual,
    SHARED_CANDIDATE_GUIDANCE + '正式共享验收即使只有静态检查也要有可运行入口。测试实现见 amo_guide({section:"unity-test"})，提交候选见 amo_guide({section:"unity-submit"})。',
    "纯逻辑可传 logic.sources（执行树相对路径）及 logic.cases（method、args、expected），由执行卡确认源码无副作用后在分配目录用独立 Windows PowerShell 进程预检。主控不运行项目代码。只用通过的实际结果作补充，仍须冻结验收。",
  ].join("\n"),
  "unity-test": [
    "仅在分配的树中复现、修改和返工，不另建克隆、工作树或完整工程，不直接启动 Unity。独立同级目录无工程依赖和运行要求时按普通项目交付。工程范围不明时让主控核对派工范围。",
    "按主控从 team_unity_verification(action=plan) 取得的 fixtures.fixturePaths 选择验收目录。旧工程无清单时沿用 Host 核实的唯一隔离目录。优先复用本版已有夹具，按提交和文件批量核对推荐入口，定向补查缺口。缺入口才补最小可运行用例，新场景先做开窗探针。C# 夹具内拦截网络和登录，存档用内存替身或测试专用键，禁止改写真实 PlayerPrefs 后再还原。",
    "Studio 在共享全量树用 -batchmode，按能力使用常驻 Editor 或 -runTests -testPlatform PlayMode。除公共框架变量外，只提供 AMO_UNITY_EVIDENCE_DIR、AMO_UNITY_RUN_ID、AMO_UNITY_COMMIT，不提供独立 Windows 用户、系统断网或外部启动器。不要编写或要求包装脚本、独立账号或自定义环境标记。仅用已有适配器，不在工程中安装框架。",
    "游戏画面就绪时输出一次 AMO_UNITY_RUN_READY，在 AMO_UNITY_EVIDENCE_DIR 下保存实际渲染的 frames/frame-0000.png。按顺序输出 AMO_UNITY_CHECK 单行 JSON（index 从 1 起，passed 为布尔，observed 写实测值），最后输出一次 AMO_UNITY_RUN_COMPLETE。observed 非空且最多 1800 个 UTF-16 代码单元，长明细另留日志，不裁必要字段。动态绑定用 JSON 字符串，含正式入口 entry 和至少两组 samples，每组写 input、expected、display。playModePreview 可传隔离夹具的有序 {index,observed} 数组，仅查格式。",
    "临时验收代码、程序集和元数据仅进验收版本。Assets 下测试专用根目录自身、子目录和每个资源的配套 .meta 都须纳入交付。被忽略时仅在本单独立执行树用 task_git（action=stage、force=true，paths 逐项列测试文件及 .meta）暂存并核对回执，不提交、不改忽略规则、不在目录外加辅助代码。返工保留原暂存，检查全部差异。提交前做可用的预编译、资源和 GUID 核对。",
    SHARED_CANDIDATE_GUIDANCE + "执行卡填 playModeFile（树内相对 .cs 路径）、playModeMethod（命名空间.类.方法）和 playModeCheckCount（实际 CHECK 总数，含静态项）。待共享运行项填 unverified 和 deferTo=shared，写明实查结果与待测步骤。由 Studio 运行冻结版本。" + visual,
  ].join("\n"),
  "unity-visual": [
    kit,
    "新增画面用批处理 PlayMode，后台不依赖可见窗口或手动截图。UI 和动画优先用隔离空场景加载本版真实 Prefab，合成数据走正式入口，跳过登录和真实存档。场景流程另测启动钩子、可见对象、时间与位置。无焦点操作先核对非零坐标和实际命中。真实输入和误操作分开测，逐步核对操作、画面、背景和资源。",
    "只交本次实际渲染的截图或 GIF，不录屏。写入 AMO_UNITY_EVIDENCE_DIR 下的 frames/frame-0000.png，后续从 0001 连续编号。单图无需索引。多张独立 PNG 在证据根目录写 screenshots.json 步骤名数组，不与帧索引混用。仅连续动作按 60 Hz 模拟、每四帧取样，附 frame-index.tsv（index、unityFrame、seconds），由 Host 生成 GIF。",
    "每个可见步骤在 acceptanceChecks 上填 videoStep 和 deferTo。逐张查看 screenshotPaths，通过报告逐项提交 videoRanges。单图填 0–0，独立截图起止可相同，多帧按本次帧索引填写。visualAudit 有疑点时查看原帧，白块或漏步退回，符合设计时在 visualReview 写起止帧和依据。",
  ].join("\n"),
  "unity-submit": [
    "单实现卡提前运行时，pending 就结束本轮等通知。收到通过通知后读齐原卡证据，核对源码、隔离范围、GUID、status 的断言和原图。status 有 reportFields 时用其中的 resultId 和 runId 调一次 report，填写 passed、verdict 及必要的 videoRanges、visualReview。Host 依此接收或退回原卡，通过后同版自动汇总并生成报告，无需另调 task_review_result 或 task_submit_result。多卡或未提前运行时先验源码，整单汇总后运行。",
    SHARED_CANDIDATE_GUIDANCE + "总主控用 task_submit_result 提交。PlayMode 填 playModeFile（工作树相对 .cs 路径）、playModeCheckCount（全部 CHECK 数，含静态项，和条件逐项对应）和 unityPlayModeTest（执行卡确认的命名空间.类.方法）。仅已有可实测截图的 Editor 静态入口可用 unityEditorMethod，缺入口标未验证。",
    kit + "需要框架时填 unityRequireFramework=true，按 outcome.framework.loaded 核对加载和清理回执。",
    "独立的附加用例填 unityAdditionalTests，完整 NUnit 方法名不加 UnityTests.PlayMode. 前缀。仅主方法写断言和画面证据，批量画面验收将 READY、CHECK、COMPLETE 原文同时记入主方法 NUnit output 和 Editor 日志，夹具不支持时只跑主方法。附加用例不能改变流程、依赖顺序或重复写证据，每项均须通过。",
    "仅当离线测试可重复、与提交和运行编号无关且日志、NUnit、画面可在工作区共享时填 unityReuse（sampleVersion、environment）。需新实测、指定逐步画面或含隐私时省略。命中注明原运行和提交，仍逐项核对本版、独立审查并出报告。返工时保留已验收的独立只读卡交付，填 unityReviewTaskId，按冻结版本并行复核。",
    'Studio 冻结后自动排队。结束本轮等通知，用 team_unity_verification(action=status) 核对提交、运行 ID、逐项结果和失败原因，必要时用 action=log 读 editor.log 或 tests.xml。核实后用 report 报告，用户最终验收。失败见 amo_guide({section:"unity-rework"})。' + visual,
  ].join("\n"),
  "unity-rework": [
    "提前验收有 reportFields 时，判图或实测复核不通过用 report 并填 passed=false，普通范围调整才用 task_review_result 直接退回。manualStart 时核对实际修复后用原方法 start。",
    "独立复核用 phase=review，默认只派 [静态复核]，附冻结提交、失败运行、报告和日志定位。共享实测条件保留在原实现卡和整单验收。纯源码审查无需 dynamic-ui。确需混合派工时先确保本卡树内已有可核对的测试入口。",
    "排队或运行中只用 purpose=inquiry 核对事实，等 Host 通知。失败先读日志和 NUnit，区分环境拦截、编译、夹具与生产行为。业务失败在原树修复，环境受阻先查日志。报告用 team_unity_verification(action=report) 填实际返工文件的仓库相对路径 repairPaths，确需新增的填 newRepairPaths，依据失败时的冻结提交。",
    "误报路径用 correct-repair-paths 和失败 runId 更正，Host 会恢复符合条件的误退候选。确需返工时用 task_message(purpose=reopen) 派原卡修复。变更诊断文字或无关文件不会重新排队。独立只读复核沿用已验收卡，提交新版时填 unityReviewTaskId。",
    "旧候选缺入口且未启动时先查 status.canReworkEntry，允许时用 rework-entry 指定 resultId、commit。收到 returned 后重开原卡，只补缺失的隔离用例，不重做已解决的业务改动。",
  ].join("\n"),
};
