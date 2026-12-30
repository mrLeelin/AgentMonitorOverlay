import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { shellHelpEnv } from "../../runtime/agent-env.js";
import { AMO_MCP_INSTRUCTIONS, amoInstructions, SHELL_HELP_INSTRUCTIONS } from "../../mcp/tools.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

// 设置 → 功能 → 命令行适配 (2026-11-06): Python's UTF-8 variables under every agent and the Windows command lines in the
// instructions, on by default, one switch for both.

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-shellhelp-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

it("persists the global assistant preference independently of checklists and rejects invalid modes", () => {
  expect(service.config.settings().subagentMode).toBe("proactive");
  expect(service.config.updateSettings({ subagentMode: "manual" }).subagentMode).toBe("manual");
  expect(service.config.updateSettings({ executionPlanMode: "off" }).subagentMode).toBe("manual");
  for (const subagentMode of ["forced", null, false, {}]) {
    expect(() => service.config.updateSettings({ subagentMode, executionPlanMode: "smart" })).toThrow("子代理协作");
    expect(service.config.settings()).toMatchObject({ subagentMode: "manual", executionPlanMode: "off" });
  }
  expect(service.config.updateSettings({ subagentMode: "proactive" })).toMatchObject({ subagentMode: "proactive", executionPlanMode: "off" });
});

it("validates the assistant limit before changing other preferences and keeps it across mode changes", () => {
  expect(service.config.settings().subagentLimit).toBe(4);
  expect(service.config.updateSettings({ subagentLimit: 1 }).subagentLimit).toBe(1);
  expect(service.config.updateSettings({ subagentMode: "manual" }).subagentLimit).toBe(1);
  for (const subagentLimit of [0, -1, 11, 1.5, "5", null, true, NaN, Infinity]) {
    expect(() => service.config.updateSettings({ subagentLimit, subagentMode: "proactive" })).toThrow("只读助手上限");
    expect(service.config.settings()).toMatchObject({ subagentMode: "manual", subagentLimit: 1 });
  }
  service.config.updateSettings({ subagentLimit: 10, subagentMode: "proactive" });
  expect(service.config.settings()).toMatchObject({ subagentLimit: 10, subagentMode: "proactive" });
});

describe("命令行适配", () => {
  it("persists network settings and refuses an invalid replacement", async () => {
    expect(service.config.settings().network?.mode).toBe("inherit");
    service.config.updateSettings({ network: { mode: "manual", proxyUrl: "http://127.0.0.1:7890" } });
    expect(service.config.settings().network).toEqual({ mode: "manual", proxyUrl: "http://127.0.0.1:7890" });
    expect(() => service.config.updateSettings({ network: { mode: "manual", proxyUrl: "oops" } })).toThrow();
    expect(service.config.settings().network?.mode).toBe("manual");
    await expect(service.config.applyNetwork()).resolves.toEqual({ ok: true });
  });
  it("does not release Codex servers while a turn or terminal handoff is active", async () => {
    const list = vi.spyOn(store, "listSessions");
    try {
      for (const state of [{ status: "running", writer: "workbench" }, { status: "idle", writer: "terminal-handoff" }, { status: "idle", writer: "terminal-shared" }]) {
        list.mockReturnValue([{ profileId: "p-ds", ...state } as Session]);
        await expect(service.config.applyNetwork()).rejects.toThrow("请结束后再应用");
      }
    } finally { list.mockRestore(); }
  });
  it("is on by default: the variables go under the agents and the instructions carry the Windows lines", () => {
    expect(service.config.settings().shellHelp).toBe(true);
    expect(shellHelpEnv(store)).toEqual({ PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
    expect(amoInstructions(service)).toBe(`${AMO_MCP_INSTRUCTIONS}\n\n${SHELL_HELP_INSTRUCTIONS}`);
    // The text shows the doubled backslash an agent may lose, not an escaped one.
    expect(SHELL_HELP_INSTRUCTIONS).toContain("`\\\\` in a path");
  });

  it("turned off, neither: no variables and the shared instructions only; on again brings both back", () => {
    service.config.updateSettings({ shellHelp: false });
    expect(service.config.settings().shellHelp).toBe(false);
    expect(shellHelpEnv(store)).toEqual({});
    expect(amoInstructions(service)).toBe(AMO_MCP_INSTRUCTIONS);
    service.config.updateSettings({ shellHelp: true });
    expect(shellHelpEnv(store)).toEqual({ PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
  });

  it("refuses anything but true or false", () => {
    expect(() => service.config.updateSettings({ shellHelp: "no" as never })).toThrow(/shellHelp/);
  });
});
