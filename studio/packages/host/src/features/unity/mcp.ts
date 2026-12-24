import { z } from "zod";
import { verification } from "../verification/unity-input.js";
import { HostError } from "../../core/shared.js";
import { fail, json, type AmoTool } from "../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../module-ports.js";
import { editModeTools } from "./editmode/mcp.js";
import { editorAccess } from "./editmode/unity-editor-slot.js";

export function unityTools({ service, caller }: ModuleToolContext<"unity">): AmoTool[] {
  const unity = service.unity;
  if (!unity) return [];
  const local = verification.pick({ method: true, seconds: true, buildTarget: true, runId: true, file: true, offset: true, limit: true, tail: true, query: true })
    .extend({ action: z.enum(["status", "start", "log"]), mode: z.enum(["compile", "test", "visual"]).optional().describe("compile: Editor batch compilation only, no method. test: one PlayMode method and NUnit results. visual (default): PlayMode with AMO checks, screenshots and video."), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
      .describe("For start, the exact candidate commit returned by status. The scope is always the calling task.") }).strict();
  const ordinary: AmoTool[] = caller && unity.canVerifyTaskUnity(caller.sessionId) ? [{
    name: "team_unity_verification",
    title: "运行和查看本任务的共享 Unity 验收",
    description: "Use status to check editorAccess (original project queue), candidate commit and shared tree. Start only with the exact clean commit. Never start Unity inside a sparse tree or create a checkout. For pending runs use status with runId to wait up to 20 seconds instead of rapid polling. Use mode=compile without a method, or mode=test (NUnit only) or visual (checks and recording) with UnityTests.PlayMode.<namespace.class.method>. Missing tests do not block development. Host queues behind other runs for the project and cleans the shared tree before testing. Status shows checks and saved evidence. Log reads only your task's runs. Report shared tree errors.",
    inputSchema: local.shape,
    readOnly: false,
    autoApprove: false,
    run: async (args) => {
      const parsed = local.safeParse(args);
      if (!parsed.success) return fail("请使用本任务的 status、start 或 log。启动需指定完整提交，测试和画面验收还需指定 PlayMode 方法。");
      const input = parsed.data;
      try {
        if (input.action === "status") {
          const status = await unity.verifyUnityForTask(caller.sessionId, { action: "status", runId: input.runId });
          return json({ ...status, editorAccess: editorAccess(service.store, caller.sessionId) });
        }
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
