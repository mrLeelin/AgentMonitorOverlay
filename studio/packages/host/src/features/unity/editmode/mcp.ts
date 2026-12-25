import { z } from "zod";
import { HostError } from "../../../core/shared.js";
import { writeAsync, type AmoTool } from "../../../mcp/tool-kit.js";
import type { ModuleToolContext } from "../../../module-ports.js";
import { canUseUnityEditorSlot, needsEditorDiscovery, UNITY_EDITOR_GUIDANCE } from "./unity-editor-slot.js";
import { EDITOR_STAGES, TEST_OUTCOMES } from "./policy.js";

export function editModeTools({ caller, service }: ModuleToolContext<"unity">): AmoTool[] {
  const ordinary: AmoTool[] = [];
  // A moved project or missing marker must not strand an existing ticket. Every call rechecks the owner.
  const ambiguous = caller && needsEditorDiscovery(service.store, caller.sessionId) && !canUseUnityEditorSlot(service.store, caller.sessionId);
  if (caller && (ambiguous || canUseUnityEditorSlot(service.store, caller.sessionId) || service.editorSlots.hasTicket(caller.sessionId))) {
    const slot = z.object({
      action: z.enum(["discover", "begin", "acquire", "status", "progress", "result", "retest", "release", "cancel", "confirm", "reuse"]),
      runId: z.string().uuid().optional().describe("For versioned passed results, copy runId and testMethod from the script output."),
      newTest: z.object({ targetFile: z.string().min(1).max(1024), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional()
        .describe("Acquire only. Optional new Editor-only test prepared at discover.stagingFile. Provide the SAME workspace-relative business file and SHA256 of the draft, never a destination. Use install only after a safe grant."),
      targetFile: z.string().trim().min(1).max(1024).optional().describe("For discover, use the task's workspace-relative production source file. Infer test placement without requesting a directory."),
      sameDisplayReason: z.string().trim().min(1).max(1000).optional().describe("Freeze the design rule for identical expected displays with plannedSamples on acquire and reuse."),
      plannedSamples: z.array(z.object({ input: z.string().trim().min(1).max(1000), expected: z.string().trim().min(1).max(1000) }).strict()).min(2).max(20).optional()
        .describe("Freeze independent input and expected fields before acquisition. Repeat exactly for reuse. Dynamic tests use the isolated inputReader returned by discover."),
      changes: z.array(z.object({ path: z.string().max(300), before: z.string().regex(/^[0-9a-f]{64}$/).nullable(), after: z.string().regex(/^[0-9a-f]{64}$/) }).strict()).min(1).max(32).optional()
        .describe("Only for acquire with testMethod AND reuseScope, never purpose=compile or inspect. Planned Assets/... files including metadata, SHA256 before (null for new) and after. Do not write until acquired and inspected. Call begin after import."),
      preferReuse: z.boolean().optional().describe("On acquire with a prepared testMethod and reuseScope, use a matching released receipt first. A miss acquires normally. A reused response grants no Editor access. Omit when files or test installation will change."),
      reuseScope: z.object({ entry: z.string().trim().min(1).max(320), sampleVersion: z.string().trim().min(1).max(320), environment: z.string().trim().min(1).max(320) }).strict().optional()
        .describe("On acquire or reuse, supply production entry, sample version, and environment (Editor version and target). Reuse is limited to the same card, project and exact EditMode test."),
      inspectionId: z.string().uuid().optional().describe("For confirm only. While inspectionOnly, check project changes, unsaved scenes, active tests and dialogs read-only before confirming a safe scene."),
      stage: z.enum(EDITOR_STAGES).optional().describe("Required only for progress. Report the current stage at 10 minutes, even if the test has not finished."),
      purpose: z.enum(["compile", "inspect"]).optional().describe("Compile or short read-only inspection. Supply ONLY action=acquire, purpose and optional projectPath. No changes, newTest, samples, reuse or testMethod. Never start the game."),
      outcome: z.enum(TEST_OUTCOMES).optional().describe("Required only for result. passed, failed (business assertion or unknown cause), retryable (obvious test entry typo or missing evidence), blocked (unsafe scene or environment)."),
      testMethod: z.string().trim().max(512).regex(/^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)+$/u).optional()
        .describe("For a new test acquire, provide the fully qualified EditMode test method. Retained across wake-up. Only the holder receives editMode.powershell to run on the existing Editor."),
      projectPath: z.string().trim().min(1).max(1024).optional().describe("Unity project folder under the registered project. Specify the directory for multiple projects. Omit only for a single detected project or ticket."),
    }).strict();
    ordinary.push({
      name: "unity_editor_slot", title: "协调原项目 Unity Editor 占用",
      description: ambiguous ? "Mixed workspace. Only for an actual editor test: call discover with the production targetFile first. Ordinary project work uses its own tools. Never guess a project." : "Never install the shared AMO framework into a Unity project. Zero-write checks use existing tests only. Discover EditMode test locations from targetFile. Do not ask for a test directory. For dynamic UI freeze plannedSamples with reuseScope on acquire, use begin after checking the scene and any planned changes, then run the returned script. Report result from CLI without supplying observations. For repeatable checks write or reuse an EditMode Test offline, then acquire with testMethod. Use fixtures and assertions, never start gameplay, enter PlayMode, click through live UI or repeatedly eval. Avoid triggering reloads while others test. If queued work independently or end the turn, then acquire again on notification. Only acquired permits use this turn. While inspectionOnly, only inspect for interrupted work. Confirm with that inspectionId once safe and acquire again. Optional reuseScope pins one original-project test. For reuse pass the exact same method, inputs and environment. Check project, version, existing Editor and scene before running editMode.powershell. Report result with outcome immediately. status gives heldMs and waitingCount. Check after 5 minutes, report progress with stage at 10 minutes. Finish ongoing work safely and yield if others wait. Only retestGranted=true allows one quick retry within two minutes. Restore your changes and release before analysis. Cancel unwanted waits. Formal verification is separate.",
      inputSchema: slot.shape, readOnly: false, autoApprove: true,
      run: args => writeAsync(caller, async c => {
        if (args.action === "acquire" && (args.purpose === "inspect" || args.purpose === "compile")) {
          const invalid = Object.keys(args).filter(k => !["action", "purpose", "projectPath"].includes(k));
          if (invalid.length) {
            const project = slot.shape.projectPath.safeParse(args.projectPath);
            if (!project.success) throw new HostError("bad_request", "请核对 projectPath。用途 " + args.purpose + " 不接受 " + invalid.join("、") + "。未新增排队或改动授权。");
            const retry = { action: "acquire", purpose: args.purpose, projectPath: project.data };
            throw new HostError("bad_request", "用途 " + args.purpose + " 不接受 " + invalid.join("、") +
              "。未新增排队或改动授权。仅检查或编译已有文件时可重试 " + JSON.stringify(retry) +
              "。如需按改动清单验证，请保留清单，移除 purpose 并提供 testMethod 和 reuseScope。");
          }
        }
        const parsed = slot.safeParse(args);
        if (!parsed.success || (parsed.data.action === "result") !== (parsed.data.outcome !== undefined) ||
            (parsed.data.action === "confirm") !== (parsed.data.inspectionId !== undefined) ||
            (parsed.data.action === "progress") !== (parsed.data.stage !== undefined) ||
            (parsed.data.action === "discover") !== !!parsed.data.targetFile ||
            (parsed.data.changes || parsed.data.newTest) && parsed.data.action !== "acquire" ||
            parsed.data.sameDisplayReason && !parsed.data.plannedSamples ||
            parsed.data.plannedSamples && !parsed.data.reuseScope ||
            parsed.data.purpose && parsed.data.action !== "acquire" ||
            parsed.data.testMethod && !["discover", "acquire", "reuse", "result"].includes(parsed.data.action) ||
            parsed.data.reuseScope && (!parsed.data.testMethod || !["acquire", "reuse"].includes(parsed.data.action)) ||
            parsed.data.runId && (parsed.data.outcome !== "passed" || !parsed.data.testMethod)) {
          throw new HostError("bad_request", "请检查操作参数。discover 用 targetFile，动态绑定在 acquire 前准备 plannedSamples，获权并核对现场后用 begin。acquire 填 EditMode 的 testMethod 或非测试用途 purpose。progress 填 stage，result 填 outcome。status、retest、release 和 cancel 不带这些参数。");
        }
        if (parsed.data.action === "discover" && needsEditorDiscovery(service.store, c.sessionId)) {
          const result = service.editorSlots.request(c.sessionId, "discover", undefined, parsed.data);
          return { ...result, guidance: UNITY_EDITOR_GUIDANCE };
        }
        if (!["status", "cancel", "release"].includes(parsed.data.action) && !canUseUnityEditorSlot(service.store, c.sessionId))
          throw new HostError("conflict", "本会话当前范围不可使用编辑器。");
        if (parsed.data.action === "acquire") return service.editorSlots.acquireWhenIdle(c.sessionId, parsed.data.projectPath, parsed.data);
        return service.editorSlots.withPreparedSnapshot(c.sessionId, parsed.data.action, parsed.data.projectPath, parsed.data, () =>
          service.editorSlots.request(c.sessionId, parsed.data.action, parsed.data.projectPath, parsed.data));
      }),
    });
  }
  return ordinary;
}
