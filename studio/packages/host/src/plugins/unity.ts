import { z } from "zod";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

const runKind = z.enum(["compile", "test", "sequence", "window", "manual"]);
const editorArg = z.enum([
  "-batchmode", "-projectPath", "-logFile", "-buildTarget", "-runTests", "-testPlatform", "PlayMode", "EditMode",
  "-testFilter", "-testResults", "-quit", "-executeMethod", "$project", "$log", "$target", "$test", "$results", "$method",
]);
const recipe = z.strictObject({ kind: runKind, args: z.array(editorArg).min(4).max(15), waitForCompletion: z.boolean(), framework: z.literal("1.0.0").optional() });
const assessment = z.discriminatedUnion("ready", [
  z.strictObject({ ready: z.literal(true) }),
  z.strictObject({ ready: z.literal(false), reason: z.enum(["runner", "missing", "nunit", "log", "count", "assertions", "video", "completion"]) }),
]);

export type UnityRecipe = z.infer<typeof recipe>;
export const unityRunEvidence = z.strictObject({
  nunitPassed: z.boolean(), logVerified: z.boolean(), image: z.enum(["png", "gif"]).optional(), video: z.boolean().optional(), completion: z.boolean(),
  assertions: z.strictObject({ complete: z.boolean(), count: z.number().int().min(0).max(100), passed: z.boolean() }).nullable(),
});
export type UnityRunEvidence = z.infer<typeof unityRunEvidence>;

declare module "./sdk.js" {
  interface PluginOperations {
    "unity.planRun": PluginOperation<{
      mode?: "compile" | "test" | "visual" | "editmode";
      method: "none" | "playmode" | "editor" | "editmode";
      orderEditMode?: true;
      hasBuildTarget: boolean;
      automated: boolean;
    }, { ok: true; recipe: UnityRecipe } | { ok: false }>;
    "unity.assessRun": PluginOperation<{
      kind: UnityRecipe["kind"];
      waitForCompletion: boolean;
      evidence: UnityRunEvidence | null;
      expectedChecks?: number;
      logicOnly?: true;
      runnerFailed: boolean;
    }, z.infer<typeof assessment>>;
  }
}

export const unityOperations = {
  "unity.planRun": { permission: "unity.verify", kind: "request", reply: z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), recipe }),
    z.strictObject({ ok: z.literal(false) }),
  ]) },
  "unity.assessRun": { permission: "unity.verify", kind: "request", reply: assessment },
} as const;

export const unityPlugin = {
  id: "unity", name: "Unity 验收", version: "1.0.0", apiVersion: 1, preinstalled: true,
  settingsPage: "unity-verification",
  description: "分别设置团队工单和个人任务的验收方式，管理后台 Unity、工程目录、测试与画面证据。",
  permissions: ["unity.verify"], operations: ["unity.planRun", "unity.assessRun"], tools: [], events: [],
} as const satisfies PluginRegistration;
