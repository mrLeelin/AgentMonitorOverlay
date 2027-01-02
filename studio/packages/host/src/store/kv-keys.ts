import type { KvKey } from "./module-keys.js";
export type { KvKey, KvScope } from "./module-keys.js";
import { EDITOR_STATE, RESOURCE_HISTORY, UNITY_RETENTION, UNITY_REVIEWS } from "./verification-keys.js";
import { TEAM_SETTINGS, ORDER_JOBS, ORDER_TREES, TEAM_BOARD, TEAM_CHAT } from "./work-order-keys.js";

// Every key the Host keeps in the kv table (2026-11-04, 架构整理第 6 步: about 60 keys had no list, and the ones
// per session were never deleted with the session). The features keep their own constants; kv-keys.test.ts reads the
// Host's sources and fails when a key is used that is not here, or listed here and no longer used.
//
// scope: what one value belongs to. "global": one value for the Host. "session" / "task" / "workspace": the key is
// the prefix + that id, and Store.purge deletes it with what it belongs to. "folder" / "token": the prefix + a folder
// path or an MCP token (the token's key goes with its session, see Store.purge). "outside": the prefix + the id of a
// Claude session started outside Studio (接续已有会话, 2026-11-05). "profile" / "bot": the feature owns its keys.

export const CODEX_PROMOTED_THREAD_PREFIX = "codex-lead-promoted-thread:";
export const CODEX_INQUIRY_THREAD_PREFIX = "codex-inquiry-thread:";
export const SESSION_ROUTING_PREFIX = "sessions.routing-group:";
export const AUTO_ASSISTANT_PREFIX = "sessions.auto-assistant:";
export const PERSONAL_INPUT_PREFIX = "sessions.personal-input:";
export const SESSION_WORKTREE_SWITCH_PREFIX = "sessions.worktree-switch:";
export const SESSION_GIT_BASE_PREFIX = "sessions.git-base:";
export const COLLABORATION_NOTICE_PREFIX = "bots.collaboration-notice:";
export const GROUP_COLLABORATION_PREFIX = "group-collaboration:";
export const BOT_OPERATION_PREFIX = "bots.operation:";
export const CHAT_COMMIT_PREFIX = "chat.git-receipt:";

