import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ExternalChange, ExternalPackage, ExternalPermission, ExternalPreview, ExternalResponse, ExternalStatus, HostEvent, ModelProfile, StudioSettings, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostPaths, startHost, type RunningHost } from "./host-process.js";
import { McpIdentities, MCP_SESSION_HEADER } from "./mcp/identity.js";
import { amoToolsFor } from "./mcp/tools.js";
import { FakeServers } from "./runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "./runtime/credentials.js";
import { RecordingTerminalLauncher } from "./terminal/launcher.js";

const profiles: ModelProfile[] = [{ id: "fake", label: "Fake", runtime: "codex", provider: "amo-ds", model: "ds-model" }];
const base = "/api/external-plugins";
const id = "test.alpha";
const name = "ext_test_alpha_echo";
const action = (id: string) => ({ id, label: id, description: id });

function source(pluginId = id, version = "1.0.0", script?: string) {
  const pkg: ExternalPackage = {
    manifest: {
      id: pluginId, name: pluginId, description: "Host integration fixture", version, apiVersion: 1, entry: "main.js",
      permissions: ["tools", "storage", "tasks.read", "tasks.create", "events", "notifications.send"],
      contributes: {
        tools: [action("echo")], commands: [action("save"), action("propose")], events: ["tasks.changed"],
        sidebar: { label: "Panel" }, settings: [{ id: "prefix", label: "Prefix", default: "initial" }],
      },
    },
    files: { "main.js": script ?? `function activate(r) {
      if (r.kind === "event") return { data: { value: r.id }, notification: r.id };
      if (r.kind === "tool") return { text: r.id + "/" + r.input + "/" + JSON.stringify(r.tasks || []) };
      if (r.kind === "panel") return { view: { title: r.settings.prefix, rows: [{ label: r.id, value: r.data ? r.data.value : "empty" }] } };
      if (r.id === "save") return { data: { value: r.input }, text: "saved" };
      return { task: { title: r.input } };
    }` },
  };
  return JSON.stringify(pkg);
}

let root: string;
let host: RunningHost;
let workspaceId: string;
const clients: Client[] = [];

