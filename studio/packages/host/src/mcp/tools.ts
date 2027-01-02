import type { HostService } from "../service.js";
import { featureTools, installedFeatures } from "../features/index.js";
import { checkedTools } from "../feature-registration.js";
import { planTools } from "../features/sessions/plan-tool.js";
import { reviewTool } from "../features/sessions/plan-reviews.js";
import type { McpDiscovery } from "./identity.js";
import type { Task } from "@amo-studio/protocol";
import { isRemoteCopy } from "../core/shared.js";
import { AMO_MCP_INSTRUCTIONS } from "./instructions.js";
import { fail, toolContext, type AmoTool, type McpCaller } from "./tool-kit.js";
import { BOT_TASK_GET_TOOL, botConversationTool, isBotPeerTool, isBotWorkTool, LEAD_MANAGEMENT_TOOLS, PLAN_TOOL } from "./names.js";
import { currentMessagePurpose } from "../runtime/message-purpose.js";
import { isBotHome, isBotTask } from "../features/botdata/data.js";
import { isolatedOrderOwner } from "../store/work-order-identity.js";
import { isLocalLeadSession } from "../core/bot-lead-access.js";
import { isManagedPeer } from "../store/task-execution-permission.js";
import { externalTools } from "./external-tools.js";

// The AMO MCP tools, defined once: the Host serves them over HTTP at /mcp (Codex sessions), and Claude sessions get the
// same tools in-process through the SDK, so no token has to reach the Claude CLI.
// Tool access depends on the caller's session. Claude's in-process server is bound to its session, and a Codex
// thread carries its own token in a header (spikes/RESULTS.md section j).
// Each feature declares its tools (features/<name>/mcp.ts).

export type { AmoTool, McpCaller, ToolResult } from "./tool-kit.js";

export { AMO_MCP_INSTRUCTIONS, AMO_MCP_NAME, botInstructions } from "./instructions.js";

/**
 * 设置 → 功能 → 命令行适配 (2026-11-06, agent-env.ts has the survey): what goes wrong on Windows besides encoding — quotes
 * and heredocs (Claude's Bash, 158 times), backslashes lost on the way (Claude's Bash tool turned `\\` into `\` even in
 * single quotes and quoted heredocs, seen 2026-11-06; PowerShell's did not), and bash habits in PowerShell (Codex: `&&`
 * and heredocs in Windows PowerShell 5.1, 635 parse errors). Added to the instructions while the switch is on.
 */
export const SHELL_HELP_INSTRUCTIONS =
  "Commands on Windows: in Bash (Git Bash) write Windows paths with forward slashes (G:/PROJECT/...). Backslashes can be halved before bash sees them — `\\\\` in a path, regex or escape may arrive as `\\`, even inside single quotes or a quoted heredoc — so a script with backslashes, regexes or quotes inside quotes goes into a file (written with your file tool) and is run from there, not inline through node -e, python -c or a heredoc. In PowerShell use PowerShell syntax only (no heredocs, no head/tail/grep, no && in Windows PowerShell 5.1) and read and write text with -Encoding utf8. Python prints UTF-8 here (PYTHONUTF8=1 is set for you).";

/** The instructions as this Studio gives them: the shared part, plus the Windows command help while it is on. */
export function amoInstructions(service: HostService): string {
  return service.config.shellHelp() ? `${AMO_MCP_INSTRUCTIONS}\n\n${SHELL_HELP_INSTRUCTIONS}` : AMO_MCP_INSTRUCTIONS;
}

