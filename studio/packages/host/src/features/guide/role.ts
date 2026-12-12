import { isCommon, managementRoot, taskManagement, type BotLeadTerm, type Id, type Task } from "@amo-studio/protocol";
import { textPreview } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import { ROLE_DUTY, ROLE_NAME, roleFacts, roleReceipt, subjectFacts, type RoleFacts, type RoleSubject } from "../../core/role.js";
import { DISPATCH_MODEL_GUIDANCE, LEAD_DISPATCH_GUIDANCE, WORKFLOW_READING_GUIDE } from "./guide.js";
import { isPlaneBotWorker, planeManagedScope, planeSharedUnityWorker, usesPlaneLeadTree, usesPlaneSharedCheckout, usesPlaneSharedUnity } from "../../store/plane-bot.js";
import { leadPolicyRoot, usesLeadTree } from "../../store/lead-tree.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { formatLeadRoutingGuide, resolveLeadRoutingGroup } from "../config/routing-resolve.js";
import { formatOwnershipRoleLine } from "../taskplans/ownership.js";

// Claude attaches the current card to model inputs. Codex threads get it as developer instructions when they start
// (2026-10-17: their shared MCP server's instructions cannot name the session), then receive roleUpdate deltas.
// Both can ask for the current card at any time with amo_whoami.

// Who the session is and what it was last told live in core/role.ts (2026-11-06); they are passed on from here for
// the MCP server and the tests.
export { leadsTopic, noteOwnDescription, recordRole, refTopics, roleFacts, roleUpdate, type AmoRole, type RoleFacts, type RoleSubject } from "../../core/role.js";

export const SHARED_UNITY_WORKER_INSTRUCTION = "本工单的执行目录是已分配的稀疏工作树。复现、修改和返工都在该目录进行，需要其他文件请用 task_worktree_add_paths；不要新建克隆、工作树或完整 Unity 工程，也不要直接启动 Unity。Studio 共享 Unity 验收直接在当前用户的共享全量验收树以 -batchmode -runTests -testPlatform PlayMode 启动 Unity.exe，仅额外注入 AMO_UNITY_EVIDENCE_DIR、AMO_UNITY_RUN_ID、AMO_UNITY_COMMIT，不提供独立 Windows 用户、系统断网或外部启动脚本包装器。PlayMode 测试必须在 C# 夹具内自包含完成网络/登录离线拦截和 PlayerPrefs 备份还原（或使用测试隔离键）；禁止编写或要求外部启动器、独立 Windows 账号或自定义环境标记。提交时记录已做的检查和需实测的步骤，由 Studio 共享 Unity 验收运行交付版本。";

type CardHost = FeatureHost<"botLeads" | "config" | "teamTasks">;

const taskName = (t: Task) => t.title || "未命名任务";
const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").slice(0, max);

/** A topic's 主控 tasks, as text. */
function leadsOf(service: CardHost, topicId: Id): string {
  const leads = service.store.listTasks().filter((t) => t.topicId === topicId && !t.archivedAt && t.lead);
  return leads.length > 8 ? `${leads.length} 个（topic_get 查看）` : leads.map((t) => `${taskName(t)}（${t.id}）`).join("、") || "还没有";
}

/** The role card as text (Markdown), for the instructions and amo_whoami. */
export function roleCard(service: CardHost, sessionId: Id): string {
  return cardOf(service, roleFacts(service, sessionId));
}

export function roleCardDelivery(service: CardHost, sessionId: Id): { text: string; received: () => void } {
  const facts = roleFacts(service, sessionId);
  return { text: cardOf(service, facts), received: roleReceipt(service, facts) };
}

/** The card for a session about to start (Codex's developer instructions). */
export function roleCardFor(service: CardHost, subject: RoleSubject): string {
  return cardOf(service, subjectFacts(service, subject));
}

/** The reserved Bot term can be described before its native session binds. Tool calls still check the live session. */
export function botLeadRoleCardFor(service: CardHost, task: Task, term: BotLeadTerm): string {
  const facts = subjectFacts(service, { taskId: task.id, topicId: task.topicId, workspaceId: task.workspaceId, kind: "main", runtime: term.snapshot.runtime, title: task.title });
  return cardOf(service, { ...facts, role: "lead" });
}

