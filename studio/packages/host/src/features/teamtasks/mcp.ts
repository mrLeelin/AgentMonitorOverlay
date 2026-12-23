import { z } from "zod";
import { TEAM_CONTEXT_SECTIONS, PLANE_UNITY_BUILD_TARGETS, type PlaneUnityBuildTarget } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { fail, json, write, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { canUseUnityEditorSlot } from "./unity-editor-slot.js";
import { EDITOR_STAGES, TEST_OUTCOMES } from "./editor-usage.js";

export function teamTasksTools({ caller, service }: ToolContext): AmoTool[] {
  const boardEnabled = service.teamTasksEnabled();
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
  const verification = z.object({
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
  const local = verification.pick({ method: true, seconds: true, buildTarget: true, runId: true, file: true, offset: true, limit: true, tail: true, query: true })
    .extend({ action: z.enum(["status", "start", "log"]), mode: z.enum(["compile", "test", "visual"]).optional().describe("compile: Editor batch compilation only, no method. test: one PlayMode method and NUnit results. visual (default): PlayMode with AMO checks, screenshots and video."), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional()
      .describe("For start, the exact candidate commit returned by status. The scope is always the calling task.") }).strict();
  const ordinary: AmoTool[] = caller && service.teamTasks.planeBots.canVerifyTaskUnity(caller.sessionId) ? [{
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
        if (input.action === "status") return json(await service.teamTasks.planeBots.verifyUnityForTask(caller.sessionId, { action: "status" }));
        if (input.action === "log") return json(await service.teamTasks.planeBots.verifyUnityForTask(caller.sessionId, { ...input, action: "log" }));
        if (!input.commit) return fail("请先用 status 查询完整候选提交。");
        return json(await service.teamTasks.planeBots.verifyUnityForTask(caller.sessionId, { ...input, action: "start", method: input.method ?? "" }));
      } catch (error) {
        if (error instanceof HostError) return fail(error.message);
        throw error;
      }
    },
  }] : [];
  // A moved project or missing marker must not strand an existing ticket. Every call rechecks the owner.
  if (caller && (canUseUnityEditorSlot(service.store, caller.sessionId) || service.teamTasks.editorSlots.hasTicket(caller.sessionId))) {
    const slot = z.object({
      action: z.enum(["acquire", "status", "progress", "result", "retest", "release", "cancel", "confirm", "reuse"]),
      runId: z.string().uuid().optional().describe("For versioned passed results, copy runId and testMethod from the script output."),
      samples: z.array(z.object({ input: z.string().trim().min(1).max(1000), expected: z.string().trim().min(1).max(1000), display: z.string().trim().min(1).max(1000) }).strict()).min(2).max(20).optional()
        .describe("On versioned result(passed), record the actual dynamic UI samples to be used by this receipt. Match them exactly on submission."),
      reuseScope: z.object({ entry: z.string().trim().min(1).max(320), sampleVersion: z.string().trim().min(1).max(320), environment: z.string().trim().min(1).max(320) }).strict().optional()
        .describe("On acquire or reuse, supply production entry, sample version, and environment (Editor version and target). Reuse is limited to the same card, project and exact EditMode test."),
      inspectionId: z.string().uuid().optional().describe("For confirm only. While inspectionOnly, check project changes, unsaved scenes, active tests and dialogs read-only before confirming a safe scene."),
      stage: z.enum(EDITOR_STAGES).optional().describe("Required only for progress. Report the current stage at 10 minutes, even if the test has not finished."),
      purpose: z.enum(["compile", "inspect"]).optional().describe("Only for a compile-only or short read-only inspection request without testMethod. Never start the game."),
      outcome: z.enum(TEST_OUTCOMES).optional().describe("Required only for result. passed, failed (business assertion or unknown cause), retryable (obvious test entry typo or missing evidence), blocked (unsafe scene or environment)."),
      testMethod: z.string().trim().max(512).regex(/^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)+$/u).optional()
        .describe("For a new test acquire, provide the fully qualified EditMode test method. Retained across wake-up. Only the holder receives editMode.powershell to run on the existing Editor."),
      projectPath: z.string().trim().min(1).max(1024).optional().describe("Unity project folder under the registered project. Specify the directory for multiple projects. Omit only for a single detected project or ticket."),
    }).strict();
    ordinary.push({
      name: "unity_editor_slot", title: "协调原项目 Unity Editor 占用",
      description: "For repeatable checks write or reuse an EditMode Test offline, then acquire with testMethod. Use fixtures and assertions, never start gameplay, enter PlayMode, click through live UI or repeatedly eval. Avoid triggering reloads while others test. If queued work independently or end the turn, then acquire again on notification. Only acquired permits use this turn. While inspectionOnly, only inspect for interrupted work. Confirm with that inspectionId once safe and acquire again. Optional reuseScope pins one original-project test. For reuse pass the exact same method, inputs and environment. Check project, version, existing Editor and scene before running editMode.powershell. Report result with outcome immediately. status gives heldMs and waitingCount. Check after 5 minutes, report progress with stage at 10 minutes. Finish ongoing work safely and yield if others wait. Only retestGranted=true allows one quick retry within two minutes. Restore your changes and release before analysis. Cancel unwanted waits. Formal verification is separate.",
      inputSchema: slot.shape, readOnly: false, autoApprove: true,
      run: args => write(caller, c => {
        const parsed = slot.safeParse(args);
        if (!parsed.success || (parsed.data.action === "result") !== (parsed.data.outcome !== undefined) ||
            (parsed.data.action === "confirm") !== (parsed.data.inspectionId !== undefined) ||
            (parsed.data.action === "progress") !== (parsed.data.stage !== undefined) ||
            parsed.data.purpose && parsed.data.action !== "acquire" ||
            parsed.data.testMethod && !["acquire", "reuse", "result"].includes(parsed.data.action) ||
            parsed.data.reuseScope && (!parsed.data.testMethod || !["acquire", "reuse"].includes(parsed.data.action)) ||
            parsed.data.samples && !parsed.data.runId ||
            parsed.data.runId && (parsed.data.outcome !== "passed" || !parsed.data.testMethod)) {
          throw new HostError("bad_request", "请检查操作参数。acquire 填 EditMode 的 testMethod 或非测试用途 purpose。progress 填 stage，result 填 outcome。status、retest、release 和 cancel 不带这些参数。");
        }
        return service.teamTasks.editorSlots.request(c.sessionId, parsed.data.action, parsed.data.projectPath, parsed.data);
      }),
    });
  }
  if (!boardEnabled) return ordinary;
  return [
    ...ordinary,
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
