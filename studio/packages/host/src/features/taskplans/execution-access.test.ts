import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionMode, ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { dispatchExecutionRule, effectiveTaskExecution, executionGrant, readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { operate } from "../devices/actions.js";
import { randomUUID } from "node:crypto";

let root: string, store: Store, host: HostService, servers: FakeServers, ws: Workspace, lead: Task, main: Session;
const profiles: ModelProfile[] = [{ id: "local", runtime: "codex", label: "本机", model: null, provider: null }];
const access = () => host.taskPlans.execution;
const snapshot = () => access().view(lead.id);
const permission = (mode: ExecutionMode) => saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { ownerBased: true, defaultMode: mode, projects: [] } });
const wait = (id: string) => vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
const turns = () => servers.fakes.get("local")!.calls.filter(c => c.method === "turn/start");
const apply = (ids: string[], mode: ExecutionMode, future = false) => access().change(lead.id, { action: "apply", revision: snapshot().revision, ids, mode, future });
const command = (action: "cancel" | "undo" | "clearFuture") => access().change(lead.id, { action, revision: snapshot().revision });
async function dispatch(title: string, extra: Record<string, unknown> = {}) {
  const plan = await host.taskPlans.propose(main.id, { summary: title, operationKey: title, tasks: [{ title, permission: "workspace-write", firstMessage: title, ...extra }] });
  const taskId = plan.created![0]!.taskId;
  await host.taskPlans.startReady();
  const s = store.listSessions({ taskId })[0]!;
  await wait(s.id);
  return { s, taskId };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-execution-"));
  store = new Store(join(root, "test.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  ws = store.addWorkspace({ path: root, name: "Alpha" });
  const topic = host.topics.createTopic({ title: "开发" });
  lead = store.createTask({ title: "主控", workspaceId: ws.id, topicId: topic.id, lead: true });
  main = bindLeadFixture(host, store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
    profileId: "local", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: "lead" }));
  const now = new Date().toISOString();
  store.appendItem({ id: "first", sessionId: main.id, createdAt: now, type: "turn", turnId: "first", state: "running", startedAt: now });
});
afterEach(async () => {
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

it.each([false, true])("does not revive old or future grants on unlock (independent future rule %s)", async independent => {
  permission("standard");
  const active = await dispatch("修复");
  const untouched = await dispatch("另一个修复");
  if (independent) apply([], "full", true);
  const changeTask = (choice: "read-only" | "inherit") => host.tasks.updateExecutionSetting(lead.id, {
    choice, revision: host.tasks.executionSetting(lead.id).revision, confirmElevation: choice === "inherit",
  });
  expect(host.tasks.executionSetting(lead.id).affected?.filter(e => e.kind === "card")).toHaveLength(2);
  changeTask("read-only");
  expect(snapshot().cards.every(c => c.mode === "read-only" && !!c.blocked)).toBe(true);
  changeTask("inherit");
  expect(snapshot().futureRevoked).toBe(true);
  expect(dispatchExecutionRule(store, lead, ws.id)?.mode).toBe("read-only");
  expect(effectiveTaskExecution(store, active.taskId).mode).toBe("read-only");
  expect(snapshot().cards.every(c => c.mode === "read-only" && !c.blocked)).toBe(true);
  apply([active.taskId], "standard");
  expect(executionGrant(store, active.taskId)?.mode).toBe("standard");
  expect(effectiveTaskExecution(store, untouched.taskId).mode).toBe("read-only");
  expect(dispatchExecutionRule(store, lead, ws.id)?.mode).toBe("read-only");
  apply([], "standard", true);
  expect(dispatchExecutionRule(store, lead, ws.id)?.mode).toBe("standard");
  expect(effectiveTaskExecution(store, untouched.taskId).mode).toBe("read-only");
  const next = await dispatch("再次派工");
  expect(executionGrant(store, next.taskId)?.mode).toBe("standard");
});

it("honours separately confirmed full access for exactly the selected card and preserves it across changes to the default", async () => {
  permission("standard");
  const selected = await dispatch("本人指定完全访问");
  const sibling = await dispatch("继续标准开发");
  apply([selected.taskId], "full");
  const send = async (s: Session, sandbox: string, approval: string) => {
    const n = turns().length;
    await host.sessions.sendMessage(s.id, "继续核对", [], [], { fromPerson: true, desktopInput: true });
    await wait(s.id);
    expect(turns()).toHaveLength(n + 1);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: sandbox }, approvalPolicy: approval });
  };
  await send(selected.s, "dangerFullAccess", "never");
  await send(sibling.s, "readOnly", "on-request");
  permission("full");
  permission("standard");
  await send(selected.s, "dangerFullAccess", "never");
  await send(sibling.s, "readOnly", "on-request");
});

