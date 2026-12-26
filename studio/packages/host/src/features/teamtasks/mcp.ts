import { z } from "zod";
import { TEAM_CONTEXT_SECTIONS } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { recordReferenceRead } from "../../store/communication.js";
import { fail, json, type AmoTool } from "../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../module-ports.js";
import { verification, previewFields } from "../verification/unity-input.js";
import { additionalTests } from "../../core/unity-test-plan.js";
import { reworkReview, videoRanges } from "./unity-rework.js";

const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const attachmentId = z.string().min(1).max(250);
const originalQuery = z.object({
  section: z.enum([...TEAM_CONTEXT_SECTIONS, "approved-plan", "attachment"]).optional(), planHash: z.string().optional(),
  offset: z.number().int().min(0).max(9_999_999).optional(), commentId: z.string().min(1).max(250).optional(),
  fileId: attachmentId.optional().describe("For section=attachment, copy item.files[].id from this ticket."),
  // Both SDKs drop undeclared fields before run. Keep either spelling visible until conflicting ids have been checked.
  attachment: z.union([attachmentId, z.object({ fileId: attachmentId }).strict()]).optional().describe("Alias for fileId. Prefer the top-level fileId alone."),
}).strict();
const ticketVerification = verification.extend({
  ...previewFields, additionalTests: additionalTests.optional(),
  action: z.enum([...verification.shape.action.options, "plan", "rework-conflicts", "resolve-conflicts", "rework-entry"]).describe("Use plan before dispatch to identify approved fixture directories and reference assemblies. For a legacy candidate with no runnable entry, use rework-entry only when status.canReworkEntry is true. Never downgrade a formal order."),
  commit: objectId.optional().describe("Exact frozen candidate from status for rework-entry. Only the current lead can return a never-started candidate to add a missing test."),
  resultId: z.string().max(150).optional(),
  target: objectId.optional().describe("Exact origin commit from status.conflicts. Use rework-conflicts with resultId to return a blocked preparation before reopening the worker, resolve-conflicts after reviewing the revised files."),
  files: z.array(z.object({ path: z.string().min(1).max(1024), blob: objectId, reason: z.string().trim().min(1).max(1500).optional() }).strict()).min(1).max(32).optional()
    .describe("Only if status.conflicts.canResolve. Confirm every path/blob pair for this result and target. For each needsReason path explain how the origin and delivery changes are preserved in reason. Retest the new candidate."),
  repair: z.object({ path: z.string().min(1).max(1024), reason: z.string().trim().min(1).max(1500) }).strict().optional()
    .describe("For rework-conflicts on a repeated conflict only after identifying a specific missing change in that file."),
  reworkReview: reworkReview.optional(),
  videoRanges: videoRanges.optional(),
  visualReview: z.string().trim().min(1).max(2000).optional().describe("If outcome.visualAudit flags bright or blank frames or a step lacks motion, inspect those frames. Explain intentional visuals with frame indices. Return broken or missing UI."),
});