export const KV_KEYS: readonly KvKey[] = [
  { key: "external.plugin:", scope: "module", owner: "plugins/external/manager.ts", what: "外部插件本机安装、授权、设置、工作区数据和上一版快照" },
  { key: "internal.plugin:", scope: "module", owner: "plugins/manager.ts", what: "内部插件的本地安装、授权和偏好，卸载标记避免下次启动时自动恢复" },
  { key: "module.state:", scope: "module", owner: "store/module-state.ts", what: "内置模块独有的设置和数据版本，停用和裁剪保留" },
  { key: "settings:execution-plan-mode", scope: "global", owner: "core/plan-guidance.ts", what: "所有模型的执行清单策略（不使用、智能规划、强制规划）" },
  { key: "settings:subagent-mode", scope: "global", owner: "core/subagent-mode.ts", what: "AMO 子代理协作模式（仅按要求、主动协作）" },
  { key: "settings:subagent-limit", scope: "global", owner: "core/subagent-mode.ts", what: "主动协作的每条请求助手总数和每个主会话并发上限" },
  { key: "plan-review:", scope: "module", owner: "features/sessions/plan-reviews.ts", what: "下级实施计划待送达或待答复的会话关系，由审批流程清理" },
  { key: "bots.release-plans", scope: "global", owner: "features/bots/release-plan.ts", what: "本人发送的协作要求、待派卡记录、前置交付、撤销和逐端回执" },
  { key: COLLABORATION_NOTICE_PREFIX, scope: "session", owner: "features/bots/collaboration-report.ts", what: "原会话最近一次收到协作回报的时间" },
  { key: "visual.project:", scope: "workspace", owner: "features/gitreview/visual.ts", what: "本地选稿画面与批注" },
  { key: "visual.task:", scope: "task", owner: "features/gitreview/visual.ts", what: "任务选稿、区域批注和复验状态" },
  { key: "bot.checks:", scope: "task", owner: "features/bots/checks.ts", what: "主动检查规则、交付依据、处理记录和开工回执" },
  { key: "bots.daily:", scope: "bot", owner: "features/bots/checks.ts", what: "每日检查摘要开关" },
  // 旧版 bot.team.templates 已停读写，不迁移或清除历史模板。
  { key: "execution.initial:", scope: "task", owner: "store/execution-policy.ts", what: "任务创建或旧权限迁移时记录的执行权限来源" },
  { key: "bots.practices:", scope: "bot", owner: "features/botdata/lessons.ts", what: "各项目经验历史和本机个人偏好" },
  { key: "outcomes:", scope: "task", owner: "features/bots/outcomes.ts", what: "本机交付文件、选用决定及继续修改回执" },
  { key: "lead-digest:", scope: "session", owner: "features/orchestration/service.ts", what: "上次用户向主控发送消息时的下辖任务状态" },
  { key: "orchestration.evidenceReads:", scope: "session", owner: "features/orchestration/evidence.ts", what: "当前模型上下文已收到的交付版本、连续分页位置和验收项编号" },
  { key: "devices.direct.v1", scope: "global", owner: "features/devices/service.ts", what: "本机设备授权、证书和凭据引用" },
  { key: "deepseek:history:", scope: "session", owner: "runtime/deepseek/deepseek-runtime.ts", what: "DeepSeek API 直连的完整请求历史，随会话清理" },
  { key: "deepseek:instructions:", scope: "session", owner: "runtime/deepseek/deepseek-runtime.ts", what: "DeepSeek API 会话启动时的开发者指令" },
  { key: "shared-context:", scope: "task", owner: "features/sharedcontext/service.ts", what: "管理根的共同需求草稿和不可变发布版本" },
  { key: "context-binding:", scope: "task", owner: "features/sharedcontext/service.ts", what: "任务显式要求的共同需求版本" },
  { key: "context-prerequisites:", scope: "task", owner: "features/sharedcontext/service.ts", what: "启动时固定的前置交付 resultId" },
  { key: "context-replaced-prerequisites:", scope: "session", owner: "features/sharedcontext/service.ts", what: "前置换版重开前的会话依据，保留历史并防止替代会话的依据被沿用" },
  { key: "context-receipts:", scope: "session", owner: "features/sharedcontext/service.ts", what: "共同需求排队、送达与声明采用记录" },
  { key: "tasks.lead-promotions", scope: "global", owner: "features/tasks/lead-promotion.ts", what: "任务自行设主控的切换申请、只读会话与失败记录" },
  { key: "task-results:", scope: "task", owner: "store/task-results.ts", what: "任务交付与直属主控验收历史" },
  { key: "outcome-conclusions:", scope: "task", owner: "features/bots/outcome-library.ts", what: "任务成果库保存的结论" },
  { key: "orchestration.commandRecovery", scope: "global", owner: "features/orchestration/service.ts", what: "直属任务的命令环境恢复复查登记" },
  { key: "orchestration.recoveryCenter", scope: "global", owner: "features/orchestration/recovery.ts", what: "本机任务恢复设置、去重凭据和最近记录" },
  { key: "orchestration.outbox", scope: "global", owner: "features/orchestration/service.ts", what: "管理树通知的持久投递记录与去重" },
  { key: "orchestration.noticeHistory", scope: "global", owner: "features/orchestration/service.ts", what: "已送达并结清或永久失效的管理通知原文、顺序和去重依据" },
  { key: "orchestration.workerDecision:", scope: "review", owner: "features/orchestration/service.ts", what: "按复核编号保存执行卡交接决定的失效回执，重启核对后移除" },
  { key: "taskplans.pending-starts", scope: "global", owner: "features/taskplans/service.ts", what: "主控分配任务的待启动项和前置依赖" },
  { key: "task.botParticipation:", scope: "task", owner: "features/bots/service.ts", what: "实际参与执行轮次的机器人及其最近一次交付" },
  { key: "task.capabilities:", scope: "task", owner: "features/tasks/service.ts", what: "任务引用的机器人能力（仅编号和显示名）" },
  { key: "task.botGroupHint:", scope: "task", owner: "features/botdata/team-choice.ts", what: "主控优先人选，仅保留群编号和当时的成员编号，查询时核对当前资格" },
  { key: "task.experienceBindings:", scope: "task", owner: "features/botdata/experience.ts", what: "按卡保存本人确认的项目经验版本及实际收到的会话编号" },
  { key: "task.delivery-mode:", scope: "task", owner: "features/tasks/service.ts", what: "本地任务的交付或严格验收模式，按负责人类型隔离" },
  { key: "task.responsibility:", scope: "task", owner: "store/responsibility.ts", what: "最初交办入口及本人指定的后续联系入口，独立于持卡和执行权限" },
  { key: "task.responsibility-input:", scope: "task", owner: "features/responsibility/follow-up.ts", what: "追加到原责任人的本人消息，按提交版本防止重复送达" },
  { key: "task.routing-group:", scope: "task", owner: "store/store.ts", what: "任务指定的主控派工组" },
  { key: "task.canvas-center:", scope: "task", owner: "features/tasks/service.ts", what: "从画布存入待办时选中的位置，开工或换专题后清除" },
  { key: "task.note-receipt:", scope: "task", owner: "features/tasks/service.ts", what: "便签选区创建普通待办的操作编号和内容摘要" },
  { key: "task.completion-archive:", scope: "task", owner: "store/store.ts", what: "已验收执行卡单独归档的时间，归档后保留交付依据" },
  { key: "lead.filePolicy", scope: "global", owner: "store/lead-policy.ts", what: "主控文件权限设置" },
  { key: "execution.policy", scope: "global", owner: "store/execution-policy.ts", what: "执行权限默认及项目例外" },
  { key: "execution.policy-version", scope: "global", owner: "store/execution-policy.ts", what: "项目和全局权限预览失效版本" },
  { key: "execution.tighten-epoch:", scope: "workspace", owner: "store/execution-policy.ts", what: "项目最近一次撤回写入授权的版本" },
  { key: "execution.withdrawn:", scope: "task", owner: "store/execution-policy.ts", what: "旧回合与审批失效版本" },
  { key: "execution.card:", scope: "task", owner: "store/execution-policy.ts", what: "已核准的执行方式和授权范围" },
  { key: "execution.tree:", scope: "task", owner: "store/execution-policy.ts", what: "本次任务后续执行卡的授权" },
  { key: "execution.task:", scope: "task", owner: "store/execution-policy.ts", what: "本人选择的任务权限" },
  { key: "execution.relay:", scope: "task", owner: "store/execution-policy.ts", what: "接力任务的原卡和授权上限" },
  { key: "execution.revoked:", scope: "task", owner: "store/execution-policy.ts", what: "待重新授权的开发卡和后续派工" },
  { key: "execution.revision:", scope: "task", owner: "store/execution-policy.ts", what: "任务授权版本" },
  { key: "execution.epoch:", scope: "task", owner: "store/store.ts", what: "任务归属变化时令旧授权失效" },
  { key: "execution.batch:", scope: "task", owner: "features/taskplans/execution-access.ts", what: "执行权限调整预览、等待与撤销回执" },
  { key: "execution.wait:", scope: "task", owner: "features/taskplans/execution-access.ts", what: "等待运行中卡片退出本轮后再应用整批授权" },
  { key: "execution.next-card:", scope: "task", owner: "features/taskplans/execution-access.ts", what: "本人为单卡下一轮选择的权限及原授权范围" },
  { key: "execution.stopping:", scope: "session", owner: "runtime/codex/codex-runtime.ts", what: "原生回合未确认退出时禁止切换执行授权" },
  { key: "execution.lead-fixed:", scope: "session", owner: "store/execution-policy.ts", what: "主控会话固定只读" },
  { key: "codex-lead-turn:", scope: "session", owner: "store/lead-turn.ts", what: "主控当前写入回合的工作树占用记录" },
  { key: "task.brief:", scope: "task", owner: "features/botdata/task-brief.ts", what: "任务来源、交接摘要及冻结的必须验收项" },
  { key: "task.local-commit:", scope: "task", owner: "features/botdata/group-dispatch.ts", what: "机器人在原项目目录提交 Git，同一项目一次只允许一项本地提交工作" },
  { key: "session.independent:", scope: "operation", owner: "features/sessions/service.ts", what: "按来源会话和原始操作编号保留独立工作回执，避免重发" },
  { key: "task.execution-permission:", scope: "task", owner: "store/task-execution-permission.ts", what: "主控授予执行卡的文件权限" },
  { key: "task.execution-network:", scope: "task", owner: "store/task-execution-permission.ts", what: "Codex 执行卡的联网授权，记录授予它的主控" },
  { key: "task.assignment:", scope: "task", owner: "store/task-dispatch-route.ts", what: "本地交付详情中的原始派工要求" },
  { key: "task.dispatch-history:", scope: "task", owner: "store/task-dispatch-route.ts", what: "按交付版本保存派工补充、重试和执行者" },
  { key: "task.dispatch-route:", scope: "task", owner: "store/task-dispatch-route.ts", what: "主控派工时选中的路线，交付时记到结果上" },
  { key: "task.route-decline:", scope: "task", owner: "store/task-dispatch-route.ts", what: "派工时主控改用兜底模型的理由" },
  { key: "task.ownership:", scope: "task", owner: "store/task-ownership.ts", what: "主控分配的执行阶段（phase）、测试范围（testScope）和允许写入路径（ownedPaths）" },
  { key: "taskplans.worktree:", scope: "task", owner: "store/task-worktree.ts", what: "执行任务批准的 Git 基准、工作树归属、按需检出范围与逐版接入证据" },
  { key: "refs.storage.allocation", scope: "global", owner: "plugins/refs-storage.ts", what: "本机新建完整和按需工作树、后台验收工程获准使用的存储卷" },
  { key: "refs.git-baseline:", scope: "global", owner: "features/checkout/git-baselines.ts", what: "本机全量 Git 工作树基准的卷、版本、归属和共享空间统计" },
  { key: "worktrees.created:", scope: "global", owner: "features/checkout/registry.ts", what: "Studio 创建的独立工作树，独立于所属会话的归档保留" },
  { key: "worktrees.bot-delivery:", scope: "global", owner: "features/checkout/bot-delivery-state.ts", what: "机器人独立交付的原工程和工作树归属，删除会话不会解除回收保护" },
  { key: "worktrees.bot-archive:", scope: "global", owner: "features/checkout/bot-archive.ts", what: "按工作目录查找机器人交付的归档版本和文件校验清单，回收后保留历史链接" },
  { key: "worktrees.removal:", scope: "global", owner: "features/worktrees/service.ts", what: "工作树删除意图，保存 Git 移除登记后重试清理目录所需的身份" },
  { key: "worktrees.force-job:", scope: "global", owner: "features/worktrees/service.ts", what: "后台强制删除工作树的已确认目录、提交和失败原因" },
  { key: "taskplans.lead-tree:", scope: "task", owner: "store/lead-tree.ts", what: "总主控登记的执行方式：共享执行树（下辖任务按项目共用总主控的工作树），或人关掉后都在原项目目录" },
  { key: "taskplans.lead-tree-in-place:", scope: "task", owner: "store/lead-tree.ts", what: "执行树来到之前已经开工的任务，留在原项目目录执行，不迁移" },
  { key: "taskplans.early-start:", scope: "session", owner: "features/taskplans/service.ts", what: "用户对该次会话提前开工明确确认的前置任务" },
  { key: "canvas.review-returns", scope: "global", owner: "features/canvasreview/returns.ts", what: "画布结论回传记录和整轮继续通知，Host 重启后接续待送消息" },
  // Settings (设置)
  { key: "settings:presets", scope: "global", owner: "core/shared.ts", what: "常用预设" },
  { key: "settings:network", scope: "global", owner: "runtime/network.ts", what: "模型后台的代理与连接方式" },
  { key: "settings:disabled-features", scope: "global", owner: "core/shared.ts", what: "设置 → 功能：关掉的功能" },
  { key: "settings:experimental-features", scope: "global", owner: "core/shared.ts", what: "设置 → 功能：打开的实验功能" },
  ...TEAM_SETTINGS,
  ...UNITY_RETENTION,
  { key: "settings:worktrees", scope: "global", owner: "features/checkout/settings.ts", what: "工作树创建、分支命名与自动清理设置（含按项目覆盖）" },
  { key: "settings:archived-task-retention-days", scope: "global", owner: "features/datamgmt/service.ts", what: "归档任务和机器人临时聊天的自动清理期限" },
  { key: "bots.chatRetentionStart", scope: "global", owner: "features/bots/chat-retention.ts", what: "存量机器人聊天的清理缓冲期起点" },
  { key: "bots.chatRetention:", scope: "session", owner: "features/bots/chat-retention.ts", what: "机器人聊天长期保留或重新开始计时" },
  { key: "data:pending-attachments", scope: "global", owner: "features/datamgmt/service.ts", what: "已删除归档中待核对引用的附件" },
  { key: "settings:agent-shell-help", scope: "global", owner: "runtime/agent-env.ts", what: "设置 → 功能 → 命令行适配：关掉时为 0（默认开）" },
  { key: "settings:quota-display", scope: "global", owner: "core/shared.ts", what: "设置 → 额度：各账号的额度显示在哪" },
  { key: "settings:quick-models", scope: "global", owner: "core/shared.ts", what: "设置 → 模型 → 快速选择" },
  { key: "routing-config", scope: "global", owner: "features/config/routing.ts", what: "公用行为和主控派工组配置" },
  { key: "settings:git-editor", scope: "global", owner: "features/openin/git-editor.ts", what: "设置 → Git 编辑器：手动指定的程序路径，空值为自动检测" },
  { key: "settings:project-groups", scope: "global", owner: "core/shared.ts", what: "左栏的项目分组" },
  { key: "settings:topic-groups", scope: "global", owner: "core/shared.ts", what: "左栏的专题分组" },
  { key: "settings:common-workspace", scope: "global", owner: "core/shared.ts", what: "结构 v2 以前的公共空间（只在迁移时读）" },
  { key: "settings:model-prefs", scope: "global", owner: "core/model-prefs.ts", what: "各模型上次选的选项" },
  { key: "settings:auto-compact-tokens", scope: "global", owner: "runtime/compact.ts", what: "自动压缩点" },
  { key: "settings:auto-compact-profiles", scope: "global", owner: "runtime/compact.ts", what: "按模型的自动压缩点" },
  { key: "settings:claude-accounts", scope: "global", owner: "runtime/claude/accounts.ts", what: "Claude 账号" },
  { key: "settings:claude-login", scope: "global", owner: "runtime/claude/claude-login.ts", what: "Claude 的登录方式" },
  { key: "settings:dsh-path", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 源码克隆的位置" },
  { key: "settings:dsh-desktop-path", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 桌面版的位置" },
  { key: "settings:dsh-source", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 用桌面版还是克隆" },
  { key: "settings:dsh-auth", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 用账号还是 API Key" },
  { key: "settings:deepseek-max-output", scope: "global", owner: "runtime/deepseek/settings.ts", what: "API 直连一轮回复最多输出的 token 数" },
  { key: "settings:scratchpad-shortcut", scope: "global", owner: "features/scratchpad/service.ts", what: "便签窗口的全局快捷键" },
  { key: "settings:scratchpad-safe-newlines", scope: "global", owner: "features/scratchpad/service.ts", what: "便签「复制」是否合并换行" },
  { key: "chat.settings", scope: "global", owner: "runtime/chat-settings.ts", what: "设置 → 界面：对话的设置（会话开始时 runtime 读）" },
  { key: "modelChannels", scope: "global", owner: "runtime/channels.ts", what: "模型渠道" },
  { key: "profileIcon:", scope: "profile", owner: "runtime/channels.ts", what: "内置模型渠道自定义图标" },
  { key: "hiddenProfiles", scope: "global", owner: "runtime/channels.ts", what: "藏起来的模型" },
  { key: "prompt-templates", scope: "global", owner: "features/prompttemplates/service.ts", what: "提示词模板" },
  { key: "mcp:servers", scope: "global", owner: "features/mcp/service.ts", what: "Studio 自己的 MCP 服务器" },
  { key: "mcp:global", scope: "global", owner: "features/mcp/service.ts", what: "MCP 服务器默认开关" },
  { key: "mcp:status", scope: "global", owner: "features/mcp/service.ts", what: "MCP 服务器上次的状态" },
  // State the Host keeps
  { key: "scratchpad", scope: "global", owner: "core/shared.ts", what: "便签第 2 阶段的纯文本（只在没有 scratchpad:doc 时读）" },
  { key: "scratchpad:doc", scope: "global", owner: "features/scratchpad/service.ts", what: "便签的文档" },
  { key: "scheduler:task", scope: "global", owner: "core/shared.ts", what: "调度任务的 id" },
  { key: "dsh:check", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 上次「检查」的结果" },
  { key: "dsh:config-options", scope: "global", owner: "runtime/dsh/install.ts", what: "DSH 上次给的模型和选项（API Key）" },
  { key: "dsh:config-options:account", scope: "global", owner: "runtime/dsh/install.ts", what: "同上，用桌面版账号时" },
  { key: "antigravity:choices", scope: "global", owner: "runtime/antigravity/antigravity-runtime.ts", what: "Antigravity 上次返回的模型和思考强度选项" },
  { key: "claude:remote-models:", scope: "profile", owner: "runtime/claude/claude-runtime.ts", what: "Claude / GLM / 第三方 Anthropic 兼容渠道拉取到的远端模型列表" },
  { key: "deepseek:remote-models", scope: "global", owner: "runtime/deepseek/deepseek-runtime.ts", what: "DeepSeek API 直连拉取到的远端模型列表" },
  { key: "duty.items", scope: "global", owner: "features/duty/service.ts", what: "值守项" },
  { key: "duty.runs", scope: "global", owner: "features/duty/service.ts", what: "值守的运行记录" },
  { key: "duty.found", scope: "global", owner: "features/duty/service.ts", what: "值守检查上次找到的" },
  { key: "duty.sessions", scope: "global", owner: "features/duty/service.ts", what: "值守开的会话 → 值守项（留最近 300 个）" },
  { key: "bots.folders", scope: "global", owner: "features/bots/folders.ts", what: "机器人侧栏文件夹、成员、折叠状态和旧版导入标记" },
  { key: "bots.enabled", scope: "global", owner: "features/botdata/data.ts", what: "是否启用本机 Bots" },
  { key: "bots.confirmHomeReset", scope: "global", owner: "features/botdata/data.ts", what: "新建主聊天之前是否询问" },
  { key: "bots.sharedSkills", scope: "global", owner: "features/botdata/skills.ts", what: "本机 Bot 共有技能" },
  { key: "bots.memorySource:", scope: "bot", owner: "features/bots/memory.ts", what: "Bot 已整理的聊天消息，随 Bot 删除" },
  { key: "bots.recentDiscussion:", scope: "bot", owner: "features/bots/recent.ts", what: "成员参与的近期讨论摘录，限量保留，随机器人删除" },
  { key: "bots.suggestions:", scope: "bot", owner: "features/bots/suggestions.ts", what: "Bot 用 bot_suggest 提交的建议，以及两周内采纳或忽略过的标题（用来去重），随 Bot 删除" },
  { key: "bots.lessons:", scope: "bot", owner: "features/botdata/lessons.ts", what: "Bot 的待确认经验：验收通过的交付里的通用经验、没能写进工程笔记的本工程经验、建议提到通用经验的重复条目，处理过的留两周，随 Bot 删除" },
  { key: "bots.stats:", scope: "bot", owner: "features/bots/stats.ts", what: "Bot 的交付统计：它提交的交付按工程、通道、模型、派工路线、是否主控卡分行，记主控或人接受、退回的次数，随 Bot 删除" },
  { key: "bots.items:", scope: "bot", owner: "features/bots/items.ts", what: "Bot 用 bot_item_add / bot_item_set 记的事项（交付或要用户决定的事），结束的留两周，随 Bot 删除" },
  { key: "bots.lessonHistory:", scope: "bot", owner: "features/botdata/lessons.ts", what: "经验冲突处理前的规则、来源和选择，随机器人删除" },
  { key: "bots.work:", scope: "bot", owner: "features/bots/work.ts", what: "按机器人记录跟进条件、通知和独立工作来源，任务进度读取原卡" },
  { key: BOT_OPERATION_PREFIX, scope: "operation", owner: "features/bots/operation-record.ts", what: "聊天内操作的实际回执与截图引用，清理原会话、团队、工作或项目时一同清理" },
  { key: CHAT_COMMIT_PREFIX, scope: "operation", owner: "features/bots/chat-commit.ts", what: "聊天内本地 Git 提交的防重记录和已核实的提交号" },
  { key: "bots.groupWork:", scope: "bot", owner: "features/botleads/group-work.ts", what: "按团队记录本人选定的来源和交办回执，删除团队时清除关联，任务保留" },
  { key: GROUP_COLLABORATION_PREFIX, scope: "task", owner: "features/botleads/group-work.ts", what: "从群聊方案确认的新主控的协作方式和有限复验授权" },
  { key: "bots.commission:", scope: "task", owner: "features/bots/work.ts", what: "机器人独立交办。1 为正式验收，chat 为仅在对话中交付" },
  { key: "bots.topicProposals:", scope: "bot", owner: "features/bots/proposals.ts", what: "Bot 用 bot_topic_propose 提的开专题方案：等用户同意或拒绝，处理过的留 30 天，最多留 50 条，随 Bot 删除" },
  { key: "bots.sessionPrompt:", scope: "session", owner: "features/botdata/data.ts", what: "Bot 聊天启动时解析的技能引用" },
  { key: "bots.deliveredContext:", scope: "session", owner: "runtime/runtime.ts", what: "Bot 当前资料的送达指纹，供后续回合判断是否刷新" },
  { key: "bots.taskExecutor:", scope: "task", owner: "features/botdata/data.ts", what: "持卡记录：Bot 身份、来源、代次和运行设置" },
  { key: "bots.holderSwitch:", scope: "task", owner: "store/holder-switch.ts", what: "换持卡人：待切换的内容、切换代次、被换下的会话（不能恢复）" },
  { key: "sessions.inbox", scope: "global", owner: "features/sessions/inbox.ts", what: "收件箱里有待送消息的会话" },
  { key: "sessions.inbox.paused", scope: "global", owner: "features/sessions/inbox.ts", what: "用户停止会话后暂停自动投递，重启仍保持" },
  { key: "sessions.inbox.systemPause:", scope: "session", owner: "features/sessions/inbox.ts", what: "系统暂停投递的原因，手动停止或恢复时清除" },
  { key: SESSION_ROUTING_PREFIX, scope: "session", owner: "store/store.ts", what: "最近送达的消息显式提及的子会话派工组，下一条未指定时清除" },
  { key: AUTO_ASSISTANT_PREFIX, scope: "session", owner: "features/sessions/service.ts", what: "主动协作助手对应的本人消息和分工摘要，用于去重、限额和联动停止" },
  { key: PERSONAL_INPUT_PREFIX, scope: "session", owner: "store/store.ts", what: "最近送达的本人工作消息和送达顺序，其他输入送达后清除" },
  { key: SESSION_WORKTREE_SWITCH_PREFIX, scope: "session", owner: "features/sessions/service.ts", what: "原会话待执行的工作树切换，阻止下一轮消息提前投递" },
  { key: SESSION_GIT_BASE_PREFIX, scope: "session", owner: "features/repository/session-changes.ts", what: "会话启动或切换工作树时的 Git HEAD 基线提交，用于对比自开始至今的净改动" },
  { key: "sessions.peer-queue", scope: "global", owner: "features/sessions/inbox.ts", what: "收件箱以前 session_send 的队列（启动时迁进收件箱，过一两个版本删）" },
  ...ORDER_JOBS,
  ...UNITY_REVIEWS,
  ...EDITOR_STATE,
  ...RESOURCE_HISTORY,
  ...ORDER_TREES,
  ...TEAM_BOARD,
  ...TEAM_CHAT,
  // Per session, task, project: deleted with it (Store.purge)
  { key: "role-stamp:", scope: "session", owner: "core/role.ts", what: "会话上次看到的角色卡" },
  { key: "message-purpose:", scope: "session", owner: "runtime/message-purpose.ts", what: "结构化消息用途、实际回合用途和 Bot 对话标记" },
  { key: "codex-lead-readonly:", scope: "session", owner: "runtime/codex/codex-runtime.ts", what: "Codex 主控只读会话的运行时标识" },
  { key: "codex-lead-grant:", scope: "session", owner: "runtime/codex/codex-runtime.ts", what: "主控会话明确获准使用的 Codex 线程及权限" },
  { key: CODEX_PROMOTED_THREAD_PREFIX, scope: "session", owner: "runtime/codex/codex-runtime.ts", what: "Codex 原地升级的线程，重连时复验权限和工具" },
  { key: CODEX_INQUIRY_THREAD_PREFIX, scope: "session", owner: "runtime/codex/codex-runtime.ts", what: "为只读追问临时隔离工具的线程，重新开工前恢复配置" },
  { key: "dsh-lead-readonly:", scope: "session", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 主控只读会话的运行时标识" },
  { key: "dsh-full-access:", scope: "session", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 完全访问会话启动时的运行时标识" },
  { key: "dsh-workspace-write:", scope: "session", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 工作目录可写会话启动时的运行时标识" },
  { key: "dsh-launch-delivered:", scope: "session", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 上次随消息送出的启动说明（指纹和当时的上下文用量），没变就不再重发" },
  { key: "deepseek-lead-readonly:", scope: "session", owner: "runtime/deepseek/deepseek-runtime.ts", what: "API 直连主控只读会话的运行时标识" },
  { key: "pi-lead-readonly:", scope: "session", owner: "runtime/pi/pi-runtime.ts", what: "Pi 主控只读会话的运行时标识" },
  { key: "antigravity-lead-readonly:", scope: "session", owner: "runtime/antigravity/antigravity-runtime.ts", what: "Antigravity 主控只读会话的运行时标识" },
  { key: "antigravity-lead-agent:", scope: "session", owner: "runtime/antigravity/antigravity-runtime.ts", what: "Antigravity 主控使用了受限原生工具配置的线程标识" },
  { key: "dsh-session-readonly:", scope: "session", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 创建时只读权限的可核验标识，询问不能仅依赖后改设置" },
  { key: "annotation-seq:", scope: "session", owner: "features/review/service.ts", what: "批注编号" },
  { key: "report-turn:", scope: "session", owner: "features/sessions/reports.ts", what: "已汇报过的那一轮" },
  { key: "claude.login:", scope: "session", owner: "runtime/claude/claude-login.ts", what: "会话用的 Claude 登录方式" },
  { key: "claude-handoff-seen:", scope: "session", owner: "runtime/claude/transcripts.ts", what: "已读过的子会话交回" },
  { key: "claude-adopted:", scope: "outside", owner: "runtime/claude/outside.ts", what: "接续已有会话：已经接过的原会话 → 接着做的 Studio 会话" },
  { key: "mcp-identity:session:", scope: "session", owner: "mcp/identity.ts", what: "会话的 MCP token" },
  { key: "mcp-identity:token:", scope: "token", owner: "mcp/identity.ts", what: "MCP token → 会话（跟着会话删）" },
  { key: "mcp:project:", scope: "workspace", owner: "features/mcp/service.ts", what: "项目的 MCP 开关" },
  { key: "projects.allowedBots:", scope: "workspace", owner: "store/workspace-bots.ts", what: "项目的可接卡 Bot 名单，留空表示所有 Bot 都能接" },
  { key: "dsh-folder:", scope: "folder", owner: "runtime/dsh/dsh-runtime.ts", what: "DSH 改过权限的文件夹（按路径，不随会话删）" },
];

/** Old databases still have these task records even though no new writes are made.
 * Only purge them when the user removes the corresponding archived task. */
export function kvPrefixes(scope: "session" | "task" | "workspace"): string[] {
  const prefixes = KV_KEYS.filter(k => k.scope === scope).map(k => k.key);
  if (scope === "session") prefixes.push("subsession-setup:");
  if (scope === "task") prefixes.push("remote.review-comments:");
  return prefixes;
}

/** The session's key that holds its MCP token; the token's own key is `MCP_TOKEN_PREFIX + token`. */
export const MCP_SESSION_PREFIX = "mcp-identity:session:";
export const MCP_TOKEN_PREFIX = "mcp-identity:token:";
export const MESSAGE_PURPOSE_PREFIX = "message-purpose:";
export const TASK_PARTICIPATION_PREFIX = "task.botParticipation:";
export const TASK_CAPABILITIES_PREFIX = "task.capabilities:";
export const GROUP_WORK_PREFIX = "bots.groupWork:";
export const TASK_EXECUTOR_PREFIX = "bots.taskExecutor:";
export const BOT_COMMISSION_PREFIX = "bots.commission:";
export const DELIVERY_MODE_PREFIX = "task.delivery-mode:";
export const TASK_COMPLETION_ARCHIVE_PREFIX = "task.completion-archive:";
export const CONTEXT_BINDING_PREFIX = "context-binding:";
export const CONTEXT_PREREQUISITES_PREFIX = "context-prerequisites:";