it("waits for forks, survives an intervening question and never promotes the read-only helper", async () => {
  const { taskId, s } = await dispatch("with-fork", { networkAccess: false });
  const branch = store.createSession({ ...s, id: undefined, parentId: s.id, kind: "fork", status: "running", runtimeRef: "branch" });
  const helper = store.createSession({ ...s, id: undefined, parentId: null, startedBy: s.id, kind: "main", options: { permission: "read-only" }, runtimeRef: "helper" });
  const status = (value: "awaiting-answer" | "idle") => host.publish({ type: "session.upserted", session: store.updateSession(branch.id, { status: value }) });
  expect(apply([taskId], "full").pending).toBeDefined();
  status("awaiting-answer");
  await new Promise(resolve => setImmediate(resolve));
  expect(snapshot().pending).toBeDefined();
  expect(() => host.taskPlans.assertDependencyExecution(taskId, "work")).toThrow(/整批/);
  status("idle");
  await vi.waitFor(() => expect(snapshot().pending).toBeUndefined());
  expect(store.getSession(branch.id)?.options.permission).toBe("full-auto");
  expect(store.getSession(helper.id)?.options.permission).toBe("read-only");
  expect(command("undo").cards[0]?.mode).toBe("limited");
  expect(store.getSession(branch.id)?.options.permission).toBe("workspace-write");
});

it("rejects a stale project restore and preserves a previous receipt when cancelling another batch", async () => {
  permission("standard");
  const { taskId, s } = await dispatch("multi-window");
  const old = apply([taskId], "standard", true);
  permission("full");
  expect(() => access().change(lead.id, { action: "clearFuture", revision: old.revision })).toThrow(/变化/);
  expect(snapshot().future).toBe("standard");
  permission("standard");
  store.updateSession(s.id, { status: "running" });
  const earlier = snapshot();
  access().change(lead.id, { revision: earlier.revision, action: "apply", ids: [taskId], mode: "limited", replaceFixed: true });
  store.updateSession(s.id, { status: "idle" });
  expect(command("cancel").last?.canUndo).toBe(true);
  expect(command("undo").cards[0]?.mode).toBe("standard");
});

it("caps a project bot at the card's offline limit and refuses a revoked personal scope", async () => {
  permission("full");
  const bot = host.bots.save({ name: "项目审核", purpose: "测试", memory: "", enabled: true, workspaceId: ws.id, profileId: "local",
    model: "fake-model", executionMode: "full", assignmentPolicy: { mode: "project", workspaceIds: [ws.id] } });
  const assigned = { holderBotId: bot.id, holderReason: "验证交接" };
  const { s, taskId: offlineId } = await dispatch("offline-bot", { ...assigned, networkAccess: false });
  expect(host.tasks.networkAccess(offlineId)).toEqual({ enabled: false, eligible: true });
  expect(s.options.permission).toBe("workspace-write");
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "never" });
  const { s: full } = await dispatch("new-trusted", assigned);
  expect(full.options.permission).toBe("full-auto");
  expect(apply([full.taskId!], "standard").cards.find(c => c.id === full.taskId)?.mode).toBe("standard");
  await host.sessions.sendMessage(full.id, "核对接单限制", [], [], { fromPerson: true });
  await wait(full.id);
  expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
  command("undo");
  const external = await host.tasks.createTask({ workspaceId: ws.id, title: "派工", executorBotId: bot.id, firstSession: { profileId: "local", text: "执行" } });
  expect(external.session?.options.permission).toBe("full-auto");
  await wait(external.session!.id);
  store.db.prepare("UPDATE studio_bots SET data=json_set(data,'$.preferences.workProjectIds',json('[]')) WHERE id=?").run(bot.id);
  await expect(host.sessions.sendMessage(full.id, "不能继续", [], [], { fromPerson: true })).rejects.toThrow(/范围|接单权限/);
  await expect(dispatch("out-of-scope", assigned)).rejects.toThrow(/范围/);
});

