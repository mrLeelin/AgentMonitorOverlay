import { UNITY_PLAYMODE_TEST_NAME, type PlaneUnityRun, type TaskAcceptanceCheck, type UnityCriterion } from "@amo-studio/protocol";
import { z } from "zod";
import { HostError } from "./shared.js";

/** Only the stored run selects the file. An artifact URL cannot supply a path or extension. */
export function unityVisualFile(run: Pick<PlaneUnityRun, "image" | "video">) {
  if (run.image === "png") return "runtime.png";
  if (run.image === "gif") return "runtime.gif";
  return run.video === true ? "runtime.mp4" : undefined;
}

export const additionalTests = z.array(z.string().trim().max(230).regex(UNITY_PLAYMODE_TEST_NAME)).min(1).max(31)
  .describe("Additional independent NUnit PlayMode methods, namespace.class.method without UnityTests.PlayMode. For visual batches the primary method alone must emit the AMO checks and rendered PNGs and mirror all READY/CHECK/COMPLETE lines in its NUnit output. Otherwise run that method alone. Every listed test must pass in this single batch.");
export const unityReuse = z.object({ sampleVersion: z.string().trim().min(1).max(200), environment: z.string().trim().min(1).max(300) }).strict()
  .describe("Opt in to reuse and share this run's NUnit, logs and PNG or GIF within the workspace, only for deterministic offline tests independent of run id and commit metadata. Identify exact sample data and environment. Omit for a fresh, private or nondeterministic run.");

export function parseUnityPlan(primary: string | undefined, extra: unknown, reuse: unknown) {
  const methods = additionalTests.optional().safeParse(extra), policy = unityReuse.optional().safeParse(reuse);
  if (!methods.success || !policy.success || (!primary && (methods.data || policy.data)))
    throw new HostError("bad_request", "批量测试和证据复用需要 PlayMode 主方法、完整测试名及有效的样本和环境信息。");
  if (methods.data && (methods.data.some(name => name.startsWith("UnityTests.PlayMode.")) ||
      new Set([primary, ...methods.data]).size !== methods.data.length + 1))
    throw new HostError("bad_request", "附加用例请填写不带 UnityTests.PlayMode. 前缀的完整测试名，不能重复主方法或其他用例。");
  return { methods: methods.data, reuse: policy.data };
}

export function unityCriteria(checks: TaskAcceptanceCheck[]): UnityCriterion[] {
  return checks.map(({ criterion, testEvidence, videoStep, nonBindingReason }) => ({
    criterion, entry: testEvidence?.binding?.entry, sameDisplayReason: testEvidence?.binding?.sameDisplayReason, videoStep, nonBindingReason,
  }));
}
