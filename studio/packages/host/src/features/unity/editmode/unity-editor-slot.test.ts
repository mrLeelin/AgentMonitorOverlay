import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { evidencePath } from "./exchange.js";
import * as idle from "./editor-idle.js";
import * as snapshot from "../../checkout/snapshot.js";
import { queueHost, ResourceQueue, type QueueTicket } from "../../verification/resource-queue.js";
import type { Run } from "../../verification/resource-receipts.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ModelProfile, SessionStatus } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { amoToolsFor } from "../../../mcp/tools.js";
import { CodexRuntime } from "../../../host-runtimes.js";
import { FakeServers } from "../../../runtime/codex/fake-servers.test-support.js";
import { queueMessagePurpose, startTurnPurpose } from "../../../runtime/message-purpose.js";
import { HostService } from "../../../service.js";
import { Store } from "../../../store/store.js";
import { registerIsolatedOrderTask } from "../../../store/work-order-identity.js";
import { setTaskExecutionPermission } from "../../../store/task-execution-permission.js";
import { canUseUnityEditorSlot, editorAccess } from "./unity-editor-slot.js";
import { tasksRoutes } from "../../tasks/routes.js";
import { bindLeadFixture } from "../../botleads/lead.test-support.js";
import { recordRole, roleCard, roleCardFor, roleUpdate } from "../../guide/role.js";
import type { EditorUsage } from "../../verification/editor-usage.js";

