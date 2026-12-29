import { z } from "zod";
import { join } from "node:path";
import { verification, previewFields, previewVerification, playModeFile, editModeFile, snapshotPaths, unityMethod } from "../verification/unity-input.js";
import { personalInputs, validatePersonalInputs } from "../verification/editmode-source.js";
import { taskUnityCandidate } from "./task-review.js";
import { validateSnapshotPaths } from "./working-snapshot.js";
import { HostError } from "../../core/shared.js";
import { fail, json, type AmoTool } from "../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../module-ports.js";
import { editModeTools } from "./editmode/mcp.js";
import { editorAccess } from "./editmode/unity-editor-slot.js";
import { additionalTests, parseUnityPlan, unityReuse } from "../../core/unity-test-plan.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { editorInstance } from "../unityproject/unity-project.js";

export function unityTools({ service, caller }: ModuleToolContext<"unity">): AmoTool[] {
  const unity = service.unity;
  if (!unity) return [];
  const local = verification.pick({ method: true, seconds: true, buildTarget: true, runId: true, file: true, offset: true, limit: true, tail: true, query: true })
    .extend({ ...previewFields, action: z.enum(["plan", "status", "precheck", "start", "log"]).describe("Use plan for routing and precheck for offline candidate checks. Neither launches Unity."), requireFramework: z.literal(true).optional().describe("Require an existing PlayMode adapter that loads the AMO test kit. Missing kit receipts block a pass. Never modify the Unity project."), additionalTests: additionalTests.optional(), reuse: unityReuse.optional(),
      ...personalInputs, snapshotPaths, editModeFile, playModeFile,
      rerun: z.literal(true).optional().describe("For start only. Request a fresh test execution, bypassing previous completed evidence. Does not duplicate an in-flight run. Do not combine with reuse."),
      method: verification.shape.method.describe("Full NUnit method name for plan/precheck/start, with an optional matching UnityTests.EditMode. or UnityTests.PlayMode. prefix. Supply editModeFile or playModeFile to check a declared source file."),
      noGraphics: z.literal(true).optional().describe("For mode=editmode or test only. Set true solely for an explicitly nonvisual test that does not require rendering or a graphics device. Never use for visual checks."),
      criteria: z.array(z.object({ criterion: z.string().trim().min(1).max(4000), entry: z.string().min(1).max(1000).optional(),
        sameDisplayReason: z.string().max(4000).optional(), videoStep: z.string().max(4000).optional(), nonBindingReason: z.string().max(4000).optional() }).strict())
        .min(1).max(100).optional().describe("For shareable visual runs, list the exact ordered acceptance criteria and any binding entry, videoStep and display policy. Required for visual reuse."), mode: z.enum(["compile", "editmode", "test", "visual", "auto"]).optional().describe("compile: build only. editmode: existing or standalone NUnit EditMode tests. test: PlayMode NUnit. visual (default): PlayMode with AMO checks and PNG or GIF. auto: compile without a method, otherwise NUnit or visual when criteria are required."), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
      .describe("For start, the exact candidate commit returned by status. The scope is always the calling task.") }).strict();
  const ordinary: AmoTool[] = caller && unity.canVerifyTaskUnity(caller.sessionId) ? [{
    name: "team_unity_verification",
    title: "运行和查看本任务的共享 Unity 验收",
    description: "Check acceptance and editorAccess with plan/status. Never override the local desktop user's foreground/background setting. Packaging (Addressables, AssetBundles, player builds), including calls via helpers or tests, is foreground-only. Use an existing original-project EditMode entry via unity_editor_slot when allowed. If unavailable, report blocked. Never submit packaging here or fall back to background. Foreground on an eligible original project supports unity_editor_slot for inspect, compile or an existing EditMode method. PlayMode, visual or mismatched candidates may require a local decision. Never launch Unity in a sparse tree, install a loader or create a checkout. Use snapshotPaths on plan/precheck/start for only this task’s intended changes. Undeclared files stay at HEAD. Use businessSource=head instead of snapshotPaths to exclude all edits. For personal background EditMode use testSource={file,assemblyReferences} under Git-root UnityTests/EditMode/ and the exact C# method (no runner prefix). Never include that file in snapshotPaths. Plan only previews inputs. For test source preflight provide method plus the matching editModeFile or playModeFile. Precheck never certifies a test. For start pass the exact commit from status and mode. Methods are namespace.class.method with optional matching UnityTests.EditMode. or UnityTests.PlayMode. prefix. Batch independent tests in additionalTests. Reuse requires matching evidence and opt-in. Use status with runId to wait up to 20 seconds. Inspect outcome.report, outcome.framework.loaded, visualAudit and screenshotPaths. For editmode/test diagnostics and visual evidence, write PNGs to AMO_UNITY_EVIDENCE_DIR/frames/frame-0000.png onwards. Open status.screenshotPaths with view_image. Never print Base64 to NUnit or logs. Test diagnostics do not certify visual acceptance. For 2–32 independent PNGs use these filenames and screenshots.json with an ordered label array. Never mix this with frame-index.tsv, which is only for 60 Hz motion sampled every fourth frame starting at time zero. Use log only for your task.",
    inputSchema: local.shape,
    readOnly: false,
    autoApprove: false,
    run: async (args) => {
      const parsed = local.safeParse(args);
      if (!parsed.success) return fail("请核对本任务的 plan、status、precheck、start 或 log 参数。启动需指定完整提交，测试需指定与模式匹配的完整方法名。");
      const input = parsed.data;
      try {
        const scoped = !!(input.snapshotPaths || input.businessSource || input.testSource);
        if (input.action === "status" || input.action === "log") {
          if (scoped || input.editModeFile || input.playModeFile)
            return fail("快照路径和测试源码只能用于 plan、precheck 或 start。查询不会生成快照。");
        }
        const edit = input.mode === "editmode" || ((!input.mode || input.mode === "auto") &&
          (!!input.editModeFile || !!input.testSource || !!input.method?.startsWith("UnityTests.EditMode.")));
        validatePersonalInputs(input, edit);
        if (input.editModeFile && (!edit || !input.method)) return fail("editModeFile 需要匹配的 EditMode 方法。");
        if (input.playModeFile && (edit || input.mode === "compile" || !input.method)) return fail("playModeFile 需要匹配的 PlayMode 方法。");
        if (input.noGraphics && input.action !== "start") return fail("noGraphics 只用于已确认不依赖图形设备的测试启动。");
        if (input.rerun && (input.action !== "start" || input.reuse)) return fail("rerun 只用于实际复测，不能同时复用历史证据。");
        if (input.action === "precheck") {
          if (Object.keys(args).some(key => !["action", "snapshotPaths", "businessSource", "testSource", "commit", "buildTarget", "mode", "method", "additionalTests", "editModeFile", "playModeFile"].includes(key)))
            return fail("precheck 仅接受可选的 commit、businessSource、snapshotPaths、testSource、buildTarget、mode、method、additionalTests 和对应测试源码。");
          if (input.mode === "compile" && input.method) return fail("编译预检不接收测试方法。");
          const mode = input.mode && input.mode !== "auto" ? input.mode : edit ? "editmode" : input.method ? "test" : undefined;
          const name = input.method ? unityMethod(input.method, edit, !!input.testSource) : undefined;
          const { methods } = parseUnityPlan(name?.method, input.additionalTests?.map(value => unityMethod(value, edit, !!input.testSource).method), undefined);
          return json(await unity.verifyUnityForTask(caller.sessionId, { action: "precheck", snapshotPaths: input.snapshotPaths,
            commit: input.commit, buildTarget: input.buildTarget, mode, method: name?.qualified, additionalTests: methods,
            businessSource: input.businessSource, testSource: input.testSource, editModeFile: input.editModeFile, playModeFile: input.playModeFile }));
        }
        if (input.action === "plan") {
          if (!unity.canVerifyTaskUnity(caller.sessionId)) return fail("当前会话已不可使用本任务验收。");
          const acceptance = service.editorSlots.routeFor(caller.sessionId);
          const access = editorAccess(service.store, caller.sessionId, acceptance);
          const { mode, commit, ...plan } = input;
          const checks = new Set(input.checks);
          if (mode && mode !== "auto") checks.add(mode);
          if (edit) checks.add("editmode");
          const shared = scoped || !!input.editModeFile || checks.has("visual") || checks.has("test") || !!input.method && !checks.has("editmode") ||
            access.state !== "original" && (checks.has("compile") || checks.has("editmode"));
          const target = shared ? taskUnityCandidate(service.store, caller.sessionId, scoped ? "snapshot" : "workspace") : undefined;
          if (commit && commit !== target?.candidate.commit) return fail("候选提交已变化，请先用 status 核对完整提交号。");
          if (target && input.snapshotPaths) validateSnapshotPaths(input.snapshotPaths, target.directory);
          const route = access.state === "original" || access.state === "worktree" ? access.state : "unavailable";
          return json({ ...previewVerification({ ...plan, checks: checks.size ? [...checks] : undefined }, route, !!target?.changes.length, acceptance?.mode),
            commit: target?.candidate.commit, acceptance, editorAccess: access });
        }
        if (input.logic || input.checks) return fail("logic 和 checks 仅用于 plan。");
        if (input.action === "status") {
          const status = await unity.verifyUnityForTask(caller.sessionId, { action: "status", runId: input.runId });
          const acceptance = service.editorSlots.routeFor(caller.sessionId);
          return json({ ...status, acceptance, editorAccess: editorAccess(service.store, caller.sessionId, acceptance) });
        }
        if (input.action === "log") {
          const { runId, file, offset, limit, tail, query } = input;
          return json(await unity.verifyUnityForTask(caller.sessionId, { action: "log", runId, file, offset, limit, tail, query }));
        }
        if (!input.commit) return fail("请先用 status 查询完整候选提交。");
        // An omitted mode keeps the original visual contract. Only explicit auto may choose a lighter check.
        const mode = input.mode !== "auto" ? input.mode ?? (edit ? "editmode" : undefined) :
          input.seconds !== undefined || input.criteria ? "visual" : edit ? "editmode" : input.method ? "test" : "compile";
        if ((input.editModeFile || input.testSource) && mode !== "editmode") return fail("editModeFile 和 testSource 仅可用于 EditMode 验证。");
        if (input.noGraphics && (mode !== "editmode" && mode !== "test" || input.criteria || input.seconds))
          return fail("noGraphics 仅限不依赖图形设备的 editmode 或 test 测试，画面验收禁止使用。");
        if (mode === "editmode" && (input.criteria || input.seconds || input.requireFramework || input.playModeFile || input.reuse))
          return fail("EditMode 只运行已有测试方法，不接受画面条件、PlayMode 框架与证据复用参数。");
        if (mode === "editmode" && !input.method) return fail("请填写已有 EditMode 用例的完整方法名。");
        if (mode === "compile" && (input.method || input.seconds || input.playModeFile || input.requireFramework || input.additionalTests || input.reuse || input.criteria))
          return fail("编译不接收测试方法、框架、画面条件或复用参数。");
        const name = input.method ? unityMethod(input.method, mode === "editmode", !!input.testSource) : undefined;
        const method = name?.qualified ?? "";
        const methods = input.additionalTests?.map(value => unityMethod(value, mode === "editmode", !!input.testSource).method);
        // A foreground recipe requires its own turn-bound lease. Never give this start call the right to touch the user's Editor.
        if ((mode === "editmode" || mode === "compile") && !scoped && !input.editModeFile && !input.buildTarget && !input.noGraphics) {
          const route = service.editorSlots.routeFor(caller.sessionId);
          if (route?.mode === "foreground" && editorAccess(service.store, caller.sessionId, route).state === "original") {
            const { candidate, changes } = taskUnityCandidate(service.store, caller.sessionId);
            if (candidate.commit !== input.commit) return fail("候选提交已变化，请先用 status 核对完整提交号。");
            const previous = unity.reviews.latestRun(candidate.jobId, candidate.taskId, candidate.resultId, candidate.commit);
            if (!changes.length && (!previous || previous.state === "ready" || previous.state === "failed")) {
              const layout = resolveUnityLayout(candidate.path, candidate.commit);
              const projectPath = layout && join(layout.root, layout.directory);
              if (projectPath && editorInstance(projectPath)) {
                const next = { action: "acquire", projectPath, ...(name ? { testMethod: name.method } : { purpose: "compile" }) };
                return fail("已选择前台验收，未启动隔离任务。请核实现场版本并用 unity_editor_slot 申请 " + JSON.stringify(next) +
                  (methods?.length ? "。附加用例须逐一核验，不可省略。" : "。") + "只有 acquired 后才能操作，原工程回执仅证明本次现场。");
              }
            }
          }
        }
        return json(await unity.verifyUnityForTask(caller.sessionId, { ...input, action: "start", mode, method, additionalTests: methods }));
      } catch (error) {
        if (error instanceof HostError) return fail(error.message);
        throw error;
      }
    },
  }] : [];
  ordinary.push(...editModeTools({ caller, service }));
  return ordinary;
}