export function teamTasksTools({ caller, service }: ModuleToolContext<"teamtasks">): AmoTool[] {
  if (!service.teamTasksEnabled()) return [];
  const run = async (read: (taskId: string) => Promise<unknown>) => {
    const session = caller ? service.store.getSession(caller.sessionId) : null;
    if (!session?.taskId || session.runtime === "remote" || service.store.getTask(session.taskId)?.remote) return fail("请在已关联猩球原单的本地任务会话中调用。");
    try {
      service.requireTeamTasks();
      const value = await read(session.taskId);
      service.requireTeamTasks();
      return json(value);
    }
    catch (error) {
      if (error instanceof HostError) return fail(error.message);
      throw error;
    }
  };
  return [
    ...(caller && service.teamTasks.planeBots.canVerifyUnity(caller.sessionId) ? [{
      name: "team_unity_verification",
      title: "安排共享 Unity 验收与生成报告",
      description: "Current team ticket root lead only. Supply ordered acceptanceChecks and UnityPlayModeTest in task_submit_result to queue a frozen candidate. Use start for a legacy Editor entry or explicit retry. End the turn while waiting. On notification use status, then log as needed to inspect editor.log or tests.xml. Check incrementalReview if requested. Review imagePath. For visual steps the legacy fields videoSteps and videoRanges refer to the actual PNG or GIF frame indices. Use report with runId, passed and verdict. On failure use exact existing repairPaths or explicitly declare newRepairPaths. If a saved failure report lists wrong paths, use correct-repair-paths with its runId and the complete corrected path lists. The Host preserves the report and automatically resumes an eligible candidate returned for those paths. A passing report requires actual game assertions and a screenshot or GIF; the user performs final acceptance.",
      inputSchema: ticketVerification.shape,
      readOnly: false,
      autoApprove: true,
      run: (args: Record<string, unknown>) => run(() => {
        const parsed = ticketVerification.safeParse(args);
        if (!parsed.success) {
          const detail = parsed.error.issues.slice(0, 4).map(i => `${i.path.join(".") || "args"}: ${i.message}`).join("；");
          throw new HostError("bad_request", `验收操作参数无效（${detail}）。`);
        }
        const input = parsed.data;
        if (input.action === "plan") return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "plan", request: args });
        if (input.logic || input.checks || input.additionalTests) throw new HostError("bad_request", "预检参数仅用于 plan，合批方法须随正式交付冻结。");
        if (input.action === "rework-entry") {
          if (!input.resultId || !input.commit) throw new HostError("bad_request", "请从 status 核对当前 resultId 和 commit 后再申请补齐入口。");
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: input.action, resultId: input.resultId, commit: input.commit });
        }
        if (input.action === "rework-conflicts") {
          if (!input.target || !input.resultId) throw new HostError("bad_request", "请从 status 读取当前 resultId 和 conflicts.target 后再退回。");
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: input.action, resultId: input.resultId, target: input.target, repair: input.repair });
        }
        if (input.action === "resolve-conflicts") {
          if (!input.target || !input.resultId || !input.files) throw new HostError("bad_request", "请从 status 核对当前 resultId、conflicts.target 和完整 files，逐项复核后再确认。");
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: input.action, resultId: input.resultId, target: input.target, files: input.files });
        }
        if (input.action === "status") return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "status" });
        if (input.action === "log") {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, {
            action: "log", runId: input.runId, file: input.file, offset: input.offset, limit: input.limit, tail: input.tail, query: input.query,
          });
        }
        if (input.action === "start" && !input.method) throw new HostError("bad_request", "启动需填写 Unity 入口 method。先查 status 和 plan 的 fixtures；缺少入口时按 canReworkEntry 提示补齐，不能空参重试。");
        if (input.action === "start" && input.method) return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "start", method: input.method, seconds: input.seconds, buildTarget: input.buildTarget });
        if (input.action === "correct-repair-paths" && input.runId) {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "correct-repair-paths", runId: input.runId, repairPaths: input.repairPaths, newRepairPaths: input.newRepairPaths });
        }
        if (input.action === "report" && input.runId && input.passed !== undefined && input.verdict) {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "report", runId: input.runId, passed: input.passed, verdict: input.verdict, repairPaths: input.repairPaths, newRepairPaths: input.newRepairPaths, reworkReview: input.reworkReview, videoRanges: input.videoRanges, visualReview: input.visualReview });
        }
        throw new HostError("bad_request", "启动需填写 Unity 入口，报告需填写运行 ID、通过与否和结论。");
      }),
    } satisfies AmoTool] : []),
    {
      name: "team_task_get",
      title: "读取猩球原单",
      description: "Read the linked Gorilla card for status, description, comments and item.files. For all available card fields, history and members, read section=details and concatenate details.text pages using details.nextOffset. Use section=description, comments or comment (with commentId) and nextOffset for long text. To read an attachment, use section=attachment with its fileId and open the returned local path. Local todos use the signed-in Studio board in read-only mode. For a frozen approved plan, use section=approved-plan with planHash and nextOffset.",
      inputSchema: originalQuery.shape,
      readOnly: true,
      autoApprove: true,
      run: (args) => run(async (taskId) => {
        const parsed = originalQuery.safeParse(args);
        if (!parsed.success) {
          const detail = parsed.error.issues.slice(0, 4).map(i => `${i.path.join(".") || "args"}: ${i.message}`).join("；");
          throw new HostError("bad_request", `读取原单参数无效（${detail}）。请直接传顶层字段，例如 { section: "attachment", fileId: "..." }。`);
        }
        const { planHash, section, fileId, attachment, ...query } = parsed.data;
        const alias = typeof attachment === "string" ? attachment : attachment?.fileId;
        if (fileId && alias && fileId !== alias) throw new HostError("bad_request", "fileId 和 attachment 指向不同附件，请从当前原单的 item.files 核对后只填一个 fileId。");
        const id = fileId ?? alias;
        if (id && section !== "attachment") throw new HostError("bad_request", "读取附件请指定 section=attachment 和 fileId。");
        if (section === "approved-plan") {
          const page = service.teamTasks.board.approvedPlan(taskId, planHash, query.offset);
          if (caller) recordReferenceRead(service.store, caller.sessionId, "plan", page.planHash, page.text);
          return page;
        }
        if (section === "attachment") {
          if (!id) throw new HostError("bad_request", "请先用 team_task_get 读取原单，再把 item.files 中的 id 填入 fileId。");
          const file = await service.teamTasks.board.attachment(taskId, id);
          service.requireTeamTasks();
          if (caller) recordReferenceRead(service.store, caller.sessionId, "attachment", file.version, JSON.stringify(file));
          return file;
        }
        return service.teamTasks.board.context(taskId, { section, ...query });
      }),
    },
  ];
}
