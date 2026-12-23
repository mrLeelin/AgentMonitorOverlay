import { z } from "zod";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneUnityBuildTarget } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { fail, json, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { editModeTools } from "./editmode/mcp.js";

export const verification = z.object({
  action: z.enum(["status", "start", "report", "log", "correct-repair-paths"]),
  method: z.string().trim().max(250).optional().describe("Unity Editor entry point, or UnityTests.PlayMode.<fully qualified test method> for a PlayMode test that exports a 15 fps frame sequence."),
  seconds: z.number().int().min(3).max(600).optional().describe("Recording duration in seconds, after the game is ready."),
  buildTarget: z.enum(Object.keys(PLANE_UNITY_BUILD_TARGETS) as [PlaneUnityBuildTarget, ...PlaneUnityBuildTarget[]]).optional()
    .describe("If omitted, Studio uses the original project's saved active build target when it can read it."),
  runId: z.uuid().optional(),
  passed: z.boolean().optional(),
  verdict: z.string().trim().min(1).max(4000).optional(),
  repairPaths: z.array(z.string().trim().min(1).max(500)).max(32).optional()
    .describe("For a failed report or correct-repair-paths: existing files in the failed run's frozen Git commit. Use exact repository-relative paths returned by git ls-tree."),
  newRepairPaths: z.array(z.string().trim().min(1).max(500)).max(32).optional()
    .describe("For a failed report or correct-repair-paths: repository-relative files that did not exist in the failed commit and must be added."),
  file: z.enum(["log", "nunit", "capture", "frame-index"]).optional().describe("For action=log: evidence file to inspect (default: log for editor.log; nunit for tests.xml)."),
  offset: z.number().int().min(0).max(999_999_999).optional().describe("For action=log: byte offset to read from. Omit with tail=true (default) to inspect the tail of the file."),
  limit: z.number().int().min(256).max(32_000).optional().describe("For action=log: max characters to return (default 12000)."),
  tail: z.boolean().optional().describe("For action=log: when true (default if offset and query are omitted), read from the end of the file."),
  query: z.string().trim().min(1).max(200).optional().describe("For action=log: case-insensitive substring filter returning matching lines with line numbers."),
});

export function unityTools({ service, caller }: ToolContext): AmoTool[] {
  const unity = service.unity;
  if (!unity) return [];
  const local = verification.pick({ method: true, seconds: true, buildTarget: true, runId: true, file: true, offset: true, limit: true, tail: true, query: true })
    .extend({ action: z.enum(["status", "start", "log"]), mode: z.enum(["compile", "test", "visual"]).optional().describe("compile: Editor batch compilation only, no method. test: one PlayMode method and NUnit results. visual (default): PlayMode with AMO checks, screenshots and video."), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
      .describe("For start, the exact candidate commit returned by status. The scope is always the calling task.") }).strict();
  const ordinary: AmoTool[] = caller && unity.canVerifyTaskUnity(caller.sessionId) ? [{
    name: "team_unity_verification",
    title: "运行和查看本任务的共享 Unity 验收",
    description: "Use status to read this local task's candidate commit and shared Unity tree status. Start with that exact commit. Use mode=compile without a method, or mode=test (NUnit only) or visual (checks and recording) with UnityTests.PlayMode.<namespace.class.method>. Never start Unity or expand the whole project in a sparse task tree. Missing tests do not block development. The task execution tree must be clean. Host queues behind other runs for the project, including a bot run creating the shared tree, and cleans the shared tree before testing. Status shows the run, checks, and saved evidence; log reads only your task's runs. If the shared tree is unavailable, report the Host error. Do not create a checkout, worktree or validation project.",
    inputSchema: local.shape,
    readOnly: false,
    autoApprove: false,
    run: async (args) => {
      const parsed = local.safeParse(args);
      if (!parsed.success) return fail("请使用本任务的 status、start 或 log。启动需指定完整提交，测试和画面验收还需指定 PlayMode 方法。");
      const input = parsed.data;
      try {
        if (input.action === "status") return json(await unity.verifyUnityForTask(caller.sessionId, { action: "status" }));
        if (input.action === "log") return json(await unity.verifyUnityForTask(caller.sessionId, { ...input, action: "log" }));
        if (!input.commit) return fail("请先用 status 查询完整候选提交。");
        return json(await unity.verifyUnityForTask(caller.sessionId, { ...input, action: "start", method: input.method ?? "" }));
      } catch (error) {
        if (error instanceof HostError) return fail(error.message);
        throw error;
      }
    },
  }] : [];
  ordinary.push(...editModeTools({ caller, service }));
  return ordinary;
}