it("desktop work never gives a lead direct write access", async () => {
  const policy = host.config.settings().leadFilePolicy!;
  host.config.updateSettings({ leadFilePolicy: { expected: policy, value: { ...policy, defaultMode: "autowrite" } } });
  permission("full");
  const { session } = await host.tasks.createTask({ workspaceId: ws.id, title: "直接创建", lead: true, topicId: lead.topicId!, leadMode: "local", leadWorktree: false,
    firstSession: { profileId: "local", text: "本人指派" } }, undefined, undefined, true);
  await wait(session!.id);
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
  await host.sessions.sendMessage(session!.id, "非电脑来源", [], [], { fromPerson: true });
  await wait(session!.id);
  expect(turns().at(-1)?.params).not.toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
  await host.sessions.sendMessage(session!.id, "只读", [], [], { fromPerson: true, desktopInput: true, purpose: "inquiry" });
  await wait(session!.id);
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
});

it("confirms the exact pending request without granting future commands or changing the thread", async () => {
  const { s, taskId } = await dispatch("ask");
  apply([taskId], "standard");
  await host.sessions.sendMessage(s.id, "[[shell: echo reviewed]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("awaiting-approval"));
  const item = store.listItems(s.id).find(i => i.type === "approval");
  expect(item?.detail).toContain("仅批准本次命令");
  await host.sessions.respondApproval(s.id, item!.approvalId, "accept");
  await wait(s.id);
  expect(store.getItem(item!.id)).toMatchObject({ state: "accepted" });
  expect(store.getSession(s.id)?.runtimeRef).toBe(s.runtimeRef);
});

it("changes the original thread at idle, not a separate conversation, with review and revoke protection", async () => {
  const { taskId, s } = await dispatch("first", { networkAccess: false });
  expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "workspaceWrite" } });
  const revision = snapshot().revision;
  const changed = apply([taskId], "full", true);
  expect(changed.cards[0]).toMatchObject({ id: taskId, fixed: true, mode: "full", network: true });
  expect(changed.future).toBe("full");
  expect(() => access().change(lead.id, { action: "undo", revision })).toThrow(/变化/);
  await host.sessions.sendMessage(s.id, "复测", [], [], { fromPerson: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  const review = await dispatch("review", { permission: "read-only" });
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false } });
  expect(() => apply([review.taskId], "full")).toThrow(/只读/);
  expect(() => apply([taskId], "standard")).toThrow(/固定/);
  command("undo");
  expect(snapshot().future).toBeUndefined();
  await host.sessions.sendMessage(s.id, "继续", [], [], { fromPerson: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "never" });
});

it("preserves a project grant for new personal dispatches and leaves old cards and explicit offline work restricted", async () => {
  const old = await dispatch("old");
  permission("standard");
  const next = await dispatch("next");
  expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } });
  expect(executionGrant(store, old.taskId)?.mode).toBe("full");
  expect(executionGrant(store, next.taskId)).toMatchObject({ mode: "standard", source: "default" });
  permission("full");
  const full = await dispatch("full");
  expect(full.s.options.permission).toBe("full-auto");
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
  await dispatch("offline", { networkAccess: false });
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "never" });
  permission("read-only");
  await expect(dispatch("bad")).rejects.toThrow(/只读/);
  expect(() => saveExecutionPolicy(store, { expected: { projects: [] }, value: { ownerBased: true, defaultMode: "full", projects: [] } })).toThrow(/其他窗口/);
});

