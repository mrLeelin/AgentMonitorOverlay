import { z } from "zod";
import { TEAM_CONTEXT_SECTIONS } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { fail, json, type AmoTool } from "../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../module-ports.js";
import { verification } from "../verification/unity-input.js";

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
  const get = z.object({ section: z.enum([...TEAM_CONTEXT_SECTIONS, "approved-plan", "attachment"]).optional(), planHash: z.string().optional(), offset: z.number().int().min(0).max(9_999_999).optional(), commentId: z.string().min(1).max(250).optional(), fileId: z.string().min(1).max(250).optional() }).strict();
  return [
    ...(caller && service.teamTasks.planeBots.canVerifyUnity(caller.sessionId) ? [{
      name: "team_unity_verification",
      title: "安排共享 Unity 验收与生成报告",
      description: "Current team ticket root lead only. Supply ordered acceptanceChecks and UnityPlayModeTest in task_submit_result to queue a frozen candidate. Use start for a legacy Editor entry or explicit retry. End the turn while waiting. On notification use status, then log as needed to inspect editor.log or tests.xml. Use report with runId, passed and verdict. On failure use exact existing repairPaths or explicitly declare newRepairPaths. If a saved failure report lists wrong paths, use correct-repair-paths with its runId and the complete corrected path lists. The Host preserves the report and automatically resumes an eligible candidate returned for those paths. A passing report requires actual game assertions and a recording; the user performs final acceptance.",
      inputSchema: verification.shape,
      readOnly: false,
      autoApprove: true,
      run: (args: Record<string, unknown>) => run(() => {
        const parsed = verification.safeParse(args);
        if (!parsed.success) throw new HostError("bad_request", "验收操作参数无效。");
        const input = parsed.data;
        if (input.action === "status") return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "status" });
        if (input.action === "log") {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, {
            action: "log", runId: input.runId, file: input.file, offset: input.offset, limit: input.limit, tail: input.tail, query: input.query,
          });
        }
        if (input.action === "start" && input.method) return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "start", method: input.method, seconds: input.seconds, buildTarget: input.buildTarget });
        if (input.action === "correct-repair-paths" && input.runId) {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "correct-repair-paths", runId: input.runId, repairPaths: input.repairPaths, newRepairPaths: input.newRepairPaths });
        }
        if (input.action === "report" && input.runId && input.passed !== undefined && input.verdict) {
          return service.teamTasks.planeBots.verifyUnityByBot(caller.sessionId, { action: "report", runId: input.runId, passed: input.passed, verdict: input.verdict, repairPaths: input.repairPaths, newRepairPaths: input.newRepairPaths });
        }
        throw new HostError("bad_request", "启动需填写 Unity 入口，报告需填写运行 ID、通过与否和结论。");
      }),
    } satisfies AmoTool] : []),
    {
      name: "team_task_get",
      title: "读取猩球原单",
      description: "Read the linked Gorilla card for status, description, comments and item.files. For all available card fields, history and members, read section=details and concatenate details.text pages using details.nextOffset. Use section=description, comments or comment (with commentId) and nextOffset for long text. To read an attachment, use section=attachment with its fileId and open the returned local path. Local todos use the signed-in Studio board in read-only mode. For a frozen approved plan, use section=approved-plan with planHash and nextOffset.",
      inputSchema: get.shape,
      readOnly: true,
      autoApprove: true,
      run: (args) => run(async (taskId) => {
        const { planHash, section, fileId, ...query } = get.parse(args);
        if (section === "approved-plan") {
          return service.teamTasks.board.approvedPlan(taskId, planHash, query.offset);
        }
        if (section === "attachment") {
          if (!fileId) throw new HostError("bad_request", "请填写原单附件列表返回的 fileId。");
          return service.teamTasks.board.attachment(taskId, fileId);
        }
        return service.teamTasks.board.context(taskId, { section, ...query });
      }),
    },
  ];
}
