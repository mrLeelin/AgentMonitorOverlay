import { describe, expect, it } from "vitest";
import type { Session } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { taskRunnerSkin } from "./TaskRunner.js";

const session = (patch: Partial<Session> = {}): Session => ({ ...exampleSessions[0]!, id: "runner", runtime: "claude", kind: "main", status: "running", archivedAt: null, createdAt: "2026-11-11T00:00:00Z", ...patch });

describe("task runner skin", () => {
  it("uses the orange runner for Claude and the original for runtimes without a dedicated runner", () => {
    expect(taskRunnerSkin([session()])).toBe("claude");
    for (const runtime of ["codex", "pi", "remote"] as const) expect(taskRunnerSkin([session({ runtime })])).toBe("default");
  });

  it("uses the DeepSeek runner for both Harness and direct API sessions", () => {
    for (const runtime of ["dsh", "deepseek"] as const) expect(taskRunnerSkin([session({ runtime })])).toBe("deepseek");
  });

  it("uses the Gemini runner for the Antigravity default and explicit Gemini models across channels", () => {
    expect(taskRunnerSkin([session({ runtime: "antigravity" })])).toBe("gemini");
    expect(taskRunnerSkin([session({ runtime: "antigravity", options: { model: "gemini-4-neon" } })])).toBe("gemini");
    expect(taskRunnerSkin([session({ runtime: "pi", options: { model: "google/Gemini-3-pro" } })])).toBe("gemini");
    expect(taskRunnerSkin([session({ runtime: "antigravity", options: { model: "other-model" } })])).toBe("default");
    expect(taskRunnerSkin([session({ runtime: "pi", options: { model: "geminiish" } })])).toBe("default");
  });

  it("ignores archived and stopped Claude sessions", () => {
    expect(taskRunnerSkin([session({ archivedAt: "2026-11-11T01:00:00Z" }), session({ runtime: "codex" })])).toBe("default");
    expect(taskRunnerSkin([session({ status: "idle" }), session({ runtime: "codex" })])).toBe("default");
    expect(taskRunnerSkin([])).toBe("default");
  });

  it("keeps the running main session's skin when a different model runs a branch", () => {
    const main = session({ runtime: "codex" });
    const branch = session({ id: "branch", runtime: "antigravity", kind: "sub", createdAt: "2026-11-11T01:00:00Z" });
    expect(taskRunnerSkin([branch, main])).toBe("default");
    expect(taskRunnerSkin([{ ...main, status: "idle" }, branch])).toBe("gemini");
  });

  it("uses the newest running main consistently regardless of input order", () => {
    const old = session({ runtime: "codex" });
    const latest = session({ id: "latest", createdAt: "2026-11-11T01:00:00Z" });
    expect(taskRunnerSkin([old, latest])).toBe("claude");
    expect(taskRunnerSkin([latest, old])).toBe("claude");
  });
});