it("holds a busy batch, can cancel it, and commits only after the whole set is quiet", async () => {
  const a = await dispatch("one");
  const b = await dispatch("two");
  const status = (value: "running" | "idle") => host.publish({ type: "session.upserted", session: store.updateSession(a.s.id, { status: value }) });
  status("running");
  expect(apply([a.taskId, b.taskId], "standard", true).pending?.ids).toHaveLength(2);
  expect(executionGrant(store, b.taskId)?.mode).toBe("full");
  expect(() => host.taskPlans.assertDependencyExecution(b.taskId, "work")).toThrow(/整批/);
  command("cancel");
  expect(snapshot().pending).toBeUndefined();
  expect(snapshot().future).toBeUndefined();
  apply([a.taskId, b.taskId], "standard", true);
  status("idle");
  await vi.waitFor(() => expect(snapshot().pending).toBeUndefined());
  expect(snapshot().cards.every(c => c.mode === "standard")).toBe(true);
  expect(snapshot().future).toBe("standard");
  await host.sessions.sendMessage(a.s.id, "再次测试", [], [], { fromPerson: true });
  await wait(a.s.id);
  expect(turns().at(-1)?.params).toMatchObject({ threadId: a.s.runtimeRef, approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
});

it("distinguishes a blocked batch from one that will apply after the current turn", async () => {
  const { taskId, s } = await dispatch("stale");
  store.updateSession(s.id, { status: "running" });
  const pending = apply([taskId], "full").pending!;
  expect(pending.reason).toBeUndefined();
  expect(pending.summary).not.toContain("已调整");
  host.publish({ type: "session.upserted", session: store.updateSession(s.id, { status: "idle", runtimeRef: "new-thread" }) });
  await vi.waitFor(() => expect(snapshot().pending?.reason).toContain("请取消本批后重新选择"));
  expect(snapshot().pending?.summary).toEqual(pending.summary);
  expect(command("cancel").cards[0]?.mode).toBe("full");
  expect(executionGrant(store, taskId)?.mode).toBe("full");
});

it("never revives a grant after moving a card away and back", async () => {
  const { taskId } = await dispatch("move");
  apply([taskId], "full");
  store.updateTask(taskId, { managerTaskId: null });
  store.updateTask(taskId, { managerTaskId: lead.id });
  expect(executionGrant(store, taskId)).toBeUndefined();
  expect(snapshot().last?.canUndo).toBe(false);
  setTaskExecutionPermission(store, taskId, "read-only");
  expect(() => apply([taskId], "full")).toThrow(/只读/);
});

it("applies ordinary desktop defaults only to new personal work", async () => {
  permission("standard");
  const create = (person: boolean) => host.tasks.createTask({ workspaceId: ws.id, title: "本机工作", firstSession: { profileId: "local", text: "执行" } }, undefined, undefined, person);
  const { session } = await create(true);
  expect(session?.options).toMatchObject({ executionMode: "standard", permission: "workspace-write" });
  expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
  expect((await create(false)).session?.options.executionMode).toBeUndefined();
});

it("keeps channel preferences and old presets out of the ordinary desktop session's grant", async () => {
  store.setKv("settings:model-prefs", JSON.stringify({ local: { permission: "full-auto", effort: "low" } }));
  store.setKv("settings:presets", JSON.stringify([{ id: "old", profileId: "local", name: "旧预设", options: { permission: "full-auto", model: "fake-model" } }]));
  expect(host.config.settings().modelPrefs.local).toEqual({ effort: "low" });
  expect(host.config.settings().presets[0]?.options).toEqual({ model: "fake-model" });
  host.config.updateSettings({ presets: [{ profileId: "local", name: "旧客户端", options: { model: "fake-model", permission: "full-auto" } }] });
  expect(JSON.parse(store.getKv("settings:presets")!.value)[0].options).toEqual({ model: "fake-model" });
  permission("read-only");
  const create = (options = {}) => host.tasks.createTask({ workspaceId: ws.id, firstSession: { profileId: "local", text: "查看", options } }, undefined, undefined, true);
  const count = store.listTasks().length;
  await expect(create({ permission: "full-auto" })).rejects.toThrow(/超出|更严格/);
  expect(store.listTasks()).toHaveLength(count);
  const { session } = await create();
  await wait(session!.id);
  expect(session!.options).toMatchObject({ permission: "read-only", executionMode: "read-only" });
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "never" });
  expect(() => host.sessions.updateSessionOptions(session!.id, { permission: "full-auto" })).toThrow(/超出|更严格/);
  const reset = await host.sessions.updateSessionOptions(session!.id, { permission: null });
  expect(reset.options).toMatchObject({ permission: "read-only", executionMode: "read-only" });
  await expect(host.tasks.addSession(session!.taskId!, { profileId: "local", options: { permission: "workspace-write" } }, undefined, undefined, true)).rejects.toThrow(/超出|更严格/);
  expect(store.listSessions({ taskId: session!.taskId! })).toHaveLength(1);
});

