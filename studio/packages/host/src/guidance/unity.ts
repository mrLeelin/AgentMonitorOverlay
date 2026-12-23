import { MIXED_PROJECT_GUIDANCE, SHARED_CANDIDATE_GUIDANCE } from "../core/test-isolation.js";

const UNITY_FIXTURE_ISOLATION = SHARED_CANDIDATE_GUIDANCE + "测试必须在 C# 夹具内拦截网络和登录，存档使用内存替身或测试专用键，禁止改写真实 PlayerPrefs 后再还原。核对目标版本 .amo/acceptance.json 的 fixturePaths，临时用例只放验收专用目录。动态绑定每项的 AMO_UNITY_CHECK.observed 填 JSON 字符串，含正式入口 entry 和 samples 数组，每组写 input、expected、display，至少两组。";

export const SHARED_UNITY_WORKER_INSTRUCTION = "本工单的执行目录是已分配的稀疏工作树。复现、修改和返工都在该目录进行，需要其他文件请用 task_worktree_add_paths；不要新建克隆、工作树或完整 Unity 工程，也不要直接启动 Unity。" + MIXED_PROJECT_GUIDANCE + "Studio 共享 Unity 验收直接在当前用户的共享全量验收树以 -batchmode -runTests -testPlatform PlayMode 启动 Unity.exe，仅额外注入 AMO_UNITY_EVIDENCE_DIR、AMO_UNITY_RUN_ID、AMO_UNITY_COMMIT，不提供独立 Windows 用户、系统断网或外部启动脚本包装器。" + UNITY_FIXTURE_ISOLATION + "禁止编写或要求外部启动器、独立 Windows 账号或自定义环境标记。提交时记录已做的检查和需实测的步骤，由 Studio 共享 Unity 验收运行交付版本。";

const UNITY_CANDIDATE_INSTRUCTION = "共享 Unity 的直属执行交付先验收可冻结的源码、完整测试入口、预编译和 GUID 等证据。执行卡不能启动 Host 验收，首份交付没有 runId、NUnit 或录像是正常的。源码交付具备条件时，主控先验收该交付，再提交自己的候选：acceptanceChecks 按原顺序标未验证，unityPlayModeTest 填完整方法名。等 Host 跑完后再报告真实结果并进入人工验收。";
export const UNITY_REWORK_INSTRUCTION = "验收失败先读日志和 NUnit，区分环境拦截、编译或夹具错误与生产行为失败。用 report 填写实际返工文件的仓库相对路径 repairPaths；确需新建的文件放进 newRepairPaths。路径须以失败时的冻结提交为依据。若已报告的路径有误，用 correct-repair-paths 和失败 runId 更正，Host 会恢复符合条件的误退候选。再用 task_message(purpose=reopen) 派原执行卡修复。变更诊断文字或无关文件不会让候选重新排队。仍在排队或运行时只用 purpose=inquiry 核对事实，等 Host 通知再继续。";
export const SHARED_UNITY_INSTRUCTION = "本单从复现、批准后修改到返工都复用同一张执行卡和同一棵稀疏工作树。按派工组或用户要求选择可用模型。需确认时在原卡暂停并等待，再向原卡传话继续；只读取证可由同一张卡的会话完成。用 execution.sparsePaths 声明必要路径。交付时写清已做的静态检查及需要 Unity 实测的步骤，先提交本版供 Studio 准备验收提交。完整工程启动、Play Mode 和录像使用工单的「共享 Unity 验收」；执行会话不要另行 clone、建 worktree、复制完整工程或启动另一个 Unity Editor。";
const BOT_UNITY_TREE = "由总主控第一次派执行卡时用 execution.sparsePaths 初始化本单的共享执行树，后续子卡沿用。";
const BOT_UNITY_LEAD_TREE = "本单的共享执行树开工时已建好，只检出了说明文件。执行卡要读写还没检出的路径时，派卡用 execution: { kind: \"worktree\", baseCommit: 批准基准, sparsePaths: [...] } 声明这些路径，Host 在这棵树里追加检出（不另建工作树），后续子卡沿用；需要的路径都已检出时省略 execution。";
const BOT_UNITY_INSTRUCTION = "修改同一组文件的子卡按依赖顺序安排。主干界面与玩法收口在同一张主实现卡连续推进，正式入口同分辨率首屏对齐列为首项检查，最终由同一负责人把整局操作、同分辨率画面对照和实际复用入口收在同一份交付里；共享工作树和 Unity 实测通过依赖顺序或共享验收队列串行，不并行抢占。先固定按序编号的完成条件，执行卡和最终 acceptanceChecks 沿用同一顺序。为 UI 或动画安排一个加载真实示例场景的 PlayMode 测试，直接断言画面对象的值、可见性和时间或位置。Studio 共享 Unity 验收直接在当前用户的共享全量验收树以 -batchmode -runTests -testPlatform PlayMode 启动 Unity.exe，仅额外注入 AMO_UNITY_EVIDENCE_DIR、AMO_UNITY_RUN_ID、AMO_UNITY_COMMIT，不提供独立 Windows 用户、系统断网或外部启动脚本包装器。" + UNITY_FIXTURE_ISOLATION + "禁止编写或要求外部启动器、独立 Windows 账号或自定义环境标记，也不要为此向用户提问。在 60 Hz 模拟中每四帧取样，在 AMO_UNITY_EVIDENCE_DIR 下保存 frames/frame-0000.png 起的连续帧和 frame-index.tsv（index、unityFrame、seconds）。游戏画面就绪时输出一次 AMO_UNITY_RUN_READY，按序输出 AMO_UNITY_CHECK 单行 JSON（index 从 1 开始，passed 为布尔，observed 写实际读到的值），最后输出一次 AMO_UNITY_RUN_COMPLETE。最终交付填写 unityPlayModeTest 为执行卡确认的完整测试方法名（命名空间.类.方法）。Studio 冻结候选后直接排队。沿用 Editor 静态入口时等通知调用 team_unity_verification start。让出回合等待，收到结果后用 status 核对候选提交、运行 ID、逐项结果和失败原因；需看详细报错时直接用 action=log 读取 editor.log 或 tests.xml，再用 report 写报告。业务失败在原树修复，环境阻塞先查日志。由用户做最终验收。";

// 已验收下级交付后的续跑无需再提示如何初始化工作树。
export const BOT_UNITY_SUBMISSION = [MIXED_PROJECT_GUIDANCE, UNITY_CANDIDATE_INSTRUCTION, BOT_UNITY_INSTRUCTION,
  "按目标提交 .amo/acceptance.json 的 fixturePaths 选择本工程的验收专用目录。临时验收代码、测试程序集及其元数据只进入验收版本，不得接入业务分支。未确认专用目录时先核实隔离范围。若已被忽略，仅在本单独立执行工作树中用 task_git（action=stage、force=true，paths 逐项列出本次需要的测试文件及对应 .meta）暂存，核对回执。不要提交或修改忽略规则。可用 git for-each-ref refs/amo/fixtures/ 查找本地旧夹具，用 git show 只读查阅。不要在目录外添加临时测试辅助代码。",
  "提交前先做项目可用的预编译、资源和 GUID 核对。首次覆盖的新场景先做最小开窗探针，再补全业务验收。", UNITY_REWORK_INSTRUCTION].join("\n");

export const botUnityInstruction = (leadTree: boolean) => [leadTree ? BOT_UNITY_LEAD_TREE : BOT_UNITY_TREE, BOT_UNITY_SUBMISSION].join("\n");
