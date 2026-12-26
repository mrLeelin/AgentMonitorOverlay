import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { localDate } from "../../plugins/packages/usage.js";
import { startHostServer } from "../../http/server.js";
import { MCP_SESSION_HEADER, McpIdentities } from "../../mcp/identity.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// 设置 → 统计 (2026-10-27): tokens per day and model, from the turns.

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-claude", label: "Claude", runtime: "claude", provider: "anthropic", model: null },
];

let root: string;
let servers: FakeServers;
let store: Store;
let host: HostService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-stats-"));
  mkdirSync(join(root, "alpha"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
});

afterEach(async () => {
  await host?.stopWorkflows();
  store?.close();
  await servers?.close();
  removeTempDir(root);
});

let n = 0;
function session(taskId: string, workspaceId: string, profileId: string, kind: Session["kind"] = "main", parentId: string | null = null): Session {
  return store.createSession({ taskId, topicId: null, parentId, kind, runtime: profileId === "p-ds" ? "codex" : "claude", profileId, workspaceId, title: profileId, status: "idle", writer: "workbench", runtimeRef: null });
}
function turn(sessionId: string, startedAt: string, usage?: { input: number; cachedInput: number; output: number }): void {
  n += 1;
  store.appendItem({ id: `t${n}`, sessionId, type: "turn", turnId: `turn-${n}`, state: "completed", startedAt, createdAt: startedAt, ...(usage ? { usage: { ...usage, reasoning: 0 } } : {}) } as never);
}