// Only marker probes are simulated. The temporary directories contain no Unity project or running Editor.
const projects = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: (path: string) => projects.has(String(path).toLowerCase()) || fs.existsSync(path) };
});

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test" }];
let root: string, workspaceId: string, store: Store, host: HostService, servers: FakeServers;
function project(path: string) {
  mkdirSync(path, { recursive: true });
  mkdirSync(join(path, "Packages"), { recursive: true });
  writeFileSync(join(path, "Packages/manifest.json"), '{"dependencies":{}}');
  for (const file of ["ProjectSettings/ProjectVersion.txt", "Packages/manifest.json"]) projects.add(join(path, file).toLowerCase());
  return store.addWorkspace({ name: basename(path), path }).id;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-editor-slot-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  // These fixtures intentionally have no Editor process and exercise the legacy queue and recovery protocol.
  // The real plugin route, process identity check and desktop setting changes are covered by foreground.test.ts.
  vi.spyOn(host.editorSlots, "routeFor").mockReturnValue(undefined);
  workspaceId = project(join(root, "game"));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await servers.close();
  store.close();
  projects.clear();
  removeTempDir(root);
});
function worker(workspace = workspaceId, managerTaskId?: string) {
  const task = store.createTask({ workspaceId: workspace, title: "核对动效", column: "doing", managerTaskId, topicId: managerTaskId ? store.getTask(managerTaskId)?.topicId : null });
  if (managerTaskId) setTaskExecutionPermission(store, task.id, "workspace-write");
  return store.createSession({ workspaceId: workspace, title: "执行", taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", status: "running", writer: "workbench", runtimeRef: null, options: { permission: "workspace-write" } });
}
const status = (id: string, value: SessionStatus) => host.publish({ type: "session.upserted", session: store.updateSession(id, { status: value }) });
const spy = () => vi.spyOn(host.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
const history = (): EditorUsage[] => JSON.parse(store.getKv("editor-usage.v1")?.value ?? "[]");
const prepared = { testMethod: "Example.EditMode.Check" };
const scoped = { ...prepared, reuseScope: { entry: "Panel.Bind", sampleVersion: "cases-v1", environment: "Editor A, Windows" } };
const samples = [{ input: "a", expected: "A", display: "A" }, { input: "b", expected: "B", display: "B" }];

it("freezes queued Editor requests while allowing the current holder to return the original project", async () => {
  const first = worker(), waiting = worker(), third = worker(), slots = host.editorSlots;
  const acquire = (id: string) => slots.request(id, "acquire", undefined, prepared);
  expect(acquire(first.id).state).toBe("acquired");
  expect(acquire(waiting.id).state).toBe("queued");
  await host.internalPlugins.change("unity", { action: "disable" });
  expect(host.internalPlugins.accepting("unity")).toBe(false);
  expect(() => acquire(third.id)).toThrow(/收尾/);
  slots.request(first.id, "release");
  await vi.waitFor(() => expect(host.internalPlugins.list().find(p => p.id === "unity")?.enabled).toBe(false), { timeout: 3000 });
  expect(JSON.parse(store.getKv("unity-editor-slots")!.value)).toMatchObject([{ sessionId: waiting.id, acquired: false }]);
  await host.internalPlugins.change("unity", { action: "enable" });
  expect(acquire(waiting.id).state).toBe("acquired");
  slots.request(waiting.id, "release");
  await host.internalPlugins.change("unity", { action: "disable" });
});

it("rejects every stale Unity Editor request after disabling the plugin", async () => {
  const session = worker(), slots = host.editorSlots;
  const request = slots.request.bind(slots);
  await host.internalPlugins.change("unity", { action: "disable" });
  const state = {
    tasks: store.listTasks(),
    queue: store.getKv("unity-editor-slots"),
    recovery: store.getKv("unity-editor-recovery"),
  };
  const reads = vi.spyOn(store, "getSession");
  for (const action of ["discover", "acquire", "begin", "result", "reuse", "status", "release"] as const) {
    expect(() => request(session.id, action, undefined, prepared)).toThrow(/插件已停用/);
  }
  expect(reads).not.toHaveBeenCalled();
  expect(store.listTasks()).toEqual(state.tasks);
  expect(store.getKv("unity-editor-slots")).toEqual(state.queue);
  expect(store.getKv("unity-editor-recovery")).toEqual(state.recovery);
});
function acquireScoped(sessionId: string) {
  const grant = host.editorSlots.request(sessionId, "acquire", undefined, scoped);
  if (!("editMode" in grant) || !grant.editMode?.runId) throw new Error("expected versioned test");
  return grant.editMode;
}

it("falls through to normal acquisition on a receipt miss and never double-queues an existing owner", () => {
  const a = worker(), slots = host.editorSlots;
  slots.version = () => "unchanged";
  const acquire = () => slots.request(a.id, "acquire", undefined, { ...scoped, preferReuse: true });
  expect(acquire()).toMatchObject({ state: "acquired" });
  expect(acquire()).toMatchObject({ state: "acquired" });
  expect(slots.entries()).toHaveLength(1);
});

it("reuses only a released, matching pass and invalidates it even on an unversioned rerun", () => {
  const a = worker(), b = worker(), slots = host.editorSlots;
  slots.version = () => "head/tree";
  const grant = acquireScoped(a.id);
  const runId = grant.runId!;
  expect(grant.powershell).toContain("testMethod=$results.fullName");
  expect(() => slots.request(a.id, "result", undefined, { outcome: "passed" })).toThrow(/runId/);
  expect(() => slots.request(a.id, "result", undefined, { outcome: "passed", runId, testMethod: "Other" })).toThrow(/testMethod/);
  expect(() => slots.request(a.id, "result", undefined, { outcome: "passed", runId, ...prepared, samples: [samples[0]!, { ...samples[1]!, display: "A" }] })).toThrow(/failed/);
  expect(slots.request(a.id, "result", undefined, { outcome: "passed", runId, samples, ...prepared })).toMatchObject({ reusableAfterRelease: true });
  const reuse = () => slots.request(a.id, "reuse", undefined, scoped);
  expect(reuse().state).toBe("miss");
  slots.request(a.id, "release");
  expect(reuse()).toMatchObject({ state: "reused", runId, samples, version: "head/tree" });
  expect(slots.request(a.id, "acquire", undefined, { ...scoped, preferReuse: true })).toMatchObject({ state: "reused", runId, samples });
  expect(() => slots.request(a.id, "acquire", undefined, { ...scoped, preferReuse: true, changes: [] })).toThrow(/优先复用/);
  expect(() => slots.request(a.id, "acquire", undefined, { ...prepared, preferReuse: true })).toThrow(/优先复用/);
  expect(slots.entries()).toHaveLength(0);
  expect(slots.request(b.id, "reuse", undefined, scoped).state).toBe("miss");
  for (const diff of [{ entry: "Cell.Bind" }, { sampleVersion: "v2" }, { environment: "Editor B" }]) {
    expect(slots.request(a.id, "reuse", undefined, { ...prepared, reuseScope: { ...scoped.reuseScope, ...diff } }).state).toBe("miss");
  }
  expect(() => slots.checkReceipt(a.taskId!, b.id, runId)).toThrow(/失效/);
  expect(() => slots.checkReceipt(a.taskId!, a.id, runId, "Cell.Bind")).toThrow(/入口/);
  slots.version = () => "changed";
  expect(reuse().state).toBe("miss");
  slots.version = () => "head/tree";
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(a.id, "result", undefined, { outcome: "failed" });
  slots.request(a.id, "release");
  expect(reuse().state).toBe("miss");
});

it("does not recertify an earlier pass when an intervening version mismatch disappears", () => {
  const a = worker(), slots = host.editorSlots;
  let version = "v1";
  slots.version = () => version;
  const runId = acquireScoped(a.id).runId!;
  const pass = () => slots.request(a.id, "result", undefined, { outcome: "passed", runId, ...prepared });
  version = "v2";
  expect(pass()).toMatchObject({ reusableAfterRelease: false });
  version = "v1";
  expect(pass()).toMatchObject({ reusableAfterRelease: false });
  slots.request(a.id, "release");
  expect(slots.request(a.id, "reuse", undefined, scoped).state).toBe("miss");
});

it("binds the production samples to the same run and rechecks the project on delivery and acceptance", () => {
  const manager = store.createTask({ workspaceId, title: "主控", column: "doing", lead: true });
  const lead = bindLeadFixture(host, store.createSession({ workspaceId, title: "主控", taskId: manager.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", status: "idle", writer: "workbench", runtimeRef: null, options: {} }));
  const a = worker(workspaceId, manager.id), slots = host.editorSlots;
  spy();
  let version = "v1", basis = "context";
  slots.version = host.orchestration.currentTestVersion = () => version;
  slots.basis = () => basis;
  const runId = acquireScoped(a.id).runId!;
  slots.request(a.id, "result", undefined, { outcome: "passed", runId, samples, ...prepared });
  slots.request(a.id, "release");
  const submit = (data = samples) => host.orchestration.submit(a.id, "界面", "Test", { acceptanceChecks: [{
    criterion: "绑定", status: "verified", detail: "两组", testEvidence: { editModeRunId: runId, isolation: "预览", diffReview: "已检查",
      binding: { entry: scoped.reuseScope.entry, samples: data } },
  }] });
  expect(() => submit([...samples].reverse())).toThrow(/样本/);
  basis = "updated";
  expect(slots.request(a.id, "reuse", undefined, scoped).state).toBe("miss");
  expect(() => submit()).toThrow(/失效/);
  basis = "context";
  version = "v2";
  expect(() => submit()).toThrow(/失效/);
  version = "v1";
  const result = submit();
  expect(submit().id).toBe(result.id);
  expect(result.acceptanceChecks?.[0]?.testEvidence?.editMode).toMatchObject({ version, method: scoped.testMethod, ...scoped.reuseScope });
  status(a.id, "idle");
  version = "v2";
  expect(() => host.orchestration.review(lead.id, result.id, true, "通过")).toThrow(/复测/);
  host.orchestration.review(lead.id, result.id, false, "复测");
  status(a.id, "running");
  version = "v1";
  expect(() => submit()).toThrow(/失效/);
});
const notices = (id: string) => store.listItems(id).flatMap(i => i.type === "notice" && i.id.startsWith("i-turn-reminder-") ? [i.message] : []);

it("rejects the three observed compile/inspect change lists before queuing and returns only a safe read or compile request", async () => {
  const a = worker(), slots = host.editorSlots;
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  for (const [purpose, count] of [["compile", 2], ["inspect", 4], ["compile", 1]] as const) {
    const changes = Array.from({ length: count }, (_, i) => ({ path: "Assets/Private" + i + ".cs", before: null, after: "a".repeat(64) }));
    const badPath = await tool.run({ action: "acquire", purpose, changes, projectPath: "  " });
    expect(badPath.isError).toBe(true);
    expect(badPath.content[0]!.text).toContain("projectPath");
    expect(badPath.content[0]!.text).not.toContain("{");
    const bad = await tool.run({ action: "acquire", purpose, changes });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain("changes");
    expect(bad.content[0]!.text).not.toContain("Private");
    expect(slots.entries()).toHaveLength(0);
    const retry = JSON.parse(bad.content[0]!.text.match(/\{.*\}/)![0]);
    expect(retry).toEqual({ action: "acquire", purpose });
    const granted = JSON.parse((await tool.run(retry)).content[0]!.text);
    expect(granted).toMatchObject({ state: "acquired", next: purpose });
    expect(granted).not.toHaveProperty("install");
    slots.request(a.id, "release");
  }
});

it("signals a newly free Editor once inside the original work turn and protects the claim without granting it", async () => {
  const owner = worker(), slots = host.editorSlots;
  slots.request(owner.id, "acquire", undefined, prepared);
  const task = store.createTask({ workspaceId, title: "编译检查", column: "doing" });
  const s = await host.tasks.startSession({ taskId: task.id, topicId: null }, store.getWorkspace(workspaceId)!, { profileId: "test", text: "[[busy: 2200]]" });
  await vi.waitFor(() => expect(host.runtime.steerable?.(s.id)).toBe(true));
  const grant = await slots.acquireWhenIdle(s.id, undefined, { purpose: "compile" });
  expect(grant).toMatchObject({ state: "queued", waitReason: "occupied", canClaim: false });
  expect(slots.entries().find(e => e.sessionId === s.id)).toMatchObject({ state: "queued", position: 1, waitReason: "occupied" });
  slots.request(owner.id, "release");
  for (let i = 0; i < 3; i++) expect(slots.request(s.id, "status")).toMatchObject({ state: "queued", waitReason: "claimable", canClaim: true });
  expect(notices(s.id)).toEqual([expect.stringContaining("重新申请")]);
  expect(slots.entries()[0]).toMatchObject({ state: "queued", waitReason: "claimable" });
  expect(slots.request(owner.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", waitReason: "reserved", canClaim: false });
  expect((await slots.acquireWhenIdle(s.id, undefined, { purpose: "compile" })).state).toBe("acquired");
  expect(slots.entries()[0]).toMatchObject({ state: "acquired", operation: "compile" });
  expect(slots.entries()[0]).not.toHaveProperty("waitReason");
  slots.request(s.id, "release");
  const usage = history().at(-1)!;
  expect(Object.values(usage.waitMs!).reduce((a,b) => a + b, 0)).toBe(usage.acquiredAt! - usage.queuedAt!);
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"), { timeout: 5000 });
  expect(servers.fakes.get("test")!.calls.filter(c => c.method === "turn/steer")).toHaveLength(1);
  expect(store.listItems(s.id).filter(i => i.type === "user")).toHaveLength(1);
}, 10000);

it("requires a prepared test for new test requests, keeping compile and inspection outside game play", async () => {
  const a = worker(), slots = host.editorSlots;
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  for (const input of [
    { action: "acquire" }, { action: "acquire", purpose: "playmode" }, { action: "acquire", purpose: "compile", ...prepared },
    { action: "acquire", stage: "testing" }, { action: "progress" }, { action: "progress", stage: "testing" }, { action: "progress", stage: "live" },
  ]) expect((await tool.run(input)).isError).toBe(true);
  expect(slots.entries()).toHaveLength(0);
  for (const purpose of ["compile", "inspect"]) {
    const grant = JSON.parse((await tool.run({ action: "acquire", purpose })).content[0]!.text);
    expect(grant).toMatchObject({ state: "acquired", next: purpose });
    expect(grant).not.toHaveProperty("editMode");
    expect((await tool.run({ action: "result", outcome: "passed" })).isError).toBe(true);
    expect((await tool.run({ action: "acquire", ...prepared })).isError).toBe(true);
    slots.request(a.id, "release");
  }
});

it("warns at 5 and requests stage at 10 minutes without any test report, then yields to a late waiter", async () => {
  vi.useFakeTimers();
  const a = worker(), b = worker(), slots = host.editorSlots;
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  const ask = async (args: Record<string, unknown>) => JSON.parse((await tool.run(args)).content[0]!.text);
  const started = Date.now();
  const notify = spy();
  await ask({ action: "acquire", ...prepared });
  await vi.advanceTimersByTimeAsync(299_999);
  expect(notices(a.id)).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(notices(a.id)).toEqual([expect.stringContaining("5 分钟")]);
  expect(await ask({ action: "progress", stage: "compiling" })).toMatchObject({ stage: "compiling", stageRequired: false });
  expect(slots.entries()[0]?.operation).toBe("compile");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(notices(a.id)).toEqual([expect.stringContaining("5 分钟"), expect.stringContaining("10 分钟")]);
  const again = await ask({ action: "acquire" });
  expect(again).toMatchObject({ state: "acquired", heldMs: 600_000, stageRequired: true, next: "progress" });
  expect(again).not.toHaveProperty("editMode");
  expect(await ask({ action: "progress", stage: "testing" })).toMatchObject({ stage: "testing", next: "finish", stageRequired: false, shouldYield: false });
  expect(slots.entries()[0]?.operation).toBeUndefined();
  expect(await ask({ action: "acquire" })).not.toHaveProperty("editMode");
  await ask({ action: "progress", stage: "testing" });
  expect(notices(a.id)).toHaveLength(3);
  expect(notices(a.id)[2]).toContain("测试中");
  slots.request(b.id, "acquire", undefined, prepared);
  expect(await ask({ action: "status" })).toMatchObject({ state: "acquired", shouldYield: true, waitingCount: 1, next: "finish" });
  expect(await ask({ action: "acquire" })).not.toHaveProperty("editMode");
  expect(notices(a.id)[3]).toContain("优先安全交还");
  await vi.advanceTimersByTimeAsync(40 * 60_000);
  expect(notices(a.id)).toHaveLength(4);
  expect(notices(b.id)).toHaveLength(0);
  expect(notify).not.toHaveBeenCalled();
  expect(await ask({ action: "result", outcome: "passed" })).toMatchObject({ state: "acquired", next: "release" });
  await ask({ action: "release" });
  expect(history()).toMatchObject([{ progress: { at: started + 600_000, stage: "testing" }, endReason: "release" }]);
  expect(slots.request(b.id, "acquire")).toMatchObject({ state: "acquired", heldMs: 0, stageRequired: false });
  await vi.advanceTimersByTimeAsync(299_999);
  expect(notices(b.id)).toHaveLength(0);
  expect(notices(a.id)).toHaveLength(4);
});

it("does not grant another run when the ten-minute report is missing, and never traps release or result", async () => {
  vi.useFakeTimers();
  const a = worker(), b = worker(), slots = host.editorSlots;
  const notify = spy();
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(b.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(notices(a.id)).toHaveLength(2);
  expect(notices(a.id)[1]).toContain("优先安全交还");
  slots.request(a.id, "result", undefined, { outcome: "retryable" });
  expect(slots.request(a.id, "retest")).toMatchObject({ stageRequired: true, retestGranted: false, shouldYield: true });
  slots.request(a.id, "release");
  expect(notify).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(301_000);
  expect(notices(a.id)).toHaveLength(2);
  expect(notices(b.id)).toHaveLength(0);
});

it("delivers a timed reminder inside its original Codex turn without a user echo or a follow-up turn", async () => {
  const task = store.createTask({ workspaceId, title: "离线测试", column: "doing" });
  const s = await host.tasks.startSession({ taskId: task.id, topicId: null }, store.getWorkspace(workspaceId)!, { profileId: "test", text: "[[busy: 1200]]" });
  await vi.waitFor(() => expect(host.runtime.steerable?.(s.id)).toBe(true));
  const slots = host.editorSlots;
  slots.request(s.id, "acquire", undefined, prepared);
  const tickets = JSON.parse(store.getKv("unity-editor-slots")!.value);
  tickets[0].since -= 300_001;
  store.setKv("unity-editor-slots", JSON.stringify(tickets));
  slots.request(s.id, "status");
  const calls = () => servers.fakes.get("test")!.calls;
  await vi.waitFor(() => expect(calls().filter(c => c.method === "turn/steer")).toHaveLength(1));
  expect(notices(s.id)).toEqual([expect.stringContaining("5 分钟")]);
  const notice = store.listItems(s.id).find(i => i.id.startsWith("i-turn-reminder-"))!;
  host.sessions.inbox.remindCurrentTurn(notice, "not-this-turn");
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"), { timeout: 4000 });
  host.sessions.inbox.remindCurrentTurn(notice, tickets[0].turnId);
  expect(calls().filter(c => c.method === "turn/steer")).toHaveLength(1);
  expect(calls().filter(c => c.method === "turn/start")).toHaveLength(1);
  expect(store.listItems(s.id).filter(i => i.type === "user")).toHaveLength(1);
  expect(store.listItems(s.id).some(i => i.type === "agent" && i.markdown.includes("5 分钟"))).toBe(true);
}, 8000);

it("retains the prepared method across wake-up and returns a recipe only on a grant, never in queue or history", async () => {
  const slots = host.editorSlots, a = worker(), b = worker();
  spy();
  const tool = amoToolsFor(host, { sessionId: b.id }).find(t => t.name === "unity_editor_slot")!;
  const testMethod = "Example.EditMode.Rewards";
  slots.request(a.id, "acquire", undefined, prepared);
  expect((await tool.run({ action: "acquire", testMethod: "a.b | something" })).isError).toBe(true);
  expect((await tool.run({ action: "status", testMethod })).isError).toBe(true);
  const queued = await tool.run({ action: "acquire", testMethod });
  expect(JSON.parse(queued.content[0]!.text)).toMatchObject({ state: "queued" });
  expect(queued.content[0]!.text).not.toContain("powershell");
  expect(JSON.stringify(slots.entries())).not.toContain(testMethod);
  status(b.id, "idle");
  slots.request(a.id, "release");
  status(b.id, "running");
  expect(slots.request(b.id, "status")).not.toHaveProperty("editMode");
  const granted = JSON.parse((await tool.run({ action: "acquire" })).content[0]!.text);
  expect(granted).not.toHaveProperty("playMode");
  expect(granted.editMode.mode).toBe("EditMode");
  expect(granted.editMode.note).toContain("不写正式资源或真实存档");
  expect(granted.editMode.note).toContain("两组不同输入");
  expect(granted.editMode.powershell).toContain("--mode editmode");
  expect(granted.editMode.powershell).toContain(testMethod);
  expect(granted.editMode.powershell).toContain(JSON.stringify(granted.project));
  expect((await tool.run({ action: "acquire", testMethod: "Other.Test" })).isError).toBe(true);
  expect(slots.request(b.id, "status")).not.toHaveProperty("editMode");
  slots.request(b.id, "result", undefined, { outcome: "retryable" });
  expect(slots.request(b.id, "retest")).toHaveProperty("editMode");
  expect(slots.request(b.id, "retest")).not.toHaveProperty("editMode");
  slots.request(b.id, "release");
  expect(JSON.stringify(history())).not.toContain(testMethod);
});

it("guides eligible original-project owners before acquisition and updates a retained Codex thread only once", () => {
  const a = worker();
  const text = roleCard(host, a.id);
  for (const word of ["unity_editor_slot", "testSource", "businessSource=head", "UnityTests/EditMode/", "先离线", "预编译", "断言", "Assets", "result", "retestGranted", "未保存", "release", "EditMode", "不启动游戏", "5 分钟", "10 分钟", "progress"]) expect(text).toContain(word);
  expect(roleCardFor(host, { taskId: a.taskId, workspaceId, kind: "main", runtime: "codex", topicId: null })).toContain("先离线");
  recordRole(host, a.id);
  const key = "role-stamp:" + a.id, old = JSON.parse(store.getKv(key)!.value);
  old.editorWorkflow = true;
  store.setKv(key, JSON.stringify(old));
  const delta = roleUpdate(host, a.id);
  expect(delta.lines.join("")).toContain("unity_editor_slot");
  delta.told();
  expect(roleUpdate(host, a.id).lines.join("")).not.toContain("unity_editor_slot");
  setTaskExecutionPermission(store, a.taskId!, "read-only");
  expect(roleCard(host, a.id)).not.toContain("unity_editor_slot");
});

it("attaches clocks and a single bounded retest to the owner without extending the budget or recording paths", async () => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots, t = Date.now();
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  const ask = async (args: Record<string, unknown>) => JSON.parse((await tool.run(args)).content[0]!.text);
  expect((await tool.run({ action: "result" })).isError).toBe(true);
  expect((await tool.run({ action: "status", outcome: "passed" })).isError).toBe(true);
  expect((await tool.run({ action: "result", outcome: "passed" })).isError).toBe(true);
  expect(await ask({ action: "acquire", ...prepared })).toMatchObject({ state: "acquired", heldMs: 0, waitingCount: 0 });
  await vi.advanceTimersByTimeAsync(200_000);
  expect(store.findItems(a.id, "notice", {})).toHaveLength(0);
  expect(await ask({ action: "result", outcome: "retryable" })).toMatchObject({ heldMs: 200_000, remainingMs: 120_000, canRetest: true });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await ask({ action: "result", outcome: "retryable" })).toMatchObject({ remainingMs: 90_000 });
  expect(await ask({ action: "retest" })).toMatchObject({ retestGranted: true, next: "finish" });
  expect(await ask({ action: "retest" })).toMatchObject({ retestGranted: false });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(slots.request(a.id, "acquire", undefined, prepared)).toMatchObject({ state: "acquired", heldMs: 350_000, next: "finish", remainingMs: 0 });
  expect(store.findItems(a.id, "notice", {})).toHaveLength(2);
  expect(store.findItems(a.id, "user", {})).toHaveLength(0);
  expect(await ask({ action: "result", outcome: "passed" })).toMatchObject({ next: "release", canRetest: false });
  slots.request(a.id, "release");
  slots.request(a.id, "release");
  expect(history()).toMatchObject([{ provider: "unity-editor", taskId: a.taskId, sessionId: a.id, acquiredAt: t, endedAt: t + 350_000,
    endReason: "release", check: { resultAt: t + 200_000, outcome: "retryable", retestAt: t + 230_000, retestResultAt: t + 350_000, retestOutcome: "passed" } }]);
  expect(JSON.stringify(history()).toLowerCase()).not.toContain(root.toLowerCase());
});

it("rechecks other cards in the same lane before a retest and records the complete wake and claim interval", async () => {
  vi.useFakeTimers();
  const a = worker(), b = worker(), other = worker(project(join(root, "other"))), slots = host.editorSlots, t = Date.now();
  const notify = spy();
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(other.id, "acquire", undefined, prepared);
  expect(slots.request(a.id, "result", undefined, { outcome: "retryable" })).toMatchObject({ canRetest: true, waitingCount: 0 });
  slots.request(b.id, "acquire", undefined, prepared);
  expect(() => slots.request(b.id, "result", undefined, { outcome: "passed" })).toThrow(/使用权/);
  expect(() => slots.request(b.id, "retest")).toThrow(/使用权/);
  await vi.advanceTimersByTimeAsync(3_000);
  slots.request(b.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  expect(slots.request(a.id, "retest")).toMatchObject({ waitingCount: 1, retestGranted: false, next: "release" });
  slots.request(a.id, "release");
  expect(notify).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_000);
  status(b.id, "running");
  slots.request(b.id, "acquire", undefined, prepared);
  await vi.advanceTimersByTimeAsync(130_000);
  expect(slots.request(b.id, "status")).toMatchObject({ state: "acquired", heldMs: 130_000 });
  slots.request(b.id, "release");
  expect(history()).toHaveLength(2);
  expect(history()[1]).toMatchObject({ queuedAt: t, offeredAt: t + 3000, acquiredAt: t + 7000, endedAt: t + 137_000, resourceId: history()[0]!.resourceId });
});

it.each(["passed", "failed", "blocked", "retryable"] as const)("prevents reopening %s or extending a result after the soft limit", async outcome => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots;
  slots.request(a.id, "acquire", undefined, prepared);
  const result = slots.request(a.id, "result", undefined, { outcome });
  expect(result).toMatchObject({ next: outcome === "blocked" ? "protect" : outcome === "retryable" ? "retest" : "release" });
  expect(() => slots.request(a.id, "result", undefined, { outcome: outcome === "failed" ? "passed" : "failed" })).toThrow(/已记录/);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(slots.request(a.id, "retest")).toMatchObject({ state: "acquired", retestGranted: false, remainingMs: 0 });
  status(a.id, "interrupted");
  await Promise.resolve();
  expect(history()).toMatchObject([{ endReason: "invalidated", check: { outcome } }]);
});

it("requires the next holder to inspect an interrupted project and rejects a stale confirmation", async () => {
  const slots = host.editorSlots, a = worker(), b = worker(), c = worker();
  slots.request(a.id, "acquire", undefined, prepared);
  status(a.id, "interrupted");
  const locked = slots.request(b.id, "acquire", undefined, prepared);
  expect(locked).toMatchObject({ state: "acquired", inspectionOnly: true });
  expect(locked).not.toHaveProperty("editMode");
  expect(() => slots.request(b.id, "result", undefined, { outcome: "passed" })).toThrow(/核对/);
  slots.request(b.id, "release");
  const next = slots.request(c.id, "acquire", undefined, prepared);
  if (!("inspectionId" in locked && locked.inspectionId && "inspectionId" in next && next.inspectionId)) throw new Error("both grants need an inspection ID");
  expect(() => slots.request(c.id, "confirm", undefined, { inspectionId: locked.inspectionId })).toThrow(/失效/);
  slots.request(c.id, "confirm", undefined, { inspectionId: next.inspectionId });
  expect(slots.request(c.id, "acquire")).toHaveProperty("editMode");
});

it("projects waiting positions per resource and retains an idle card through timeout and retry", async () => {
  vi.useFakeTimers();
  const slots = host.editorSlots, notify = spy();
  const a = worker(), b = worker(), c = worker(), other = worker(project(join(root, "other")));
  const routes = tasksRoutes(host);
  const retry = (failureId: string, provider = slots.provider) => routes.find(r => r.path.endsWith("/:provider/retry"))!.handle({
    method: "POST", path: "", params: { provider }, query: new URLSearchParams(), body: { failureId },
  });
  for (const s of [a,b,c,other]) slots.request(s.id, "acquire", undefined, prepared);
  const list = slots.entries();
  expect(list.map(t => [t.state, t.position])).toEqual([["acquired", undefined], ["queued", 1], ["queued", 2], ["acquired", undefined]]);
  expect(list[0]!.resourceId).not.toBe(list[3]!.resourceId);
  expect(JSON.stringify(list)).not.toContain(root);
  status(b.id, "running");
  status(b.id, "idle");
  status(c.id, "idle");
  await vi.advanceTimersByTimeAsync(5000);
  expect(store.getTask(b.taskId!)!.column).toBe("doing");
  slots.request(a.id, "release");
  expect(slots.entries()[0]).toMatchObject({ state: "offered", expiresAt: Date.now() + 120000 });
  await vi.advanceTimersByTimeAsync(120001);
  const failure = slots.entries()[0]!;
  expect(failure).toMatchObject({ state: "failed", failure: { reason: expect.stringContaining("领取超时") } });
  expect(history().map(t => t.endReason)).toEqual(["release", "timeout"]);
  expect(slots.entries()[1]!.state).toBe("offered");
  expect(slots.holdsTask(b.taskId!)).toBe(true);
  const id = failure.failure!.id;
  expect(() => retry(id, "different-engine")).toThrow();
  expect(retry(id)).toEqual({ ok: true });
  expect(() => retry(id)).toThrow();
  expect(slots.entries().at(-1)).toMatchObject({ state: "queued", sessionId: b.id, position: 1, since: Date.now() });
  expect(notify).toHaveBeenCalledTimes(2);
  expect(history()).toHaveLength(2);
});

it("surfaces failed delivery, advances the queue and rechecks assignment before retry", async () => {
  const slots = host.editorSlots, notify = spy().mockRejectedValueOnce(new Error("unavailable"));
  const a = worker(), b = worker(), c = worker();
  for (const s of [a,b,c]) slots.request(s.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  status(c.id, "idle");
  slots.request(a.id, "release");
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  const id = slots.entries()[0]!.failure!.id;
  expect(history().map(t => t.endReason)).toEqual(["release", "undelivered"]);
  expect(slots.entries()[1]).toMatchObject({ sessionId: c.id, state: "offered" });
  setTaskExecutionPermission(store, b.taskId!, "read-only");
  expect(() => slots.retry(id)).toThrow();
  expect(slots.entries().some(t => t.sessionId === b.id)).toBe(false);
});

it("queues in project order, never grants by notification, and cancels only the caller's request", async () => {
  const slots = host.editorSlots, notify = spy();
  const a = worker(), b = worker(), c = worker(), d = worker(project(join(root, "other")));
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  expect(tool.autoApprove).toBe(true);
  expect((await tool.run({ action: "acquire", sessionId: b.id })).isError).toBe(true);
  expect(JSON.parse((await tool.run({ action: "acquire", ...prepared })).content[0]!.text).state).toBe("acquired");
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(slots.request(b.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", position: 2 });
  expect(slots.request(b.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", position: 2 });
  expect(slots.request(c.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", position: 3 });
  expect(slots.request(d.id, "acquire", undefined, prepared).state).toBe("acquired");
  slots.request(c.id, "cancel");
  expect(history()).toMatchObject([{ taskId: c.taskId, endReason: "cancel" }]);
  expect(slots.request(a.id, "status").state).toBe("acquired");
  status(b.id, "idle");
  slots.request(a.id, "release");
  slots.request(a.id, "release");
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(b.id, expect.stringContaining("acquire"), undefined, expect.stringContaining("i-unity-editor-slot-"), { purpose: "work" });
  status(b.id, "running");
  expect(slots.request(b.id, "status").state).toBe("queued");
  expect(slots.request(c.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", position: 2 });
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(notify).toHaveBeenCalledTimes(1);
});

it("reclaims stopped owners and expires unclaimed offers without a polling client", async () => {
  vi.useFakeTimers();
  const slots = host.editorSlots, notify = spy();
  const a = worker(), b = worker(), c = worker();
  for (const s of [a, b, c]) slots.request(s.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  status(c.id, "idle");
  status(a.id, "interrupted");
  await Promise.resolve();
  expect(notify.mock.calls.map(c => c[0])).toEqual([b.id]);
  await vi.advanceTimersByTimeAsync(121_000);
  expect(notify.mock.calls.map(c => c[0])).toEqual([b.id, c.id]);
  status(c.id, "running");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("acquired");
  status(c.id, "idle");
  await Promise.resolve();
  expect(slots.request(worker().id, "acquire", undefined, prepared).state).toBe("acquired");
});

it("records real inbox dispatch rejections without waiting for the offer timeout", async () => {
  const slots = host.editorSlots;
  const a = worker(), b = worker();
  vi.spyOn(host.runtime, "resend").mockRejectedValue(new Error("dispatch unavailable"));
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(b.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  slots.request(a.id, "release");
  await vi.waitFor(() => expect(slots.entries()[0]?.failure?.reason).toContain("未送达"));
  expect(slots.request(worker().id, "acquire", undefined, prepared).state).toBe("acquired");
});

it("drops transfers, archives and stale work notifications before delivery", async () => {
  const slots = host.editorSlots, notify = spy();
  const manager = store.createTask({ workspaceId, title: "主控", lead: true });
  const a = worker(), b = worker(workspaceId, manager.id), c = worker(), d = worker();
  for (const s of [a, b, c, d]) slots.request(s.id, "acquire", undefined, prepared);
  store.updateTask(b.taskId!, { managerTaskId: null });
  store.updateTask(c.taskId!, { archivedAt: new Date().toISOString() });
  status(d.id, "idle");
  slots.request(a.id, "release");
  expect(notify.mock.calls.map(c => c[0])).toEqual([d.id]);
  const id = notify.mock.calls[0]![3]!;
  const item = { id, seq: 1, type: "user" as const, sessionId: d.id, createdAt: new Date().toISOString(), text: "slot", raw: { runtime: "codex" as const, method: "user/inbox" } };
  expect(() => host.sessions.inbox.checkSource(item)).not.toThrow();
  store.updateTask(d.taskId!, { column: "done" });
  expect(() => host.sessions.inbox.checkSource(item)).toThrow(/排队/);
});

it("guards the original project and rechecks permissions, peers, and work purpose on invocation", async () => {
  const manager = store.createTask({ workspaceId, title: "主控", lead: true });
  const a = worker(workspaceId, manager.id), b = worker(workspaceId, manager.id), c = worker();
  const slots = host.editorSlots;
  const cached = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  expect(() => slots.request(a.id, "acquire", "..")).toThrow(/工程目录/);
  store.setSessionStartedBy(a.id, b.id);
  expect(canUseUnityEditorSlot(store, a.id)).toBe(false);
  expect((await cached.run({ action: "acquire", ...prepared })).isError).toBe(true);
  setTaskExecutionPermission(store, b.taskId!, "read-only");
  expect(canUseUnityEditorSlot(store, b.id)).toBe(false);
  store.updateSession(c.id, { cwd: join(root, "elsewhere") });
  expect(canUseUnityEditorSlot(store, c.id)).toBe(false);
  const d = worker();
  queueMessagePurpose(store, d.id, "notification", false);
  startTurnPurpose(store, d.id, "notice");
  expect(() => slots.request(d.id, "acquire", undefined, prepared)).toThrow(/工作回合/);
});

it("drains an offered slot notification and blocks retry and acquire during shutdown", async () => {
  const slots = host.editorSlots;
  const a = worker(), b = worker();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const put = spy().mockImplementationOnce(async () => {
    await pending;
    throw new Error("late delivery failure");
  });
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(b.id, "acquire", undefined, prepared);
  status(b.id, "idle");
  slots.request(a.id, "release");
  try {
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
    const closed = vi.fn();
    const done = slots.stop().then(closed);
    expect(() => slots.retry("late")).toThrow(/正在关闭/);
    expect(() => slots.request(a.id, "acquire", undefined, prepared)).toThrow(/正在关闭/);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
    release();
    await done;
    expect(closed).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
  } finally { release(); }
});

it("coordinates the nested project and its parent, wakes through the inbox and lets busy waiters keep working", async () => {
  const slots = host.editorSlots;
  const outer = join(root, "registered"), nested = join(outer, "registered");
  const innerId = project(nested), outerId = store.addWorkspace({ name: "包含工程", path: outer }).id;
  const a = worker(innerId), b = worker(outerId), c = worker(innerId);
  const dispatch = vi.spyOn(host.runtime, "resend").mockResolvedValue({ mode: "start" });
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("queued");
  status(c.id, "idle");
  slots.request(a.id, "release");
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
  const [sessionId, itemId] = dispatch.mock.calls[0]!;
  expect(sessionId).toBe(c.id);
  expect(store.getItem(itemId)).toMatchObject({ type: "user", messagePurpose: "work" });
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  status(c.id, "running");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("acquired");
  slots.request(c.id, "release");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("acquired");
});

// A non-editor tool with session lifetime and no compilation, scene or inspection protocol.
type Build = { run?: Run };
class BuildQueue extends ResourceQueue<Build, object> {
  constructor() {
    super(queueHost(host), { provider: "build", label: "构建", queueKey: "test-build-slots", lifetime: "session",
      resolve: path => path, wake: () => "重新申请构建资源" });
    host.registerResourceQueue(this);
  }
  protected prepare() { return {}; }
  protected grant(ticket: QueueTicket & Build) {
    this.receipts.invalidate(ticket.taskId!, ticket.project, "build");
    ticket.run = { id: randomUUID(), version: this.version?.(ticket.project), context: this.context(ticket.taskId!) };
  }
  protected released(t: QueueTicket & Build) {
    if (!t.run?.passed || t.run.version !== this.version?.(t.project)) return;
    return { method: "build", sessionId: t.sessionId, project: t.project, run: t.run, assignment: t.assignment, scope: scoped.reuseScope };
  }
  request(session: string, action: "acquire" | "cancel" | "release" | "result") {
    return this.operate(session, action, undefined, {}, (holder, waitingCount, inspect) => {
      if (action === "result") holder.run!.passed = true;
      return { runId: holder.run!.id, waitingCount, inspect };
    });
  }
}

it("gives queues operations without exposing session or orchestration services", () => {
  const access = queueHost(host);
  expect(Object.isFrozen(access)).toBe(true);
  expect(Object.keys(access).sort()).toEqual(["expire", "isPaused", "latestResult", "log", "observe", "publish", "remindCurrentTurn", "store", "wake"]);
  expect(access.store).toBe(store);
  const session = worker();
  const pause = vi.spyOn(host.sessions.inbox, "isPaused").mockReturnValueOnce(true).mockReturnValueOnce(false);
  try {
    expect(access.isPaused(session.id)).toBe(true);
    expect(access.isPaused(session.id)).toBe(false);
    expect(pause).toHaveBeenLastCalledWith(session.id);
  } finally { pause.mockRestore(); }
});

it("withdraws access to original-project resources when the order switches to a worktree", async () => {
  const lead = store.createTask({ workspaceId, title: "主控", lead: true });
  const session = worker(workspaceId, lead.id), build = new BuildQueue();
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
    VALUES ('job', 'request', 'fixture', 'viewer', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 0)`).run(workspaceId, lead.id, now);
  store.db.prepare(`INSERT INTO plane_bot_approvals
    (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
    VALUES ('job', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)`).run(workspaceId, store.getWorkspace(workspaceId)!.path, now);
  const cached = amoToolsFor(host, { sessionId: session.id }).find(t => t.name === "unity_editor_slot")!;
  expect(canUseUnityEditorSlot(store, session.id)).toBe(true);
  expect(build.request(session.id, "acquire").state).toBe("acquired");
  build.request(session.id, "release");
  store.db.prepare("UPDATE plane_bot_jobs SET use_worktree=1 WHERE id='job'").run();
  expect(canUseUnityEditorSlot(store, session.id)).toBe(false);
  expect((await cached.run({ action: "acquire", ...prepared })).isError).toBe(true);
  expect(() => build.request(session.id, "acquire")).toThrow(/原项目/);
  expect(build.entries()).toEqual([]);
  expect(host.editorSlots.entries()).toEqual([]);
});

it("rechecks the same original-directory grant for both editor and non-editor queues", () => {
  const active = worker(), isolated = worker(), build = new BuildQueue();
  const editor = host.editorSlots;
  expect(canUseUnityEditorSlot(store, isolated.id)).toBe(true);
  const tool = amoToolsFor(host, { sessionId: isolated.id }).find(t => t.name === "unity_editor_slot");
  expect(tool).toBeDefined();
  registerIsolatedOrderTask(store, isolated.taskId!, "isolated-root", store.getWorkspace(workspaceId)!.path);
  expect(canUseUnityEditorSlot(store, isolated.id)).toBe(false);
  expect(() => editor.request(isolated.id, "acquire", undefined, prepared)).toThrow(/原项目/);
  expect(() => build.request(isolated.id, "acquire")).toThrow(/原项目/);
  expect(build.entries()).toEqual([]);
  expect(editor.entries()).toEqual([]);
  expect(build.request(active.id, "acquire").state).toBe("acquired");
  build.request(active.id, "release");
});

it("isolates a second tool's session lease, wake, release and submitted versioned receipt", () => {
  const manager = store.createTask({ workspaceId, title: "主控", column: "doing", lead: true });
  const a = worker(workspaceId, manager.id), b = worker(), build = new BuildQueue(), editor = host.editorSlots;
  const notify = spy();
  let version = "build-v1";
  build.version = () => version;
  editor.version = () => "editor-v1";
  expect(() => new BuildQueue()).toThrow(/重复/);
  const original = acquireScoped(a.id);
  const first = build.request(a.id, "acquire");
  if (first.state !== "acquired") throw new Error("missing grant");
  expect(build.request(b.id, "acquire").state).toBe("queued");
  expect(editor.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  editor.request(a.id, "result", undefined, { ...prepared, runId: original.runId, outcome: "passed" });
  editor.request(a.id, "release");
  expect(build.entries().map(t => t.state)).toEqual(["acquired", "queued"]);
  status(a.id, "idle");
  status(b.id, "idle");
  expect(build.holdsTask(b.taskId!)).toBe(true);
  status(a.id, "running");
  build.request(a.id, "result");
  build.request(a.id, "release");
  expect(notify.mock.calls.filter(call => call[3]?.startsWith("i-resource-build-"))).toHaveLength(1);
  expect(editor.request(a.id, "reuse", undefined, scoped).state).toBe("reused");
  expect(() => editor.checkReceipt(a.taskId!, a.id, first.runId)).toThrow(/失效/);
  const submit = () => host.orchestration.submit(a.id, "build", "ok", { acceptanceChecks: [{
    criterion: "构建", status: "verified", detail: "通过", testEvidence: { receipt: { provider: "build", runId: first.runId }, isolation: "临时目录", diffReview: "完成" }
  }] });
  version = "build-v2";
  expect(() => submit()).toThrow(/失效/);
  version = "build-v1";
  expect(submit().acceptanceChecks?.[0]?.testEvidence?.verifiedRun?.version).toBe("build-v1");
  status(b.id, "running");
  build.request(b.id, "cancel");
  expect(editor.entries()).toHaveLength(1);
  expect(build.entries()).toEqual([]);
});

it("reports immediate availability when a busy worker cannot receive a turn reminder", () => {
  const a = worker(), busy = worker(), ready = worker(), slots = host.editorSlots;
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(busy.id, "acquire", undefined, prepared);
  slots.request(a.id, "release");
  expect(slots.request(ready.id, "status").state).toBe("available");
  expect(slots.request(ready.id, "acquire", undefined, prepared)).toMatchObject({ state: "acquired", editMode: { mode: "EditMode" } });
  expect(slots.entries().map(t => t.state)).toEqual(["queued", "acquired"]);
});

function runningWorker(workspace = workspaceId) {
  const session = worker(workspace), id = randomUUID();
  store.appendItem({ id, sessionId: session.id, createdAt: session.createdAt, type: "turn", state: "running", turnId: id, startedAt: session.createdAt });
  return session;
}

it("protects a running compile waiter against immediate re-entry and an idle wake, then hands off on cancel", async () => {
  vi.useFakeTimers();
  const owner = worker(), first = runningWorker(), next = worker(), slots = host.editorSlots, wake = spy();
  slots.request(owner.id, "acquire", undefined, prepared);
  await slots.acquireWhenIdle(first.id, undefined, { purpose: "compile" });
  slots.request(next.id, "acquire", undefined, prepared);
  status(next.id, "idle");
  slots.request(owner.id, "cancel");
  expect(notices(first.id)).toEqual([expect.stringContaining("30 秒")]);
  await vi.advanceTimersByTimeAsync(500);
  expect(slots.request(owner.id, "acquire", undefined, prepared)).toMatchObject({ state: "queued", waitReason: "reserved" });
  expect(wake).not.toHaveBeenCalled();
  slots.request(first.id, "cancel");
  expect(wake.mock.calls.map(c => c[0])).toEqual([next.id]);
});

it.each(["timer", "late acquire"])("gives each running waiter one bounded claim even if the first polls, expiry by %s", async trigger => {
  vi.useFakeTimers();
  const owner = worker(), first = runningWorker(), next = runningWorker(), slots = host.editorSlots;
  slots.request(owner.id, "acquire", undefined, prepared);
  for (const s of [first, next]) await slots.acquireWhenIdle(s.id, undefined, { purpose: "compile" });
  slots.request(owner.id, "release");
  await vi.advanceTimersByTimeAsync(29_999);
  expect(slots.request(first.id, "status")).toMatchObject({ canClaim: true });
  expect(notices(next.id)).toHaveLength(0);
  if (trigger === "timer") {
    await vi.advanceTimersByTimeAsync(1);
    expect(notices(next.id)).toHaveLength(1);
  } else vi.setSystemTime(Date.now() + 1);
  expect(slots.request(first.id, "acquire")).toMatchObject({ state: "queued", waitReason: "reserved" });
  expect(notices(next.id)).toHaveLength(1);
  expect(slots.request(next.id, "acquire").state).toBe("acquired");
  slots.request(next.id, "release");
  expect(notices(first.id)).toHaveLength(1);
  expect(slots.request(owner.id, "acquire", undefined, prepared).state).toBe("acquired");
});

it("converts a running claim to a normal wake when the turn ends", async () => {
  vi.useFakeTimers();
  const owner = worker(), first = runningWorker(), slots = host.editorSlots, wake = spy();
  slots.request(owner.id, "acquire", undefined, prepared);
  await slots.acquireWhenIdle(first.id, undefined, { purpose: "compile" });
  slots.request(owner.id, "release");
  expect(notices(first.id)).toHaveLength(1);
  status(first.id, "idle");
  await vi.advanceTimersByTimeAsync(31_000);
  expect(wake.mock.calls.map(c => c[0])).toEqual([first.id]);
  expect(slots.entries()[0]).toMatchObject({ sessionId: first.id, state: "offered" });
  expect(slots.request(owner.id, "acquire", undefined, prepared).state).toBe("queued");
});

it("protects the head through the idle probe across shared Editors without blocking independent projects", async () => {
  vi.useFakeTimers();
  const owner = worker(), first = runningWorker(), other = worker(project(join(root, "other")));
  const independent = worker(project(join(root, "independent"))), slots = host.editorSlots;
  instance("game", process.pid);
  instance("other", process.pid);
  instance("independent", process.ppid);
  const probe = vi.spyOn(idle, "probeEditor").mockResolvedValue("ready");
  slots.request(owner.id, "acquire", undefined, prepared);
  await slots.acquireWhenIdle(first.id, undefined, { purpose: "compile" });
  slots.request(owner.id, "release");
  expect(slots.request(other.id, "acquire", undefined, { purpose: "inspect" })).toMatchObject({ state: "queued", waitReason: "reserved" });
  expect(slots.request(independent.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(notices(first.id)).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(500);
  expect(notices(first.id)).toHaveLength(1);
  expect(slots.request(other.id, "acquire").state).toBe("queued");
  await vi.advanceTimersByTimeAsync(4_500);
  expect(await slots.acquireWhenIdle(first.id, undefined, { purpose: "compile" })).toMatchObject({ state: "acquired", next: "compile" });
  expect(probe).toHaveBeenCalledTimes(2);
  slots.request(first.id, "release");
  expect(slots.request(other.id, "acquire").state).toBe("acquired");
});

it("honors a ready shared-package waiter when a different project's offer expires before the timer fires", () => {
  vi.useFakeTimers();
  const holder = worker(), slow = worker(), first = worker(project(join(root, "other"))), late = worker();
  const slots = host.editorSlots, wake = spy();
  mkdirSync(join(root, "common-package"));
  writeFileSync(join(root, "common-package/package.json"), "{}");
  for (const name of ["game", "other"]) writeFileSync(join(root, name, "Packages/manifest.json"), '{"dependencies":{"pkg":"file:../../common-package"}}');
  for (const s of [holder, slow, first]) slots.request(s.id, "acquire", undefined, prepared);
  status(slow.id, "idle");
  status(first.id, "idle");
  slots.request(holder.id, "release");
  expect(wake.mock.calls.map(c => c[0])).toEqual([slow.id]);
  vi.setSystemTime(Date.now() + 120001);
  expect(slots.request(late.id, "acquire", undefined, prepared).state).toBe("queued");
  expect(wake.mock.calls.map(c => c[0])).toEqual([slow.id, first.id]);
  expect(slots.entries().map(t => t.state)).toEqual(["failed", "offered", "queued"]);
  status(first.id, "running");
  expect(slots.request(first.id, "acquire").state).toBe("acquired");
  expect(slots.request(late.id, "acquire").state).toBe("queued");
});

function instance(name: string, pid: number) {
  mkdirSync(join(root, name, "Library"), { recursive: true });
  writeFileSync(join(root, name, "Library/EditorInstance.json"), JSON.stringify({ process_id: pid }));
}

it("only recognizes an unambiguous CLI response for this project", () => {
  const path = join(root, "game");
  const reply = "projectPath: " + path + "\r\nstatus: ready\ncompiling: false\nplayMode: stopped\nsceneDirty: false";
  expect(idle.editorAvailability(path, reply)).toBe("ready");
  expect(idle.editorAvailability(path, reply.replace("sceneDirty: false", "sceneDirty: true"))).toBe("unsaved");
  expect(idle.editorAvailability(path, reply.replace("sceneDirty: false", ""))).toBe("unknown");
  expect(idle.editorAvailability(path, reply + "\nsceneDirty: true")).toBe("unknown");
  expect(idle.editorAvailability(path, reply + "\ndomainReloadInProgress: true")).toBe("refreshing");
  expect(idle.editorAvailability(path, reply.replace("stopped", "paused"))).toBe("playing");
  expect(idle.editorAvailability(path, reply.replace("stopped", "playing"))).toBe("playing");
  expect(idle.editorAvailability(path, reply.replace("ready", "refreshing"))).toBe("refreshing");
  expect(idle.editorAvailability(path, reply + "\nrefreshing: true")).toBe("refreshing");
  expect(idle.editorAvailability(path, reply.replace("ready", "busy"))).toBe("unknown");
  expect(idle.editorAvailability(path, reply.replace("false", "true"))).toBe("compiling");
  expect(idle.editorAvailability(path, reply + "\nplayMode: playing")).toBe("unknown");
  expect(idle.editorAvailability(root, reply)).toBe("unknown");
});

it("waits without owning an Editor through prolonged playback and compilation, then offers once and rechecks playback", async () => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  const probe = vi.spyOn(idle, "probeEditor").mockResolvedValue("playing");
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  const acquire = async () => JSON.parse((await tool.run({ action: "acquire", ...prepared })).content[0]!.text);
  expect(await acquire()).toMatchObject({ state: "queued", note: expect.stringContaining("播放") });
  expect(slots.entries()[0]).toMatchObject({ state: "queued", waitReason: "playing", position: 1 });
  status(a.id, "idle");
  await vi.advanceTimersByTimeAsync(20_000);
  const activity = vi.spyOn(host, "publish");
  const writes = vi.spyOn(store, "setKv");
  await vi.advanceTimersByTimeAsync(48 * 60_000);
  expect(writes.mock.calls.filter(([key]) => key === "unity-editor-slots")).toHaveLength(0);
  writes.mockRestore();
  expect(activity.mock.calls.filter(([e]) => e.type === "resource-queues.changed")).toHaveLength(0);
  activity.mockRestore();
  expect(wake).not.toHaveBeenCalled();
  probe.mockResolvedValue("compiling");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(slots.entries()[0]?.waitReason).toBe("compiling");
  probe.mockResolvedValue("refreshing");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(slots.entries()[0]?.waitReason).toBe("refreshing");
  expect(wake).not.toHaveBeenCalled();
  probe.mockResolvedValue("ready");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(wake).toHaveBeenCalledTimes(1);
  status(a.id, "running");
  probe.mockResolvedValue("playing");
  expect(await acquire()).toMatchObject({ state: "queued" });
  expect(slots.entries()[0]?.state).toBe("queued");
  status(a.id, "idle");
  probe.mockResolvedValue("ready");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(wake).toHaveBeenCalledTimes(2);
  status(a.id, "running");
  expect(await acquire()).toMatchObject({ state: "acquired", editMode: { mode: "EditMode" } });
  slots.request(a.id, "release");
  expect(history().filter(e => e.acquiredAt)).toHaveLength(1);
  const entry = history().at(-1)!;
  expect(entry.waitMs?.playing).toBeGreaterThanOrEqual(48 * 60_000);
  expect(entry.waitMs?.compiling).toBeGreaterThan(0);
  expect(entry.waitMs?.refreshing).toBeGreaterThan(0);
  expect(entry.waitMs?.offered).toBeGreaterThan(0);
  expect(Object.values(entry.waitMs!).reduce((a,b) => a + b, 0)).toBe(entry.acquiredAt! - entry.queuedAt!);
});

it.each(["compiling", "refreshing"] as const)("keeps the head through two missed CLI replies while %s and offers only after ready", async reason => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  const probe = vi.spyOn(idle, "probeEditor").mockResolvedValueOnce(reason).mockResolvedValue("unreachable");
  await slots.acquireWhenIdle(a.id, undefined, prepared);
  status(a.id, "idle");
  await vi.advanceTimersByTimeAsync(30_001);
  expect(slots.entries()[0]).toMatchObject({ state: "queued", position: 1, waitReason: reason });
  expect(probe).toHaveBeenCalledTimes(3);
  expect(wake).not.toHaveBeenCalled();
  probe.mockResolvedValue("ready");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(slots.entries()[0]?.state).toBe("offered");
  expect(wake).toHaveBeenCalledTimes(1);
});

it.each(["unknown", "unreachable"] as const)("does not extend the compile wait on invalid status or replacement instance (%s)", async reply => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  vi.spyOn(idle, "probeEditor").mockResolvedValueOnce("compiling").mockImplementation(async () => {
    if (reply === "unreachable") instance("game", process.ppid);
    return reply;
  });
  await slots.acquireWhenIdle(a.id, undefined, prepared);
  status(a.id, "idle");
  await vi.advanceTimersByTimeAsync(15_001);
  expect(slots.entries()[0]?.state).toBe("failed");
  expect(wake).not.toHaveBeenCalled();
});

it("bounds missed replies and cancels only the current failure before rechecking review", async () => {
  vi.useFakeTimers();
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  vi.spyOn(idle, "probeEditor").mockResolvedValueOnce("compiling").mockResolvedValue("unreachable");
  await slots.acquireWhenIdle(a.id, undefined, prepared);
  status(a.id, "idle");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(slots.entries()[0]?.state).toBe("failed");
  expect(store.getTask(a.taskId!)!.column).toBe("doing");
  const cancel = (failureId: string) => tasksRoutes(host).find(r => r.path.endsWith("/:provider/cancel"))!.handle({
    method: "POST", path: "", params: { provider: slots.provider }, query: new URLSearchParams(), body: { failureId },
  });
  const id = slots.entries()[0]!.failure!.id;
  expect(() => cancel("stale")).toThrow(/变化/);
  const events = vi.spyOn(host, "publish");
  expect(cancel(id)).toEqual({ ok: true });
  expect(events).toHaveBeenCalledWith({ type: "resource-queues.changed" });
  expect(() => cancel(id)).toThrow(/变化/);
  expect(slots.entries()).toEqual([]);
  expect(slots.holdsTask(a.taskId!)).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(store.getTask(a.taskId!)!.column).toBe("review");
  expect(wake).not.toHaveBeenCalled();
});

it("does not resurrect a cancelled idle probe or run against an unknown instance", async () => {
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  let resolve!: (status: idle.EditorAvailability) => void;
  const probe = vi.spyOn(idle, "probeEditor").mockReturnValue(new Promise(r => { resolve = r; }));
  const pending = slots.acquireWhenIdle(a.id, undefined, prepared);
  await Promise.resolve();
  slots.request(a.id, "cancel");
  resolve("ready");
  await expect(pending).rejects.toThrow(/取消/);
  expect(slots.entries()).toHaveLength(0);
  probe.mockResolvedValue("unknown");
  await expect(slots.acquireWhenIdle(a.id, undefined, prepared)).rejects.toThrow(/无法确认/);
  expect(slots.entries()[0]?.state).toBe("failed");
  expect(wake).not.toHaveBeenCalled();
  slots.request(a.id, "cancel");
});

it.each(["paused", "interrupted", "archived", "changed editor"] as const)("ignores a late ready response after %s", async change => {
  const a = worker(), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  let finish!: (state: idle.EditorAvailability) => void;
  vi.spyOn(idle, "probeEditor").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const pending = slots.acquireWhenIdle(a.id, undefined, prepared);
  await Promise.resolve();
  if (change === "paused") vi.spyOn(host.sessions.inbox, "isPaused").mockReturnValue(true);
  if (change === "interrupted") status(a.id, "interrupted");
  if (change === "archived") store.updateTask(a.taskId!, { archivedAt: new Date().toISOString() });
  if (change === "changed editor") instance("game", process.ppid);
  finish("ready");
  await expect(pending).rejects.toThrow(/取消|无法确认/);
  expect(slots.entries().some(e => e.state === "acquired")).toBe(false);
  expect(wake).not.toHaveBeenCalled();
});

it("coalesces parallel status reads and wakes one owner while independent projects remain available", async () => {
  vi.useFakeTimers();
  const a = worker(), b = worker(), c = worker(project(join(root, "independent"))), slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  const probe = vi.spyOn(idle, "probeEditor").mockResolvedValue("playing");
  const result = await Promise.all([a, b].map(s => slots.acquireWhenIdle(s.id, undefined, prepared)));
  expect(result.map(r => r.state)).toEqual(["queued", "queued"]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect((await slots.acquireWhenIdle(c.id, undefined, prepared)).state).toBe("acquired");
  slots.request(c.id, "release");
  status(a.id, "idle");
  status(b.id, "idle");
  await vi.advanceTimersByTimeAsync(1);
  probe.mockResolvedValue("ready");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(wake.mock.calls.map(c => c[0])).toEqual([a.id]);
  status(a.id, "running");
  expect((await slots.acquireWhenIdle(a.id, undefined, prepared)).state).toBe("acquired");
  slots.request(a.id, "release");
  await vi.advanceTimersByTimeAsync(1);
  expect(wake.mock.calls.map(c => c[0])).toEqual([a.id, b.id]);
  status(b.id, "running");
  slots.request(b.id, "cancel");
});

it("reserves a live Editor across project paths until release while a different instance runs immediately", () => {
  const a = worker(), b = worker(project(join(root, "other"))), c = worker(project(join(root, "independent")));
  const slots = host.editorSlots, wake = spy();
  instance("game", process.pid);
  instance("other", process.pid);
  instance("independent", process.ppid);
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  instance("game", process.ppid);
  expect(slots.request(b.id, "acquire").state).toBe("queued");
  instance("game", process.pid);
  status(b.id, "idle");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(wake).not.toHaveBeenCalled();
  slots.request(a.id, "release");
  expect(wake.mock.calls.map(c => c[0])).toEqual([b.id]);
  status(b.id, "running");
  expect(slots.request(b.id, "acquire").state).toBe("acquired");
});

it("checks both original and live instance identities before returning a second recipe", () => {
  const a = worker(), b = worker(project(join(root, "other"))), slots = host.editorSlots;
  instance("game", process.pid);
  for (const s of [a, b]) expect(slots.request(s.id, "acquire", undefined, prepared).state).toBe("acquired");
  instance("game", process.ppid);
  instance("other", process.pid);
  for (const s of [a, b]) expect(() => slots.request(s.id, "acquire")).toThrow(/重叠/);
  for (const s of [a, b]) expect(slots.request(s.id, "release").state).toBe("released");
});

it("probes each project's manifest at most once per wake and reminder pass", () => {
  const slots = host.editorSlots, waiting = worker();
  for (const s of [worker(), worker(project(join(root, "second"))), worker(project(join(root, "third"))), waiting])
    slots.request(s.id, "acquire", undefined, prepared);
  const unrelated = worker(project(join(root, "last")));
  slots.request(unrelated.id, "acquire", undefined, prepared);
  const reads = vi.spyOn(fs, "readFileSync");
  slots.request(unrelated.id, "release");
  const probes = reads.mock.calls.map(([file]) => String(file)).filter(path => path.endsWith("manifest.json"));
  expect(probes).toHaveLength(3);
  expect(new Set(probes).size).toBe(3);
});

it("queues overlapping packages, keeps granted paths until release and lets independent projects run", async () => {
  const a = worker(), b = worker(project(join(root, "other"))), c = worker(project(join(root, "independent")));
  const slots = host.editorSlots, wake = spy();
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared/package.json"), '{"name":"shared"}');
  const manifest = (name: string) => join(root, name, "Packages/manifest.json");
  for (const name of ["game", "other"]) writeFileSync(manifest(name), '{"dependencies":{"pkg":"file:../../shared"}}');
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  writeFileSync(manifest("game"), '{"dependencies":{}}');
  expect(slots.request(b.id, "status").state).toBe("busy");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  expect(slots.request(a.id, "status")).toMatchObject({ waitingCount: 1 });
  status(b.id, "idle");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(wake).not.toHaveBeenCalled();
  slots.request(a.id, "release");
  await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
  expect(wake.mock.calls[0]![0]).toBe(b.id);
  status(b.id, "running");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("acquired");
});

it("detects transitive local package conflicts through a lockfile and terminates cycles", () => {
  const a = worker(), b = worker(project(join(root, "other"))), c = worker(project(join(root, "independent")));
  for (const name of ["first", "second", "shared"]) mkdirSync(join(root, name));
  writeFileSync(join(root, "game/Packages/manifest.json"), '{"dependencies":{"lib":"file:../../first"}}');
  writeFileSync(join(root, "other/Packages/packages-lock.json"), '{"dependencies":{"lib":{"version":"file:../../second","source":"local"}}}');
  for (const name of ["first", "second"]) writeFileSync(join(root, name, "package.json"), '{"dependencies":{"common":"file:../shared"}}');
  writeFileSync(join(root, "shared/package.json"), '{"dependencies":{"self":"file:."}}');
  const slots = host.editorSlots;
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  expect(slots.request(c.id, "acquire", undefined, prepared).state).toBe("acquired");
});

it.each(["{", '{"dependencies":{"unknown":"file:../../missing"}}'])("serializes unresolved editor inputs %s", contents => {
  const a = worker(), b = worker(project(join(root, "other"))), slots = host.editorSlots;
  writeFileSync(join(root, "other", "Packages/manifest.json"), contents);
  expect(slots.request(a.id, "acquire", undefined, prepared).state).toBe("acquired");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  slots.request(a.id, "release");
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("acquired");
});

it("blocks a new start after dependencies converge but permits cleanup", () => {
  const a = worker(), b = worker(project(join(root, "other"))), slots = host.editorSlots;
  for (const s of [a, b]) expect(slots.request(s.id, "acquire", undefined, prepared).state).toBe("acquired");
  writeFileSync(join(root, "game/Packages/manifest.json"), '{"dependencies":{"pkg":"file:../../other/Packages"}}');
  expect(() => slots.request(b.id, "acquire", undefined, prepared)).toThrow(/重叠/);
  expect(slots.request(a.id, "release").state).toBe("released");
  expect(slots.request(b.id, "release").state).toBe("released");
});

it("keeps two distinct projects apart in one session and refuses ambiguous release", () => {
  const a = worker(), slots = host.editorSlots;
  const second = join(root, "game", "second");
  project(second);
  slots.request(a.id, "acquire", ".", prepared);
  slots.request(a.id, "acquire", "second", prepared);
  expect(slots.entries().map(e => e.state)).toEqual(["acquired", "acquired"]);
  expect(() => slots.request(a.id, "release")).toThrow(/多个资源/);
  slots.request(a.id, "release", "second");
  expect(slots.entries().map(e => e.projectName)).toEqual(["game"]);
  slots.request(a.id, "release");
});

it("honors an old persisted offer and rejects its cancelled wake without granting twice", () => {
  const a = worker(), slots = host.editorSlots;
  const { path } = store.getWorkspace(workspaceId)!;
  const messageId = "i-unity-editor-slot-legacy", task = store.getTask(a.taskId!)!;
  store.setKv("unity-editor-slots", JSON.stringify([{ sessionId: a.id, project: process.platform === "win32" ? path.toLowerCase() : path,
    assignment: JSON.stringify([workspaceId, path, task.id, task.managerTaskId, task.holderGeneration, task.topicId]),
    acquired: false, messageId, since: Date.now(), offeredAt: Date.now(), ...prepared }]));
  const item = { id: messageId, seq: 1, type: "user" as const, sessionId: a.id, createdAt: new Date().toISOString(), text: "旧通知", raw: { runtime: "codex" as const, method: "user/inbox" } };
  expect(() => host.sessions.inbox.checkSource(item)).not.toThrow();
  expect(slots.request(worker().id, "acquire", undefined, prepared).state).toBe("queued");
  slots.request(a.id, "cancel");
  expect(() => host.sessions.inbox.checkSource(item)).toThrow(/取消|过期/);
  expect(slots.entries()).toHaveLength(1);
});

it("keeps ordinary tool lists and role cards free of engine-specific guidance", () => {
  const path = join(root, "web");
  mkdirSync(path);
  const a = worker(store.addWorkspace({ name: "Web", path }).id);
  const tools = amoToolsFor(host, { sessionId: a.id });
  expect(tools.map(t => t.name)).not.toContain("unity_editor_slot");
  expect(tools.map(t => t.name)).not.toContain("team_unity_verification");
  expect(roleCard(host, a.id)).not.toMatch(/Unity|EditMode|PlayMode|shared-unity/);
  for (const tool of tools) expect(tool.description + JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/Unity|unity_editor_slot|shared-unity|PlayMode|EditMode|editModeRunId/);
});

it("discovers an unrelated folder name and routes parent and child aliases to the same resource", () => {
  const outer = join(root, "repository"), nested = join(outer, "Client");
  const a = worker(project(nested)), b = worker(store.addWorkspace({ name: "Repo", path: outer }).id);
  expect(roleCard(host, b.id)).toContain("unity_editor_slot");
  const slots = host.editorSlots;
  slots.request(a.id, "acquire", undefined, prepared);
  expect(slots.request(b.id, "acquire", undefined, prepared).state).toBe("queued");
  expect(new Set(slots.entries().map(e => e.resourceId)).size).toBe(1);
  expect(slots.entries().some(e => e.label === "Unity")).toBe(false);
});

it("recovers a previous Host's unconfirmed holder, waiting order and receipt after restart", async () => {
  const a = worker(), b = worker(), c = worker(project(join(root, "separate")));
  const slots = host.editorSlots;
  slots.version = () => "head/tree";
  const approved = acquireScoped(c.id);
  slots.request(c.id, "result", undefined, { outcome: "passed", runId: approved.runId, ...prepared });
  slots.request(c.id, "release");
  const key = "editor-receipts:" + c.taskId;
  const legacy = JSON.parse(store.getKv(key)!.value);
  delete legacy[0].provider;
  delete legacy[0].resourceId;
  store.setKv(key, JSON.stringify(legacy));
  slots.request(a.id, "acquire", undefined, prepared);
  slots.request(b.id, "acquire", undefined, prepared);
  store.close();
  store = new Store(join(root, "studio.db"));
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  const resumed = host.editorSlots;
  vi.spyOn(resumed, "routeFor").mockReturnValue(undefined);
  resumed.version = () => "head/tree";
  expect(resumed.entries().map(e => e.sessionId)).toEqual([b.id]);
  expect(resumed.request(c.id, "reuse", undefined, scoped)).toMatchObject({ state: "reused", runId: approved.runId });
  const inspection = resumed.request(b.id, "acquire");
  expect(inspection).toMatchObject({ state: "acquired", inspectionOnly: true });
  expect(inspection).not.toHaveProperty("editMode");
  expect(() => resumed.request(b.id, "result", undefined, { outcome: "passed" })).toThrow(/核对/);
  expect(host.tasks.resourceQueues).toHaveLength(1);
});

const plannedSamples = [
  { input: '{"amount":3}', expected: '{"icon":"red","count":3}' },
  { input: '{"amount":9}', expected: '{"icon":"blue","count":9}' },
];
function plannedFixture() {
  // No running Editor, application data or actual game project is touched.
  for (const key of ["TMP", "TEMP", "TMPDIR"]) vi.stubEnv(key, root);
  const a = worker(), slots = host.editorSlots;
  let version = "v1";
  slots.version = () => version;
  // This fake project has no Git repo. Supply versions at the worker boundary like the real MCP path.
  vi.spyOn(snapshot, "localGit").mockReturnValue("head");
  slots.prepareSnapshots = async (project, allowedList) => ({
    head: "head", versions: allowedList.map(files => {
      const digest = files ? slots.baseline?.(project, files) : version;
      return digest && "head/" + digest;
    }),
  });
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  const call = async (args: Record<string, unknown>) => {
    const r = await tool.run(args);
    if (r.isError) throw Error(r.content[0]!.text);
    return JSON.parse(r.content[0]!.text);
  };
  const acquire = () => call({ action: "acquire", ...scoped, plannedSamples });
  const begin = async () => {
    const { editMode, project } = await call({ action: "begin" });
    const runId = editMode.runId;
    const file = evidencePath(project, runId);
    const active = join(dirname(file), "active.json");
    const claim = file.replace(".cli.json", ".claimed");
    const actual = file.replace(".cli.json", ".observed.json");
    const result = () => call({ action: "result", outcome: "passed", runId, ...prepared });
    const simulate = (second = "blue") => {
      const method = scoped.testMethod;
      renameSync(active, claim);
      writeFileSync(actual, JSON.stringify({ runId, method, items: [
        { id: 0, display: '{"count":3,"icon":"red"}' }, { id: 1, display: JSON.stringify({ icon: second, count: 9 }) },
      ] }));
      writeFileSync(file, JSON.stringify({ runId, method, total: 1, passed: 1, failed: 0, status: "Passed", duration: 0.3, wallMs: 900 }));
    };
    return { runId, file, active, claim, result, simulate };
  };
  return { a, slots, call, acquire, begin, setVersion: (v: string) => { version = v; } };
}

it("claims a frozen change list after a slow snapshot without aging out the fresh idle check", async () => {
  vi.useFakeTimers();
  const { a, slots, call } = plannedFixture(), wake = spy();
  instance("game", process.pid);
  const probe = vi.spyOn(idle, "probeEditor").mockResolvedValue("compiling");
  const changes = [{ path: "Assets/Only.prefab", before: null, after: "a".repeat(64) }];
  const prepare = vi.fn(async () => {
    vi.setSystemTime(Date.now() + 3265);
    return { head: "head", versions: ["head/tree", "head/baseline"] };
  });
  slots.prepareSnapshots = prepare;
  expect(await call({ action: "acquire", ...scoped, changes, plannedSamples })).toMatchObject({ state: "queued", waitReason: "compiling" });
  status(a.id, "idle");
  probe.mockResolvedValue("ready");
  await vi.advanceTimersByTimeAsync(16_000);
  expect(wake).toHaveBeenCalledTimes(1);
  status(a.id, "running");
  expect(await call({ action: "acquire" })).toMatchObject({ state: "acquired", next: "begin", changes });
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenLastCalledWith(expect.any(String), [undefined, ["Assets/Only.prefab"]]);
  expect(probe.mock.invocationCallOrder.at(-1)).toBeGreaterThan(prepare.mock.invocationCallOrder.at(-1)!);
  await call({ action: "release" });
  expect(history().map(t => t.endReason)).toEqual(["release"]);
});

it.each(["cancel", "new turn"])("rejects an in-flight claim after %s during the snapshot", async change => {
  const { a, slots, call, acquire } = plannedFixture();
  const holder = worker();
  slots.request(holder.id, "acquire", undefined, prepared);
  expect(await acquire()).toMatchObject({ state: "queued" });
  slots.request(holder.id, "release");
  const prepare = slots.prepareSnapshots!;
  slots.prepareSnapshots = async (project, files) => {
    if (change === "cancel") slots.request(a.id, "cancel");
    else {
      const id = randomUUID();
      store.appendItem({ id, sessionId: a.id, createdAt: a.createdAt, type: "turn", state: "running", turnId: id, startedAt: a.createdAt });
    }
    return prepare(project, files);
  };
  await expect(call({ action: "acquire" })).rejects.toThrow(/取消|会话已变化/);
  expect(slots.entries().map(t => t.state)).toEqual(change === "cancel" ? [] : ["queued"]);
});

it("does not scan the Host checkout after a worker failure, and a controlled request can retry", async () => {
  const { a, slots, acquire, begin, call } = plannedFixture();
  const original = slots.prepareSnapshots!;
  const scan = vi.fn(() => "sync");
  slots.version = scan;
  slots.baseline = scan;
  slots.prepareSnapshots = async () => { throw Error("worker failed"); };
  await expect(acquire()).rejects.toThrow(/基线/);
  expect(slots.entries()).toHaveLength(0);
  slots.prepareSnapshots = original;
  await expect(acquire()).resolves.toMatchObject({ state: "acquired", next: "begin" });
  await begin();
  slots.prepareSnapshots = async () => ({ head: null, versions: [undefined] });
  await expect(call({ action: "release" })).resolves.toMatchObject({ state: "released" });
  expect(slots.entries()).toHaveLength(0);
  expect(scan).not.toHaveBeenCalled();
  expect(slots.version).toBe(scan);
  expect(slots.baseline).toBe(scan);
  const grant = acquireScoped(a.id);
  expect(grant.runId).toBeTruthy();
  expect(scan).toHaveBeenCalledTimes(1);
});

it("allows an unversioned run without Git and does not manufacture a reusable receipt", async () => {
  const { slots, call } = plannedFixture();
  const scan = vi.fn(() => "sync");
  slots.version = scan;
  slots.prepareSnapshots = async () => ({ head: null, versions: [undefined] });
  const { editMode } = await call({ action: "acquire", ...scoped });
  expect(editMode.runId).toBeTruthy();
  expect(await call({ action: "result", outcome: "passed", runId: editMode.runId, ...prepared })).toMatchObject({ reusableAfterRelease: false });
  await call({ action: "release" });
  expect(await call({ action: "reuse", ...scoped })).toMatchObject({ state: "miss" });
  expect(scan).not.toHaveBeenCalled();
});

it("rejects stale HEAD, cross-project and undeclared baseline reads without falling back to Host Git", async () => {
  const { a, slots, acquire, call } = plannedFixture();
  const scan = vi.fn(() => "sync");
  slots.version = scan;
  slots.baseline = scan;
  slots.prepareSnapshots = async () => ({ head: "head", versions: ["head/tree", "head/baseline"] });
  vi.mocked(snapshot.localGit).mockReturnValueOnce("changed");
  await expect(acquire()).rejects.toThrow(/基线/);
  const prepare = slots.prepareSnapshots;
  slots.prepareSnapshots = async () => ({ head: "head", versions: ["different/tree"] });
  await expect(acquire()).rejects.toThrow(/基线/);
  slots.prepareSnapshots = prepare;
  const { project } = await acquire();
  const changes = [{ path: "Assets/Only.prefab", before: null, after: "a".repeat(64) }];
  await slots.withPreparedSnapshot(a.id, "begin", undefined, { changes }, () => {
    expect(slots.version?.(project)).toBe("head/tree");
    expect(slots.version?.(project + "/sibling")).toBeUndefined();
    expect(slots.baseline?.(project, ["Assets/Only.prefab"])).toBe("head/baseline");
    expect(slots.baseline?.(project, ["Assets/Other.prefab"])).toBeUndefined();
  });
  const run = await call({ action: "begin" });
  expect(run.editMode.runId).toBeTruthy();
  expect(scan).not.toHaveBeenCalled();
  await call({ action: "release" });
});

it("keeps release available after a failed final snapshot without issuing a stale receipt", async () => {
  const { acquire, slots, begin, call } = plannedFixture();
  const scan = vi.fn(() => "sync");
  slots.version = scan;
  await acquire();
  const run = await begin();
  run.simulate();
  expect(await run.result()).toMatchObject({ reusableAfterRelease: true });
  const prepare = slots.prepareSnapshots;
  slots.prepareSnapshots = async () => { throw Error("worker failed"); };
  await expect(call({ action: "release" })).resolves.toMatchObject({ state: "released" });
  slots.prepareSnapshots = prepare;
  expect(await call({ action: "reuse", ...scoped, plannedSamples })).toMatchObject({ state: "miss" });
  expect(scan).not.toHaveBeenCalled();
});

it("freezes the independent plan, claims only this run and reuses a released matching observation", async () => {
  const { acquire, call, begin, setVersion } = plannedFixture();
  expect(await acquire()).toMatchObject({ state: "acquired", next: "begin" });
  await expect(call({ action: "acquire", ...scoped, plannedSamples: [...plannedSamples].reverse() })).rejects.toThrow();
  const run = await begin();
  expect(readFileSync(run.active, "utf8")).not.toMatch(/expected|blue|red/);
  await expect(call({ action: "begin" })).rejects.toThrow();
  await expect(call({ action: "result", runId: run.runId, outcome: "passed", ...prepared, samples })).rejects.toThrow();
  await expect(run.result()).rejects.toThrow();
  run.simulate();
  const actual = await run.result();
  expect(actual).toMatchObject({ reusableAfterRelease: true, outcome: "passed", next: "release" });
  expect(actual.samples).toEqual([
    { input: '{"amount":3}', expected: '{"count":3,"icon":"red"}', display: '{"count":3,"icon":"red"}' },
    { input: '{"amount":9}', expected: '{"count":9,"icon":"blue"}', display: '{"count":9,"icon":"blue"}' },
  ]);
  await call({ action: "release" });
  expect(existsSync(run.claim)).toBe(false);
  expect(history()[0]?.timings).toMatchObject({ commandMs: 900, caseMs: 300 });
  expect((await call({ action: "reuse", ...scoped })).state).toBe("miss");
  const reuse = () => call({ action: "reuse", ...scoped, plannedSamples });
  expect(await reuse()).toMatchObject({ state: "reused", runId: run.runId, samples: actual.samples });
  setVersion("v2");
  expect((await reuse()).state).toBe("miss");
});

it("reports a wrong observed field as failed even if the CLI passed, and rejects stale evidence", async () => {
  const { acquire, call, begin } = plannedFixture();
  await acquire();
  const run = await begin();
  run.simulate("red");
  const fresh = readFileSync(run.file, "utf8");
  writeFileSync(run.file, fresh.replace(run.runId, randomUUID()));
  await expect(run.result()).rejects.toThrow();
  writeFileSync(run.file, fresh);
  expect(await run.result()).toMatchObject({ outcome: "failed", reusableAfterRelease: false });
  await call({ action: "release" });
  expect((await call({ action: "reuse", ...scoped, plannedSamples })).state).toBe("miss");
});

it("does not rebase a run over unrelated edits and revokes an interrupted claim", async () => {
  const { a, slots, call, begin, acquire, setVersion } = plannedFixture();
  const changes = [{ path: "Assets/Only.prefab", before: null, after: createHash("sha256").update("fixture").digest("hex") }];
  let rest = "same";
  slots.baseline = (_, files) => files.join() === "Assets/Only.prefab" ? rest : undefined;
  await call({ action: "acquire", ...scoped, changes, plannedSamples });
  await expect(call({ action: "begin" })).rejects.toThrow();
  mkdirSync(join(root, "game", "Assets"));
  writeFileSync(join(root, "game", "Assets", "Only.prefab"), "fixture");
  rest = "concurrent";
  await expect(call({ action: "begin" })).rejects.toThrow();
  await call({ action: "release" });
  await acquire();
  setVersion("different");
  await expect(call({ action: "begin" })).rejects.toThrow();
  await call({ action: "release" });
  await acquire();
  const run = await begin();
  status(a.id, "interrupted");
  const b = worker();
  expect(slots.request(b.id, "acquire", undefined, prepared)).toMatchObject({ inspectionOnly: true });
  expect(existsSync(run.active)).toBe(false);
});

it("offers discovery for every wording in a mixed workspace, never grants by title", () => {
  const repo = join(root, "mixed");
  const client = join(repo, "Client");
  project(client);
  mkdirSync(join(repo, "web"));
  writeFileSync(join(repo, "web", "page.ts"), "");
  const a = worker(store.addWorkspace({ name: "mixed", path: repo }).id);
  for (const title of ["修网页按钮", "更新 package.json", "修改 web/page.ts", "Unity EditMode", "不动网页，核对客户端", "只讨论 Unity，先不启动", "不要改 Client/Assets/Panel.cs"]) {
    store.updateTask(a.taskId!, { title });
    expect(roleCard(host, a.id)).toContain("unity_editor_slot(action=discover");
    expect(canUseUnityEditorSlot(store,a.id)).toBe(false);
    expect(editorAccess(store,a.id).state).toBe("discover");
    expect(amoToolsFor(host, { sessionId: a.id }).some(t => t.name === "unity_editor_slot")).toBe(true);
    expect(host.editorSlots.entries()).toEqual([]);
  }
});
it("sends no installation instructions to a waiter, preserves the plan across wakeup and binds only after matching the declared files", async () => {
  const { a, slots, call, setVersion } = plannedFixture();
  const folder = join(root, "game");
  mkdirSync(join(folder, "Assets", "UI"), { recursive: true });
  writeFileSync(join(folder, "Packages", "manifest.json"), '{"dependencies":{"com.unity.test-framework":"fixture"}}');
  writeFileSync(join(folder, "Assets", "UI", "UI.asmdef"), '{"name":"UI"}');
  const targetFile = "Assets/UI/Widget.cs";
  writeFileSync(join(folder, targetFile), "");
  const { stagingFile, kind } = await call({ action: "discover", targetFile, ...prepared });
  expect(kind).toBe("create");
  const source = "#if UNITY_EDITOR && UNITY_INCLUDE_TESTS\nclass EditMode { void Check() {} }\n#endif";
  writeFileSync(stagingFile, source);
  const sha256 = createHash("sha256").update(source).digest("hex");
  const other = worker();
  slots.request(other.id, "acquire", undefined, prepared);
  spy();
  const waiting = await call({ action: "acquire", ...scoped, plannedSamples, newTest: { targetFile, sha256 } });
  expect(waiting.state).toBe("queued");
  expect(waiting).not.toHaveProperty("install");
  expect(waiting).not.toHaveProperty("compile");
  expect(existsSync(join(folder, "Assets/UI.EditModeTests"))).toBe(false);
  status(a.id, "idle");
  slots.request(other.id, "release");
  status(a.id, "running");
  const scan = vi.fn(() => "sync");
  slots.baseline = scan;
  const original = slots.prepareSnapshots!;
  const prepare = vi.fn(async (_project: string, allowedList: Array<string[] | undefined>) => ({ head: "head", versions: allowedList.map(() => "head/same") }));
  slots.prepareSnapshots = prepare;
  const grant = await call({ action: "acquire" });
  expect(prepare).toHaveBeenCalledWith(grant.project, [undefined, grant.changes.map((file: { path: string }) => file.path)]);
  expect(scan).not.toHaveBeenCalled();
  slots.prepareSnapshots = original;
  slots.baseline = () => "same";
  expect(grant.install).toContain("CreateNew");
  expect(grant.compile).toContain("recompile_status");
  expect(grant).not.toHaveProperty("editMode");
  await expect(call({ action: "begin" })).rejects.toThrow();
  await call({ action: "release" });
  const path = "Assets/UI/Widget.cs.meta";
  const changes = [{ path, before: null, after: createHash("sha256").update("meta").digest("hex") }];
  await call({ action: "acquire", ...scoped, changes, plannedSamples });
  writeFileSync(join(folder, path), "meta");
  setVersion("v2");
  expect(await call({ action: "begin" })).toMatchObject({ state: "acquired", editMode: { mode: "EditMode" } });
  await call({ action: "release" });
});
it.runIf(process.platform === "win32")("consults the live Host once per start and blocks a released script before any editor call", async () => {
  const slots = host.editorSlots, a = worker(), other = worker(project(join(root, "other")));
  const grant = slots.request(a.id, "acquire", undefined, prepared);
  if (!("editMode" in grant) || !grant.editMode) throw Error("Expected a recipe");
  const invoke = async (powershell: string) => {
    const script = powershell.replaceAll("unity @target", "Invoke-FakePipeline @target");
    expect(script).not.toContain("unity @target");
    const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $script:starts = 0
      $script:calls = 0
      function Invoke-FakePipeline {
        $script:calls++
        $global:LASTEXITCODE = 0
        if ($args[3] -eq 'editor') {
          'projectPath: ' + $args[2]; 'playMode: stopped'; 'status: ready'; 'compiling: false'
        } elseif ($args[4] -eq 'run') { $script:starts++; 'status: running' }
        else {
          'status: completed'
          'summary: {"total":1,"passed":1,"failed":0}'
          'results: [{"fullName":"Example.EditMode.Check","status":"Passed","duration":0.1}]'
        }
      }
      try { ${script} } catch { 'blocked' }
      "calls=$script:calls starts=$script:starts"
    `], { windowsHide: true, encoding: "utf8", timeout: 15000 });
    return result.stdout;
  };
  slots.request(other.id, "acquire", undefined, prepared);
  const script = grant.editMode.powershell;
  expect(await invoke(script)).toContain("starts=1");
  expect(await invoke(script)).toContain("starts=0");
  slots.request(a.id, "release");
  expect(await invoke(script)).toContain("calls=0 starts=0");
  const next = slots.request(a.id, "acquire", undefined, prepared);
  if (!("editMode" in next) || !next.editMode) throw Error("Expected a new recipe");
  status(a.id, "interrupted");
  expect(await invoke(next.editMode.powershell)).toContain("calls=0 starts=0");
  slots.request(other.id, "release");
}, 35000);
it("does not spend the retest on a failed version check", async () => {
  const { acquire, begin, call, setVersion } = plannedFixture();
  await acquire();
  await begin();
  await call({ action: "result", outcome: "retryable" });
  setVersion("concurrent");
  await expect(call({ action: "retest" })).rejects.toThrow();
  expect(await call({ action: "status" })).toMatchObject({ canRetest: true });
  setVersion("v1");
  expect(await call({ action: "retest" })).toMatchObject({ retestGranted: true });
  await call({ action: "release" });
});
it("allows a new authorized main session of the same task to resume a partial install with the same GUIDs", async () => {
  const { a, call, slots } = plannedFixture();
  slots.baseline = () => "stable";
  const folder = join(root, "game");
  mkdirSync(join(folder, "Assets", "UI"), { recursive: true });
  writeFileSync(join(folder, "Packages/manifest.json"), '{"dependencies":{"com.unity.test-framework":"fixture"}}');
  writeFileSync(join(folder, "Assets/UI/UI.asmdef"), '{"name":"UI"}');
  const targetFile = "Assets/UI/Widget.cs";
  writeFileSync(join(folder, targetFile), "");
  const query = { action: "discover", targetFile, ...prepared };
  const { stagingFile } = await call(query);
  const source = "#if UNITY_EDITOR && UNITY_INCLUDE_TESTS\nclass EditMode { void Check() {} }\n#endif";
  writeFileSync(stagingFile, source);
  const sha256 = createHash("sha256").update(source).digest("hex");
  const input = { ...scoped, newTest: { targetFile, sha256 } };
  const grant = await call({ action: "acquire", ...input });
  const first = grant.changes[0];
  const install = async (script: string) => {
    const fake = script.replaceAll("unity @target", "Invoke-FakePipeline @target");
    expect(fake).not.toContain("unity @target");
    return (await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      function Invoke-FakePipeline {
        $global:LASTEXITCODE = 0
        if ($args[3] -eq 'editor') {
          'projectPath: ' + $args[2]; 'playMode: stopped'; 'status: ready'; 'compiling: false'
        } else { 'status: completed' }
      }
      try { ${fake} } catch { $_.Exception.Message }
    `], { windowsHide: true, encoding: "utf8", timeout: 15000 })).stdout;
  };
  if (process.platform === "win32") {
    const move = "[IO.File]::Move($tmp, $item.path)";
    expect(grant.install).toContain(move);
    expect(await install(grant.install.replace(move, move + "; throw 'interrupted'"))).toMatch(/release.*discover.*acquire.*interrupted/);
    expect(await install(grant.install)).toContain("release");
    expect(existsSync(join(folder, grant.changes[1].path))).toBe(false);
  } else writeFileSync(join(folder, first.path), "fileFormatVersion: 2\nguid: " + first.generatedGuid + "\nfolderAsset: yes\n");
  status(a.id, "interrupted");
  const next = store.createSession({ workspaceId, title: "继续", taskId: a.taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", status: "running", writer: "workbench", runtimeRef: null, options: { permission: "workspace-write" } });
  expect(slots.request(next.id, "discover", undefined, query)).toMatchObject({ kind: "resume", stagingFile, sha256 });
  expect(() => slots.request(worker().id, "acquire", undefined, input)).toThrow();
  const check = slots.request(next.id, "acquire", undefined, input);
  if (!("inspectionId" in check) || !check.inspectionId) throw Error("missing inspection");
  slots.request(next.id, "confirm", undefined, { inspectionId: check.inspectionId });
  const resumed = slots.request(next.id, "acquire");
  if (!("changes" in resumed)) throw Error("missing changes");
  expect(resumed.changes?.[0]).toMatchObject({ before: first.after, generatedGuid: first.generatedGuid });
  expect(resumed.changes?.slice(1)).toEqual(grant.changes.slice(1));
  if (process.platform === "win32") {
    if (!("install" in resumed) || !resumed.install) throw Error("missing install");
    expect(await install(resumed.install)).toContain(".cs");
    for (const entry of grant.changes)
      expect(createHash("sha256").update(readFileSync(join(folder, entry.path))).digest("hex")).toBe(entry.after);
    expect(readFileSync(join(folder, targetFile), "utf8")).toBe("");
  }
  slots.request(next.id, "release");
}, 45000);
it.skipIf(process.platform !== "win32")("returns local queue guidance through shared status and forwards the exact run ID", async () => {
  const a = worker(), id = randomUUID();
  const verify = vi.spyOn(host.unity!, "verifyUnityForTask").mockResolvedValue({ commit: "fixture" } as Awaited<ReturnType<NonNullable<HostService["unity"]>["verifyUnityForTask"]>>);
  for (const [cwd, state] of [[undefined, "original"], [join(root, "elsewhere"), "worktree"]] as const) {
    if (cwd) store.updateSession(a.id, { cwd });
    const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "team_unity_verification")!;
    const reply = await tool.run({ action: "status", runId: id });
    expect(verify).toHaveBeenLastCalledWith(a.id, { action: "status", runId: id });
    expect(JSON.parse(reply.content[0]!.text)).toMatchObject({ commit: "fixture", editorAccess: { state } });
    const method = "UnityTests.PlayMode.Fixture.Test", commit = "a".repeat(40);
    for (const [fields, expected] of [[{}, "compile"], [{ method }, "test"], [{ method, seconds: 5 }, "visual"],
      [{ method, criteria: [{ criterion: "binding" }] }, "visual"]] as const) {
      await tool.run({ action: "start", mode: "auto", ...fields, commit });
      expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ action: "start", mode: expected }));
    }
  }
});

it("distinguishes an original editor queue from a switched worktree and a read-only session", () => {
  const a = worker();
  expect(editorAccess(store, a.id)).toMatchObject({ state: "original", tool: "unity_editor_slot" });
  store.updateSession(a.id, { cwd: join(root, "elsewhere") });
  expect(editorAccess(store, a.id)).toEqual({ state: "worktree", message: expect.stringContaining("未经授权不提交") });
  expect(amoToolsFor(host, { sessionId: a.id }).some(t => t.name === "unity_editor_slot")).toBe(false);
  const b = worker();
  store.updateSession(b.id, { options: { permission: "read-only" } });
  expect(editorAccess(store, b.id).state).toBe("unavailable");
});

it("keeps discovery available for ambiguous mixed work, without granting before the verified target", async () => {
  const repo = join(root, "mixed");
  const client = join(repo, "Client");
  project(client);
  mkdirSync(join(client, "Assets"));
  writeFileSync(join(client, "Assets/Panel.cs"), "");
  mkdirSync(join(repo, "web"));
  const a = worker(store.addWorkspace({ name: "mixed", path: repo }).id);
  const tool = amoToolsFor(host, { sessionId: a.id }).find(t => t.name === "unity_editor_slot")!;
  expect(roleCard(host, a.id)).toContain("unity_editor_slot(action=discover");
  expect(roleCard(host, a.id)).not.toContain("retestGranted");
  expect(editorAccess(store, a.id).state).toBe("discover");
  expect((await tool.run({ action: "acquire", ...prepared })).isError).toBe(true);
  expect((await tool.run({ action: "discover", targetFile: "Client/Assets/Panel.cs" })).isError).not.toBe(true);
  expect(editorAccess(store, a.id).state).toBe("original");
  expect(roleCard(host, a.id)).toContain("unity_editor_slot");
  const grant = await tool.run({ action: "acquire", ...prepared });
  expect(JSON.parse(grant.content[0]!.text)).toMatchObject({ state: "acquired", project: process.platform === "win32" ? client.toLowerCase() : client });
  await tool.run({ action: "release" });
  store.updateTask(a.taskId!, { title: "修改网页" });
  expect((await tool.run({ action: "acquire", ...prepared })).isError).toBe(true);
});