/** Every AMO tool for one caller (null: reading only): the features' tools, reading ones first; none of a feature turned off. */
export function amoToolsFor(service: HostService, caller: McpCaller | null, botOnly = false, discovery?: McpDiscovery): AmoTool[] {
  const ctx = toolContext(service, caller);
  ctx.discoveringVision = discovery === "vision";
  const off = new Set<string>(service.config.disabledFeatures());
  const bot = botOnly || isBotCaller(service, caller);
  // Delegated plans go to the commissioning Bot's home, never its separate review chats.
  const canReview = !bot || !caller || isBotHome(service.store, caller.sessionId);
  const session = caller && service.store.getSession(caller.sessionId);
  if (session && isolatedOrderOwner(service.store, session.taskId)) return [];
  const peer = !!session && isManagedPeer(service.store, session);
  const worker = !!session?.taskId && !!service.store.getTask(session.taskId)?.managerTaskId;
  const leadTask = !!session && !!(session.botLeadTerm || session.taskId && service.store.getTask(session.taskId)?.lead);
  const lead = leadCatalog(service, caller);
  const tools = installedFeatures(service).filter((f) => !off.has(f.name) && (!bot || f.name === "bots")).flatMap(f => featureTools(f, ctx))
    .filter((t) => t.name === "bot_suggestion_status" ? canReview : t.name === "bot_collaborate" || botConversationTool(t.name) === bot || !!session?.botLeadTerm && isBotPeerTool(t.name))
    // The general guide also describes project paths, task ownership and topics. A chat may only refresh its own identity.
    .concat(bot && !off.has("bots") && !off.has("guide") ? [{
      name: "amo_whoami", title: "我的聊天身份", readOnly: true, autoApprove: true, inputSchema: {},
      description: "核对当前机器人的身份、职责、所在对话、消息来源、可见项目和权限。",
      run: () => {
        const card = caller && service.bots.chatWhoami(caller.sessionId);
        return card ? { content: [{ type: "text", text: card }] } : fail("当前没有可核对的机器人聊天身份。");
      },
    } satisfies AmoTool] : [])
    // The turn checklist also belongs to Bot conversations, independent of the task-management tools.
    .concat(off.has("sessions") ? [] : planTools(service, caller, discovery === "plan"))
    .concat(!off.has("sessions") && canReview ? [reviewTool(service, caller)] : [])
    .concat(caller && !bot && !peer && !worker && !leadTask && !lead ? externalTools(service, caller.sessionId) : [])
    .filter((t) => (!peer || t.readOnly) && !(worker && !leadTask && t.name === "task_message"))
    .filter((t) => t.readOnly || (leadTask ? lead && leadMayUse(t) && t.name !== "task_set_lead" : !lead || leadMayUse(t)))
    // These tools check the local scope themselves, without disclosing a remote copy's metadata.
    .map((t) => keepLeadReadOnly(service, caller, t.name === BOT_TASK_GET_TOOL || isBotWorkTool(t.name) ? t : keepOffRemoteCopies(service, t), lead));
  return checkedTools([...tools.filter((t) => t.readOnly), ...tools.filter((t) => !t.readOnly)]);
}

export function isBotCaller(service: HostService, caller: McpCaller | null): boolean {
  return !!caller && isBotTask(service.store, service.store.getSession(caller.sessionId)?.taskId ?? null);
}

// The tools here are available for management from the appointment's designated session.
// mailbox_read marks messages read, so it is a write in MCP despite being a reading capability.
const leadManagementTools = new Set<string>(LEAD_MANAGEMENT_TOOLS);
const leadMayUse = (tool: AmoTool): boolean => tool.readOnly || tool.name === PLAN_TOOL || leadManagementTools.has(tool.name);

// This decision concerns registration only. Each invocation below still checks
// the live role, turn purpose and pause, including cached handles from an old turn.
export function leadCatalog(service: HostService, caller: McpCaller | null): boolean {
  const session = caller && service.store.getSession(caller.sessionId);
  return !!(session && (session.runtime === "claude" || service.sessions.discoveringResumeTools(session.id)) &&
    isLocalLeadSession(service.store, session, { allowPaused: true })) || isLeadCaller(service, caller);
}

export function isLeadCaller(service: HostService, caller: McpCaller | null): boolean {
  const session = caller && service.store.getSession(caller.sessionId);
  if (!session?.taskId) return false;
  if (isLocalLeadSession(service.store, session)) return true;
  try { service.botLeads.assertManagementSession(session.id); return true; }
  catch { return false; }
}