describe("token stats", () => {
  it("groups cumulative reviews per participant, keeps historical models and only gates analysis", async () => {
    const project = host.projects.addWorkspace({ path: join(root, "alpha") });
    const first = host.bots.save({ name: "检查员", profileId: "p-ds", purpose: "检查", memory: "私人记忆", workspaceId: null, enabled: true });
    const second = host.bots.save({ name: "协作者", profileId: "p-claude", purpose: "协作", memory: "", workspaceId: null, enabled: true });
    const row = { workspaceId: project.id, profileId: "p-ds", model: "old-model", routeKey: "debug", accepted: 2, returned: 1, lastAt: new Date().toISOString() };
    store.setKv("bots.stats:" + first.id, JSON.stringify([row, { ...row, model: null, lead: true, routeKey: "fallback", accepted: 3, returned: 0 }]));
    store.setKv("bots.stats:" + second.id, JSON.stringify([row, { ...row, workspaceId: "gone", profileId: "other", accepted: 0, returned: 1 }]));
    const original = host.bots.deliveryStats();
    const http = await startHostServer({ service: host, token: "desktop-fixture", port: 0 });
    try {
      const request = (query = "") => fetch(http.url + "/api/stats/deliveries" + query, { headers: { authorization: "Bearer desktop-fixture" } });
      const report = await (await request()).json();
      expect(report).toMatchObject({
        totals: { accepted: 7, returned: 3 },
        bots: [{ name: first.name, accepted: 5, returned: 1 }, { name: second.name, accepted: 2, returned: 2 }],
        projects: [{ name: project.name, accepted: 7, returned: 2 }, { name: "已移除的项目", returned: 1 }],
        models: [{ profileId: "p-ds", model: "old-model", accepted: 4, returned: 2 }, { model: null, accepted: 3 }, { profileId: "other", model: "old-model", returned: 1 }],
        routes: [{ routeKey: "debug", accepted: 4, returned: 3 }, { routeKey: "fallback", accepted: 3, returned: 0 }],
      });
      expect(JSON.stringify(report)).not.toContain("私人记忆");
      expect(await (await request("?role=lead")).json()).toMatchObject({ totals: { accepted: 3, returned: 0 } });
      expect(await (await request("?role=execution")).json()).toMatchObject({ totals: { accepted: 4, returned: 3 } });
      expect((await request("?role=unknown")).status).toBe(400);
      await host.internalPlugins.change("usage", { action: "disable" });
      await expect(host.stats.deliveries("all", () => { throw new Error("unexpected read"); })).rejects.toThrow(/停用/);
      expect(host.bots.deliveryStats()).toEqual(original);
      await host.internalPlugins.change("usage", { action: "enable" });
      expect(await (await request()).json()).toEqual(report);
    } finally { await http.close(); }
  });

  it("serves only the current session over MCP and revokes cached calls on disable", async () => {
    const ws = host.projects.addWorkspace({ path: join(root, "alpha") });
    const task = store.createTask({ title: "用量", workspaceId: ws.id });
    const one = session(task.id, ws.id, "p-ds"), two = session(task.id, ws.id, "p-claude");
    const at = new Date().toISOString();
    turn(one.id, at, { input: 38, cachedInput: 9, output: 3 });
    turn(two.id, at, { input: 120, cachedInput: 20, output: 30 });
    const name = "session_token_usage";
    const find = (id: string, bot = false) => amoToolsFor(host, { sessionId: id }, bot).find(t => t.name === name);
    const identities = new McpIdentities(store);
    const token = "usage-mcp-fixture";
    const http = await startHostServer({ service: host, token: "desktop-fixture", mcpToken: token, mcpIdentities: identities, port: 0 });
    const client = new Client({ name: "stats-test", version: "1" });
    try {
      const headers = { authorization: "Bearer " + token, [MCP_SESSION_HEADER]: identities.tokenFor(one.id) };
      await client.connect(new StreamableHTTPClientTransport(new URL(http.url + "/mcp"), { requestInit: { headers } }));
      const tools = async () => (await client.listTools()).tools.filter(t => t.name === name);
      expect(await tools()).toHaveLength(0);
      const allow = async (sessionTool: boolean) => host.internalPlugins.change("usage", {
        action: "configure", preferences: { sessionTool, autoRefresh: false },
      });
      await allow(true);
      expect(await tools()).toMatchObject([{ name, annotations: { readOnlyHint: true } }]);
      expect(amoToolsFor(host, null).some(t => t.name === name)).toBe(false);
      expect(find("missing")).toBeUndefined();
      expect(find(one.id, true)).toBeUndefined();
      const cached = find(one.id)!;
      const response = await client.callTool({ name, arguments: {} }) as { content: { text: string }[] };
      expect(JSON.parse(response.content[0]!.text)).toEqual({ turns: 1, input: 29, cached: 9, output: 3 });
      expect(JSON.parse((await find(two.id)!.run({})).content[0]!.text)).toEqual({ turns: 1, input: 100, cached: 20, output: 30 });
      expect((await cached.run({ sessionId: two.id })).isError).toBe(true);
      const change = await fetch(http.url + "/api/internal-plugins/usage", {
        method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ action: "disable" }),
      });
      expect(change.ok).toBe(false);
      expect(find(one.id)).toBeDefined();
      await allow(false);
      expect(await tools()).toHaveLength(0);
      expect((await cached.run({})).isError).toBe(true);
      await allow(true);
      expect((await cached.run({})).isError).toBe(true);
      expect((await find(one.id)!.run({})).isError).toBeFalsy();
      await host.internalPlugins.change("usage", { action: "disable" });
      expect((await cached.run({})).isError).toBe(true);
      expect(await tools()).toHaveLength(0);
      await expect(host.stats.tokens()).rejects.toThrow(/停用/);
    } finally { await client.close(); await http.close(); }
  }, 20000);

  it("counts each turn once, per local day and model; input leaves out what came from the cache; subagents count under their own model", async () => {
    const ws = host.projects.addWorkspace({ path: join(root, "alpha") });
    const task = (await host.tasks.createTask({ title: "统计", workspaceId: ws.id })).task;
    const ds = session(task.id, ws.id, "p-ds");
    const claude = session(task.id, ws.id, "p-claude");
    const sub = session(task.id, ws.id, "p-ds", "sub", claude.id);
    const gone = session(task.id, ws.id, "ch-deleted");
    const day1 = new Date(2026, 9, 26, 10).toISOString(), day1late = new Date(2026, 9, 26, 23, 50).toISOString(), day2 = new Date(2026, 9, 27, 0, 10).toISOString();
    turn(ds.id, day1, { input: 1000, cachedInput: 600, output: 50 });
    turn(ds.id, day1late, { input: 500, cachedInput: 0, output: 20 });
    turn(ds.id, day2, { input: 300, cachedInput: 300, output: 10 });
    turn(claude.id, day2, { input: 2000, cachedInput: 1500, output: 100 });
    turn(sub.id, day2, { input: 100, cachedInput: 0, output: 5 });
    turn(gone.id, day2, { input: 10, cachedInput: 0, output: 1 });
    turn(claude.id, day2); // no usage (interrupted before any call): not counted
    turn(claude.id, day2, { input: 0, cachedInput: 0, output: 0 });

    const stats = await host.stats.tokens();
    expect(stats.turns).toBe(6);
    expect(stats.days).toEqual([
      { date: "2026-10-26", profileId: "p-ds", input: 900, cached: 600, output: 70, turns: 2 },
      { date: "2026-10-27", profileId: "ch-deleted", input: 10, cached: 0, output: 1, turns: 1 },
      { date: "2026-10-27", profileId: "p-claude", input: 500, cached: 1500, output: 100, turns: 1 },
      { date: "2026-10-27", profileId: "p-ds", input: 100, cached: 300, output: 15, turns: 2 },
    ]);
    expect(stats.models.sort((a, b) => a.profileId.localeCompare(b.profileId))).toEqual([
      { profileId: "ch-deleted", label: "ch-deleted", runtime: null, model: null, removed: true },
      { profileId: "p-claude", label: "Claude", runtime: "claude", model: null, removed: false },
      { profileId: "p-ds", label: "DS", runtime: "codex", model: "ds-model", removed: false },
    ]);
    expect(Date.parse(stats.generatedAt)).not.toBeNaN();
    const range = { from: day1late, to: day2 };
    expect(await host.stats.tokens(range)).toMatchObject({
      range, turns: 1, days: [{ date: "2026-10-26", profileId: "p-ds", input: 500, cached: 0, output: 20, turns: 1 }],
    });
    const through = new Date(Date.parse(day2) + 60000).toISOString();
    const both = await host.stats.tokens({ from: day1late, to: through });
    expect(both.turns).toBe(5);
    expect(both.days.find(d => d.profileId === "p-claude")).toMatchObject({ input: 500, cached: 1500, output: 100 });
    expect(await host.stats.tokens({ from: through, to: new Date(Date.parse(through) + 60000).toISOString() })).toMatchObject({ turns: 0, days: [], models: [] });
    for (const from of ["", "invalid", day2, through, new Date(Date.parse(day1late) + 1000).toISOString()]) {
      await expect(host.stats.tokens({ from, to: day2 })).rejects.toThrow("起止时间");
    }
  });

  it("dates by the local day", () => {
    expect(localDate(new Date(2026, 0, 5, 0, 30).toISOString())).toBe("2026-01-05");
    expect(localDate("not a time")).toBeNull();
  });
});
