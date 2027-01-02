import type { InternalPlugin } from "../sdk.js";
import type { UnityRecipe } from "../unity.js";

const plugin: InternalPlugin<"unity.planRun" | "unity.assessRun"> = {
  id: "unity", version: "1.0.0", apiVersion: 1,
  handlers: {
    "unity.planRun"({ mode, method, hasBuildTarget, automated, orderEditMode }) {
      const edit = mode === "editmode";
      if (edit ? method !== "editmode" || !automated : method === "editmode" ||
        (mode === "compile" ? method !== "none" : mode ? method !== "playmode" : automated && method === "none")) return { ok: false };
      if (orderEditMode && !edit) return { ok: false };
      const kind = orderEditMode ? "sequence" : mode === "compile" ? "compile" : mode === "test" || edit ? "test" : method === "playmode" ? "sequence" : method === "editor" ? "window" : "manual";
      const args: UnityRecipe["args"] = ["-projectPath", "$project", "-logFile", "$log"];
      if (hasBuildTarget) args.push("-buildTarget", "$target");
      if (kind === "compile" || method === "playmode" || edit) args.unshift("-batchmode");
      if (kind === "compile") args.push("-quit");
      if (method === "playmode" || edit) args.push("-runTests", "-testPlatform", edit ? "EditMode" : "PlayMode", "-testFilter", "$test", "-testResults", "$results");
      if (kind === "window") args.push("-executeMethod", "$method");
      return { ok: true, recipe: { kind, args, waitForCompletion: kind === "window" && automated,
        ...(method === "playmode" && automated && { framework: "1.0.0" as const }) } };
    },
    "unity.assessRun"({ kind, waitForCompletion, evidence, expectedChecks, runnerFailed, logicOnly }) {
      if (logicOnly && (kind !== "sequence" || !expectedChecks)) return { ready: false, reason: "missing" };
      if (runnerFailed) return { ready: false, reason: "runner" };
      if (!evidence) return { ready: false, reason: "missing" };
      if ((kind === "test" || kind === "sequence") && !evidence.nunitPassed) return { ready: false, reason: "nunit" };
      if (kind === "compile" || kind === "test") return evidence.logVerified ? { ready: true } : { ready: false, reason: "log" };
      if (kind === "sequence") {
        const checks = evidence.assertions;
        if (checks && expectedChecks !== undefined && checks.count !== expectedChecks) return { ready: false, reason: "count" };
        if (!checks?.complete || !checks.count || !checks.passed) return { ready: false, reason: "assertions" };
      }
      if (logicOnly) return evidence.logVerified ? { ready: true } : { ready: false, reason: "log" };
      // Old runners report video. New runners attach the format of the screenshot or GIF.
      if (!evidence.image && !evidence.video) return { ready: false, reason: "video" };
      if (waitForCompletion && !evidence.completion) return { ready: false, reason: "completion" };
      return { ready: true };
    },
  },
};

export default plugin;
