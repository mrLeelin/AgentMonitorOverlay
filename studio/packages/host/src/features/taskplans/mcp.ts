import { z } from "zod";
import { TASK_PLAN_EXECUTION_PERMISSIONS, TASK_PLAN_MAX_TASKS, TASK_PLAN_PHASES, TASK_TEST_SCOPES } from "@amo-studio/protocol";
import { answer, fail, json, writeAsync, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { HostError } from "../../core/shared.js";
import { supportsDispatchPermission } from "../../runtime/permissions.js";

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts). */
export function taskPlansTools({ service, caller }: ToolContext): AmoTool[] {
  const taskId = caller ? service.store.getSession(caller.sessionId)?.taskId : undefined;
  return [
    {
      name: "task_plan_models",
      title: "查询派工可用模型",
      description: "List available execution channels and the model IDs, reasoning efforts and execution permissions of one channel. Without profile, query the current channel when available. Use these values with session_start when the person specifies a channel or model (even outside the group), or when no group is active. For task_plan_propose with an active lead group, use route.",
      inputSchema: { profile: z.string().trim().min(1).optional().describe("Channel ID or name from channels. Omit for the current channel.") },
      readOnly: true, autoApprove: true,
      run: async (args) => {
        const session = caller ? service.store.getSession(caller.sessionId) : undefined;
        const profiles = service.profiles.filter((p) => !p.hidden && !p.unavailable);
        const channels = profiles.map(({ id, label, runtime }) => ({ id, label, runtime }));
        try {
          const explicit = typeof args.profile === "string" ? service.profileByRef(args.profile) : undefined;
          const profile = explicit?.id ?? session?.profileId;
          const selected = profiles.find((p) => p.id === profile);
          if (!selected && explicit) {
            const reason = explicit.unavailable ?? "该渠道当前不可用于派工。";
            return fail(`指定的渠道「${explicit.label}」不可用。${reason}`);
          }
          if (!selected) return json({ channels, models: [], note: session ? "当前会话的渠道不可用于派工。先核对任务执行限制和用户指定的渠道。" : "请从 channels 选择一个可用渠道，再带 profile 查询型号。" });
          const choices = await service.config.choices(selected.id);
          const executionPermissions = TASK_PLAN_EXECUTION_PERMISSIONS.filter((scope) => supportsDispatchPermission(selected.runtime, choices.permissions, scope));
          return json({ channels, profile: selected.id, executionPermissions, supportsNetworkAccess: selected.runtime === "codex" && executionPermissions.includes("workspace-write"), models: choices.models.map(({ id, label, efforts, defaultEffort, isDefault, fast }) =>
            ({ model: `${selected.id}/${id}`, label, efforts, defaultEffort, isDefault: !!isDefault, supportsFast: !!fast, defaultFast: !!fast && !!choices.defaultFast })) });
        } catch (error) {
          if (error instanceof HostError) return fail(error.message);
          throw error;
        }
      },
    },
    {
      name: "task_lead_bots",
      title: "可任命的中控机器人",
      description: "List eligible Bot IDs when you want a specific Bot to serve as a middle lead. For a local read-only middle lead, use task_plan_propose with lead: true and omit leadBotId.",
      inputSchema: {}, readOnly: true, autoApprove: true,
      run: () => answer(() => service.botLeads.choices(caller?.sessionId ?? "")),
    },
    {
      name: "task_bots",
      title: "可持卡的 Bot",
      description: "Bots that could hold an execution card (Bot 持卡): each with its purpose, skill names and model, canHold with the reason when not (disabled, a lead on the card's management chain, a channel that cannot keep the card's permission or network grant, a Bot not on the project's 可接卡 list), its unfinished cards in the same topic or project, and deliveries: how often its execution-card deliveries in that project were accepted or returned by their reviewer, per channel/model and route (absent before its first review there). alreadyWorking appears only when one of those cards' ownedPaths meets this card's. Give taskId for an existing card (before task_holder_set), or the planned card's project, permission, networkAccess and ownedPaths (before task_plan_propose with holderBotId). Choosing is yours; the Host only refuses Bots that cannot hold it.",
      inputSchema: {
        taskId: z.string().optional().describe("An existing execution card of your topic."),
        project: z.string().optional().describe("A planned card's project (id or name), default yours."),
        permission: z.enum(TASK_PLAN_EXECUTION_PERMISSIONS).optional().describe("A planned card's grant (default read-only)."),
        networkAccess: z.boolean().optional(),
        ownedPaths: z.array(z.string()).max(100).optional(),
      },
      readOnly: true, autoApprove: true,
      run: async (args) => {
        try { return json(await service.botLeads.holderChoices(caller?.sessionId ?? "", args)); } catch (error) {
          if (error instanceof HostError) return fail(error.message);
          throw error;
        }
      },
    },
    {
      name: "task_holder_set",
      title: "换执行卡的持卡 Bot",
      description: "Direct manager only: change which Bot holds one of your execution cards (botId), or take the Bot off (botId null: later sessions use only a model). reason is required and shows on the card. Like the person's 换持卡人 in Studio: it waits for the card's turn and open questions to end, then archives the old sessions; a card in progress restarts with the new Bot and a handoff (summary goes into it), a waiting card only changes hands. Cards in review or done cannot change holder. Check candidates with task_bots first. Keep operationId for a retry. cancel: true withdraws a switch still waiting. The appointment alone never interrupts a running turn. For a verified stall on a shared team checkout, use task_worker_review to inspect the queued appointment and explicitly authorize a safe switch.",
      inputSchema: {
        taskId: z.string(),
        botId: z.string().nullable().optional(),
        reason: z.string().max(500).optional(),
        summary: z.string().max(8000).optional(),
        operationId: z.string().min(1).max(200).optional(),
        cancel: z.boolean().optional(),
      },
      readOnly: false, autoApprove: true,
      run: (args) => writeAsync(caller, (c) => service.botLeads.leadHolderSet(c.sessionId, args)),
    },
    {
      name: "task_plan_propose",
      title: "拆任务提案",
      description: `主控 splits work into managed tasks (at most ${TASK_PLAN_MAX_TASKS}) without repeated human confirmation. The accepted receipt returns created task ids once filed; sessions start in the background when their conditions are met. Give summary with the concrete goal; topicTitle names the object plus goal/deliverable for a new topic. Existing topics stay bound to their current tasks. The lead, children and same-topic management ancestors receive missing canvas cards, preserving existing layout; management lines derive from ownership, never invented dependencies. Identical parameters retried in the same actual turn return the existing proposal and created ids, including after restart. A new turn may dispatch identical work again. Optional operationKey explicitly identifies one operation across turns; keep it and the parameters for a retry, use a new key for new work. Reusing a key with changed parameters is refused. Without a recorded turn or operationKey, legacy calls remain separate requests. A topic session without a lead still proposes for the person to confirm. Per task: key, title, project (default yours), description, firstMessage (enough to work independently), leadBotId (from eligible middle leads in your role card, or task_lead_bots to refresh), route (required for execution cards when a 主控派工组 is active; omit model), model, effort, fast (omit all three for a routing group or a Bot holder), contextBasis ({contextId,version}, explicit frozen shared requirement; omitted stays unbound), dependsOn (keys of this proposal, or ids of live tasks of your topic, that must finish first: a managed one accepted by its own direct manager, one without a manager done; they become the topic's dependency lines, and removing a line releases the wait). Dependent tasks retain their specified version while queued.`,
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
            completionCriteria: z.string().describe("Observable completion conditions from the request that this task owns, one per line. Keep source checks separate. Match acceptanceChecks to these conditions.").optional(),
            testScope: z.enum(TASK_TEST_SCOPES).optional().describe("For managed execution cards using test/preview data set isolated, or dynamic-ui for variable UI bindings. Requires testEvidence on the relevant acceptanceChecks row. Omit for unrelated work. Fixed design elements alone are not dynamic bindings."),
            lead: z.boolean().describe("Set true to create a read-only middle lead. With no leadBotId the new lead uses the specified model channel or inherits the caller's channel and model.").optional(),
            leadBotId: z.string().describe("Optional Bot appointment for this middle lead. Get eligible IDs from task_lead_bots.").optional(),
            holderBotId: z.string().nullable().describe("Optional Bot to hold this execution card (see task_bots): the card runs on that Bot's own model, effort and Fast, so omit model, effort and fast; with a 主控派工组 still give route. Requires holderReason. A route handed to a Bot (your role card shows → 交给 Bot) puts that Bot on the card without this field; name another Bot here to switch, or pass null to keep Bots off the card and run it on the group's fallback lane (both need holderReason).").optional(),
            holderReason: z.string().max(500).describe("Why this Bot (or, with holderBotId null, why not the route's Bot), in one sentence; shown on the card. Required with holderBotId.").optional(),
            firstMessage: z.string().describe("Brief actionable assignment: goal, scope, decisions this task must inherit and how to verify. Studio attaches references to accepted dependencies. Put detailed requirements in description and completionCriteria once; the worker can read them with task_get(section=description).").optional(),
            route: z.string().describe("Required for execution cards when your role card lists a 主控派工组 (routing group): pass the matching behavior route key (or \"fallback\" when no behavior matches), and omit model. Host fills the configured channel, model, effort and Fast. When a shared verification job refuses the configured channel, keep the task's classification and ask the user to confirm before adjusting.").optional(),
            model: z.string().describe("For a local middle lead or an execution card without a 主控派工组, use the channel-id/model-id reference from task_plan_models. A local middle lead inherits the caller's channel and model when omitted. For an execution card with a routing group, omit model; the selected route supplies it.").optional(),
            effort: z.string().describe("Choose a reasoning effort supported by the selected model. An execution card inheriting the lead's exact model also inherits compatible effort when omitted. Omit for a routing group, a Bot holder, or a model without effort settings.").optional(),
            fast: z.boolean().describe("Optional Fast request. Omit for a routing group or Bot. Without either, an execution card inheriting the lead's exact model inherits its Fast choice when supported. False explicitly requests standard speed. Only enable Fast at the person's request because it can cost extra.").optional(),
            permission: z.enum(TASK_PLAN_EXECUTION_PERMISSIONS).describe("Lead grant for this execution card. Use read-only for investigation and review, or workspace-write for edits and write-producing tests (Host maps it to the channel's direct writable execution mode without asking the user). Omission defaults to read-only. Check task_plan_models for supported grants.").optional(),
            networkAccess: z.boolean().describe("Allow outbound network access for this Codex workspace-write execution card. Set true only when the user has authorized external calls for this task. Omit to keep the command sandbox offline. Check task_plan_models for support.").optional(),
            phase: z.enum(TASK_PLAN_PHASES).describe("Optional execution stage: scaffold (shared fixtures/contracts), test-only (tests and docs without editing shared production files, safe to parallelize with disjoint ownedPaths), impl (feature code), prod-fix (targeted production bug fixes after reproduction, serialize via dependsOn when editing shared files), or review (read-only audit/verification, forbids ownedPaths and write permission).").optional(),
            ownedPaths: z.array(z.string()).max(100).describe("Literal project-relative file or directory paths this execution card is allowed to write. Host checks for overlaps among concurrent writable cards sharing one tree or project directory and refuses conflicting parallel dispatches without dependsOn.").optional(),
            dependsOn: z.array(z.string()).optional(),
            execution: z.discriminatedUnion("kind", [z.object({ kind: z.literal("project") }), z.object({ kind: z.literal("worktree"), baseCommit: z.string(), branch: z.string().optional(), sparsePaths: z.array(z.string()).min(1).max(100).describe("Literal project-relative file or directory paths to check out on demand. Omit for a full worktree.").optional(), integrateFrom: z.array(z.string()).optional() })]).describe("Omit under a top lead's shared tree (总主控的共享执行树, named in your role card): every card works in that one checkout and kind project means the same. A topic lead's tree refuses kind worktree; a Plane job's tree takes it only at the approved baseCommit, to list the sparsePaths a sparse checkout needs.").optional(),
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
          const assignments = plan.tasks.filter((task) => !task.lead).map(({ key, profileId, options, phase, testScope, ownedPaths, networkAccess, holderBotId, holderSource }) =>
            ({ key, profileId, model: options?.model, effort: options?.effort, fast: options?.fast, permission: options?.permission, ...(holderBotId ? { holderBotId, ...(holderSource ? { holderSource } : {}) } : {}), ...(networkAccess ? { networkAccess } : {}), ...(phase ? { phase } : {}), ...(testScope ? { testScope } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}) }));
          const warnings = plan.state === "accepted" ? service.taskPlans.dispatchWarnings(plan) : [];
          return {
            proposalId: plan.id,
            tasks: plan.tasks.length,
            state: plan.state,
            created: plan.created,
            assignments,
            ...(warnings.length ? { warnings } : {}),
            note: plan.state === "accepted"
              ? `受管任务已创建，满足启动条件后自动启动。前置和会话状态以画布为准。${warnings.length ? ` 派工提醒：${warnings.join(" ")}` : ""}`
              : "专题提案已交给人确认。",
          };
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
