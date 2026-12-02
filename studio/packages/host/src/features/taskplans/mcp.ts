import { z } from "zod";
import { TASK_PLAN_MAX_TASKS } from "@amo-studio/protocol";
import { answer, writeAsync, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts). */
export function taskPlansTools({ service, caller }: ToolContext): AmoTool[] {
  const taskId = caller ? service.store.getSession(caller.sessionId)?.taskId : undefined;
  return [
    {
      name: "task_lead_bots",
      title: "可任命的中控机器人",
      description: "List Bot IDs eligible for a new middle lead under the caller. Use leadBotId with task_plan_propose. When no Bot is available, assign ordinary execution tasks or ask the user for an appointment.",
      inputSchema: {}, readOnly: true, autoApprove: true,
      run: () => answer(() => service.botLeads.choices(caller?.sessionId ?? "")),
    },
    {
      name: "task_plan_propose",
      title: "拆任务提案",
      description: `主控 splits work into managed tasks (at most ${TASK_PLAN_MAX_TASKS}) without repeated human confirmation. The accepted receipt returns created task ids once filed; sessions start in the background when their conditions are met. Give summary with the concrete goal; topicTitle names the object plus goal/deliverable for a new topic. Existing topics stay bound to their current tasks. The lead, children and same-topic management ancestors receive missing canvas cards, preserving existing layout; management lines derive from ownership, never invented dependencies. Identical parameters retried in the same actual turn return the existing proposal and created ids, including after restart. A new turn may dispatch identical work again. Optional operationKey explicitly identifies one operation across turns; keep it and the parameters for a retry, use a new key for new work. Reusing a key with changed parameters is refused. Without a recorded turn or operationKey, legacy calls remain separate requests. A topic session without a lead still proposes for the person to confirm. Per task: key, title, project (default yours), description, firstMessage (enough to work independently), leadBotId (from eligible middle leads in your role card, or task_lead_bots to refresh), model, effort, contextBasis ({contextId,version}, explicit frozen shared requirement; omitted stays unbound), dependsOn (keys of this proposal, or ids of live tasks of your topic, that must finish first: a managed one accepted by its own direct manager, one without a manager done; they become the topic's dependency lines, and removing a line releases the wait). Dependent tasks retain their specified version while queued.`,
      inputSchema: {
        summary: z.string(),
        topicTitle: z.string().min(1).max(100).optional(),
        operationKey: z.string().min(1).max(200).optional(),
        tasks: z.array(
          z.object({
            key: z.string().optional(),
            title: z.string(),
            project: z.string().optional(),
            description: z.string().optional(),
            completionCriteria: z.string().describe("Observable completion conditions from the request that this task owns, one per line. Match the delivery's acceptanceChecks to these conditions.").optional(),
            lead: z.boolean().optional(),
            leadBotId: z.string().optional(),
            firstMessage: z.string().describe("Complete execution contract: interfaces, file ownership, constraints and verification; designate who gathers shared evidence so downstream tasks can cite accepted resultIds instead of rereading the same sources. Short reports distinguish direct observations, upstream references, source conclusions and untested items. The executor can use the full task description on its role card; use task_get if the description is missing or marked truncated.").optional(),
            model: z.string().optional(),
            effort: z.string().optional(),
            dependsOn: z.array(z.string()).optional(),
            execution: z.discriminatedUnion("kind", [z.object({ kind: z.literal("project") }), z.object({ kind: z.literal("worktree"), baseCommit: z.string(), branch: z.string().optional(), sparsePaths: z.array(z.string()).min(1).max(100).describe("Literal project-relative file or directory paths to check out on demand. Omit for a full worktree.").optional(), integrateFrom: z.array(z.string()).optional() })]).describe("Omit under a top lead's shared tree (总主控的共享执行树, named in your role card): every card works in that one checkout and kind project means the same. A topic lead's tree refuses kind worktree; a Plane job's tree takes it only at the approved baseCommit, to list the sparsePaths a Unity card needs.").optional(),
            contextBasis: z.object({ contextId: z.string(), version: z.number().int().positive() }).optional(),
          }),
        ),
      },
      readOnly: false,
      autoApprove: true,
      run: (args) =>
        writeAsync(caller, async (c) => {
          const requestedAt = new Date().toISOString(), started = performance.now();
          const plan = await service.taskPlans.propose(c.sessionId, args, { deferStart: true });
          if (plan.state === "accepted") service.dispatchTiming.log("proposal-reply-ready", { planId: plan.id, taskId: plan.fromTaskId,
            sessionId: c.sessionId, requestedAt, decidedAt: plan.decidedAt, elapsedMs: Math.round(performance.now() - started) });
          return { proposalId: plan.id, tasks: plan.tasks.length, state: plan.state, created: plan.created, note: plan.state === "accepted" ? "受管任务已创建，满足启动条件后自动启动。前置和会话状态以画布为准。" : "专题提案已交给人确认。" };
        }),
    },
    ...(taskId && service.taskPlans.worktrees.hasSparse(taskId) ? [{
      name: "task_worktree_add_paths",
      title: "追加任务工作树路径",
      description: "Expand your own assigned sparse worktree with literal project-relative files or directories. Existing changes and the approved Git baseline are kept.",
      inputSchema: { paths: z.array(z.string()).min(1).max(100) }, readOnly: false, autoApprove: true,
      run: (args) => writeAsync(caller, async (c) => {
        const taskId = service.store.getSession(c.sessionId)?.taskId;
        if (!taskId) throw new Error("当前会话没有执行任务。");
        return service.taskPlans.worktrees.expand(taskId, args.paths);
      }),
    } satisfies AmoTool] : []),
  ];
}
