import { z } from "zod";
import { PLANE_UNITY_BUILD_TARGETS, UNITY_PLAYMODE_TEST_NAME, type PlaneUnityBuildTarget, type UnityAcceptanceMode } from "@amo-studio/protocol";
import { additionalTests, parseUnityPlan } from "../../core/unity-test-plan.js";
import { personalInputs, validatePersonalInputs } from "./editmode-source.js";
import { logicCommands, logicPreview } from "./logic-preview.js";
import { HostError } from "../../core/shared.js";

// The two tools share validation without importing each other's MCP handlers.
export const verification = z.object({
  action: z.enum(["status", "start", "report", "log", "correct-repair-paths"]),
  method: z.string().trim().max(250).optional().describe("Use the exact NUnit method for plan. For start use the full method returned by status, including the EditMode or PlayMode selector."),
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
  offset: z.number().int().min(0).max(999_999_999).optional().describe("For action=log: byte offset. Omit for the tail. Continue only at a numeric nextOffset. Stop at null. Never transfer images in logs, use status.screenshotPaths."),
  limit: z.number().int().min(256).max(32_000).optional().describe("For action=log: max characters to return (default 12000)."),
  tail: z.boolean().optional().describe("For action=log: when true (default if offset and query are omitted), read from the end of the file."),
  query: z.string().trim().min(1).max(200).optional().describe("For action=log: case-insensitive substring filter returning matching lines with line numbers."),
});

// Planning is side-effect free. Formal order requirements never inherit a
// personal task's lighter mode, even when its offline precheck succeeded.
export const previewFields = {
  logic: logicPreview.optional(),
  checks: z.array(z.enum(["source", "editmode", "compile", "test", "visual"])).min(1).max(5).optional()
    .describe("For action=plan only. For orders choose editmode for local tests or test for full PlayMode. Include visual when screenshots or interaction are required. Source checks and offline logic are preliminary only."),
};

const sourceFile = z.string().trim().min(1).max(1024).regex(/^(?![\\/])(?!.*(?:^|[\\/])\.{1,2}(?:[\\/]|$))[^:\x00-\x1f]+\.cs$/i).optional();
export const playModeFile = sourceFile.describe("Personal plan/precheck/start only. Primary PlayMode .cs file relative to the Git root. Omit for precompiled entries.");
export const editModeFile = sourceFile.describe("Personal plan/precheck/start only. Primary EditMode .cs file relative to the Git root. Requires the corresponding method.");
export const snapshotPaths = z.array(z.string().min(1).max(1024)).min(1).max(2048).optional().describe("Personal plan/precheck/start only. List only the changes under the Unity project's Assets, Packages or ProjectSettings to test, relative to the Git root. Include generated inputs instead of external source spreadsheets. For moves specify both paths. Include edits to existing .meta files explicitly. All other files use HEAD. Plan never creates a snapshot.");
export const previewInput = z.object({ ...previewFields, ...personalInputs, action: z.literal("plan"), playModeFile, editModeFile, snapshotPaths,
  method: verification.shape.method, additionalTests: additionalTests.optional() }).strict();

/** Only remove the prefix corresponding to the requested runner. A conflicting mode must not change the test. */
export function unityMethod(name: string, edit: boolean, exact = false) {
  const kind = edit ? "EditMode" : "PlayMode";
  const prefix = "UnityTests." + kind + ".";
  // A standalone file declares an exact C# namespace, which can itself begin with UnityTests.EditMode.
  const method = !exact && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  if (method.length > 230 || !UNITY_PLAYMODE_TEST_NAME.test(method) || (exact ? /^UnityTests\.PlayMode(?:\.|$)/ : /^UnityTests\.(?:PlayMode|EditMode)(?:\.|$)/).test(method) ||
      method.startsWith("UnityEditor.EditorApplication."))
    throw new HostError("bad_request", "请核对完整 " + kind + " 方法名和模式，不能混用或重复方法前缀。");
  return { method, qualified: prefix + method };
}

