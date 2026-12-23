import { describe, expect, it } from "vitest";
import { defaultBotPermission, isLocalRuntime, readOnlyBotPermission, supportsBotRuntime, supportsFast, supportsGoal, supportsIsolatedReply, supportsLeadRuntime, supportsReadOnlyBotRuntime, type LocalRuntime } from "@amo-studio/protocol";
import { claudePermissions, DEEPSEEK_PERMISSIONS } from "./choices.js";
import { botPermissionOptions, dispatchPermissionId, peerPermission, peerPermissionLevel, supportsDispatchPermission } from "./permissions.js";

describe("local runtime capabilities", () => {
  const rows = {
    codex:       ["read-only", "read-only",   true,  true,  true,  true,  "workspace-write", "workspace-write"],
    claude:      ["plan",      "plan",        true,  true,  true,  true,  "auto",            "bypassPermissions"],
    dsh:         ["read-only", "read-only",   true,  false, false, true,  "workspace-write", "workspace-write"],
    deepseek:    ["read-only", "read-only",   true,  false, false, false, null,              "full-access"],
    pi:          ["read-only", "full-access", false, false, false, false, null,              "full-access"],
    antigravity: ["read-only", "ask",         false, false, false, false, "ask",             "full-access"],
  } satisfies Record<LocalRuntime, [string, string, boolean, boolean, boolean, boolean, string | null, string]>;
  for (const [name, expected] of Object.entries(rows)) {
    it(`${name} distinguishes lead, Bot, peer and assigned worker permissions`, () => {
      if (!isLocalRuntime(name)) throw new Error(name);
      const [lead, bot, read, isolated, fast, goal, peerWrite, dispatchWrite] = expected;
      expect(supportsBotRuntime(name)).toBe(true);
      expect(supportsLeadRuntime(name)).toBe(true);
      expect(readOnlyBotPermission(name)).toBe(lead);
      expect(defaultBotPermission(name)).toBe(bot);
      expect(supportsReadOnlyBotRuntime(name)).toBe(read);
      expect(supportsIsolatedReply(name)).toBe(isolated);
      expect(supportsFast(name)).toBe(fast);
      expect(supportsGoal(name)).toBe(goal);
      const permissions = [...botPermissionOptions(name)];
      const choices = { permissions, defaultPermission: bot };
      expect(permissions.some(p => p.id === bot && !p.unavailable)).toBe(true);
      expect(supportsDispatchPermission(name, permissions, "read-only")).toBe(read);
      expect(dispatchPermissionId(name, "workspace-write")).toBe(dispatchWrite);
      expect(supportsDispatchPermission(name, permissions, "workspace-write")).toBe(true);
      expect(supportsDispatchPermission(name, [], "workspace-write")).toBe(false);
      expect(supportsDispatchPermission(name, permissions.map(p => ({ ...p, unavailable: "不可用" })), "workspace-write")).toBe(false);
      const caller = { runtime: "codex" as const, permission: "full-auto" };
      const writable = () => peerPermission(caller, name, "write", choices);
      if (peerWrite) expect(writable()).toBe(peerWrite);
      else expect(writable).toThrow(/不支持/);
      const helper = () => peerPermission(caller, name, "read-only", choices);
      if (read) expect(helper()).toBe(lead);
      else {
        expect(helper).toThrow(/不支持/);
        expect(supportsDispatchPermission(name, [...permissions, { id: lead, label: "只读", description: "" }], "read-only")).toBe(false);
      }
    });
  }

  it.each(["remote", "unknown", "constructor", "__proto__"])("does not dispatch %s as a local runtime", name => {
    expect(isLocalRuntime(name)).toBe(false);
    expect(supportsBotRuntime(name) || supportsLeadRuntime(name) || supportsReadOnlyBotRuntime(name)).toBe(false);
    expect(supportsFast(name) || supportsIsolatedReply(name) || supportsGoal(name)).toBe(false);
    expect(botPermissionOptions(name)).toEqual([]);
    expect(supportsDispatchPermission(name, DEEPSEEK_PERMISSIONS, "read-only")).toBe(false);
    expect(() => dispatchPermissionId(name, "workspace-write")).toThrow(/本机/);
  });

  it("respects unavailable permission options without promoting a write request to full", () => {
    const compatible = { permissions: claudePermissions("https://fixture.invalid"), defaultPermission: "default" };
    expect(peerPermission(null, "claude", "write", compatible)).toBe("acceptEdits");
    expect(peerPermission({ runtime: "claude", permission: "auto" }, "claude", null, compatible)).toBe("acceptEdits");
    expect(peerPermission({ runtime: "claude", permission: "plan" }, "codex", null, null)).toBe("read-only");
    expect(peerPermission({ runtime: "dsh", permission: "read-only" }, "claude", null, null)).toBe("plan");
    const blocked = { ...compatible, permissions: compatible.permissions.map(p => p.id === "acceptEdits" ? { ...p, unavailable: "不可用" } : p) };
    expect(() => peerPermission({ runtime: "claude", permission: "auto" }, "claude", null, blocked)).toThrow(/不支持权限/);
    expect(() => peerPermission(null, "claude", "write", blocked)).toThrow(/不支持权限/);
    expect(() => peerPermission({ runtime: "codex", permission: "workspace-write" }, "deepseek", "full", null)).toThrow(/不能比你宽/);
    expect(peerPermissionLevel("")).toBeNull();
    expect(() => peerPermissionLevel("workspace-write")).toThrow(/permission must/);
  });
});
