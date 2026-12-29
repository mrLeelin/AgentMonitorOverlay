import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Session, StudioSettings, Task, TerminalAttach, Workspace } from "@amo-studio/protocol";
import { listenInStudioRange, removeTempDir } from "@amo-studio/testkit";
import { HostAlreadyRunningError, hostPaths, readHostInfo, startHost, type RunningHost, type StartHostOptions } from "./host-process.js";
import { EventEmitter } from "node:events";
import * as resident from "./http/resident.js";
import { SessionRelay } from "./relay/client.js";
import { decode, encode, type ToDaemon } from "./relay/wire.js";
import { HostPortInUseError } from "./http/server.js";
import { FakeServers } from "./runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "./runtime/credentials.js";
import { HostService, TERMINAL_TOKEN_ENV } from "./service.js";
import { MIGRATIONS } from "./store/migrations.js";
import { BotLeadStore } from "./store/bot-leads.js";
import { Store, StoreTooNewError } from "./store/store.js";
import { RecordingTerminalLauncher } from "./terminal/launcher.js";
import * as signatures from "./restart-signature.js";
import { Feature, WorkspaceFeature } from "./core/feature.js";
import { initialBusiness, prepareBusiness, replacementService } from "./http/business.js";
import { ClaudeRuntime, CodexRuntime, DshRuntime, RuntimeBase } from "./host-runtimes.js";
import { attachModuleTools, hostModules } from "./host-modules.js";
import { factoryGrants, moduleLifecycle } from "./module-ports.js";
import { checkedRoutes, checkedTools } from "./feature-registration.js";
import { untypedRoute } from "./http/route.js";
import { HostLifecycle } from "./core/lifecycle.js";
import { features as platformFeatures, extraTools } from "./modules/teamPlatform.js";
import { features as engineFeatures } from "./modules/unity.js";
import { reviewCheckouts, REVIEW_RUNS_KEY } from "./store/review-checkouts.js";
import { businessServices } from "./restart-signature.js";
import { amoToolsFor } from "./mcp/tools.js";
import { GorillaFeature } from "./features/gorilla/service.js";
import { verificationGuides } from "./core/verification-guides.js";
import { sessionWorktreeInstructions } from "./features/checkout/registry.js";
import { FEATURES, installedFeatures } from "./features/index.js";
import { PLANE_BOT_FEEDBACK_TOOL, PLANE_BOT_ORDERS_TOOL } from "./mcp/names.js";
import { TeamBoardPoller } from "./features/teamtasks/team-board-poller.js";
import * as git from "./features/repository/git.js";
import { readSessionGitBase } from "./features/repository/session-changes.js";

// Each test boots a fresh server, and the OS may hand out a port that a closed server just used. A pooled keep-alive
// socket to that old server would then fail ("fetch failed"), so test requests never reuse connections.
const fetch = (url: string, init: RequestInit = {}) => globalThis.fetch(url, { ...init, headers: { connection: "close", ...(init.headers as Record<string, string> | undefined) } });

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let dataDir: string;
let servers: FakeServers;
let launcher: RecordingTerminalLauncher;
const running: RunningHost[] = [];

async function boot(extra: Partial<StartHostOptions> = {}) {
  servers = new FakeServers(PROFILES);
  const host = await startHost({ dataDir, port: 0, profiles: PROFILES, credentials: new StaticCredentialReader({}), servers: Object.assign(servers, { stopAll: () => servers.close() }), launcher, ...extra });
  running.push(host);
  return host;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-host-"));
  dataDir = join(root, "data");
  mkdirSync(join(root, "ws"));
  launcher = new RecordingTerminalLauncher();
});

afterEach(async () => {
  for (const h of running.splice(0)) await h.shutdown();
  removeTempDir(root);
});