async function boot() {
  const servers = new FakeServers(profiles);
  host = await startHost({
    dataDir: join(root, "data"), port: 0, profiles, credentials: new StaticCredentialReader({}), launcher: new RecordingTerminalLauncher(),
    servers: Object.assign(servers, { stopAll: () => servers.close() }),
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-external-"));
  await boot();
  workspaceId = await workspace("one");
});

afterEach(async () => {
  try {
    await Promise.all(clients.splice(0).map(client => client.close()));
  } finally {
    try { await host?.shutdown(); } finally { removeTempDir(root); }
  }
});

async function request<T>(method: string, path: string, body?: unknown, token = host.token): Promise<T> {
  const res = await fetch(host.info.url + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json", connection: "close" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await res.json();
  if (res.status !== 200) throw new Error(method + " " + path + " -> " + res.status + " " + JSON.stringify(result));
  return result as T;
}

async function workspace(folder: string) {
  const path = join(root, folder);
  mkdirSync(path);
  return (await request<Workspace>("POST", "/api/workspaces", { path })).id;
}

const preview = (source: string) => request<ExternalPreview>("POST", base + "/preview", { source });
const settings = () => request<StudioSettings>("GET", "/api/settings");
function status(settings: StudioSettings, pluginId = id) {
  const plugin = settings.externalPlugins?.find(p => p.manifest.id === pluginId);
  expect(plugin).toBeDefined();
  return plugin!;
}
async function change(body: ExternalChange, pluginId = id) {
  return status(await request<StudioSettings>("PUT", base + "/" + pluginId, body), pluginId);
}
async function install(body = source(), revision?: string) {
  const { manifest, digest } = await preview(body);
  return change({ action: "install", source: body, digest, revision }, manifest.id);
}
const enable = (p: ExternalStatus, grants: ExternalPermission[], workspaceId?: string) =>
  change({ action: "enable", revision: p.revision, grants, workspaceId }, p.manifest.id);
const invoke = (p: ExternalStatus, command?: string, input?: string) =>
  request<ExternalResponse>("POST", base + "/" + p.manifest.id + "/invoke", { revision: p.revision, kind: command ? "command" : "panel", id: command, input });
const panel = (value: string, title = "initial") => ({ view: { title, rows: [{ label: "sidebar", value }] } });
const refused = / -> 4\d\d /;

it("previews inert source, binds installation to the reviewed bytes and rejects stale changes", async () => {
  const inert = source(id, "1.0.0", 'throw new Error("executed"); function activate() { return {}; }');
  expect((await preview(inert)).manifest.id).toBe(id);
  expect((await settings()).externalPlugins ?? []).toHaveLength(0);
  await expect(preview(source().replace('"apiVersion":1', '"apiVersion":2'))).rejects.toThrow(refused);
  await expect(preview(source(id, "1.0"))).rejects.toThrow(refused);
  const { digest } = await preview(inert);
  await expect(change({ action: "install", source: source(), digest })).rejects.toThrow(refused);
  const installed = await install();
  expect(installed).toMatchObject({ state: "disabled", enabled: false, grants: [] });
  await expect(install(source(id, "0.9.9"), installed.revision)).rejects.toThrow(refused);
  await expect(invoke(installed)).rejects.toThrow(refused);
  await expect(enable(installed, ["tasks.create"])).rejects.toThrow(refused);
  await expect(enable(installed, ["tasks.read"], "missing")).rejects.toThrow(refused);
  const active = await enable(installed, []);
  expect(active).toMatchObject({ enabled: true, grants: [] });
  await expect(enable(active, ["storage"])).rejects.toThrow(refused);
  await expect(invoke(installed)).rejects.toThrow(refused);
  await expect(change({ action: "disable", revision: installed.revision })).rejects.toThrow(refused);
  await expect(install(source(id, "2.0.0"), installed.revision)).rejects.toThrow(refused);
  await expect(invoke(active)).resolves.toMatchObject(panel("empty"));
  await expect(invoke(active, "propose", "Denied")).rejects.toThrow(refused);
  expect(host.service.store.listTasks()).toHaveLength(0);
});

it("confirms a local todo once even with concurrent clicks and invalidates outstanding proposals on disable", async () => {
  const active = await enable(await install(), ["tasks.create"], workspaceId);
  const { revision } = active;
  const confirm = (proposalId?: string) => request<{ taskId: string }>("POST", base + "/" + id + "/confirm", { revision, proposalId });
  const { proposalId } = await invoke(active, "propose", "Local todo");
  expect(proposalId).toBeTruthy();
  const { store } = host.service;
  await expect(request("POST", base + "/" + id + "/confirm", { revision, proposalId }, mcpToken())).rejects.toThrow(/ -> 401 /);
  expect(store.listTasks()).toHaveLength(0);
  const results = await Promise.allSettled([confirm(proposalId), confirm(proposalId)]);
  const tasks = store.listTasks();
  expect(tasks).toMatchObject([{ workspaceId, title: "Local todo", column: "todo" }]);
  expect(store.listSessions({ taskId: tasks[0]!.id })).toHaveLength(0);
  expect(results.filter(r => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { taskId: tasks[0]!.id } }]);
  await expect(confirm(proposalId)).rejects.toThrow(refused);
  const pending = await invoke(active, "propose", "Cancelled");
  expect(pending.proposalId).toBeTruthy();
  await change({ action: "disable", revision });
  await expect(confirm(pending.proposalId)).rejects.toThrow(refused);
  expect(store.listTasks()).toHaveLength(1);
});

it("runs a task change event in the background and refreshes the panel from stored data", async () => {
  const active = await enable(await install(), ["storage", "events", "tasks.read", "notifications.send"], workspaceId);
  const notifications: string[] = [];
  host.service.on("event", (event: HostEvent) => {
    if (event.type === "external-plugin.updated" && event.pluginId === id && event.notification) notifications.push(event.notification);
  });
  await request("POST", "/api/tasks", { workspaceId, title: "Trigger" });
  await vi.waitFor(() => expect(notifications).toContain("tasks.changed"), { timeout: 5000 });
  await expect(invoke(active)).resolves.toMatchObject(panel("tasks.changed"));
}, 15000);

it("keeps data per plugin across shutdown and restores only the upgraded plugin's snapshot", async () => {
  const other = "test.beta";
  const configured = await change({ action: "configure", revision: (await install()).revision, settings: { prefix: "alpha" } });
  const a = await enable(configured, ["storage"]);
  const b = await enable(await install(source(other)), ["storage"]);
  await expect(invoke(a, "save", "one")).resolves.toEqual({ text: "saved" });
  await expect(invoke(b)).resolves.toMatchObject(panel("empty"));
  await expect(invoke(b, "save", "two")).resolves.toEqual({ text: "saved" });
  await host.shutdown();
  await boot();
  const reopened = await settings();
  const first = status(reopened);
  await expect(invoke(first)).resolves.toMatchObject(panel("one", "alpha"));
  await expect(invoke(status(reopened, other))).resolves.toMatchObject(panel("two"));
  const disabled = await change({ action: "disable", revision: first.revision });
  const upgraded = await install(source(id, "2.0.0"), disabled.revision);
  expect(upgraded).toMatchObject({ enabled: false, grants: [], previous: { digest: a.digest } });
  const v2 = await change({ action: "configure", revision: upgraded.revision, settings: { prefix: "new" } });
  const current = await enable(v2, ["storage"]);
  await invoke(current, "save", "three");
  await expect(invoke(current)).resolves.toMatchObject(panel("three", "new"));
  const stopped = await change({ action: "disable", revision: current.revision });
  const restored = await change({ action: "rollback", revision: stopped.revision });
  expect(restored).toMatchObject({ enabled: false, grants: [], digest: a.digest });
  await expect(invoke(await enable(restored, ["storage"]))).resolves.toMatchObject(panel("one", "alpha"));
  await expect(invoke(status(await settings(), other))).resolves.toMatchObject(panel("two"));
}, 20000);

const mcpToken = () => readFileSync(hostPaths(join(root, "data")).mcpToken, "utf8").trim();
async function connect(sessionToken?: string) {
  const client = new Client({ name: "external-test", version: "1" });
  clients.push(client);
  const headers = { authorization: "Bearer " + mcpToken(), ...(sessionToken ? { [MCP_SESSION_HEADER]: sessionToken } : {}) };
  await client.connect(new StreamableHTTPClientTransport(new URL(host.info.url + "/mcp"), { requestInit: { headers } }));
  return client;
}
const toolNames = async (client: Client) => (await client.listTools()).tools.map(t => t.name);
function sessionFor(task: Task) {
  return host.service.store.createSession({
    taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "fake",
    workspaceId: task.workspaceId, title: "Test", status: "idle", writer: "workbench", runtimeRef: null,
  });
}

it("serves the tool only to a local user in scope and checks the identity again on cached calls", async () => {
  const { service } = host;
  const { store } = service;
  const identities = new McpIdentities(store);
  const session = sessionFor(store.createTask({ workspaceId, title: "Visible" }));
  const outside = sessionFor(store.createTask({ workspaceId: await workspace("two"), title: "Private" }));
  const bot = service.bots.save({ name: "Fixture", purpose: "Test", profileId: "fake", memory: "", enabled: true, workspaceId });
  const home = await service.bots.home(bot.id);
  const active = await enable(await install(), ["tools", "tasks.read"], workspaceId);
  const local = await connect(identities.tokenFor(session.id));
  expect((await local.listTools()).tools.find(t => t.name === name)).toMatchObject({ annotations: { readOnlyHint: true } });
  const result = await local.callTool({ name, arguments: { input: "hello" } });
  expect(result.isError).not.toBe(true);
  expect(JSON.stringify(result.content)).toContain("echo/hello/");
  expect(JSON.stringify(result.content)).toContain("Visible");
  expect(JSON.stringify(result.content)).not.toContain("Private");
  const cached = amoToolsFor(service, { sessionId: session.id }).find(t => t.name === name)!;
  expect((await cached.run({ input: "live" })).content[0]?.text).toContain("echo/live/");
  const botToken = identities.issue(true);
  identities.bind(botToken, sessionFor(store.createTask({ workspaceId, title: "Bot token" })).id);
  for (const token of [undefined, identities.issue(), identities.tokenFor(home.id, true), botToken]) {
    expect(await toolNames(await connect(token))).not.toContain(name);
  }
  expect(amoToolsFor(service, { sessionId: home.id }).map(t => t.name)).not.toContain(name);
  expect(amoToolsFor(service, { sessionId: outside.id }).map(t => t.name)).not.toContain(name);
  expect(amoToolsFor(service, { sessionId: session.id }, true).map(t => t.name)).not.toContain(name);
  store.updateSession(session.id, { runtime: "remote" });
  expect(await toolNames(local)).not.toContain(name);
  expect((await cached.run({ input: "remote" })).isError).toBe(true);
  expect(status(await settings()).revision).toBe(active.revision);
}, 15000);

it("rejects MCP management and never revives a cached tool after revocation and regrant", async () => {
  const { service } = host;
  const session = sessionFor(service.store.createTask({ workspaceId, title: "User task" }));
  const active = await enable(await install(), ["tools"]);
  const client = await connect(new McpIdentities(service.store).tokenFor(session.id));
  const path = base + "/" + id;
  const stop = { action: "disable", revision: active.revision } as const;
  await expect(request("POST", base + "/preview", { source: source() }, mcpToken())).rejects.toThrow(/ -> 401 /);
  await expect(request("PUT", path, stop, mcpToken())).rejects.toThrow(/ -> 401 /);
  await expect(request("POST", path + "/invoke", { kind: "panel", revision: active.revision }, mcpToken())).rejects.toThrow(/ -> 401 /);
  const cached = amoToolsFor(service, { sessionId: session.id }).find(t => t.name === name)!;
  expect((await cached.run({ input: "before" })).content[0]?.text).toContain("echo/before/[]");
  const disabled = await change(stop);
  expect(await toolNames(client)).not.toContain(name);
  expect((await cached.run({ input: "disabled" })).isError).toBe(true);
  const denied = await enable(disabled, []);
  expect(await toolNames(client)).not.toContain(name);
  await enable(await change({ action: "disable", revision: denied.revision }), ["tools"]);
  expect(await toolNames(client)).toContain(name);
  expect((await cached.run({ input: "stale" })).isError).toBe(true);
  expect(JSON.stringify((await client.callTool({ name, arguments: { input: "fresh" } })).content)).toContain("echo/fresh/[]");
}, 15000);
