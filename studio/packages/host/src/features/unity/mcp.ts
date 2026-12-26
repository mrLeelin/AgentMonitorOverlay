import { z } from "zod";
import { verification, previewFields, previewVerification, playModeFile } from "../verification/unity-input.js";
import { taskUnityCandidate } from "./task-review.js";
import { HostError } from "../../core/shared.js";
import { fail, json, type AmoTool } from "../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../module-ports.js";
import { editModeTools } from "./editmode/mcp.js";
import { editorAccess } from "./editmode/unity-editor-slot.js";
import { additionalTests, unityReuse } from "../../core/unity-test-plan.js";

export function unityTools({ service, caller }: ModuleToolContext<"unity">): AmoTool[] {
  const unity = service.unity;
  if (!unity) return [];
  const local = verification.pick({ method: true, seconds: true, buildTarget: true, runId: true, file: true, offset: true, limit: true, tail: true, query: true })
    .extend({ ...previewFields, action: z.enum(["plan", "status", "start", "log"]).describe("Use plan for offline C# logic, EditMode and shared batch selection without launching Unity."), requireFramework: z.literal(true).optional().describe("Require an existing PlayMode adapter that loads the AMO test kit. Missing kit receipts block a pass. Never modify the Unity project."), additionalTests: additionalTests.optional(), reuse: unityReuse.optional(),
      playModeFile,
      criteria: z.array(z.object({ criterion: z.string().trim().min(1).max(4000), entry: z.string().min(1).max(1000).optional(),
        sameDisplayReason: z.string().max(4000).optional(), videoStep: z.string().max(4000).optional(), nonBindingReason: z.string().max(4000).optional() }).strict())
        .min(1).max(100).optional().describe("For shareable visual runs, list the exact ordered acceptance criteria and any binding entry, videoStep and display policy. Required for visual reuse."), mode: z.enum(["compile", "test", "visual", "auto"]).optional().describe("auto: compile without a method, NUnit with a method, visual with criteria or legacy seconds. Select visual explicitly when you need an image. compile: Editor batch compilation only, no method. test: one or more PlayMode methods and NUnit results. visual (default): PlayMode with AMO checks and a PNG or GIF."), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
      .describe("For start, the exact candidate commit returned by status. The scope is always the calling task.") }).strict();
  const ordinary: AmoTool[] = caller && unity.canVerifyTaskUnity(caller.sessionId) ? [{
    name: "team_unity_verification",
    title: "运行和查看本任务的共享 Unity 验收",
    description: "Use status to check editorAccess (original project queue), candidate commit and shared tree. Start only with the exact clean commit. Never start Unity inside a sparse tree or create a checkout. For pending runs use status with runId to wait up to 20 seconds instead of rapid polling. For the original editable project prefer unity_editor_slot EditMode for offline checks when available. For a clean shared candidate select compile for build only, test for NUnit only, visual for checks plus a PNG or GIF. Read imagePath and screenshotPaths from status. Set method=UnityTests.PlayMode.<namespace.class.method> for tests. Batch independent methods in additionalTests. Reuse requires matching evidence and explicit opt-in by both tasks. Missing tests do not block development. The AMO kit stays outside the project. Check outcome.framework.loaded and visualAudit warnings. Never add a loader to the project. Host queues behind other runs for the project and cleans the shared tree before testing. Status shows checks and saved evidence. Log reads only your task's runs. Report shared tree errors.",
    inputSchema: local.shape,
    readOnly: false,
    autoApprove: false,
    run: async (args) => {
      const parsed = local.safeParse(args);
      if (!parsed.success) return fail("请核对本任务的 plan、status、start 或 log 参数。启动需指定完整提交，测试和画面验收还需指定 PlayMode 方法。");
      const input = parsed.data;
      try {
        if (input.action === "plan") {
          if (!unity.canVerifyTaskUnity(caller.sessionId)) return fail("当前会话已不可使用本任务验收。");
          const access = editorAccess(service.store, caller.sessionId);
          const shared = input.method || input.checks?.some(c => ["test", "compile", "visual"].includes(c));
          const target = shared ? taskUnityCandidate(service.store, caller.sessionId) : undefined;
          const route = access.state === "original" || access.state === "worktree" ? access.state : "unavailable";
          return json({ ...previewVerification(args, route, !!target?.changes.length), commit: target?.candidate.commit, editorAccess: access });
        }
        if (input.logic || input.checks || input.playModeFile && input.action !== "start") return fail("logic 和 checks 仅用于 plan，playModeFile 仅用于 plan 或 start。");
        if (input.action === "status") {
          const status = await unity.verifyUnityForTask(caller.sessionId, { action: "status", runId: input.runId });
          return json({ ...status, editorAccess: editorAccess(service.store, caller.sessionId) });
        }
        if (input.action === "log") {
          const { runId, file, offset, limit, tail, query } = input;
          return json(await unity.verifyUnityForTask(caller.sessionId, { action: "log", runId, file, offset, limit, tail, query }));
        }
        if (!input.commit) return fail("请先用 status 查询完整候选提交。");
        // An omitted mode keeps the original visual contract. Only explicit auto may choose a lighter check.
        const mode = input.mode !== "auto" ? input.mode :
          input.seconds !== undefined || input.criteria ? "visual" : input.method ? "test" : "compile";
        return json(await unity.verifyUnityForTask(caller.sessionId, { ...input, action: "start", mode, method: input.method ?? "" }));
      } catch (error) {
        if (error instanceof HostError) return fail(error.message);
        throw error;
      }
    },
  }] : [];
  ordinary.push(...editModeTools({ caller, service }));
  return ordinary;
}
