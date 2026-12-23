import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { ANTIGRAVITY_PERMISSIONS, CLAUDE_PERMISSIONS, claudePermissionMode, claudePermissions, codexPermission, codexPermissions, codexWindowsSandbox, DEEPSEEK_PERMISSIONS, DSH_PERMISSIONS, PI_PERMISSIONS } from "./choices.js";
import { dispatchPermissionId, supportsDispatchPermission } from "./permissions.js";

describe("Codex permissions", () => {
  it("maps each option to an approval policy and a sandbox, defaulting to ask-every-command", () => {
    expect(codexPermission(undefined)).toEqual({ approvalPolicy: "untrusted", sandbox: "danger-full-access", reviewer: "user" });
    expect(codexPermission("auto-review")).toEqual({ approvalPolicy: "on-request", sandbox: "workspace-write", reviewer: "auto_review" });
    expect(codexPermission("full-auto")).toEqual({ approvalPolicy: "never", sandbox: "danger-full-access", reviewer: "user" });
    expect(codexPermission("workspace-write")).toEqual({ approvalPolicy: "on-request", sandbox: "workspace-write", reviewer: "user" });
    expect(codexPermission("nonsense")).toEqual(codexPermission("ask"));
  });

  it("offers every option, noting the unelevated Windows sandbox", () => {
    const options = codexPermissions("unelevated");
    expect(options.some((p) => p.unavailable)).toBe(false);
    expect(options.find((p) => p.id === "workspace-write")!.description).toContain("unelevated");
  });

  it("reads [windows] sandbox from a Codex config", () => {
    const home = mkdtempSync(join(tmpdir(), "amo-studio-test-codexhome-"));
    try {
      expect(codexWindowsSandbox(home)).toBeNull();
      writeFileSync(join(home, "config.toml"), 'model = "x"\nsandbox = "not-this"\n[windows]\nsandbox = "unelevated"\n[tui]\nsandbox = "nor-this"\n');
      expect(codexWindowsSandbox(home)).toBe("unelevated");
    } finally {
      removeTempDir(home);
    }
  });
});

describe("Claude permissions", () => {
  it("offers Claude Code's modes and falls back to default", () => {
    expect(CLAUDE_PERMISSIONS.map((p) => p.id)).toEqual(["default", "auto", "acceptEdits", "plan", "bypassPermissions"]);
    expect(claudePermissionMode("plan")).toBe("plan");
    expect(claudePermissionMode(undefined)).toBe("default");
    expect(claudePermissionMode("auto")).toBe("auto");
    // Modes Studio does not offer fall back (dontAsk would deny what is not pre-approved, without a card).
    expect(claudePermissionMode("dontAsk")).toBe("default");
  });
});

describe("dispatch permissions", () => {
  it("maps Studio workspace-write uniformly to each runtime's direct writable mode", () => {
    const cases = [
      { runtime: "codex", permissions: codexPermissions(null), readOnly: true, writeId: "workspace-write" },
      { runtime: "dsh", permissions: DSH_PERMISSIONS, readOnly: true, writeId: "workspace-write" },
      { runtime: "claude", permissions: CLAUDE_PERMISSIONS, readOnly: true, writeId: "bypassPermissions" },
      { runtime: "claude", permissions: claudePermissions("https://provider.example"), readOnly: true, writeId: "bypassPermissions" },
      { runtime: "deepseek", permissions: DEEPSEEK_PERMISSIONS, readOnly: true, writeId: "full-access" },
      { runtime: "antigravity", permissions: ANTIGRAVITY_PERMISSIONS, readOnly: false, writeId: "full-access" },
      { runtime: "pi", permissions: PI_PERMISSIONS, readOnly: false, writeId: "full-access" },
    ] as const;
    for (const c of cases) {
      expect(dispatchPermissionId(c.runtime, "workspace-write")).toBe(c.writeId);
      expect(supportsDispatchPermission(c.runtime, c.permissions, "workspace-write")).toBe(true);
      expect(supportsDispatchPermission(c.runtime, c.permissions, "read-only")).toBe(c.readOnly);
    }
  });
});

describe("withoutWindowsApps", () => {
  it("drops WindowsApps directories from PATH on Windows only", async () => {
    const { withoutWindowsApps } = await import("./codex/server-manager.js");
    const env = { Path: String.raw`C:\Program Files\WindowsApps\Microsoft.PowerShell_7\;C:\Windows\System32;C:\Users\me\AppData\Local\Microsoft\WindowsApps;E:\Python`, OTHER: "x" };
    expect(withoutWindowsApps(env, "win32")).toEqual({ Path: String.raw`C:\Windows\System32;E:\Python`, OTHER: "x" });
    expect(withoutWindowsApps(env, "linux")).toBe(env);
  });
});
