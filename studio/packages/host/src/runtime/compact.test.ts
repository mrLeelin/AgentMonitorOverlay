import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_AUTO_COMPACT_TOKENS, type ModelProfile, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { ClaudeRuntime, CodexRuntime, RuntimeRouter } from "../host-runtimes.js";
import { StaticCredentialReader } from "./credentials.js";
import { FakeServers } from "./codex/fake-servers.test-support.js";
import { HostService } from "../service.js";
import { Store } from "../store/store.js";
import { readAutoCompact } from "./compact.js";

// 自动压缩点 (2026-10-17): one setting, given to Claude processes (CLAUDE_CODE_AUTO_COMPACT_WINDOW) and Codex threads
// (model_auto_compact_token_limit).

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-claude", label: "Claude", runtime: "claude", provider: "mock", model: "mock-claude", credentialId: "mock" },
];

let root: string;
let store: Store;
let servers: FakeServers;
let claude: ClaudeRuntime;
let service: HostService;
let alpha: Workspace;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-compact-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  const codex = new CodexRuntime({ store, servers, profiles: PROFILES });
  claude = new ClaudeRuntime({ store, profiles: PROFILES, providers: { mock: { baseUrl: "http://127.0.0.1:9" } }, credentials: new StaticCredentialReader({ mock: "k" }), claudeHome: join(root, "claude-home") });
  service = new HostService(store, new RuntimeRouter(store, PROFILES, { codex, claude }), PROFILES, { commonDir: join(root, "common") });
  mkdirSync(join(root, "alpha"));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

const threadConfig = (method: string) => (servers.fakes.get("p-ds")!.calls.filter((c) => c.method === method).at(-1)!.params as { config?: Record<string, unknown> }).config;

it("requires a matching live Claude turn and native acknowledgement for a holder switch", async () => {
  let checks = 0, stops = 0;
  const beforeHandoff = () => { checks++; };
  const options = { expectedTurnId: "original", beforeHandoff };
  await expect(claude.interrupt("fixture", options)).rejects.toThrow("无法确认");
  const local = claude as unknown as { live: Map<string, unknown> };
  const turn = { running: true, interrupted: false, turn: { id: "original" }, q: { interrupt: async () => { stops++; if (stops === 1) throw new Error("not acknowledged"); } } };
  local.live.set("fixture", turn);
  try {
    await expect(claude.interrupt("fixture", { ...options, expectedTurnId: "stale" })).rejects.toThrow("无法确认");
    expect(checks).toBe(0);
    await expect(claude.interrupt("fixture", options)).rejects.toThrow("not acknowledged");
    expect(turn.interrupted).toBe(false);
    await claude.interrupt("fixture", options);
    expect(turn.interrupted).toBe(true);
    expect([checks, stops]).toEqual([2, 2]);
  } finally { local.live.delete("fixture"); }
});

describe("自动压缩点", () => {
  it("is 272k until changed, takes null (the CLIs decide) and refuses what is out of range", () => {
    expect(service.config.settings().autoCompactTokens).toBe(DEFAULT_AUTO_COMPACT_TOKENS);
    expect(service.config.updateSettings({ autoCompactTokens: 200_000 }).autoCompactTokens).toBe(200_000);
    expect(() => service.config.updateSettings({ autoCompactTokens: 1000 })).toThrow(/autoCompactTokens/);
    expect(() => service.config.updateSettings({ autoCompactTokens: "272k" })).toThrow(/autoCompactTokens/);
    expect(service.config.updateSettings({ autoCompactTokens: null }).autoCompactTokens).toBeNull();
    expect(readAutoCompact(store)).toBeNull();
  });

  it("goes into a Codex thread's config when it starts", async () => {
    const task = store.createTask({ title: "t", workspaceId: alpha.id });
    await service.tasks.startSession({ taskId: task.id, topicId: null }, alpha, { profileId: "p-ds" });
    expect(threadConfig("thread/start")).toMatchObject({ model_auto_compact_token_limit: DEFAULT_AUTO_COMPACT_TOKENS });
    expect(threadConfig("thread/start")).not.toHaveProperty("model_context_window");
    service.config.updateSettings({ autoCompactTokens: null });
    await service.tasks.startSession({ taskId: task.id, topicId: null }, alpha, { profileId: "p-ds" });
    expect(threadConfig("thread/start")).not.toHaveProperty("model_auto_compact_token_limit");
    expect(threadConfig("thread/start")).not.toHaveProperty("model_context_window");
  });

  it("requests headroom for a large Codex compact point unless the channel delegates to the CLI", async () => {
    const task = store.createTask({ title: "t", workspaceId: alpha.id });
    const start = () => service.tasks.startSession({ taskId: task.id, topicId: null }, alpha, { profileId: "p-ds" });
    service.config.updateSettings({ autoCompactTokens: 450_000 });
    await start();
    expect(threadConfig("thread/start")).toMatchObject({ model_auto_compact_token_limit: 450_000, model_context_window: 500_000 });
    service.config.updateSettings({ autoCompactProfiles: { "p-ds": "cli" } });
    await start();
    expect(threadConfig("thread/start")).not.toHaveProperty("model_context_window");
    expect(threadConfig("thread/start")).not.toHaveProperty("model_auto_compact_token_limit");
  });

  it("goes into a Claude process's environment", async () => {
    const task = store.createTask({ title: "t", workspaceId: alpha.id });
    const s = await claude.startSession({ taskId: task.id, topicId: null, profileId: "p-claude", workspace: alpha });
    service.config.updateSettings({ autoCompactTokens: 300_000 });
    expect((await claude.handoff(s.id)).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("300000");
  });

  it("can be set per channel (S18): its own value, the CLI's, or back to the shared one", async () => {
    service.config.updateSettings({ autoCompactTokens: 300_000 });
    const s = service.config.updateSettings({ autoCompactProfiles: { "p-ds": 150_000, "p-claude": "cli" } });
    expect(s.autoCompactProfiles).toEqual({ "p-ds": 150_000, "p-claude": "cli" });
    expect(s.autoCompactTokens).toBe(300_000);
    expect(() => service.config.updateSettings({ autoCompactProfiles: { "p-ds": 10 } })).toThrow(/autoCompactProfiles/);
    expect(() => service.config.updateSettings({ autoCompactProfiles: { nope: 200_000 } })).toThrow(/unknown profile/);

    const task = store.createTask({ title: "t", workspaceId: alpha.id });
    await service.tasks.startSession({ taskId: task.id, topicId: null }, alpha, { profileId: "p-ds" });
    expect(threadConfig("thread/start")).toMatchObject({ model_auto_compact_token_limit: 150_000 });
    expect(threadConfig("thread/start")).not.toHaveProperty("model_context_window");
    const c = await claude.startSession({ taskId: task.id, topicId: null, profileId: "p-claude", workspace: alpha });
    expect((await claude.handoff(c.id)).env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");

    expect(service.config.updateSettings({ autoCompactProfiles: { "p-claude": null } }).autoCompactProfiles).toEqual({ "p-ds": 150_000 });
    expect(readAutoCompact(store, "p-claude")).toBe(300_000);
  });
});