async function call<T>(host: RunningHost, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${host.info.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json()) as T;
  if (res.status !== 200) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

it("starts the workbench with unreadable Unity records, protects the queue and resumes after the records are restored", async () => {
  mkdirSync(dataDir);
  const db = new Store(join(dataDir, "studio.db"));
  const broken = '[{"id":"incomplete"';
  db.setKv(REVIEW_RUNS_KEY, broken);
  db.close();
  const host = await boot({ unity: true, teamPlatform: false });
  const { service } = host;
  expect(await call(host, "GET", "/api/health")).toMatchObject({ ok: true });
  expect(await call(host, "GET", "/api/state")).toHaveProperty("tasks");
  expect(await call(host, "GET", "/api/unity/summary")).toMatchObject({ state: "error", paused: true });
  for (const path of ["console", "storage", "control"]) {
    const request = path === "control" ? call(host, "POST", "/api/unity/control", { action: "resume" }) : call(host, "GET", "/api/unity/" + path);
    await expect(request).rejects.toThrow(/409.*验收记录/);
  }
  expect(service.store.getKv(REVIEW_RUNS_KEY)?.value).toBe(broken);
  expect(service.store.getKv("unity.acceptance.paused")).toBeUndefined();
  expect(service.unity!.reviews.hasActiveWork()).toBe(false);
  expect(service.unity!.reviews.fenceRestart(true)).toBe(true);
  service.unity!.reviews.fenceRestart(false);
  service.store.setKv(REVIEW_RUNS_KEY, "[]");
  expect(await call(host, "POST", "/api/unity/control", { action: "resume" })).toMatchObject({ paused: false, state: "off" });
});

it("combines startup preferences with immutable shipped modules", () => {
  expect(hostModules({})).toEqual({ unity: true, teamPlatform: true });
  for (const unity of [true, false]) for (const teamPlatform of [true, false]) {
    const available = Object.freeze({ unity, teamPlatform });
    expect(hostModules({}, available)).toEqual(available);
    expect(Object.isFrozen(hostModules({}, available))).toBe(true);
    expect(hostModules({ unity: false }, available)).toEqual({ unity: false, teamPlatform });
    expect(hostModules({ teamPlatform: false }, available)).toEqual({ unity, teamPlatform: false });
    for (const key of ["unity", "teamPlatform"] as const) {
      if (!available[key]) expect(() => hostModules({ [key]: true }, available)).toThrow(key);
    }
  }
});

describe("Host process", () => {
  it("serves robot office layout only to the desktop while the opt-in plugin is enabled", async () => {
    const host = await boot({ unity: false, teamPlatform: false });
    const path = "/api/internal-plugins/robot-office/layout";
    const body = { members: [{ id: "0", groups: ["1", "2"], previous: "2" }, { id: "1", groups: [] }] };
    const layout = () => call(host, "POST", path, body);
    const change = (action: string) => call(host, "PUT", "/api/internal-plugins/robot-office", { action });
    await expect(layout()).rejects.toThrow(/409.*停用/);
    await expect(change("install")).rejects.toThrow(/400.*不支持安装或卸载/);
    await expect(layout()).rejects.toThrow(/409.*停用/);
    await change("enable");
    const unauthenticated = await fetch(host.info.url + path, { method: "POST", body: JSON.stringify(body) });
    expect(unauthenticated.status).toBe(401);
    await unauthenticated.text();
    await expect(layout()).resolves.toEqual({ seats: [{ id: "0", group: "2" }, { id: "1", group: "" }] });
    await change("disable");
    await expect(layout()).rejects.toThrow(/409.*停用/);
  });

  it("revokes tools, HTTP, verification guides and live queue registrations without changing the Host", async () => {
    const host = await boot();
    const { service } = host;
    const path = join(root, "ws");
    for (const dir of ["Assets", "ProjectSettings", "Packages"]) mkdirSync(join(path, dir));
    writeFileSync(join(path, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.0f1");
    writeFileSync(join(path, "Packages", "manifest.json"), "{}");
    const ws = service.projects.addWorkspace({ path });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", {
      workspaceId: ws.id, firstSession: { profileId: "p-ds", options: { permission: "workspace-write" } },
    });
    const change = (id: string, action: string) => call<StudioSettings>(host, "PUT", "/api/internal-plugins/" + id, { action });
    const status = async (path: string) => {
      const response = await fetch(host.info.url + path, { headers: { authorization: "Bearer " + host.token } });
      await response.text();
      return response.status;
    };
    const tools = () => amoToolsFor(service, { sessionId: session.id });
    const find = (name: string) => tools().find(t => t.name === name);
    const check = async (unity: boolean, orders: boolean, chat: boolean, connector: boolean) => {
      const settings = await call<StudioSettings>(host, "GET", "/api/settings");
      expect(settings.modules).toEqual({ teamPlatform: connector, unity });
      expect(settings.teamTasksEnabled).toBe(orders);
      expect(service.tasks.resourceQueues.map(q => q.provider)).toEqual(unity ? ["unity-editor"] : []);
      expect(verificationGuides(service.store, session.id).map(([id]) => id)).toEqual(unity ? ["unity-editor"] : []);
      expect(!!find("unity_editor_slot")).toBe(unity);
      expect(!!find("gorilla_people_find")).toBe(chat);
      expect(!!find("team_task_get")).toBe(orders);
      expect(amoToolsFor(service, null, true).some(t => t.name === PLANE_BOT_ORDERS_TOOL)).toBe(orders);
      expect(await status("/api/team-board/reply-settings")).toBe(orders ? 200 : 404);
      expect(await status("/api/gorilla/chat/attention")).toBe(chat ? 200 : 404);
      expect(await status("/api/team-board/gorilla/status")).toBe(connector ? 200 : 404);
      const evidence = await fetch(host.info.url + "/api/team-board/local/task/bot/unity-review/run/log", { headers: { authorization: "Bearer " + host.token } });
      expect(evidence.status).toBe(404);
      expect((await evidence.json() as { error: { message: string } }).error.message).toMatch(orders && unity ? /运行证据/ : /插件未启用/);
    };
    service.config.updateSettings({ teamTasksEnabled: true });
    await check(true, true, true, true);
    const cached = ["unity_editor_slot", "gorilla_people_find", "team_task_get"].map(name => find(name)!);
    await expect(change("gorilla", "disable")).rejects.toThrow(/先停用/);
    const chatAdapter = service.gorilla;
    await change("chat", "disable");
    expect(() => chatAdapter.status()).toThrow(/未启用/);
    expect(() => chatAdapter.attention()).toThrow(/未启用/);
    await check(true, true, false, true);
    await change("chat", "enable");
    await change("orders", "disable");
    await check(true, false, true, true);
    await change("chat", "disable");
    await check(true, false, false, true);
    await change("gorilla", "disable");
    await expect(change("orders", "enable")).rejects.toThrow(/先启用/);
    await expect(change("gorilla", "uninstall")).rejects.toThrow(/400.*不支持安装或卸载/);
    await change("unity", "disable");
    await check(false, false, false, false);
    expect(tools().some(t => t.name === "session_start")).toBe(true);
    for (const tool of cached) expect((await tool.run({})).isError).toBe(true);
    await expect(change("chat", "install")).rejects.toThrow(/400.*不支持安装或卸载/);
    for (const id of ["gorilla", "orders", "chat", "unity"]) {
      await change(id, "enable");
    }
    await check(true, true, true, true);
    for (const tool of cached) expect((await tool.run({})).content[0]!.text).toMatch(/重新装配/);
    const observers = service.listenerCount("event");
    for (const id of ["unity", "orders", "chat"]) {
      await change(id, "disable");
      await change(id, "enable");
    }
    await check(true, true, true, true);
    expect(service.listenerCount("event")).toBe(observers);
  }, 45000);

  it("drains admitted Unity operations independently and preserves disabled choices over a fresh Host", async () => {
    const host = await boot();
    const plugins = host.service.internalPlugins;
    const pause = (id: string) => plugins.change(id, { action: "disable" });
    let finish!: () => void;
    const pending = plugins.work(["orders", "unity"], () => new Promise<void>(resolve => { finish = resolve; }));
    try {
      await expect(pause("orders")).rejects.toThrow(/仍有任务/);
      await pause("unity");
      expect(plugins.accepting("unity")).toBe(false);
      expect(plugins.enabled("unity")).toBe(true);
      expect(plugins.list().find(p => p.id === "unity")?.stopping).toBe(true);
    } finally { finish(); await pending; }
    const poller = host.service.teamTasks.poller;
    await pause("orders");
    expect(poller.running).toBe(false);
    await pause("chat");
    await vi.waitFor(() => expect(plugins.list().find(p => p.id === "unity")?.enabled).toBe(false), { timeout: 3000 });
    await host.shutdown();
    const reopened = await boot();
    const { service } = reopened;
    for (const id of ["orders", "chat", "unity"]) expect(service.internalPlugins.enabled(id)).toBe(false);
    expect(service.internalPlugins.enabled("gorilla")).toBe(true);
    expect(service.tasks.resourceQueues).toHaveLength(0);
    expect(() => service.teamTasks).toThrow(/未启用团队工单/);
    expect(service.modulesBusy).toBe(false);
    expect(service.gorilla.keepsHostAlive).toBe(false);
    expect(service.unity).toBeUndefined();
    await service.internalPlugins.change("orders", { action: "enable" });
    await service.internalPlugins.change("unity", { action: "enable" });
    service.config.updateSettings({ teamTasksEnabled: true });
    expect(service.tasks.resourceQueues).toHaveLength(1);
    expect(service.teamTasks.poller.running).toBe(true);
    expect(await call(reopened, "GET", "/api/team-board/reply-settings")).toEqual(service.teamTasks.board.replySettings);
    expect((await call<StudioSettings>(reopened, "GET", "/api/settings")).modules?.unity).toBe(true);
  }, 20000);

  it("rejects duplicate tool names and HTTP patterns even with different parameter names", async () => {
    const { service } = await boot();
    const first = untypedRoute("GET", "/api/example/:id", () => null);
    const other = untypedRoute("POST", "/api/example/:name", () => null);
    expect(checkedRoutes([first, other])).toHaveLength(2);
    expect(() => checkedRoutes([first, { ...other, method: "GET" }])).toThrow(/路由重复/);
    const tool = amoToolsFor(service, null)[0]!;
    expect(() => checkedTools([tool, { ...tool }])).toThrow(/工具重复/);
  });

  it("isolates the platform credentials, runtime and live business getters from other module grants", async () => {
    const credentials = new StaticCredentialReader({});
    const { service } = await boot({ credentials });
    const engine = factoryGrants.unity(service);
    expect(Object.keys(engine).sort()).toEqual(["queue", "registerQueue", "setCheckouts"]);
    const platform = factoryGrants.teamPlatform(service);
    for (const port of [engine, engine.queue, platform, platform.orders, platform.chat, platform.chat.runtime, platform.chat.options]) {
      expect(Object.isFrozen(port)).toBe(true);
      for (const key of ["config", "channels", "stopWorkflows", "startWorkflows", "business", "devices", "detachObservers"]) expect(port).not.toHaveProperty(key);
    }
    expect(Object.keys(platform.chat.runtime)).toEqual(["replyOnly"]);
    expect(platform.orders.options).not.toHaveProperty("credentials");
    expect(platform.orders).not.toHaveProperty("data");
    expect(platform.chat).not.toHaveProperty("orchestration");
    const access = platform.chat.options.credentials!;
    if (!("write" in access)) throw new Error("缺少隔离凭据写入接口");
    for (const key of ["gorilla-chat", "gorilla-team-board"]) {
      access.write(key, "local");
      expect(access.read(key)).toBe("local");
      access.remove(key);
      expect(access.read(key)).toBeNull();
    }
    expect(() => access.read("other")).toThrow(/凭据/);
    expect(() => access.write("other", "ignored")).toThrow(/凭据/);
    expect(() => access.remove("other")).toThrow(/凭据/);
    expect(credentials.read("other")).toBeNull();
    const original = platform.orders.attachments;
    const replacement = replacementService(service, original, original.constructor);
    service.business = { ...service.business, attachments: replacement as typeof original };
    expect(platform.orders.attachments).toBe(replacement);
    expect(platform.orders.attachments).not.toBe(original);
    service.liveWindows++;
    expect(platform.orders.liveWindows).toBe(service.liveWindows);
    expect(platform.orders.transaction(() => 7)).toBe(7);
  });

  it("projects actual HTTP and MCP registrations, including tools contributed to another owner", async () => {
    const { service } = await boot();
    service.config.updateSettings({ teamTasksEnabled: true });
    const routes = vi.spyOn(platformFeatures.gorilla, "routes");
    const chat = vi.spyOn(platformFeatures.gorilla, "tools");
    const engine = vi.spyOn(engineFeatures.unity, "tools");
    const bot = vi.spyOn(extraTools, "bots");
    try {
      installedFeatures(service).flatMap(feature => feature.routes(service));
      amoToolsFor(service, null);
      amoToolsFor(service, null, true);
      expect(Object.keys(routes.mock.calls[0]![0])).toEqual(["gorilla"]);
      const views = [chat.mock.calls[0]![0], engine.mock.calls[0]![0], bot.mock.calls[0]![0]];
      for (const ctx of views) {
        expect(Object.keys(ctx).sort()).toEqual(["caller", "service"]);
        expect(Object.isFrozen(ctx.service)).toBe(true);
      }
      expect(views.map(view => Object.keys(view.service).sort())).toEqual([
        ["gorilla"], ["editorSlots", "store", "unity"], ["bots", "requireTeamTasks", "store", "teamTasks", "teamTasksEnabled"],
      ]);
    } finally { routes.mockRestore(); chat.mockRestore(); engine.mockRestore(); bot.mockRestore(); }
  });

  it("namespaces lifecycle starts and exposes no shutdown method to modules", async () => {
    const life = new HostLifecycle();
    const start = vi.fn(), stop = vi.fn();
    for (const id of ["one", "one", "two"]) {
      const port = moduleLifecycle(id, life);
      expect(Object.keys(port).sort()).toEqual(["onStop", "start"]);
      port.start("poll", start, stop);
    }
    expect(start).toHaveBeenCalledTimes(2);
    await life.stop();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("binds optional tools to registered owners in the original order and rejects ambiguous declarations", () => {
    const optional = FEATURES.filter(f => f.requires).map(f => [f.name, f.requires]);
    expect(optional).toEqual([["unity", "unity"], ["teamtasks", "teamPlatform"], ["gorilla", "teamPlatform"]]);
    expect(FEATURES.slice(-7).map(f => f.name)).toEqual(["stats", "unity", "teamtasks", "gorilla", "duty", "bots", "botleads"]);
    expect(FEATURES.flatMap(f => f.extraTools?.map(t => [f.name, t.requires]) ?? [])).toEqual([["bots", "teamPlatform"]]);
    const entry = { name: "bots", routes: () => [] };
    expect(() => attachModuleTools([entry, entry])).toThrow(/名称重复/);
    expect(() => attachModuleTools([{ ...entry, name: "unknown" }])).toThrow(/bots 未注册/);
  });

  it.each([
    { teamPlatform: true, unity: true },
    { teamPlatform: true, unity: false },
    { teamPlatform: false, unity: true },
    { teamPlatform: false, unity: false },
  ])("isolates platform and engine services (teamPlatform=$teamPlatform, unity=$unity)", async ({ teamPlatform, unity }) => {
    const host = await boot({ teamPlatform, unity });
    const { service } = host;
    const path = join(root, "ws");
    for (const dir of ["Assets", "ProjectSettings", "Packages"]) mkdirSync(join(path, dir));
    writeFileSync(join(path, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.0f1");
    writeFileSync(join(path, "Packages", "manifest.json"), "{}");
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path });
    const { task, session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", {
      workspaceId: ws.id, firstSession: { profileId: "p-ds", options: { permission: "workspace-write" } },
    });
    expect(service.hasTeamPlatform).toBe(teamPlatform);
    expect(Object.isFrozen(service.modules)).toBe(true);
    expect(service.modules).toEqual({ teamPlatform, unity });
    expect(installedFeatures(service).map(f => f.name)).toEqual(FEATURES.map(f => f.name).filter(name =>
      name === "unity" ? unity : name === "teamtasks" || name === "gorilla" ? teamPlatform : true));
    const botTools = () => amoToolsFor(service, null, true).map(t => t.name)
      .filter(name => name === PLANE_BOT_FEEDBACK_TOOL || name === PLANE_BOT_ORDERS_TOOL).sort();
    expect(botTools()).toEqual([]);
    if (teamPlatform) {
      expect(service.teamTasks.gorilla).toBe(service.gorilla.board);
      service.config.updateSettings({ teamTasksEnabled: true });
      expect(botTools()).toEqual([PLANE_BOT_FEEDBACK_TOOL, PLANE_BOT_ORDERS_TOOL].sort());
      service.config.updateSettings({ teamTasksEnabled: false });
      expect(botTools()).toEqual([]);
    }
    const settings = await call<StudioSettings>(host, "GET", "/api/settings");
    expect(settings.modules).toEqual({ teamPlatform, unity });
    expect("planeWorktreeRetentionDays" in settings).toBe(teamPlatform);
    expect("unityFrameRetentionDays" in settings).toBe(unity);
    const update = await call<StudioSettings>(host, "PUT", "/api/settings", { modules: { teamPlatform: !teamPlatform, unity: !unity }, shellHelp: false });
    expect(update.modules).toEqual(settings.modules);
    if (!teamPlatform) {
      expect(() => service.config.updateSettings({ teamTasksEnabled: false, shellHelp: true })).toThrow(/未装配/);
      expect(() => service.config.updateSettings({ planeWorktreeRetentionDays: 7 })).toThrow(/未装配/);
    }
    if (!unity) expect(() => service.config.updateSettings({ unityFrameRetentionDays: 14, shellHelp: true })).toThrow(/未装配/);
    expect(service.config.settings().shellHelp).toBe(false);
    expect(!!service.unity).toBe(unity);
    expect(!!service.unity?.orders).toBe(unity && teamPlatform);
    expect(!!service.orchestration.verifiedChecks).toBe(unity && teamPlatform);
    if (!teamPlatform) expect(service.modulesBusy).toBe(false);
    if (unity && teamPlatform) {
      const jobs = service.teamTasks.planeBots;
      const checks = vi.spyOn(jobs, "verifiedUnityChecks").mockResolvedValueOnce([]);
      try {
        await expect(service.orchestration.verifiedChecks!(task.id, "result", "doc")).resolves.toEqual([]);
        expect(checks).toHaveBeenCalledWith(task.id, "result", "doc");
      } finally { checks.mockRestore(); }
      const port = jobs.unityReviews;
      expect(Object.isFrozen(port)).toBe(true);
      expect(port).not.toBe(service.unity!.reviews);
      for (const operation of ["stop", "resume", "worktreeCheckouts", "reclaimStorage"]) expect(port).not.toHaveProperty(operation);
      expect(() => service.unity!.forOrders().connect(service.unity!.orders!)).toThrow(/已接入/);
    }
    expect(service.tasks.resourceQueues.map(q => q.provider)).toEqual(unity ? ["unity-editor"] : []);
    expect(verificationGuides(service.store, session.id).map(([id]) => id)).toEqual(unity ? ["unity-editor"] : []);
    expect(sessionWorktreeInstructions(service.store, task.id, path).includes("Unity")).toBe(unity);
    const tools = amoToolsFor(service, { sessionId: session.id }).map(tool => tool.name);
    expect(tools.filter(t => t === "unity_editor_slot")).toHaveLength(unity ? 1 : 0);
    expect(tools.filter(t => t === "team_unity_verification")).toHaveLength(unity && process.platform === "win32" ? 1 : 0);
    expect(tools).toContain("session_start");
    const routes = installedFeatures(service).flatMap(f => f.routes(service));
    expect(routes.some(r => r.path.includes("unity-review"))).toBe(unity && teamPlatform);
    if (!unity) {
      expect(() => service.editorSlots).toThrow(/未装配/);
      expect(() => service.sessions.inbox.validateProducerMessage({ id: "i-unity-editor-slot-previous", type: "user",
        sessionId: session.id, seq: 1, text: "旧唤醒", createdAt: new Date().toISOString() })).toThrow(/未装配/);
    }
    const peer = await service.sessions.startPeer(session.id, { text: "核对完成条件", permission: "read-only" });
    expect(peer.taskId).toBe(task.id);
    expect(peer.options.permission).toBe("read-only");
    expect(service.orchestration.workflow(task.id).results).toEqual([]);
  });

  it("keeps existing platform rows and optional settings across a local-only restart and reattachment", async () => {
    const full = await boot();
    const { store } = full.service;
    const workspace = store.addWorkspace({ name: "isolated", path: join(root, "ws") });
    const task = store.createTask({ title: "linked", workspaceId: workspace.id });
    store.db.prepare("INSERT INTO local_gorilla_board_links (task_id, project_id, item_id, project_name, item_key, title) VALUES (?, 'project', 'item', 'group', 'key', 'source')").run(task.id);
    store.db.prepare("INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, task_id) VALUES ('job', 'req', 'previous', 'viewer', 'item', 'bot', ?, '', '{}', ?)").run(workspace.id, task.id);
    full.service.config.updateSettings({ teamTasksEnabled: false, planeWorktreeRetentionDays: 14, unityFrameRetentionDays: 90 });
    const snapshot = (service: HostService) => ({
      migrations: service.store.db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
      links: service.store.db.prepare("SELECT * FROM local_gorilla_board_links").all(),
      orders: service.store.db.prepare("SELECT * FROM plane_bot_jobs").all(),
      settings: service.store.db.prepare("SELECT * FROM kv WHERE key IN ('settings:team-tasks-enabled', 'settings:plane-worktree-retention-days', 'settings:unity-frame-retention-days') ORDER BY key").all(),
    });
    const expected = snapshot(full.service);
    expect(expected.settings).toHaveLength(3);
    await full.shutdown();
    const local = await boot({ teamPlatform: false, unity: false });
    expect(local.service.config.settings()).not.toHaveProperty("planeWorktreeRetentionDays");
    expect(local.service.config.settings()).not.toHaveProperty("unityFrameRetentionDays");
    local.service.config.updateSettings({ shellHelp: false });
    await local.service.retention.run(Date.now() + 100 * 86_400_000);
    expect(snapshot(local.service)).toEqual(expected);
    await local.shutdown();
    const restored = await boot();
    expect(restored.service.config.settings()).toMatchObject({ teamTasksEnabled: false, planeWorktreeRetentionDays: 14, unityFrameRetentionDays: 90, shellHelp: false });
    expect(snapshot(restored.service)).toEqual(expected);
    expect(restored.service.store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("retains imported links without an order row until the platform is attached", async () => {
    const { service } = await boot({ teamPlatform: false });
    const { store, data } = service;
    const workspace = store.addWorkspace({ name: "isolated", path: join(root, "ws") });
    const makeTask = (title: string) => {
      const task = store.createTask({ workspaceId: workspace.id, title });
      return store.updateTask(task.id, { archivedAt: "2025-10-01T00:00:00.000Z" });
    };
    const a = makeTask("import"), b = makeTask("source"), c = makeTask("gorilla"), d = makeTask("pending"), plain = makeTask("local");
    store.db.prepare("INSERT INTO local_team_tickets (task_id, server, ticket_id) VALUES (?, 'legacy', 'old')").run(a.id);
    store.db.prepare("INSERT INTO local_team_board_links (task_id, server, account, ticket_id) VALUES (?, 'legacy', 'account', 'old')").run(b.id);
    store.db.prepare("INSERT INTO local_gorilla_board_links VALUES (?, 'project', 'item', 'group', 'key', 'source')").run(c.id);
    store.db.prepare("INSERT INTO gorilla_board_dispatches VALUES ('project', 'item', ?, 'robot', 'term', 1, 'group', 'key', 'source', 0)").run(d.id);
    for (const task of [a, b, c, d]) {
      expect(() => data.preview("task", task.id)).toThrow(/装配团队工单/);
      expect(() => data.purge("task", task.id)).toThrow(/装配团队工单/);
    }
    expect(() => data.batch([plain, d].map(t => ({ kind: "task", id: t.id })), true)).toThrow(/装配团队工单/);
    expect(store.getTask(plain.id)).toBeDefined();
    data.setRetention(1);
    expect(data.cleanupExpiredTasks()).toEqual([plain.id]);
    for (const task of [a, b, c, d]) expect(store.getTask(task.id)).toBeDefined();
  });

  it("holds shared deliveries and their archived topics when only the platform is installed", async () => {
    const { service } = await boot({ unity: false });
    const { store } = service;
    const ws = store.addWorkspace({ path: join(root, "ws"), name: "legacy" });
    const topic = store.createTopic({ title: "shared" });
    const lead = store.createTask({ title: "previous", workspaceId: ws.id, topicId: topic.id, lead: true });
    const at = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
      VALUES ('order', 'req', 'fixture', 'viewer', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 1)`).run(ws.id, lead.id, at);
    store.db.prepare(`INSERT INTO plane_bot_approvals (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('order', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)`).run(ws.id, ws.path, at);
    store.setKv("plane-bot.shared-unity:" + lead.id, "2");
    expect(service.platformUnavailable(lead.id)).toBe(true);
    const jobs = service.teamTasks.planeBots;
    expect(() => jobs.unityReviews).toThrow(/未装配/);
    await expect(jobs.retry(lead.id)).rejects.toThrow(/装配 Unity/);
    expect(store.db.prepare("SELECT * FROM plane_bot_writebacks").all()).toEqual([]);
    store.updateTopic(topic.id, { archivedAt: at });
    await expect(service.topics.unarchiveTopic(topic.id)).rejects.toThrow(/装配 Unity/);
    expect(store.getTopic(topic.id)?.archivedAt).toBe(at);
    store.updateTask(lead.id, { archivedAt: at });
    store.db.prepare("UPDATE plane_bot_jobs SET topic_id = ?, manual_intake = 1 WHERE id = 'order'").run(topic.id);
    store.setKv("settings:plane-worktree-retention-days", "7");
    const inspect = vi.spyOn(jobs, "worktreeReclamation");
    const reclaim = vi.spyOn(service.taskPlans.worktrees, "reclaimPlaneExecution");
    await service.retention.run(Date.now() + 30 * 86_400_000);
    expect(inspect).not.toHaveBeenCalled();
    expect(reclaim).not.toHaveBeenCalled();
    expect(store.getKv(REVIEW_RUNS_KEY)).toBeUndefined();
  });

  it("keeps retained order trees, archived topics and pending starts dormant without the platform", async () => {
    const reconnect = vi.spyOn(CodexRuntime.prototype, "reconnectPlaneWorktreeSessions");
    try {
      const { service } = await boot({ teamPlatform: false });
      expect(reconnect).not.toHaveBeenCalled();
      const { store } = service;
      const ws = store.addWorkspace({ path: join(root, "ws"), name: "local" });
      const topic = store.createTopic({ title: "legacy" });
      const task = store.createTask({ workspaceId: ws.id, title: "held", topicId: topic.id });
      store.db.prepare("INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, task_id) VALUES ('job', 'req', 'legacy', 'viewer', 'item', 'bot', ?, '', '{}', ?)").run(ws.id, task.id);
      const pending = JSON.stringify({ [task.id]: { taskId: task.id, planId: "plan", managerTaskId: null, dependsOn: [], profileId: "p-ds", text: "pending" } });
      store.setKv("taskplans.pending-starts", pending);
      const prepare = vi.spyOn(service.taskPlans.worktrees, "prepare");
      await service.taskPlans.startReady();
      expect(prepare).not.toHaveBeenCalled();
      expect(store.getKv("taskplans.pending-starts")?.value).toBe(pending);
      expect(store.getTask(task.id)?.column).toBe("todo");
      expect(store.listSessions({ taskId: task.id })).toEqual([]);
      const lead = store.createTask({ workspaceId: ws.id, title: "held lead", topicId: topic.id, lead: true });
      const bot = service.bots.save({ name: "主控", purpose: "核对", memory: "", workspaceId: ws.id, profileId: "p-ds", enabled: true });
      const records = new BotLeadStore(store);
      const initial = records.appoint(lead.id, bot.id, { name: bot.name, purpose: bot.purpose, profileId: "p-ds", runtime: "codex", options: { permission: "read-only" } }, { kind: "manual" }, "", "pending-order");
      store.db.prepare("UPDATE plane_bot_jobs SET root_task_id = ?").run(lead.id);
      const allocation = vi.spyOn(service.taskPlans.worktrees, "prepareLead");
      await service.botLeads.flush();
      expect(allocation).not.toHaveBeenCalled();
      expect(() => service.botLeads.control(lead.id, { operationId: "resume", action: "resume", expectedTerm: initial })).toThrow(/装配团队工单/);
      await expect(service.botLeads.holders.request(task.id, { operationId: "switch", botId: bot.id })).rejects.toThrow(/装配团队工单/);
      expect(() => service.botLeads.holders.cancel(task.id, { operationId: "switch" })).toThrow(/装配团队工单/);
      const ensure = vi.spyOn(service.topics, "ensureLeadTopic");
      service.botLeads.repairLegacyTrees();
      expect(ensure).not.toHaveBeenCalled();
      store.putRelay({ id: "pending-order-relay", fromSessionId: "old", fromTaskId: lead.id, toTaskId: task.id,
        state: "pending", text: "保留", createdAt: new Date().toISOString(), decidedAt: null });
      const deliver = vi.spyOn(service.relays, "deliver");
      service.relays.watch();
      expect(deliver).not.toHaveBeenCalled();
      await expect(service.relays.deliver("pending-order-relay")).rejects.toThrow(/装配团队工单/);
      expect(store.getRelay("pending-order-relay")?.state).toBe("pending");
      expect(records.currentTerm(lead.id)).toEqual(initial);
      expect(store.listSessions({ taskId: lead.id })).toEqual([]);
      const at = new Date().toISOString();
      store.updateTopic(topic.id, { archivedAt: at });
      await expect(service.topics.unarchiveTopic(topic.id)).rejects.toThrow(/装配团队工单/);
      expect(store.getTopic(topic.id)?.archivedAt).toBe(at);
      store.setKv(REVIEW_RUNS_KEY, JSON.stringify([{ taskId: task.id, path: ws.path, key: "old", item: "item" }]));
      expect(reviewCheckouts(store)).toMatchObject([{ checkout: join(dataDir, "plane-unity", "old", "worktree"), taskId: task.id, busy: true }]);
    } finally { reconnect.mockRestore(); }
  });

  it("ignores changes to uninstalled routes when reloading business code", async () => {
    const { service } = await boot({ teamPlatform: false });
    const modules = { "features/teamtasks/routes.js": "a", "features/gorilla/routes.js": "b" };
    const previous = initialBusiness(service, { signature: "old", modules });
    const build = vi.spyOn(signatures, "businessBuild").mockReturnValue({ signature: "new", modules: { "features/teamtasks/routes.js": "aa", "features/gorilla/routes.js": "bb" } });
    try {
      const next = await prepareBusiness(service, previous, "new");
      expect(next.routes).toEqual(previous.routes);
      expect(next.routes.map(fn => fn.name)).not.toContain("teamTasksRoutes");
      expect(next.routes.map(fn => fn.name)).not.toContain("gorillaRoutes");
      await expect(prepareBusiness(service, previous, "unknown")).rejects.toThrow(/不兼容/);
      build.mockReturnValueOnce({ signature: "new", modules: { ...modules, "features/attachments/service.js": "added" } });
      await expect(prepareBusiness(service, previous, "new")).rejects.toThrow(/不兼容/);
      build.mockReturnValueOnce({ signature: "new", modules }).mockReturnValueOnce({ signature: "changed-again", modules });
      await expect(prepareBusiness(service, previous, "new")).rejects.toThrow(/不兼容/);
      expect(service.business).toBe(previous.services);
      const unknown = "features/unknown/routes.js";
      build.mockReturnValue({ signature: "new", modules: { [unknown]: "changed" } });
      await expect(prepareBusiness(service, initialBusiness(service, { signature: "old", modules: { [unknown]: "old" } }), "new")).rejects.toThrow(/不兼容/);
    } finally { build.mockRestore(); }
  });

  it("runs local tasks, sessions and peer collaboration without installing the team platform", async () => {
    const poller = vi.spyOn(TeamBoardPoller.prototype, "start");
    const chat = vi.spyOn(GorillaFeature.prototype, "start");
    try {
      const host = await boot({ teamPlatform: false });
      const { service } = host;
      expect(service.hasTeamPlatform).toBe(false);
      expect(() => service.teamTasks).toThrow(/未装配/);
      expect(() => service.gorilla).toThrow(/未装配/);
      expect(() => service.config.updateSettings({ teamTasksEnabled: true })).toThrow(/未装配/);
      expect(service.teamTasksEnabled()).toBe(false);
      expect(installedFeatures(service).map(f => f.name)).not.toContain("teamtasks");
      for (const path of ["/api/team-board/gorilla/status", "/api/team-board/gorilla/links"]) {
        await expect(call(host, "GET", path)).rejects.toThrow(/404/);
      }
      const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
      const { task, session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
      const tools = amoToolsFor(service, { sessionId: session.id }).map(t => t.name);
      expect(tools).toContain("session_start");
      expect(tools.filter(name => name.startsWith("team_"))).toEqual([]);
      expect(amoToolsFor(service, { sessionId: session.id }, true).map(t => t.name)).not.toContain("team_bot_orders");
      const peer = await service.sessions.startPeer(session.id, { text: "核对任务", permission: "read-only" });
      expect(service.store.getSession(peer.id)).toMatchObject({ taskId: task.id, options: { permission: "read-only" } });
      await expect(call(host, "GET", "/api/tasks/" + task.id + "/workflow")).resolves.toMatchObject({ results: [] });
      expect(service.originalTaskContext(task.id)).toBe("");
      const inbox = service.sessions.inbox;
      expect(inbox.canAutoDispatch(session.id)).toBe(true);
      for (const prefix of ["i-gorilla-mention-", "plane-bot-continuation:", "plane-bot-lead-dispatch:", "plane-bot-lead-summary:", "plane-bot-lead-recovery:"]) {
        expect(() => inbox.validateProducerMessage({ id: prefix + "unverified", sessionId: session.id, type: "user", text: "旧消息", seq: 1, createdAt: new Date().toISOString() })).toThrow(/核实/);
      }
      service.store.db.prepare("INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id) VALUES ('job', 'req', 'old', 'viewer', 'item', 'bot', ?, '', '{}', ?)").run(ws.id, task.id);
      expect(inbox.canAutoDispatch(session.id)).toBe(false);
      expect(() => service.orchestration.reviewByUser(task.id, "old", false, "退回")).toThrow(/装配团队工单/);
      const allocation = vi.spyOn(service.tasks, "prepareWorktree");
      await expect(service.tasks.addSession(task.id, { profileId: "p-ds" })).rejects.toThrow(/装配团队工单/);
      expect(allocation).not.toHaveBeenCalled();
      const historical = service.store.createTask({ title: "旧工单", workspaceId: ws.id });
      service.store.updateTask(historical.id, { archivedAt: "2025-10-01T00:00:00.000Z" });
      service.store.db.prepare("UPDATE plane_bot_jobs SET task_id = ?").run(historical.id);
      service.data.setRetention(1);
      expect(service.data.cleanupExpiredTasks()).not.toContain(historical.id);
      expect(() => service.data.purge("task", historical.id)).toThrow(/装配团队工单/);
      await expect(service.tasks.unarchiveTask(historical.id)).rejects.toThrow(/装配团队工单/);
      expect(service.store.getTask(historical.id)?.archivedAt).toBe("2025-10-01T00:00:00.000Z");
      expect(() => inbox.validateProducerMessage({ id: "pending", sessionId: session.id, type: "user", text: "旧工单", seq: 1, createdAt: new Date().toISOString() })).toThrow(/未装配/);
      expect(poller).not.toHaveBeenCalled();
      expect(chat).not.toHaveBeenCalled();
    } finally {
      poller.mockRestore();
      chat.mockRestore();
    }
  });

  it("rechecks a local profile's credentials on refresh without changing other runtimes", async () => {
    const credentials = new StaticCredentialReader({});
    const host = await boot({ credentials, profiles: [...PROFILES, { id: "direct", runtime: "deepseek", credentialId: "direct-fixture", provider: null, label: "直连", model: null }] });
    const unavailable = () => host.service.allProfiles().map(p => [p.id, p.unavailable]);
    const missing = [["p-ds", undefined], ["direct", "请先保存 DeepSeek API Key"]];
    expect(unavailable()).toEqual(missing);
    credentials.write("direct-fixture", "isolated-test");
    host.service.options.channels!.refresh();
    expect(unavailable()).toEqual([["p-ds", undefined], ["direct", undefined]]);
    credentials.remove("direct-fixture");
    host.service.options.channels!.refresh();
    expect(unavailable()).toEqual(missing);
  });

  it("only the reserved successor can open the live database during handover", async () => {
    mkdirSync(dataDir, { recursive: true });
    const reservation = join(dataDir, "runtime-handover.json");
    writeFileSync(reservation, JSON.stringify({ pid: process.ppid, coordinator: process.pid }));
    await expect(boot()).rejects.toBeInstanceOf(HostAlreadyRunningError);
    expect(existsSync(hostPaths(dataDir).db)).toBe(false);
    writeFileSync(reservation, JSON.stringify({ pid: process.pid, coordinator: process.ppid }));
    const host = await boot();
    expect(host.service.store.schemaVersion()).toBe(MIGRATIONS.length);
  });

  it("requires the same service contract on both sides of a reload and rejects extra state", async () => {
    const { service } = await boot({ teamPlatform: false, unity: false });
    const initial = service.business;
    for (const name of businessServices) {
      const replacement = replacementService(service, initial[name], initial[name].constructor);
      expect(replacement).not.toBe(initial[name]);
      expect(replacement.store).toBe(service.store);
      expect(service[name]).toBe(initial[name]);
    }
    class FeatureWithSideEffects extends WorkspaceFeature { calls = 0; }
    const local = (type: unknown) => replacementService(service, initial.attachments, type);
    for (const candidate of [
      undefined, () => null, class AttachmentsFeature {}, class AttachmentsFeature extends Feature {},
      class Renamed extends WorkspaceFeature {}, class AttachmentsFeature extends FeatureWithSideEffects {},
      class AttachmentsFeature extends WorkspaceFeature { pending = new Set(); },
      class AttachmentsFeature extends WorkspaceFeature { constructor() { super(Object.create(service)); } },
    ]) expect(() => local(candidate)).toThrow(/不兼容/);
    expect(() => replacementService(service, initial.projects, class ProjectsFeature extends WorkspaceFeature {})).toThrow(/不兼容/);
    expect(service.business).toBe(initial);
  });

  it("reloadable features hold only their host reference; watchers and native handles must stay in the Runtime", async () => {
    const { service } = await boot();
    expect(Object.keys(service.business)).toEqual([...businessServices]);
    for (const name of businessServices) {
      expect(service[name]).toBe(service.business[name]);
      expect(Reflect.ownKeys(service[name]), name).toEqual(["host"]);
    }
  });
  it("clears the event pruning timer on a bind failure and can retry in the same process", async () => {
    const occupied = createServer();
    const port = await listenInStudioRange(occupied);
    const options = { port, credentials: new StaticCredentialReader({}) };
    try {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      await expect(boot(options)).rejects.toBeInstanceOf(HostPortInUseError);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60 * 60_000);
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
      expect(readHostInfo(dataDir)).toBeNull();
    } finally {
      vi.useRealTimers();
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }

    const host = await boot(options);
    expect(host.info.port).toBe(port);
    const health = await fetch(`${host.info.url}/api/health`);
    expect(await health.json()).toMatchObject({ ok: true, pid: process.pid });
  });

  it("releases constructed adapters when a later runtime factory fails before routing", async () => {
    const failure = new Error("Pi factory failed");
    const claude = vi.spyOn(ClaudeRuntime.prototype, "closeAll");
    const dsh = vi.spyOn(DshRuntime.prototype, "closeAll");
    const codex = vi.spyOn(CodexRuntime.prototype, "detachObservers");
    try {
      await expect(boot({ pi: { get command(): never { throw failure; } } })).rejects.toBe(failure);
      expect(claude).toHaveBeenCalledOnce();
      expect(dsh).toHaveBeenCalledOnce();
      expect(codex).toHaveBeenCalledOnce();
      expect(claude.mock.contexts[0]).toBeInstanceOf(RuntimeBase);
      expect(codex.mock.contexts[0]).toBeInstanceOf(RuntimeBase);
      class OtherRuntime extends RuntimeBase {}
      expect(codex.mock.contexts[0]).not.toBeInstanceOf(OtherRuntime);
      expect(readHostInfo(dataDir)).toBeNull();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally {
      claude.mockRestore();
      dsh.mockRestore();
      codex.mockRestore();
    }
    const retry = await boot();
    expect(readHostInfo(dataDir)?.url).toBe(retry.info.url);
  });

  it("shares startup rollback with a shutdown request received during a stop callback", async () => {
    const failure = new Error("maintenance failed");
    const close = vi.fn(async () => {});
    const detachAll = vi.fn();
    const stopAll = vi.fn(async () => {});
    const exit = vi.fn();
    const start = vi.spyOn(TeamBoardPoller.prototype, "start").mockImplementationOnce(() => { throw failure; });
    const listen = vi.spyOn(resident, "startResidentServer").mockImplementationOnce(async ({ service, onShutdown }) => {
      const stop = service.duty.stop.bind(service.duty);
      vi.spyOn(service.duty, "stop").mockImplementationOnce(() => { onShutdown!(0, true); stop(); });
      return { hostPid: 1, runtimePort: 0, url: "http://127.0.0.1", port: 0, close, canDetach: () => false };
    });
    const injected = Object.assign(new FakeServers(PROFILES), { detachAll, stopAll });
    try {
      await expect(boot({ separateHost: true, servers: injected, exit })).rejects.toBe(failure);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
      expect(close).toHaveBeenCalledOnce();
      expect(detachAll).not.toHaveBeenCalled();
      expect(stopAll).not.toHaveBeenCalled();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally { start.mockRestore(); listen.mockRestore(); await injected.close(); }
  });

  it("stops already started features and adapters when startup fails after the HTTP server is published", async () => {
    const options = { credentials: new StaticCredentialReader({}) };
    const failure = new Error("injected poller start failure");
    const start = vi.spyOn(TeamBoardPoller.prototype, "start").mockImplementationOnce(() => {
      expect(readHostInfo(dataDir)?.url).toMatch(/^http:/);
      throw failure;
    });
    const closed = vi.spyOn(ClaudeRuntime.prototype, "closeAll");
    try {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      await expect(boot(options)).rejects.toBe(failure);
      expect(closed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(readHostInfo(dataDir)).toBeNull();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally {
      vi.useRealTimers();
      start.mockRestore();
      closed.mockRestore();
    }
    const retry = await boot(options);
    expect(readHostInfo(dataDir)?.url).toBe(retry.info.url);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])("stops only installed timers and observers exactly once (platform=%s, unity=%s)", async (teamPlatform, unity) => {
    const host = await boot({ teamPlatform, unity });
    const { service } = host;
    const external = vi.fn();
    service.on("event", external);
    const before = service.listenerCount("event");
    const boardStop = teamPlatform && vi.spyOn(service.teamTasks.poller, "shutdown");
    const chatStop = teamPlatform && vi.spyOn(service.gorilla, "stop");
    const retryStop = teamPlatform && vi.spyOn(service.teamTasks.planeBots, "stopRecoveryRetries");
    service.connectPlatform();
    service.startWorkflows();
    service.startBackground();
    service.startMaintenance();
    expect(service.listenerCount("event")).toBe(before);
    const worktrees = vi.spyOn(service.worktrees, "stopAutoCleanup");
    const leads = vi.spyOn(service.botLeads, "stop");
    const recovery = vi.spyOn(service.orchestration.recovery, "stop");
    const slots = service.unity && vi.spyOn(service.editorSlots, "stop");
    const reviews = service.unity && vi.spyOn(service.unity.reviews, "stop");
    const end = host.shutdown();
    expect(host.shutdown()).toBe(end);
    expect(worktrees).toHaveBeenCalledOnce();
    expect(recovery).toHaveBeenCalledOnce();
    expect(leads).toHaveBeenCalledOnce();
    if (boardStop && chatStop && retryStop) {
      expect(boardStop).toHaveBeenCalledOnce();
      expect(chatStop).toHaveBeenCalledOnce();
      expect(retryStop).toHaveBeenCalledOnce();
    }
    if (slots && reviews) {
      expect(slots).toHaveBeenCalledOnce();
      expect(reviews).toHaveBeenCalledOnce();
    }
    await end;
    expect(service.listeners("event")).toEqual([external]);
    expect(() => service.startBackground()).toThrow(/正在关闭/);
    expect(() => service.startWorkflows()).toThrow(/正在关闭/);
    expect(service.store.db.isOpen).toBe(false);
    service.off("event", external);
  });

  it.each(["remove", "queueRemoval"] as const)("waits for manual %s inspection and refuses new removals on shutdown", async action => {
    const host = await boot();
    const { worktrees, store } = host.service;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const inspect = vi.spyOn(worktrees as unknown as { inspect(): Promise<never[]> }, "inspect").mockImplementation(async () => {
      await pending;
      expect(store.db.isOpen).toBe(true);
      return [];
    });
    const remove = () => worktrees[action]("1".repeat(64), { head: "a".repeat(40) });
    const first = expect(remove()).rejects.toThrow(/正在关闭/);
    try {
      expect(inspect).toHaveBeenCalledOnce();
      const end = host.shutdown();
      await expect(remove()).rejects.toThrow(/正在关闭/);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(store.db.isOpen).toBe(true);
      expect(inspect).toHaveBeenCalledOnce();
      release();
      await Promise.all([first, end]);
      expect(store.db.isOpen).toBe(false);
    } finally { release(); inspect.mockRestore(); }
  });

  it("waits for the board poller when startup fails before maintenance", async () => {
    const failure = new Error("workflow init failed");
    const watch = vi.spyOn(HostService.prototype, "startWorkflows").mockImplementationOnce(() => { throw failure; });
    const start = vi.spyOn(TeamBoardPoller.prototype, "start");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const close = vi.spyOn(TeamBoardPoller.prototype, "shutdown").mockReturnValueOnce(pending);
    const result = expect(boot()).rejects.toBe(failure);
    try {
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(start).not.toHaveBeenCalled();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(true);
      release();
      await result;
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally { release(); start.mockRestore(); watch.mockRestore(); close.mockRestore(); }
  });

  it("drains the in-flight platform pass before closing storage and skips the next pass", async () => {
    const host = await boot();
    const { service } = host;
    const { poller } = service.teamTasks;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    const next = vi.fn(async () => {});
    poller.add("hold", async () => { entered = true; await pending; });
    poller.add("next", next);
    service.config.updateSettings({ teamTasksEnabled: true });
    const checking = poller.poke();
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const end = host.shutdown();
      await Promise.resolve();
      expect(service.store.db.isOpen).toBe(true);
      expect(poller.running).toBe(false);
      release();
      await Promise.all([checking, end]);
      expect(next).not.toHaveBeenCalled();
      expect(service.store.db.isOpen).toBe(false);
    } finally { release(); }
  });

  it("quits while a Bot lead is still waiting for its first Codex connection, without losing its appointment", async () => {
    const held: number[] = [], commands: string[] = [];
    const socket = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn(), send(bytes: Buffer) {
      const message = decode<ToDaemon>(bytes);
      if (!("command" in message)) return;
      commands.push(message.command.type);
      if (message.command.type === "ensure") held.push(message.id);
      else queueMicrotask(() => socket.emit("message", encode({ id: message.id })));
    } });
    const relay: SessionRelay = Reflect.construct(SessionRelay, [{ profiles: PROFILES }, { pid: 1 }, socket]);
    const open = vi.spyOn(SessionRelay, "open").mockResolvedValueOnce(relay);
    const listen = vi.spyOn(resident, "startResidentServer").mockResolvedValueOnce({
      hostPid: 1, runtimePort: 47900, url: "http://127.0.0.1", port: 47900, close: async () => {}, canDetach: () => false,
    });
    let host: RunningHost | undefined;
    try {
      host = await startHost({ dataDir, port: 0, profiles: PROFILES, credentials: new StaticCredentialReader({}),
        separateHost: true, restartSignature: "fixture", launcher, teamPlatform: false, unity: false });
      const { service } = host;
      const workspaceId = service.store.addWorkspace({ name: "项目", path: root }).id;
      const bot = service.bots.save({ name: "主控", purpose: "核对", memory: "", workspaceId, profileId: "p-ds", enabled: true });
      const { taskId } = service.botLeads.appoint({ operationId: "slow-start", botId: bot.id, intent: "create", source: { kind: "manual" },
        title: "核对", topic: { topicTitle: "核对说明" }, firstMessage: "检查说明", workspaceId, useWorktree: false });
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), { timeout: 5000 });
      expect(service.store.listSessions({ taskId })).toHaveLength(0);
      const ending = host.shutdown();
      await vi.waitFor(() => expect(commands).toContain("stopAll"), { timeout: 5000 });
      await ending;
      expect(socket.close).toHaveBeenCalledOnce();
      const reopened = new Store(hostPaths(dataDir).db);
      try {
        expect(new BotLeadStore(reopened).currentTerm(taskId)).toMatchObject({ state: "active", runState: "pending" });
        expect(reopened.listSessions({ taskId })).toHaveLength(0);
      } finally { reopened.close(); }
    } finally {
      for (const id of held) socket.emit("message", encode({ id, error: "fixture released" }));
      await host?.shutdown();
      open.mockRestore(); listen.mockRestore();
    }
  });

  it("unblocks an offline relay before waiting for a workflow on failed attachment", async () => {
    const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
    // The fake transport deliberately never emits close. Use the real online gate and disconnect.
    const relay: SessionRelay = Reflect.construct(SessionRelay, [{}, { pid: 1 }, socket]);
    const failure = new Error("serve failed before online");
    const open = vi.spyOn(SessionRelay, "open").mockResolvedValueOnce(relay);
    const stop = vi.spyOn(relay, "stopAll");
    const waiting = relay.ensure("p-ds").then(() => "attached", () => "released");
    const serve = vi.spyOn(relay, "serve").mockRejectedValueOnce(failure);
    const close = vi.fn(async () => {});
    const listen = vi.spyOn(resident, "startResidentServer").mockImplementationOnce(async ({ service }) => {
      const stopPlans = service.taskPlans.stop.bind(service.taskPlans);
      vi.spyOn(service.taskPlans, "stop").mockImplementation(() => {
        stopPlans();
        return waiting.then(() => undefined);
      });
      return { hostPid: 1, runtimePort: 0, url: "http://127.0.0.1", port: 0, close, canDetach: () => false };
    });
    try {
      await expect(startHost({ dataDir, port: 0, profiles: PROFILES, credentials: new StaticCredentialReader({}),
        separateHost: true, restartSignature: "fixture", launcher })).rejects.toBe(failure);
      expect(await waiting).toBe("released");
      expect(socket.close).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally {
      listen.mockRestore(); serve.mockRestore(); stop.mockRestore(); open.mockRestore();
    }
  });

  it("detaches this Host from injected servers and clients without removing their own listeners", async () => {
    const injected = new FakeServers(PROFILES);
    const external = vi.fn();
    injected.on("ready", external);
    const { client } = await injected.ensure("p-ds");
    const incoming = vi.fn();
    client.on("notification", incoming);
    const observed = () => (["notification", "request", "close"] as const).map(event => client.listenerCount(event));
    const before = observed();
    try {
      const host = await boot({ servers: injected, teamPlatform: false });
      injected.emit("ready", injected.handles.get("p-ds")!);
      expect(observed()).toEqual(before.map(n => n + 1));
      expect(injected.listenerCount("ready")).toBe(2);
      await host.shutdown({ keepServers: true });
      expect(injected.listeners("ready")).toEqual([external]);
      expect(observed()).toEqual(before);
      expect(client.listeners("notification")).toContain(incoming);
      expect(client.isOpen).toBe(true);
      const fail = vi.spyOn(HostService.prototype, "startWorkflows").mockImplementationOnce(() => { throw new Error("start failed"); });
      try { await expect(boot({ servers: injected })).rejects.toThrow("start failed"); }
      finally { fail.mockRestore(); }
      expect(injected.listeners("ready")).toEqual([external]);
      expect(observed()).toEqual(before);
      expect(client.isOpen).toBe(true);
    } finally { await injected.close(); }
  });

  it.each([
    { state: "commit", head: "a".repeat(40) },
    { state: "unavailable", head: null },
  ] as const)("persists the initial Git probe result ($state) before releasing the database on immediate shutdown", async result => {
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.spyOn(git, "probeGitHead").mockImplementationOnce(async () => {
      await pending;
      return result;
    });
    const detach = vi.spyOn(CodexRuntime.prototype, "detachObservers");
    try {
      const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
      expect(probe).toHaveBeenCalledOnce();
      expect(readSessionGitBase(host.service.store, session.id)?.state).toBe("pending");
      const end = host.shutdown();
      await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
      await new Promise<void>(resolve => setImmediate(resolve));
      const openDuringProbe = host.service.store.db.isOpen;
      const current = detach.mock.contexts[0];
      if (!(current instanceof CodexRuntime)) throw new Error("缺少当前 Host 的 Codex 运行时。");
      const again = current.detachObservers();
      expect(again).toBe(detach.mock.results[0]!.value);
      const router = host.service.runtime.detachObservers!();
      expect(host.service.runtime.detachObservers!()).toBe(router);
      let released = false;
      void Promise.all([again, router]).then(() => { released = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(released).toBe(false);
      release();
      await end;
      const next = await boot();
      expect(readSessionGitBase(next.service.store, session.id)).toMatchObject({ cwd: ws.path, ...result, fromSeq: 0 });
      expect(openDuringProbe).toBe(true);
    } finally { release(); probe.mockRestore(); detach.mockRestore(); }
  });

  it.each([true, false])("uses the first keepServers=%s on nested shutdown requests", async keepServers => {
    const stopAll = vi.fn(async () => {});
    const detachAll = vi.fn();
    const host = await boot({ servers: Object.assign(new FakeServers(PROFILES), { stopAll, detachAll }) });
    const stop = host.service.duty.stop.bind(host.service.duty);
    const adapters = vi.spyOn(ClaudeRuntime.prototype, "closeAll");
    let nested: Promise<void> | undefined;
    const reenter = vi.spyOn(host.service.duty, "stop").mockImplementationOnce(() => { nested = host.shutdown({ keepServers: !keepServers }); stop(); });
    try {
      const outer = host.shutdown({ keepServers });
      const results = await Promise.allSettled([outer, nested]);
      expect(stopAll).toHaveBeenCalledTimes(keepServers ? 0 : 1);
      expect(detachAll).toHaveBeenCalledTimes(keepServers ? 1 : 0);
      expect(nested).toBe(outer);
      expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(adapters).toHaveBeenCalledOnce();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally { reenter.mockRestore(); adapters.mockRestore(); }
  });

  it.each([
    { runtime: "dsh", wait: 1 }, { runtime: "dsh", wait: 2 },
    { runtime: "claude", wait: 1 }, { runtime: "claude", wait: 2 },
  ] as const)("stops $runtime statistics backfill during wait $wait before closing storage", async ({ runtime, wait }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dsh = vi.spyOn(DshRuntime.prototype, "backfillStats");
    const claude = vi.spyOn(ClaudeRuntime.prototype, "backfillSubagentStats");
    try {
      const host = await boot({ teamPlatform: false, unity: false, localClaudeHome: join(root, "claude"), claudeAccountsDir: join(root, "accounts") });
      const { store } = host.service;
      const workspaceId = host.service.commonWorkspace().id;
      const task = store.createTask({ workspaceId, title: "统计补录" });
      const ids = new Set<string>();
      for (const ref of ["first", "second", "third"]) {
        const s = store.createSession({ taskId: task.id, topicId: null, workspaceId, profileId: "p-ds", runtime, runtimeRef: ref,
          kind: runtime === "claude" ? "sub" : "main", parentId: null, title: ref, status: "idle", writer: "workbench" });
        ids.add(s.id);
        store.appendItem({ id: ref, sessionId: s.id, type: "turn", turnId: ref, state: "completed", startedAt: s.createdAt, createdAt: s.createdAt });
      }
      const reads = vi.spyOn(store, "findItems");
      const turns = () => reads.mock.calls.filter(([id, kind]) => ids.has(id) && kind === "turn");
      const gap = runtime === "dsh" ? 200 : 100;
      await vi.advanceTimersByTimeAsync(20_000 + (wait - 1) * gap);
      const started = turns().map(([id]) => id);
      expect(started).toHaveLength(wait);
      expect(new Set(started).size).toBe(wait);
      const end = host.shutdown();
      await new Promise<void>(resolve => setImmediate(resolve));
      const openDuringWait = store.db.isOpen;
      await vi.advanceTimersByTimeAsync(500);
      await end;
      expect(openDuringWait).toBe(true);
      expect(turns().map(([id]) => id)).toEqual(started);
      expect(dsh).toHaveBeenCalledOnce();
      expect(claude).toHaveBeenCalledTimes(runtime === "claude" ? 1 : 0);
      expect(store.db.isOpen).toBe(false);
    } finally { dsh.mockRestore(); claude.mockRestore(); vi.useRealTimers(); }
  });

  it("preserves both workflow and observer failures and still closes the Store", async () => {
    const host = await boot();
    const workflow = new Error("workflow");
    const observer = new Error("observer");
    const stop = host.service.duty.stop.bind(host.service.duty);
    const detach = host.service.runtime.detachObservers!.bind(host.service.runtime);
    const duty = vi.spyOn(host.service.duty, "stop").mockImplementationOnce(() => { stop(); throw workflow; });
    const runtime = vi.spyOn(host.service.runtime, "detachObservers").mockImplementationOnce(async () => { await detach(); throw observer; });
    try {
      const close = host.shutdown();
      await expect(close).rejects.toMatchObject({ errors: [{ errors: [{ errors: [workflow] }, observer] }] });
      expect(host.shutdown()).toBe(close);
      expect(host.service.store.db.isOpen).toBe(false);
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally {
      running.splice(running.indexOf(host), 1);
      duty.mockRestore();
      runtime.mockRestore();
    }
  });

  it("shares shutdown and continues cleanup after a failed adapter close", async () => {
    const host = await boot({ credentials: new StaticCredentialReader({}) });
    const failure = new Error("injected close failure");
    const close = vi.spyOn(ClaudeRuntime.prototype, "closeAll").mockRejectedValueOnce(failure);
    const later = vi.spyOn(servers, "close");
    try {
      const done = host.shutdown();
      expect(host.shutdown()).toBe(done);
      await expect(done).rejects.toMatchObject({ errors: [failure] });
      expect(later).toHaveBeenCalledOnce();
      expect(readHostInfo(dataDir)).toBeNull();
      expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    } finally {
      running.splice(running.indexOf(host), 1);
      close.mockRestore();
      later.mockRestore();
    }
    await boot({ credentials: new StaticCredentialReader({}) });
  });

  it("writes host.json and a token, and refuses a second instance on the same data dir", async () => {
    const host = await boot();
    expect(readHostInfo(dataDir)).toMatchObject({ url: host.info.url, pid: process.pid });
    expect(readFileSync(hostPaths(dataDir).token, "utf8").trim()).toBe(host.token);
    // The lock belongs to this live process, so another start must fail rather than share the database.
    await expect(startHost({ dataDir, port: 0, profiles: PROFILES, servers: new FakeServers(PROFILES), launcher })).rejects.toBeInstanceOf(HostAlreadyRunningError);
  });

  it("releases the lock on shutdown and keeps the token across restarts", async () => {
    const first = await boot();
    const token = first.token;
    await first.shutdown();
    running.splice(running.indexOf(first), 1);
    await expect(first.service.botLeads.flush()).resolves.toBeUndefined();
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    expect(readHostInfo(dataDir)).toBeNull();
    const second = await boot();
    expect(second.token).toBe(token);
  });

  it("does not start on data a newer Studio migrated, and leaves the data dir free (2026-10-28)", async () => {
    const first = await boot();
    first.service.store.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(MIGRATIONS.length + 1, "2026-10-28T00:00:00.000Z");
    await first.shutdown();
    running.splice(running.indexOf(first), 1);
    await expect(startHost({ dataDir, port: 0, profiles: PROFILES, servers: new FakeServers(PROFILES), launcher })).rejects.toBeInstanceOf(StoreTooNewError);
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    expect(readHostInfo(dataDir)).toBeNull();
  });

  it("answers /api/health without the token, with the number of sessions at work and nothing else (2026-10-28)", async () => {
    const host = await boot();
    const health = async () => (await (await fetch(`${host.info.url}/api/health`)).json()) as Record<string, unknown>;
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 0, version: "dev" });
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 0, version: "dev" });
    // Counted as the board's 进行中 counts them (sessionMoving): running, or waiting for the person mid-turn.
    host.service.store.updateSession(session.id, { status: "running" });
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 1, version: "dev" });
    host.service.store.updateSession(session.id, { status: "awaiting-approval" });
    expect((await health()).running).toBe(1);
    host.service.store.updateSession(session.id, { status: "idle" });
    expect((await health()).running).toBe(0);
  });

  it("/api/health says the version of the Studio that started the Host (2026-10-29)", async () => {
    const host = await boot({ version: "0.9.4" });
    const res = await fetch(`${host.info.url}/api/health`);
    expect(await res.json()).toEqual({ ok: true, pid: process.pid, running: 0, version: "0.9.4" });
  });

  it("保护空闲会话中的后台工作、正在发送的消息和还没有会话编号的启动请求", async () => {
    const host = await boot();
    const workspace = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { workspaceId: workspace.id, firstSession: { profileId: "p-ds" } });
    const runtime = host.service.runtime;
    const health = () => call<{ running: number }>(host, "GET", "/api/health");
    expect((await health()).running).toBe(0);
    const background = vi.spyOn(runtime, "hasBackgroundWork").mockImplementation((id) => id === session.id);
    expect((await health()).running).toBe(1);
    const sending = vi.spyOn(runtime, "hasPendingDispatch").mockImplementation((id) => id === session.id);
    expect((await health()).running).toBe(1);
    background.mockRestore();
    await expect(call(host, "POST", "/api/shutdown", {})).rejects.toThrow("409");
    sending.mockRestore();
    const starting = vi.spyOn(runtime, "pendingStarts").mockReturnValue(1);
    await expect(call(host, "POST", "/api/shutdown", {})).rejects.toThrow("409");
    starting.mockRestore();
    expect((await health()).running).toBe(0);
  });

  it("POST /api/shutdown needs the token, refuses while sessions are at work unless told to interrupt them, then stops the Host and marks why (2026-10-29)", async () => {
    let exited = 0;
    const host = await boot({ exit: () => exited++ });
    const shutdown = (body: unknown, token: string | null = host.token) =>
      fetch(`${host.info.url}/api/shutdown`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    // Never without the token (POST is never open), not even with nothing at work.
    expect((await shutdown({}, null)).status).toBe(401);
    expect((await shutdown({}, "wrong")).status).toBe(401);
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    host.service.store.updateSession(session.id, { status: "running" });
    // A session at work: refused, with how many, and the Host goes on.
    const refused = await shutdown({});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, running: 1 });
    expect((await shutdown({ interrupt: "yes" })).status).toBe(409);
    await new Promise((r) => setTimeout(r, 200));
    expect(exited).toBe(0);
    expect(existsSync(hostPaths(dataDir).exit)).toBe(false);
    expect(((await (await fetch(`${host.info.url}/api/health`)).json()) as { ok: boolean }).ok).toBe(true);
    // Told to interrupt it: accepted, then the Host stops — the mark, host.json and the lock gone, exit called.
    const accepted = await shutdown({ interrupt: true });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, running: 1 });
    await expect.poll(() => exited, { timeout: 5000 }).toBe(1);
    expect(JSON.parse(readFileSync(hostPaths(dataDir).exit, "utf8"))).toMatchObject({ pid: process.pid, reason: "shutdown" });
    expect(readHostInfo(dataDir)).toBeNull();
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    await expect(fetch(`${host.info.url}/api/health`)).rejects.toThrow();
    running.splice(running.indexOf(host), 1);
    // The next Host clears the mark: it has not been asked to stop.
    await boot();
    expect(existsSync(hostPaths(dataDir).exit)).toBe(false);
  });

  it("POST /api/shutdown with nothing at work stops the Host without asking to interrupt (2026-10-29)", async () => {
    let exited = 0;
    const host = await boot({ exit: () => exited++ });
    expect(await call(host, "POST", "/api/shutdown", {})).toEqual({ ok: true, running: 0 });
    await expect.poll(() => exited, { timeout: 5000 }).toBe(1);
    expect(readHostInfo(dataDir)).toBeNull();
    running.splice(running.indexOf(host), 1);
  });

  it("clears a stale lock left by a dead process", async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(hostPaths(dataDir).lock, "999999");
    const host = await boot();
    expect(readFileSync(hostPaths(dataDir).lock, "utf8")).toBe(String(process.pid));
    expect(host.info.pid).toBe(process.pid);
  });
});

describe("terminal attach", () => {
  async function session(host: RunningHost) {
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    return call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", {
      workspaceId: ws.id,
      firstSession: { profileId: "p-ds", text: "seed" },
    });
  }

  it("returns the remote command without the token and launches only on request", async () => {
    const host = await boot();
    const { session: s } = await session(host);
    const dry = await call<TerminalAttach>(host, "POST", `/api/sessions/${s.id}/terminal`, { launch: false });
    const fake = servers.fakes.get("p-ds")!;
    expect(dry).toEqual({
      command: `codex --remote ${fake.url} --remote-auth-token-env ${TERMINAL_TOKEN_ENV} resume ${s.runtimeRef}`,
      envVar: TERMINAL_TOKEN_ENV,
      launched: false,
    });
    expect(dry.command).not.toContain(fake.token);
    expect(launcher.launches).toHaveLength(0);

    const launched = await call<TerminalAttach>(host, "POST", `/api/sessions/${s.id}/terminal`, { launch: true });
    expect(launched.launched).toBe(true);
    expect(launcher.launches).toHaveLength(1);
    expect(launcher.launches[0]).toMatchObject({ command: dry.command, cwd: join(root, "ws"), env: { [TERMINAL_TOKEN_ENV]: fake.token } });
    expect(host.service.store.getSession(s.id)!.writer).toBe("terminal-shared");

    // Codex sharing keeps the workbench writable; reclaim just records that the terminal is gone.
    expect(await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "still writable" })).toMatchObject({ mode: expect.any(String) });
    expect((await call<Session>(host, "POST", `/api/sessions/${s.id}/reclaim`)).writer).toBe("workbench");
  });

  it("refuses to attach an archived session", async () => {
    const host = await boot();
    const { session: s } = await session(host);
    await call(host, "POST", `/api/sessions/${s.id}/archive`);
    const res = await fetch(`${host.info.url}/api/sessions/${s.id}/terminal`, {
      method: "POST",
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
      body: JSON.stringify({ launch: true }),
    });
    expect(res.status).toBe(409);
    expect(launcher.launches).toHaveLength(0);
  });
});
