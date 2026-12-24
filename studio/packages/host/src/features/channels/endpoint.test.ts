import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime, RuntimeRouter } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { ChannelRegistry } from "../../runtime/channels.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

// 问题 #14 (2026-11-03): 设置 → 模型 asks the Host where Claude 订阅 and GPT send requests; the other profiles have none.

const PROFILES: ModelProfile[] = [
  { id: "codex-default", label: "GPT", runtime: "codex", provider: null, model: null },
  { id: "claude-subscription", label: "Claude", runtime: "claude", provider: "anthropic", model: null },
  { id: "claude-glm", label: "GLM", runtime: "claude", provider: "glm", model: "glm-5.3[1m]", credentialId: "glm-5.2" },
  { id: "relay", label: "中转", runtime: "codex", provider: "relay", model: null, custom: true },
];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-endpoint-"));
  mkdirSync(join(root, "claude"));
  mkdirSync(join(root, "codex"));
  writeFileSync(join(root, "claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://cc.example.com" } }));
  writeFileSync(join(root, "codex", "config.toml"), 'model_provider = "x"\n[model_providers.x]\nbase_url = "https://cx.example.com/v1"\n');
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  const runtime = new RuntimeRouter(store, PROFILES, { codex: new CodexRuntime({ store, servers, profiles: PROFILES }) });
  service = new HostService(store, runtime, PROFILES, { localClaudeHome: join(root, "claude"), codexHome: join(root, "codex") });
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

it("refreshes custom Codex choices from the upstream and retains them after a failed refresh", async () => {
  const channels = new ChannelRegistry({ kv: store, credentials: new StaticCredentialReader({}), builtins: PROFILES, codexProviders: {}, claudeProviders: {} });
  const profiles = channels.profiles;
  servers = new FakeServers(profiles);
  const runtime = new RuntimeRouter(store, profiles, { codex: new CodexRuntime({ store, servers, profiles }) });
  const host = new HostService(store, runtime, profiles, { channels });
  const channel = host.channels.create({ kind: "codex", label: "Relay", baseUrl: "https://relay.example/v1", key: "test" });
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-6.3-astra" }] })).mockResolvedValueOnce(new Response(null, { status: 503 }));
  try {
    expect((await host.config.choices(channel.id, true)).models.map(m => m.id)).toEqual(["gpt-6.3-astra"]);
    expect(fetch).toHaveBeenCalledWith("https://relay.example/v1/models", expect.anything());
    await expect(host.config.choices(channel.id, true)).rejects.toThrow("503");
    expect((await host.config.choices(channel.id)).models.map(m => m.id)).toEqual(["gpt-6.3-astra"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

it("changes a Codex catalog only while idle, refreshing the selected profile once", async () => {
  const channels = new ChannelRegistry({ kv: store, credentials: new StaticCredentialReader({}), builtins: PROFILES, codexProviders: {}, claudeProviders: {} });
  const restarts: string[] = [];
  const runtime = new RuntimeRouter(store, channels.profiles, {});
  const host = new HostService(store, runtime, channels.profiles, { channels, restartProfileServer: async id => { restarts.push(id); return true; } });
  const channel = host.channels.create({ kind: "codex", label: "自定义", baseUrl: "https://relay.example", key: "key" });
  const workspaceId = store.addWorkspace({ path: root, name: "test" }).id;
  const taskId = store.createTask({ workspaceId, title: "test", column: "doing" }).id;
  const session = store.createSession({ taskId, workspaceId, topicId: null, runtime: "codex", profileId: channel.id, title: "", status: "running", writer: "workbench", runtimeRef: null, parentId: null, kind: "main" });
  const codexOverrides = [{ model: "custom", efforts: ["high"], defaultEffort: "high", fast: true }];
  await expect(host.channels.update(channel.id, { codexOverrides })).rejects.toThrow(/空闲/);
  expect(channels.get(channel.id).codexOverrides).toBeUndefined();
  store.updateSession(session.id, { status: "idle" });
  await host.channels.update(channel.id, { codexOverrides });
  await host.channels.update(channel.id, { codexOverrides });
  expect(restarts).toEqual([channel.id]);
});

describe("ChannelsFeature.endpoint", () => {
  it("reads Claude 订阅's from the person's Claude Code dir and GPT's from their Codex home", () => {
    expect(service.channels.endpoint("claude-subscription")).toMatchObject({ url: "https://cc.example.com" });
    expect(service.channels.endpoint("codex-default")).toMatchObject({ url: "https://cx.example.com/v1" });
  });

  it("has nothing for profiles Studio routes itself", () => {
    expect(service.channels.endpoint("claude-glm")).toBeNull();
    expect(service.channels.endpoint("relay")).toBeNull();
    expect(() => service.channels.endpoint("nope")).toThrow();
  });
});