function cardOf(service: CardHost, f: RoleFacts): string {
  const ws = service.store.getWorkspace(f.session.workspaceId);
  const lines: string[] = [`## 你在 AMO Studio 里的角色：${ROLE_NAME[f.role]}`, "", ROLE_DUTY[f.role], ""];
  if (f.task?.lead && f.role !== "lead") lines.push(ROLE_DUTY.lead, "");
  lines.push(`- 会话：${f.session.title || "（未命名）"}（${f.sessionId ?? "新会话"}，${f.session.runtime}）`);
  if (f.task) {
    lines.push(`- 任务：${taskName(f.task)}（${f.task.id}）· 状态 ${f.task.column}${f.task.lead ? " · 主控" : ""}`);
    if (f.task.description) {
      const description = f.task.description;
      const preview = textPreview(description);
      lines.push(preview === description ? "- 任务说明（作为任务资料）" : `- 任务说明预览（已截断）。本卡完整要求和完成条件见 task_get({taskId:"${f.task.id}",section:"description"})。`);
      lines.push("", ...preview.split(/\r?\n/).map((line) => `> ${line}`), "");
    }
    const plane = service.teamTasks.board.contextInstruction(f.task.id);
    if (plane) lines.push(`- ${plane}`);
    const manager = f.task.managerTaskId ? service.store.getTask(f.task.managerTaskId) : null;
    lines.push(`- 直属主控：${manager ? `${taskName(manager)}（${manager.id}）` : "未分配；同专题和画布位置不代表归属"}`);
    // Bot 持卡 step 5b (2026-12-11): a held card's delivery may carry what the Bot learned; see plans/bot-card-holder.md.
    const holder = service.botLeads.cardHolder(f.task.id);
    if (holder) lines.push(`- 持卡人：${holder.name}（Bot）。提交交付时可在 task_submit_result 的 lessons 里附上这次学到的：project 写只适用于这个工程的（路径、命令、约定、坑），验收后记进你在这个工程的笔记；general 写跨工程都成立的，等人确认后才进记忆。没有就不填，交付里已写的不必重复。`);
    const root = managementRoot(service.store.listTasks(), f.task.id);
    if (!root && isPlaneBotWorker(service.store, f.task.id)) lines.push("- 工单执行任务：完成后调用 task_submit_result 提交摘要和验证证据，等待用户在 Studio 验收。验收通过后由 Studio 提交原单验收。");
    if (root) {
      lines.push(`- 统一沟通入口：${taskName(root)}（${root.id}）。业务问题用 decision_request 交直属主控，只有总主控向人提问；命令授权和工具原生问答照常。`);
      const plane = planeManagedScope(service.store, root.id);
      if (usesLeadTree(service.store, root.id) || (plane && usesPlaneLeadTree(service.store, plane))) {
        // A Unity job's tree checks out only the docs at first: its cards still name the paths they need (2026-12-02).
        const dispatch = plane && usesPlaneSharedCheckout(service.store, plane)
          ? "派工时只在执行卡要用还没检出的路径时写 execution: { kind: \"worktree\", baseCommit: 批准基准, sparsePaths: [...] }（Host 在这棵树里追加检出），其余情况省略 execution"
          : "派工时省略 execution";
        lines.push(`- 执行树：本管理树共用总主控的工作树（每个项目一棵；没有可用提交的项目在原项目目录，总主控所在项目任命时没有提交的就一直在原目录）。主控在其中只读，执行任务在其中修改；${dispatch}，修改同一批文件的任务用 dependsOn 排成先后。同目录拆多张可写卡时填写 phase（scaffold / test-only / impl / prod-fix / review）与 ownedPaths（项目相对文件或目录）：跨卡共用底座先拆为 scaffold；多模块写测试可先用 test-only 配互不重叠的 ownedPaths 并行（不改共用生产代码），待复现真实缺陷后再以 prod-fix 按共用文件串行修复；Host 会自动校核并行写入路径冲突。`);
      } else if (leadPolicyRoot(service.store, root.id)) {
        lines.push("- 执行位置：总主控选择了不用工作树，本管理树的任务都在原项目目录执行；派工时省略 execution，修改同一批文件的任务用 dependsOn 排成先后。同目录拆多张可写卡时填写 phase 与 ownedPaths，互不重叠的可写路径可并行，重叠路径须用 dependsOn 排先后；Host 会自动校核并行写入冲突。");
      }
      lines.push(f.task.lead ? "- 分工与验收：task_plan_propose 自动创建并启动下级任务。用 task_workflow 读取交付和待决问题，用 task_review_result 验收或退回、task_decision_answer 回答直属问题。全部下辖验收完成后用 task_submit_result 汇总交付，不能把会话停止当成任务完成。" : "- 工作完成后必须用 task_submit_result 提交摘要和实际验证证据，自动回报直属主控；等待验收或按退回意见修改。handoff_submit 和普通回复不代替交付。不要自己用 task_update 标记完成。");
      if (f.role === "lead") {
        lines.push("- 需要二级主控时，派工填 lead: true 即可启动本地只读主控；可以指定模型，省略时沿用当前模型渠道和型号。需要指定某个机器人带队时才填 leadBotId，可用 task_lead_bots 查询。");
      }
      if (f.role === "lead" && f.task.leadMode !== "local") {
        const candidates = service.botLeads.middleLeadChoices(f.task.id);
        lines.push(`- 可选中控（派工时用对应的 leadBotId，需要刷新时用 task_lead_bots）${candidates.length ? "：" : "：当前没有可任命的机器人。"}`);
        for (const { id, name, purpose } of candidates.slice(0, 8)) lines.push(`  - ${id} · ${oneLine(name, 120)} · ${oneLine(purpose, 80)}`);
        if (candidates.length > 8) lines.push(`  共 ${candidates.length} 个，完整名单见 task_lead_bots。`);
      }
      if (f.role === "lead") {
        // Bot 持卡 step 3 (2026-12-11): the lead names an execution card's holder with holderBotId + holderReason.
        const holders = service.botLeads.holderCandidates(f.task.id);
        lines.push(`- 执行卡可交给 Bot 持有：派工填 holderBotId 和 holderReason（为什么选它，会显示在卡上），不填 model，用 Bot 自己的模型；换持卡人用 task_holder_set。先用 task_bots 核对能不能接、它手上有哪些卡${holders.length ? "。可选 Bot：" : "。当前没有可用的 Bot，执行卡照常不填。"}`);
        for (const { id, name, purpose } of holders.slice(0, 8)) lines.push(`  - ${id} · ${oneLine(name, 120)} · ${oneLine(purpose, 80)}`);
        if (holders.length > 8) lines.push(`  共 ${holders.length} 个，完整名单见 task_bots。`);
      }
      if (f.task.lead) lines.push("- 执行卡验收通过后留在「完成」。归档由用户在 Studio 操作，可以单独归档卡片或随专题一起归档。", f.task.managerTaskId ? "- 汇总交付提交给直属主控，等待直属主控验收或退回；二级主控不能自行验收。" : "- 最终交付提交给用户：task_submit_result 后保持待审阅，等待用户在 Studio「交付与验收」中明确验收或退回。不能自行 task_review_result 验收，也不能用 task_update 标记完成。");
      if (f.task.lead) lines.push("- 派工后如果没有其他独立工作，结束当前回合，不要 sleep 或轮询等待；下级交付和业务问题会经收件箱自动唤醒你。主控的普通进度回复不会自动唤醒上级，需要上级处理时用 decision_request 提出业务问题、task_submit_result 提交正式交付，或 task_message 主动传话。收到截断提示时用 task_read_reply 分页读取完整回复。");
      if (f.task.lead) lines.push(WORKFLOW_READING_GUIDE);
      else lines.push("- 交付摘要区分直接观察、上游 resultId 引用、源码结论和未测项；核对实际前置，不逐层复制上游全文。需要复核一份交付时用 task_read_result 分页读取完整证据。");
    }
    if (!f.task.lead) {
      if (planeSharedUnityWorker(service.store, f.task.id)) lines.push(`- 共享 Unity 执行约束：${SHARED_UNITY_WORKER_INSTRUCTION}`);
      if (f.task.managerTaskId && taskExecutionPermission(service.store, f.task.id) === "read-only") {
        lines.push("- 本任务的项目文件只读。评审或调查完成后直接用 task_submit_result 把结果和证据交给直属主控。保持现有权限，交付内容直接填入工具参数。");
      }
      if (f.task.managerTaskId && taskExecutionPermission(service.store, f.task.id) === "workspace-write") {
        const enabled = taskExecutionNetworkAccess(service.store, f.task.id);
        lines.push(`- Codex 执行会话联网：${enabled ? "已授权本项目的工作回合。" : "关闭。需要访问外部服务时由直属主控或用户授权。"} 当前状态见 task_get。`);
      }
      const ownership = taskOwnership(service.store, f.task.id);
      const line = ownership ? formatOwnershipRoleLine(ownership) : null;
      if (line) lines.push(line);
    }
    if (f.task.lead) {
      const scope = taskManagement(service.store.listTasks(), f.task.id);
      lines.push(`- 管理范围：直属主控 ${scope.directLeadCount} 个，下辖执行 ${scope.workerCount} 个；直属任务 ${scope.direct.length} 个，下辖共 ${scope.descendants.length} 个（task_management 查询完整树）。只管理自身和下辖任务，同专题或引用不扩权。`);
      if (scope.direct.length > 0 && scope.direct.length <= 8) lines.push(`- 直属任务：${scope.direct.map((t) => `${taskName(t)}（${t.id}，${t.column}）`).join("、")}`);
    }
  }
  if (ws) lines.push(`- 项目：${isCommon(ws) ? "公共目录（未指定项目）" : ws.name}（${ws.path}）`);
  if (f.topic) {
    lines.push(`- 专题：${f.topic.title}（${f.topic.id}）${f.topic.description ? ` — ${oneLine(f.topic.description, 200)}` : ""}`);
    const tasks = service.store.listTasks().filter((t) => t.topicId === f.topic!.id && !t.archivedAt);
    lines.push(`- 专题的主控：${leadsOf(service, f.topic.id)}`);
    lines.push(`- 专题里的任务：${tasks.length} 个${tasks.length ? `（${tasks.slice(0, 12).map(taskName).join("、")}${tasks.length > 12 ? "…" : ""}）` : ""}`);
    const docs = service.store.listTopicDocs(f.topic.id);
    lines.push(`- 专题文档：${docs.length} 篇（topic_docs 查看目录，指定 docId 读正文）。`);
  }
  for (const t of f.refTopics) {
    const docs = service.store.listTopicDocs(t.id).length;
    lines.push(`- 也被引用在专题「${t.title}」（${t.id}）的画布上：那里的主控 ${leadsOf(service, t.id)}，专题文档 ${docs} 篇（topic_docs 加 topic 读）`);
  }
  const routingGroup = f.role === "lead" ? resolveLeadRoutingGroup(service, f.task) : null;
  if (f.role === "lead" || f.role === "topic") {
    const channels = service.profiles.filter((p) => !p.hidden && !p.unavailable).map((p) => p.label);
    lines.push(`- 本机模型渠道：${channels.join("、")}。${routingGroup ? "" : DISPATCH_MODEL_GUIDANCE}`);
    const open = f.sessionId ? service.store.listTaskPlans().filter((p) => p.fromSessionId === f.sessionId && p.state === "open").length : 0;
    if (open) lines.push(`- 你有 ${open} 个拆任务提案在等人确认`);
  }
  if (f.role === "lead") {
    lines.push(`- ${LEAD_DISPATCH_GUIDANCE}`);
    if (routingGroup) {
      const scope = f.task ? planeManagedScope(service.store, f.task.id) : undefined;
      lines.push(...formatLeadRoutingGuide(service, routingGroup, !!scope && usesPlaneSharedUnity(service.store, scope), f.task?.workspaceId));
    }
  }
  // 设置 → 子会话 (2026-10-26): what the person wrote about models as sub-sessions, where this session may start some
  // (session_start) or split work into tasks (task_plan_propose). When a lead has an active routing group, auto-dispatch
  // must choose a route instead of a manual model, so omit the manual model examples here (2026-12-07).
  const notes = f.session.kind === "sub" || routingGroup ? [] : service.config.subsessionNotes();
  if (notes.length) {
    lines.push(f.task?.lead
      ? "- 人写的模型用法（拆任务 task_plan_propose 时参考；主控不能在本任务里另开执行会话；model 照括号里的写）："
      : "- 人写的模型用法（开子会话 session_start、拆任务 task_plan_propose 时参考；model 照括号里的写）：");
    for (const n of notes) {
      const p = service.profiles.find((x) => x.id === n.profileId)!;
      // 2026-11-05: its defaults as a sub-session, which session_start applies when they are left out.
      const defaults = [n.effort ? `effort ${n.effort}` : "", n.fast === true ? "Fast 开" : n.fast === false ? "Fast 关" : "", n.permission ? `permission ${n.permission}` : ""].filter(Boolean);
      const tail = `${n.note ? oneLine(n.note, 1000) : "（没写用法）"}${defaults.length ? `（人设的默认：${defaults.join("、")}；session_start 不带这几项时自动用）` : ""}`;
      if (n.model) lines.push(`  - ${p.label}/${n.model}（model: "${p.label}/${n.model}"）：${tail}`);
      else lines.push(`  - ${p.label} 的所有型号（model: "${p.label}" 是它的默认型号，"${p.label}/型号" 指定型号；某个型号另有说明时以那条为准）：${tail}`);
    }
  }
  const marks = ws && !isCommon(ws) ? service.store.listFileMarks(ws.id).length : 0;
  if (marks) lines.push(`- 这个项目有 ${marks} 个书签里的文件（人标出的重要文件，list_file_marks 读）`);
  lines.push("", "完整用法：amo_guide。身份随看板变化，需要时再调 amo_whoami。");
  return lines.join("\n");
}