it("can narrow a standard session but not turn a model or approval choice into full access", async () => {
  permission("standard");
  const { session } = await host.tasks.createTask({ workspaceId: ws.id, firstSession: { profileId: "local", text: "测试" } }, undefined, undefined, true);
  await wait(session!.id);
  for (const permission of ["ask", "on-request", "auto-review", "full-auto"]) {
    expect(() => host.sessions.updateSessionOptions(session!.id, { permission })).toThrow(/超出|更严格/);
  }
  const strict = await host.sessions.updateSessionOptions(session!.id, { permission: "read-only" });
  expect(strict.options.executionMode).toBe("read-only");
  expect(() => host.sessions.updateSessionOptions(session!.id, { permission: null })).toThrow(/重新核对/);
  const executionRevision = host.tasks.executionSetting(session!.taskId!).revision;
  const restored = await host.sessions.updateSessionOptions(session!.id, { permission: "workspace-write", executionRevision });
  expect(restored.options.executionMode).toBe("standard");
  permission("read-only");
  const changed = await host.sessions.updateSessionOptions(session!.id, { model: "fake-slow" });
  expect(changed.options).toMatchObject({ executionMode: "standard", permission: "workspace-write" });
});

it("rejects a device's new session and existing sends and keeps duty off the desktop's grant", async () => {
  const { s, taskId } = await dispatch("device");
  apply([taskId], "full");
  const device = (raw: object) => operate(host, { workspaceId: ws.id, profileId: "local", mode: "personal", rights: ["send", "create", "dispatch", "upload"] },
    "isolated-device", { requestId: randomUUID(), text: "hello", ...raw }, () => {});
  await expect(device({ op: "start", taskId, profileId: "local" })).rejects.toThrow(/电脑端/);
  await expect(device({ op: "send", sessionId: s.id })).rejects.toThrow(/电脑端/);
  expect(store.listSessions({ taskId })).toHaveLength(1);
  const id = host.duty.create({ title: "自动续工", enabled: false, schedule: { every: 60 },
    action: { kind: "session", profileId: "local", prompt: "重新执行", taskId } }).items[0]!.id;
  host.duty.runNow(id);
  await vi.waitFor(() => expect(host.duty.runs().find(r => r.itemId === id)?.summary).toContain("值守不能沿用"));
  expect(store.listSessions({ taskId })).toHaveLength(1);
});

it("rechecks every write card if project settings change during model selection", async () => {
  const original = host.config.resolveDispatchPermission.bind(host.config);
  const lookup = vi.spyOn(host.config, "resolveDispatchPermission").mockImplementation(async (...args) => {
    if (args[1] === "read-only") permission("read-only");
    return original(...args);
  });
  try {
    await expect(host.taskPlans.propose(main.id, { summary: "核对计划", tasks: [
      { title: "先选的卡", permission: "workspace-write" }, { title: "后选的卡", permission: "read-only" },
    ] })).rejects.toThrow(/执行权限/);
    expect(snapshot().cards).toEqual([]);
  } finally { lookup.mockRestore(); }
});