/** Recheck when invoked: an SDK server or a cached tool may predate the task being marked as 主控. */
function keepLeadReadOnly(service: HostService, caller: McpCaller | null, tool: AmoTool, wasLead: boolean): AmoTool {
  return {
    ...tool,
    autoApprove: tool.autoApprove || (wasLead && leadMayUse(tool)),
    run: (args, signal) => {
      if (caller) {
        if (!tool.readOnly && currentMessagePurpose(service.store, caller.sessionId) === "inquiry") return fail("本轮是只读询问，不能修改任务、提交交付或执行其他写操作；需要继续工作时由主控明确派工。");
        const session = service.store.getSession(caller.sessionId);
        if (!tool.readOnly && session && isManagedPeer(service.store, session)) return fail("受管协作会话只负责只读核查，请在回复中把结论和证据交给发起者。");
        if (session && isolatedOrderOwner(service.store, session.taskId)) return fail("Plane 自测会话只在隔离验收目录运行测试。");
        const task = session?.taskId ? service.store.getTask(session.taskId) : null;
        if (!tool.readOnly && tool.name !== "task_set_lead" && task && service.tasks.leadPromotion.pendingLocal(task.id)?.state === "switching") {
          return fail("任务正在切换原会话的主控权限，请稍后继续。");
        }
        if (!tool.readOnly && session && (session.botLeadTerm || task?.lead) && !isLeadCaller(service, caller)) {
          return fail(task?.leadMode === "local"
            ? "此会话没有本地主控的写权限，请打开任务上的只读主会话。"
            : task?.lead && !service.botLeads.currentTerm(task.id)
            ? "主控待绑定机器人，请在原任务侧栏的「主控」中选择「绑定机器人」。"
            : "此会话没有当前任期的写权限，请打开任务的现任主控会话。");
        }
        const topic = session?.topicId ? service.store.getTopic(session.topicId) : task?.topicId ? service.store.getTopic(task.topicId) : null;
        if (!tool.readOnly && (!session || session.archivedAt || task?.archivedAt || topic?.archivedAt)) return fail("调用会话、任务或专题已归档，不能继续写入。");
      }
      const lead = isLeadCaller(service, caller);
      if (wasLead && !lead && !tool.readOnly) return fail("主控身份已取消，旧工具的自动批准已失效；请刷新会话工具后按执行任务权限操作。");
      return lead && !leadMayUse(tool)
        ? fail("主控可以管理任务和画布，本地文件只读，不能在主控任务里另开执行会话或修改执行设置。请把具体实现和文件修改分配给执行任务。")
        : tool.run(args, signal);
    },
  };
}

/**
 * 远程 (2026-10-29): a copy of a task another computer granted this one (Task.remote, sessions running "remote") is that
 * computer's task — agents here neither read nor change it (no notes, 说明, mail, sessions, canvas). Any tool given the id
 * of such a task or of one of its sessions answers so; board_list leaves them out (read-model.ts).
 */
function keepOffRemoteCopies(service: HostService, tool: AmoTool): AmoTool {
  return {
    ...tool,
    run: (args, signal) => {
      const copy = remoteCopyNamed(service, args);
      if (!copy?.remote) return tool.run(args, signal);
      return fail(`「${copy.title || "未命名任务"}」是 ${copy.remote.name}（${copy.remote.account}）授权给这台电脑的远程任务，在那台电脑上运行：这里的 AMO 工具不读也不改它（只能由人在 Studio 里打开它操作）。`);
    },
  };
}

/** The remote copy whose id (a task's or a session's) is among a call's arguments, if any. */
export function remoteCopyNamed(service: HostService, args: unknown): Task | null {
  const ids = new Set<string>();
  const collect = (v: unknown, depth: number) => {
    if (typeof v === "string") {
      if (v.length <= 100) ids.add(v);
    } else if (depth < 2 && Array.isArray(v)) for (const x of v) collect(x, depth + 1);
    else if (depth < 2 && v && typeof v === "object") for (const x of Object.values(v)) collect(x, depth + 1);
  };
  collect(args, 0);
  for (const id of ids) {
    const task = service.store.getTask(id);
    if (task?.remote) return task;
    const session = task ? undefined : service.store.getSession(id);
    if (isRemoteCopy(session) && session?.taskId) {
      const owner = service.store.getTask(session.taskId);
      if (owner?.remote) return owner;
    }
  }
  return null;
}
