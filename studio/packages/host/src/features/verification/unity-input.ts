import { z } from "zod";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneUnityBuildTarget } from "@amo-studio/protocol";
import { additionalTests, parseUnityPlan } from "../../core/unity-test-plan.js";
import { logicCommands, logicPreview } from "./logic-preview.js";
import { HostError } from "../../core/shared.js";

// The two tools share validation without importing each other's MCP handlers.
export const verification = z.object({
  action: z.enum(["status", "start", "report", "log", "correct-repair-paths"]),
  method: z.string().trim().max(250).optional().describe("Unity Editor entry point, or UnityTests.PlayMode.<fully qualified test method> for a PlayMode test that exports a PNG screenshot or a series of rendered PNGs for a GIF."),
  seconds: z.number().int().min(3).max(600).optional().describe("Legacy field. Omit for new screenshot and GIF checks."),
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

// Planning is side-effect free. Formal order requirements never inherit a
// personal task's lighter mode, even when its offline precheck succeeded.
export const previewFields = {
  logic: logicPreview.optional(),
  checks: z.array(z.enum(["source", "editmode", "compile", "test", "visual"])).min(1).max(5).optional()
    .describe("For action=plan only. Include every applicable requirement. Source checks and offline logic are preliminary only."),
};

export const playModeFile = z.string().trim().min(1).max(1024).optional().describe("For personal plan/start, supply the primary PlayMode .cs file relative to the Git root for preflight before joining the checkout queue. Omit for precompiled entries.");
export const previewInput = z.object({ ...previewFields, action: z.literal("plan"), playModeFile,
  method: verification.shape.method, additionalTests: additionalTests.optional() }).strict();

export function previewVerification(args: unknown, target: "order" | "original" | "worktree" | "unavailable", dirty = false) {
  const parsed = previewInput.safeParse(args);
  if (!parsed.success) throw new HostError("bad_request", "请核对 checks、logic、method、additionalTests 和个人任务的 playModeFile。用例必须明确输入和预期。");
  const { checks = [], logic, method, additionalTests: extra, playModeFile } = parsed.data;
  const order = target === "order";
  if (playModeFile && (order || !method)) throw new HostError("bad_request", "个人任务指定测试源码时必须同时填写 PlayMode 方法。团队入口由交付确定。");
  const primary = method?.replace(/^UnityTests\.PlayMode\./, "");
  if (method && (!primary || primary.length > 230 || !/^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*$/.test(primary) || primary.startsWith("UnityTests.PlayMode.")))
    throw new HostError("bad_request", "请核对完整 PlayMode 方法名。");
  const { methods } = parseUnityPlan(primary, extra, undefined);
  const mode = order || checks.includes("visual") ? "visual" : primary || checks.includes("test") ? "test" : checks.includes("compile") ? "compile" : undefined;
  const edit = checks.includes("editmode");
  const blocked: string[] = [];
  if (edit && target !== "original") blocked.push("当前会话不能使用原工程 EditMode，不能用其他测试替代。");
  if (mode && !order && dirty) blocked.push("工作区有未提交修改，不能用旧提交代测，也不要复制文件到共享树。");
  if (mode && mode !== "compile" && !primary) blocked.push("缺少完整的 PlayMode 主用例。");
  if (!checks.length && !logic && !primary && !order) blocked.push("请先明确验证要求，不默认启动 Unity。");
  const canBatch = mode && (mode === "compile" || primary) && (order || !dirty);
  return { previewOnly: true, target, blocked, launches: 0,
    ...(logic && { logic: { powershell: logicCommands(logic), cases: logic.cases.length,
      note: "在分配目录内用独立 Windows PowerShell 进程运行。仅限已审核的无副作用源码，不是沙箱。结果仅代表指定文件的 .NET 逻辑预检。" } }),
    ...(edit && target === "original" && { editMode: "通过 unity_editor_slot 申请已有 EditMode 用例，播放时等候，不占共享树。" }),
    ...(mode && { shared: { mode, tests: primary ? [primary, ...(methods ?? [])] : [], plannedLaunches: canBatch ? 1 : 0,
      ...(canBatch && (order ? { submissionFields: { unityPlayModeTest: primary, unityAdditionalTests: methods } }
        : { startFields: { mode, method: primary && "UnityTests.PlayMode." + primary, additionalTests: methods, ...(playModeFile && { playModeFile }) } })) } }),
    note: "先检查源码、依赖及资源。仅同一候选、平台和环境下互不依赖的用例可合批，画面只取主方法。按原要求补齐证据，计划不代表通过。" };
}
