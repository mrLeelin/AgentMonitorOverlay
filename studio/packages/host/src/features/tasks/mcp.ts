import { z } from "zod";
import { archiveTools } from "../../mcp/archive.js";
import { managementRoot } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { LEAD_REQUEST_INSTRUCTIONS, leadEvidence } from "../../core/lead-request.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { answer, write, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { noteOwnDescription } from "../../core/role.js";
import { recordReferenceRead } from "../../store/communication.js";

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts). */
export function tasksTools({ service, caller, model, ownTask, inOwnTopic }: ToolContext): AmoTool[] {
  return [
    ...service.taskFiles.tools(caller),
    ...archiveTools(service, caller, "task"),
    {
      name: "task_set_lead", title: "将本任务升级为主控", description: LEAD_REQUEST_INSTRUCTIONS + " For subtasks, delegation or review use session_start. Include the objective, current evidence and work to coordinate. Optional routingGroup picks a configured lead routing group by name or id (defaults to the global default group when omitted). Finish the current turn after calling. Once the original work is settled, Codex keeps the original conversation after switching it to verified read-only permissions. Other supported runtimes start a read-only lead session on the same task using the caller's model profile.",
      inputSchema: { evidence: z.string().min(1).max(2000), confirm: z.boolean().optional(), summary: z.string().min(1).max(20_000), topicTitle: z.string().min(1).max(100).optional(), routingGroup: z.string().min(1).max(100).optional() }, readOnly: false, autoApprove: true,
      run: (args) => write(caller, (c) => {
        // Older callers omitted their decision. Only an explicit model decision can proceed without a click.
        const proof = leadEvidence(service.store, c.sessionId, args.evidence, args.confirm !== false);
        return service.botLeads.requestUpgrade(c.sessionId, args.summary, args.topicTitle, args.routingGroup, proof);
      }),
    },
    {
      name: "task_management", title: "管理范围", description: "Read a task's stored direct and recursive management tree, with unique lead/worker counts. Sharing a topic, reference cards or annotation lines grants no management rights.",
      inputSchema: { taskId: z.string().optional() }, readOnly: true, autoApprove: true,
      run: (args) => answer(() => model.management(args.taskId === undefined && caller ? ownTask(caller) : String(args.taskId))),
    },
    {
      name: "task_manager_set", title: "转交直属主控", description: "Set, transfer or clear (null) a managed task's direct manager. Leads may only transfer descendants within their management tree; initial assignment and cross-tree transfer require the user or topic session. This never changes local file permissions.",
      inputSchema: { taskId: z.string(), managerTaskId: z.string().nullable() }, readOnly: false, autoApprove: false,
      run: (args) => write(caller, (c) => service.tasks.setManager(String(args.taskId), args.managerTaskId, c.sessionId)),
    },
    {
      name: "board_list",
      title: "看板",
      description: "查询看板最近活跃的本地未归档任务。按项目、专题的编号或名称及状态筛选，待办用 column=todo。优先传 offset=0 每页查 20 条，续页沿用筛选、revision 和 offset=nextOffset。省略分页参数兼容全部摘要。用 task_get 查单卡详情。",
      inputSchema: { workspace: z.string().optional(), topic: z.string().optional(), column: z.enum(["todo", "doing", "review", "done"]).optional(),
        offset:z.number().int().nonnegative().optional(), revision:z.string().max(64).optional() },
      readOnly: true,
      autoApprove: true,
      run: (args) => answer(() => model.boardList(args as Parameters<typeof model.boardList>[0], args.offset === undefined && args.revision === undefined
        ? undefined : {offset:Number(args.offset ?? 0),revision:args.revision as string | undefined}),true),
    },
    {
      name: "task_get",
      title: "任务详情",
      description: "One task: its complete untruncated description (including multiline execution requirements), latest handoff summary, column, status, project, topic, dependencies, canvas group, recent progress notes and sessions (no transcripts). For a managed execution card, networkAccess shows its Codex network authorization. Read description here when the role-card preview is incomplete; do not ask the manager to resend an already stored contract.",
      inputSchema: { taskId: z.string().optional().describe("Defaults to your task."), section: z.enum(["description", "prerequisites", "handoff", "capability"]).optional().describe("按需读取任务要求、前置、交接或当前卡引用的机器人职责（带所示 botId、revision）。"),
        botId: z.string().max(80).optional(), revision: z.string().max(64).optional(), handoffId: z.string().optional(), offset: z.number().int().nonnegative().optional() },
      readOnly: true,
      autoApprove: true,
      run: (args) => answer(() => {
        const taskId = args.taskId === undefined && caller ? ownTask(caller) : String(args.taskId);
        if (args.section === "capability") {
          if (!caller || !args.botId || !args.revision) throw new HostError("bad_request","请在本卡使用职责预览里的 botId 和 revision。");
          return service.bots.capabilityPage(caller.sessionId,taskId,String(args.botId),String(args.revision),Number(args.offset ?? 0));
        }
        if (args.section === "prerequisites") return service.taskPlans.prerequisitePage(taskId, Number(args.offset ?? 0));
        if (args.section === "handoff") {
          const page = model.handoffPage(taskId, typeof args.handoffId === "string" ? args.handoffId : "", Number(args.offset ?? 0));
          if (caller) recordReferenceRead(service.store, caller.sessionId, "handoff", page.handoffId, page.text);
          return page;
        }
        if (args.section !== "description") {
          const saved = service.store.getTask(taskId);
          const ownership = taskOwnership(service.store, taskId);
          const task = { ...model.taskGet(taskId), originBrief: saved?.workspaceId === saved?.originBrief?.workspaceId ? saved?.originBrief : undefined, requiredChecks: saved?.requiredChecks, testScope: ownership?.testScope, unityScope: ownership?.unityScope };
          if (task.lead && caller && service.store.getSession(caller.sessionId)?.taskId === taskId) {
            const row = service.store.findItems(caller.sessionId, "notice", { "leadPatch.taskId": taskId }, { newest: true, limit: 1 })[0];
            if (row?.type === "notice" && row.leadPatch) {
              const { path, line, state, baseHash, resultHash, decidedAt, detail } = row.leadPatch;
              return { ...task, latestLeadPatch: { itemId: row.id, path, line, state, baseHash, resultHash, decidedAt, detail } };
            }
          }
          return task;
        }
        const task = service.requireTask(taskId);
        if (caller) recordReferenceRead(service.store, caller.sessionId, "assignment", taskId, task.description ?? "");
        return { id: task.id, title: task.title, description: task.description ?? "" };
      }),
    },
    {
      name: "task_network_access",
      title: "修改执行卡联网授权",
      description: "The current direct lead can enable or revoke outbound network access on an idle managed Codex workspace-write task in its assigned project. Set enabled=true when the user authorized external calls. Read the current value with task_get.",
      inputSchema: { taskId: z.string(), enabled: z.boolean() },
      readOnly: false, autoApprove: false,
      run: (args) => write(caller, (c) => {
        const taskId = String(args.taskId);
        inOwnTopic(c, taskId);
        if (typeof args.enabled !== "boolean") throw new HostError("bad_request", "enabled 必须是布尔值。");
        return service.tasks.setNetworkAccess(taskId, args.enabled, c.sessionId);
      }),
    },
    {
      name: "task_update",
      title: "管理任务",
      description: "Update a task's title, board column (todo/doing/review/done), or topicId (null removes it from its topic). Your own task by default. Leads manage only their stored descendants; topic sessions manage their topic. Linked ownership must be explicitly handled before moving scope. This only changes Studio metadata, never file permissions. A lead manages without a separate approval; other roles ask first.",
      inputSchema: { taskId: z.string().optional(), title: z.string().min(1).optional(), column: z.enum(["todo", "doing", "review", "done"]).optional(), topicId: z.string().nullable().optional() },
      readOnly: false,
      autoApprove: false,
      run: (args) => write(caller, (c) => {
        const session = service.store.getSession(c.sessionId)!;
        const taskId = args.taskId === undefined ? ownTask(c) : String(args.taskId);
        if (taskId !== session.taskId) {
          if (session.taskId && !service.store.getTask(session.taskId)?.lead) throw new HostError("bad_request", "执行会话只能管理自己的任务；请联系主控管理其他任务。");
          inOwnTopic(c, taskId);
        }
        const patch = { ...(args.title !== undefined ? { title: args.title } : {}), ...(args.column !== undefined ? { column: args.column } : {}), ...(args.topicId !== undefined ? { topicId: args.topicId } : {}) };
        if (!Object.keys(patch).length) throw new HostError("bad_request", "请提供任务标题、状态或专题。");
        if (args.title !== undefined && (typeof args.title !== "string" || !args.title.trim())) throw new HostError("bad_request", "任务标题不能为空。");
        if (args.column === "done" && managementRoot(service.store.listTasks(), taskId)) throw new HostError("bad_request", "管理任务的完成须经过交付验收：执行任务用 task_submit_result，直属主控用 task_review_result；总主控验收全部下辖后核对原始目标并提交，由 Studio 按验收设置处理，不能自行完成。");
        return service.tasks.updateTask(taskId, patch);
      }),
    },
    {
      name: "task_describe",
      title: "任务说明",
      description:
        "Write a task's description: what it is about, its goal and scope, in a few lines. It shows on the task's canvas card and task page, for the person and other agents. Your own task when taskId is left out; otherwise a task of your topic. An empty description removes it.",
      inputSchema: { taskId: z.string().optional(), description: z.string() },
      readOnly: false,
      autoApprove: true,
      run: (args) =>
        write(caller, (c) => {
          const taskId = args.taskId === undefined ? ownTask(c) : String(args.taskId);
          if (args.taskId !== undefined && taskId !== service.store.getSession(c.sessionId)?.taskId) inOwnTopic(c, taskId);
          const task = service.tasks.updateTask(taskId, { description: args.description });
          if (taskId === service.store.getSession(c.sessionId)?.taskId) noteOwnDescription(service, c.sessionId);
          return { taskId: task.id, description: task.description ?? "" };
        }),
    },
  ];
}