it("refuses to use a Bot's stale project authorization at the second lookup and at a pending command", async () => {
  permission("standard");
  const bot = host.bots.save({ name: "项目开发", purpose: "开发", memory: "", enabled: true, workspaceId: ws.id, profileId: "local",
    model: "fake-model", executionMode: "standard", assignmentPolicy: { mode: "project", workspaceIds: [ws.id] } });
  const assign = { holderBotId: bot.id, holderReason: "测试" };
  const allow = (on: boolean) => host.bots.save({ changes: { assignmentPolicy: { mode: "project", workspaceIds: on ? [ws.id] : [] } } }, bot.id);
  const original = host.taskPlans.holderExecutor.bind(host.taskPlans);
  let calls = 0;
  const holder = vi.spyOn(host.taskPlans, "holderExecutor").mockImplementation(async (...args) => {
    if (++calls === 2) allow(false);
    return original(...args);
  });
  try {
    await expect(dispatch("stale", assign)).rejects.toThrow(/授权/);
    expect(snapshot().cards).toEqual([]);
  } finally { holder.mockRestore(); }
  allow(true);
  const { s } = await dispatch("pending", assign);
  await host.sessions.sendMessage(s.id, "[[shell: echo requested]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("awaiting-approval"));
  const item = store.listItems(s.id).find(row => row.type === "approval");
  allow(false);
  await expect(host.sessions.respondApproval(s.id, item!.approvalId, "accept")).rejects.toThrow(/授权|接单权限/);
  await host.sessions.respondApproval(s.id, item!.approvalId, "decline");
  await wait(s.id);
  expect(store.getItem(item!.id)).toMatchObject({ state: "declined" });
});

it.each([undefined, "旧的未确认回执"])("reconciles an interrupted start without redispatching before an explicit retry (%s)", async error => {
  const card = store.createTask({ title: "冷恢复", workspaceId: ws.id, topicId: lead.topicId, managerTaskId: lead.id, column: "todo" });
  setTaskExecutionPermission(store, card.id, "workspace-write");
  const key = "taskplans.pending-starts";
  const row = { taskId: card.id, managerTaskId: lead.id, rootTaskId: lead.id, planId: "old", profileId: "local", text: "人工核对", dependsOn: [],
    options: { permission: "workspace-write" }, starting: true, error };
  store.setKv(key, JSON.stringify({ [card.id]: row }));
  expect(apply([card.id], "standard").pending?.ids).toEqual([card.id]);
  await host.taskPlans.startReady();
  await vi.waitFor(() => expect(snapshot().pending).toBeUndefined());
  expect(host.taskPlans.pendingStartError(card.id)).toContain("回执");
  expect(snapshot().cards[0]?.mode).toBe("standard");
  host.taskPlans.forgetPendingHolderPermission(card.id);
  await host.taskPlans.startReady();
  const queue = JSON.parse(store.getKv(key)!.value)[card.id];
  expect(queue.starting).toBeUndefined();
  expect(queue.options.permission).toBeUndefined();
  expect(queue.error).toContain("回执");
  expect(store.listSessions({ taskId: card.id })).toHaveLength(0);
});

it("waits for a native stop receipt before reporting the network change", async () => {
  permission("standard");
  const { taskId, s } = await dispatch("stopping", { networkAccess: true });
  const stopping = "execution.stopping:" + s.id;
  store.setKv(stopping, "unconfirmed");
  expect(() => host.tasks.setNetworkAccess(taskId, false)).toThrow(/运行/);
  expect(host.tasks.networkAccess(taskId).enabled).toBe(true);
  expect(snapshot().cards[0]?.busy).toBe(true);
  store.deleteKv(stopping);
  expect(host.tasks.setNetworkAccess(taskId, false).enabled).toBe(false);
});

it("does not let a single-card action undo a different card and keeps a network grant while a background job is live", async () => {
  const a = await dispatch("A", { networkAccess: true });
  const b = await dispatch("B");
  apply([a.taskId], "standard");
  const other = access().view(b.taskId);
  expect(other.cards.map(c => c.id)).toEqual([b.taskId]);
  expect(other.last).toBeUndefined();
  expect(() => access().change(b.taskId, { action: "undo", revision: other.revision })).toThrow(/只调整本卡/);
  const at = new Date().toISOString();
  store.appendItem({ id: "job", sessionId: a.s.id, createdAt: at, type: "background", taskId: "job", command: "mock", state: "running", startedAt: at });
  expect(() => host.tasks.setNetworkAccess(a.taskId, false)).toThrow(/运行/);
  expect(host.tasks.networkAccess(a.taskId).enabled).toBe(true);
});

it("prevents a batch from raising a holder beyond its approved project scope", async () => {
  permission("standard");
  const bot = host.bots.save({ name: "受限开发", purpose: "复核", memory: "", enabled: true, workspaceId: ws.id, profileId: "local",
    model: "fake-model", executionMode: "standard", assignmentPolicy: { mode: "project", workspaceIds: [ws.id] } });
  const a = await dispatch("held", { holderBotId: bot.id, holderReason: "test" });
  const chatOnly = host.bots.save({ changes: { model: "fake-model" } }, bot.id);
  expect(chatOnly.assignmentPolicy).toEqual(bot.assignmentPolicy);
  const b = await dispatch("other");
  expect(() => apply([b.taskId, a.taskId], "full")).toThrow(/执行授权|执行权限/);
  expect(snapshot().cards.every(c => c.mode === "standard")).toBe(true);
  expect(store.getSession(a.s.id)?.options.permission).toBe("workspace-write");
  apply([a.taskId], "limited");
  store.updateTask(a.taskId, { managerTaskId: null });
  store.updateTask(a.taskId, { managerTaskId: lead.id });
  await expect(host.tasks.addSession(a.taskId, { profileId: "local", text: "不应恢复" })).rejects.toThrow(/授权已失效/);
  expect(store.listSessions({ taskId: a.taskId })).toHaveLength(1);
});
