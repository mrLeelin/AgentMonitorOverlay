import { describe, expect, it } from "vitest";
import { modelExecution, narrowerExecutionMode, executionRule, isElevatedExecutionMode, sessionExecutionMode } from "./execution-permissions.js";

describe("model execution limits", () => {
  it.each([
    ["codex", "read-only", "workspace-write", "full-auto"],
    ["dsh", "read-only", "workspace-write", "full-access"],
    ["claude", "plan", "plan", "bypassPermissions"],
    ["deepseek", "read-only", "read-only", "full-access"],
    ["antigravity", undefined, undefined, "full-access"],
    ["pi", undefined, undefined, "full-access"],
    ["remote", undefined, undefined, undefined],
  ] as const)("uses only supported permissions for %s", (runtime, read, standard, full) => {
    expect(modelExecution("read-only", runtime)?.permission).toBe(read);
    expect(modelExecution("standard", runtime)?.permission).toBe(standard);
    expect(modelExecution("full", runtime)?.permission).toBe(full);
    if (full) {
      expect(modelExecution("read-only", runtime, full)).toBeUndefined();
      expect(modelExecution("standard", runtime, full)).toBeUndefined();
    }
    if (read) expect(modelExecution("full", runtime, read)?.executionMode).toBe("read-only");
    if (standard && standard === read) expect(modelExecution("standard", runtime)?.executionMode).toBe("read-only");
  });

  it("uses the global choice for an ordinary conversation in the common folder and prefers a matching project", () => {
    const policy = { defaultMode: "standard" as const, projects: [{ workspaceId: "project", path: "one", mode: "read-only" as const }] };
    expect(executionRule(policy, { id: "common", builtin: "common", path: "two" })?.mode).toBe("standard");
    expect(executionRule(policy, { id: "project", path: "one" })?.mode).toBe("read-only");
    expect(executionRule(policy, { id: "project", path: "renamed" })).toBeUndefined();
    expect(narrowerExecutionMode("standard","limited")).toBe("limited");
  });

  it("preserves legacy limited mode without silently elevating to standard", () => {
    expect(sessionExecutionMode({ permission: "workspace-write", executionMode: "limited" })).toBe("limited");
    expect(modelExecution("limited", "codex")).toEqual({ permission: "workspace-write", executionMode: "limited" });
    expect(modelExecution("limited", "codex", "workspace-write")).toEqual({ permission: "workspace-write", executionMode: "limited" });
    expect(modelExecution("limited", "claude")).toEqual({ permission: "plan", executionMode: "read-only" });
    expect(modelExecution("limited", "dsh")).toEqual({ permission: "read-only", executionMode: "read-only" });
    expect(modelExecution("limited", "pi")).toBeUndefined();
    expect(isElevatedExecutionMode("standard", "read-only")).toBe(true);
    expect(isElevatedExecutionMode("full", "standard")).toBe(true);
    expect(isElevatedExecutionMode("standard", "standard")).toBe(false);
    expect(isElevatedExecutionMode("read-only", "full")).toBe(false);
  });
});