export function previewVerification(args: unknown, target: "order" | "original" | "worktree" | "unavailable", dirty = false, selection?: UnityAcceptanceMode, fullRuntime = false) {
  const parsed = previewInput.safeParse(args);
  if (!parsed.success) throw new HostError("bad_request", "请核对 checks、logic、method、additionalTests 和个人任务的快照路径与测试源码。用例必须明确输入和预期。");
  const { checks = [], logic, method, additionalTests: extra, playModeFile, editModeFile, snapshotPaths, testSource, businessSource } = parsed.data;
  const scoped = !!(snapshotPaths || businessSource || testSource);
  const order = target === "order";
  if (order && (scoped || playModeFile || editModeFile)) throw new HostError("bad_request", "团队入口和版本由正式交付确定，不能使用个人快照或源码声明。");
  const orderEdit = order && !fullRuntime && !checks.includes("test") && !method?.startsWith("UnityTests.PlayMode.") && !extra?.length;
  const edit = checks.includes("editmode") || !!editModeFile || !!testSource;
  const editOnly = !!(selection || scoped || editModeFile) && !order && edit && !checks.includes("visual") && !checks.includes("test");
  validatePersonalInputs(parsed.data, editOnly);
  if (playModeFile && (!method || editOnly)) throw new HostError("bad_request", "playModeFile 需要匹配的 PlayMode 方法。");
  if (editModeFile && (!method || !editOnly)) throw new HostError("bad_request", "editModeFile 需要匹配的 EditMode 方法。");
  const name = method ? unityMethod(method, orderEdit || editOnly, orderEdit || !!testSource) : undefined;
  const primary = name?.method;
  const names = !order && selection ? extra?.map(value => unityMethod(value, editOnly, !!testSource).method) : extra;
  const { methods } = parseUnityPlan(primary, names, undefined);
  const requested = orderEdit ? "editmode" : order || checks.includes("visual") ? "visual" : editOnly ? "editmode" : primary || checks.includes("test") ? "test" : checks.includes("compile") ? "compile" : undefined;
  const local = !order && !scoped && !editModeFile && selection === "foreground" && target === "original" && (requested === "compile" || requested === "editmode");
  const mode = local ? undefined : requested;
  const blocked: string[] = [];
  if (order && edit && !orderEdit) blocked.push("本次需要 PlayMode，不能用独立 EditMode 替代。");
  if (!order && edit && target !== "original" && selection !== "background" && !editOnly) blocked.push("当前会话不能使用原工程 EditMode，不能用其他测试替代。");
  if (mode && !order && dirty && !scoped) blocked.push("工作区有未提交改动。请用 snapshotPaths 只声明本任务要验证的改动，未声明文件沿用 HEAD。");
  if (mode && mode !== "compile" && !primary) blocked.push(mode === "editmode" ? "缺少完整的 EditMode 主用例。" : "缺少完整的 PlayMode 主用例。");
  if (mode && selection === "foreground") blocked.push("前台无法直接核实本次候选或所需证据。发起后需由本机用户选用后台，不能自行切换。");
  if (!checks.length && !logic && !primary && !order) blocked.push("请先明确验证要求，不默认启动 Unity。");
  const canBatch = mode && (mode === "compile" || primary) && (order || !dirty || scoped);
  return { previewOnly: true, target, blocked, launches: 0, ...(order && { visualRequested: checks.includes("visual") }),
    ...(logic && { logic: { powershell: logicCommands(logic), cases: logic.cases.length,
      note: "在分配目录内用独立 Windows PowerShell 进程运行。仅限已审核的无副作用源码，不是沙箱。结果仅代表指定文件的 .NET 逻辑预检。" } }),
    ...(local && { foreground: { tool: "unity_editor_slot", ...(requested === "compile" ? { purpose: "compile" } : { methods: [primary, ...(methods ?? [])].filter(Boolean) }) } }),
    ...(edit && !scoped && !editModeFile && target === "original" && selection !== "background" && { editMode: "通过 unity_editor_slot 逐一申请已有 EditMode 用例，播放时等候，不占共享树。" }),
    ...(edit && selection === "background" && !editOnly && { editMode: "另用 mode=editmode 申请独立的 EditMode 批次，不能由 PlayMode 代替。" }),
    ...(mode && { shared: { mode, tests: primary ? [primary, ...(methods ?? [])] : [], plannedLaunches: canBatch && selection !== "foreground" ? 1 : 0,
      ...(!order && mode !== "compile" && { sourcePreflight: testSource || editModeFile || playModeFile ? "pending" : "undeclared" }),
      ...((canBatch || scoped) && (order ? { submissionFields: orderEdit ? { unityEditModeTest: { method: primary } } : { unityPlayModeTest: primary, unityAdditionalTests: methods } }
        : { startFields: { mode, method: testSource ? primary : name?.qualified, additionalTests: methods, ...(snapshotPaths && { snapshotPaths }),
          ...(businessSource && { businessSource }), ...(testSource && { testSource }),
          ...(editModeFile && { editModeFile }), ...(playModeFile && { playModeFile }) } })) } }),
    note: "先检查源码、依赖及资源。仅同一候选、平台和环境下互不依赖的用例可合批，画面只取主方法。按原要求补齐证据，计划不代表通过。" };
}
