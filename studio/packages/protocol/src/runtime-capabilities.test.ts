import { expect, it } from "vitest";
import { CHANNEL_KINDS, CHANNEL_MENU_KINDS, channelRuntime, isChannelKind, usesClaudeCode } from "./channels.js";
import { LOCAL_RUNTIMES, RUNTIME_LABELS, RUNTIME_LETTERS, executionPlanTool, isLocalRuntime, supportsLeadDiscussion, supportsFast, supportsGoal } from "./runtime-capabilities.js";

it("keeps local runtime capabilities distinct from third-party endpoint schemes", () => {
  expect(LOCAL_RUNTIMES.map(id => [id, RUNTIME_LABELS[id], RUNTIME_LETTERS[id], executionPlanTool(id), supportsLeadDiscussion(id), supportsFast(id), supportsGoal(id)])).toEqual([
    ["codex", "Codex", "G", "native", true, true, true],
    ["claude", "Claude", "C", "native", true, true, true],
    ["dsh", "DSH", "D", "native", true, false, true],
    ["deepseek", "API 直连", "D", "bridge", false, false, false],
    ["pi", "Pi", "P", "bridge", false, false, false],
    ["antigravity", "Antigravity", "A", "bridge", false, false, false],
  ]);
  expect([RUNTIME_LABELS.remote, RUNTIME_LETTERS.remote]).toEqual(["远程", "R"]);
  expect(CHANNEL_MENU_KINDS).toEqual(["codex", "claude", "dsh", "antigravity"]);
  expect(CHANNEL_KINDS.map(kind => [kind, channelRuntime(kind), usesClaudeCode(kind)])).toEqual([
    ["claude", "claude", true], ["codex", "codex", false], ["dsh", "dsh", false], ["antigravity", "claude", true],
  ]);
  for (const value of ["remote", "constructor", "__proto__", "unknown", undefined]) {
    expect(isChannelKind(value)).toBe(false);
    expect(isLocalRuntime(value)).toBe(false);
    expect(executionPlanTool(value)).toBeUndefined();
    expect(supportsLeadDiscussion(value)).toBe(false);
  }
  expect(isChannelKind("pi")).toBe(false);
  expect(isChannelKind("deepseek")).toBe(false);
});
