import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { ModelProfile } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { holderSwitch, saveHolderSwitch } from "../../store/holder-switch.js";
import { Store } from "../../store/store.js";
import { rememberDirectWorktree } from "../checkout/registry.js";

// 换持卡人 on execution cards (Bot 持卡 step 2, 2026-12-11, plans/bot-card-holder.md).
const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
const bot = { profileId: "mock", purpose: "Review changes", memory: "", workspaceId: null, enabled: true };
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function start() {
  const root = mkdtempSync(join(tmpdir(), "amo-holder-test-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { host.duty.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  const path = join(root, "project");
  mkdirSync(path, { recursive: true });
  const workspace = host.projects.addWorkspace({ path });
  const first = host.bots.save({ ...bot, name: "甲", model: "a-model" });
  const second = host.bots.save({ ...bot, name: "乙", model: "b-model", effort: "high" });
  const { task, session } = await host.tasks.createTask({ title: "审核改动", executorBotId: first.id, workspaceId: workspace.id, firstSession: { profileId: "mock", text: "开始审核" } });
  await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"));
  const live = () => store.listSessions({ taskId: task.id }).filter((s) => !s.archivedAt);
  return { host, store, workspace, first, second, task, session: session!, live };
}

it("preserves removed holders' work, refuses stale confirmations and resumes only after handover", async () => {
  const { host, store, first, second, task, session } = await start();
  const preview = host.bots.removalPreview(first.id);
  expect(preview.cards).toMatchObject([{ id: task.id, lead: false, busy: false }]);
  await expect(host.bots.remove(first.id)).rejects.toThrow(/还负责/);
  store.updateTask(task.id, { title: "更新后的审核", column: "doing" });
  await expect(host.bots.remove(first.id, preview.revision)).rejects.toThrow(/重新核对/);
  const current = host.bots.removalPreview(first.id);
  store.updateSession(session.id, { status: "running" });
  await expect(host.bots.remove(first.id, current.revision)).rejects.toThrow(/运行/);
  store.updateSession(session.id, { status: "idle" });
  await host.bots.remove(first.id, current.revision);
  expect(store.getTask(task.id)).toMatchObject({ holderRemoved: true, holderBot: { id: first.id }, archivedAt: null, column: "doing" });
  await expect(host.sessions.sendMessage(session.id, "继续")).rejects.toThrow(/原负责人/);
  await host.botLeads.holders.request(task.id, { operationId: "removed-handoff", botId: second.id });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderBot?.id).toBe(second.id));
  expect(store.getTask(task.id)?.holderRemoved).toBeUndefined();
  expect(store.getSession(session.id)?.archivedAt).toBeTruthy();
});

it("retains switch instructions and resolves the uncommitted path list only for the new holder", async () => {
  const { host, store, second, task, session, workspace, live } = await start();
  execFileSync("git", ["init", "-q"], { cwd: workspace.path, windowsHide: true });
  for (let i = 0; i < 90; i++) writeFileSync(join(workspace.path, "unchanged-local-file-" + i + ".txt"), "local");
  await host.botLeads.holders.request(task.id, { operationId: "long-handoff", botId: second.id, summary: "仅核对，不提交。" });
  const next = await vi.waitFor(() => {
    const active = live()[0];
    if (!active || active.id === session.id || store.getTask(task.id)?.holderSwitch) throw new Error("waiting for handoff");
    return active;
  }, { timeout: 10_000 });
  const [row] = store.findItems(next.id, "user");
  expect(row).toMatchObject({ text: expect.stringContaining("仅核对，不提交。"), communication: { kind: "handoff" } });
  expect(row?.type === "user" && row.text).not.toContain("unchanged-local-file-89");
  expect(host.orchestration.readReply(next.id, row!.id).text).toContain("unchanged-local-file-89");
  expect(() => host.orchestration.readReply(session.id, row!.id)).toThrow();
}, 15_000);

it("keeps a holder handoff restartable when stopping during setup", async () => {
  const { host, store, second, task } = await start();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const launching = vi.spyOn(host.tasks, "startSession").mockImplementationOnce(async () => { await wait; throw new Error("shutdown"); });
  await host.botLeads.holders.request(task.id, { operationId: "handoff-stop", botId: second.id });
  const work = host.botLeads.flush();
  try {
    await vi.waitFor(() => expect(launching).toHaveBeenCalledOnce());
    const done = host.stopWorkflows();
    release();
    await Promise.all([work, done]);
    expect(holderSwitch(store, task.id)?.pending).toMatchObject({ operationId: "handoff-stop", state: "starting" });
  } finally { release(); }
});

it("switches an idle card in progress to the new Bot and starts it again with a handoff", async () => {
  const { host, store, first, second, task, session, live } = await start();
  expect(store.getTask(task.id)).toMatchObject({ column: "doing", holderBot: { id: first.id }, holderGeneration: 1 });
  const request = { operationId: "switch-1", botId: second.id, reason: "乙更熟这个工程", summary: "接着审核 src/" };
  expect((await host.botLeads.holders.request(task.id, request)).switch).toMatchObject({ state: "waiting", to: { id: second.id } });
  await vi.waitFor(() => expect(store.getTask(task.id)).toMatchObject({ holderBot: { id: second.id }, holderGeneration: 2, holderReason: "乙更熟这个工程", holderSource: "person" }));
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  expect(store.getSession(session.id)?.archivedAt).toBeTruthy();
  const [next] = live();
  expect(next).toMatchObject({ profileId: "mock", options: { model: "b-model", effort: "high" } });
  const opening = store.findItems(next!.id, "user").map((item) => item.type === "user" ? item.text : "").join("\n");
  expect(opening).toContain("换持卡人交接");
  expect(opening).toContain("接着审核 src/");
  // The old session spoke for 甲: it stays archived and cannot be forked.
  await expect(host.sessions.unarchive(session.id)).rejects.toThrow("之前的持卡人");
  await expect(host.sessions.fork(session.id)).rejects.toThrow();
  // Retrying the finished request returns the result instead of switching again.
  expect(await host.botLeads.holders.request(task.id, request)).toMatchObject({ generation: 2, holderBot: { id: second.id } });
  expect(live()).toHaveLength(1);
});

it("keeps the card's own checkout and retires even a session archived before the switch", async () => {
  const { host, store, workspace, second, task, session, live } = await start();
  const cwd = join(workspace.path, "isolated");
  mkdirSync(cwd);
  rememberDirectWorktree(store, { directory: workspace.path, checkout: cwd, cwd }, workspace, task.id, "task");
  store.updateSession(session.id, { cwd });
  const previous = await host.tasks.addSession(task.id, { profileId: "mock" });
  store.archiveSubtree(previous.id);
  await host.botLeads.holders.request(task.id, { operationId: "own-checkout", botId: second.id });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  expect(live()).toMatchObject([{ cwd }]);
  expect(store.getSession(previous.id)?.holderRetired).toBe(true);
  await expect(host.sessions.unarchive(previous.id)).rejects.toThrow("之前的持卡人");
  await expect(host.sessions.fork(previous.id)).rejects.toThrow();
  expect((await host.tasks.addSession(task.id, { profileId: "mock" })).cwd).toBe(cwd);
});

it("keeps the registered task checkout for manual starts after removing the holder, ignoring child forks", async () => {
  const { host, store, task, workspace, session } = await start();
  const cwd = join(workspace.path, "assigned");
  const branch = join(workspace.path, "child-fork");
  for (const path of [cwd, branch]) mkdirSync(path);
  rememberDirectWorktree(store, { directory: workspace.path, checkout: branch, cwd: branch }, workspace, task.id, "fork");
  rememberDirectWorktree(store, { directory: workspace.path, checkout: cwd, cwd }, workspace, task.id, "task");
  store.updateSession(session.id, { cwd });
  store.createSession({ ...session, id: undefined, kind: "fork", parentId: session.id, cwd: branch, runtimeRef: null });
  await host.botLeads.holders.request(task.id, { operationId: "off-with-checkout", botId: null });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  expect(store.getTask(task.id)?.holderBot).toBeUndefined();
  expect((await host.tasks.addSession(task.id, { profileId: "mock" })).cwd).toBe(cwd);
  expect((await host.tasks.addSession(task.id, { profileId: "mock" })).cwd).toBe(cwd);
});

it.each(["directory", "registration"])("refuses a manual start if the retired holder's checkout lost its %s", async (missing) => {
  const { host, store, task, workspace, session, live } = await start();
  const cwd = join(workspace.path, "unavailable");
  if (missing === "directory") rememberDirectWorktree(store, { directory: workspace.path, checkout: cwd, cwd }, workspace, task.id, "task");
  else mkdirSync(cwd);
  store.updateSession(session.id, { cwd });
  await host.botLeads.holders.request(task.id, { operationId: "off-before-restart", botId: null });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  await expect(host.tasks.addSession(task.id, { profileId: "mock" })).rejects.toThrow("独立工作树不可用");
  expect(live()).toEqual([]);
});

it("uses only a task registration when all former sessions were permanently removed", async () => {
  const { host, store, task, workspace, session } = await start();
  const cwd = join(workspace.path, "assigned");
  const fork = join(workspace.path, "child");
  for (const path of [cwd, fork]) mkdirSync(path);
  rememberDirectWorktree(store, { directory: workspace.path, checkout: fork, cwd: fork }, workspace, task.id, "fork");
  rememberDirectWorktree(store, { directory: workspace.path, checkout: cwd, cwd }, workspace, task.id, "task");
  store.updateSession(session.id, { cwd });
  await host.botLeads.holders.request(task.id, { operationId: "off-before-purge", botId: null });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  store.purge({ sessionIds: [session.id], taskIds: [], topicIds: [], workspaceIds: [] });
  expect((await host.tasks.addSession(task.id, { profileId: "mock" })).cwd).toBe(cwd);
});

it("keeps the old holder if its recorded checkout is no longer available", async () => {
  const { host, store, workspace, first, second, task, session, live } = await start();
  const cwd = join(workspace.path, "missing");
  rememberDirectWorktree(store, { directory: workspace.path, checkout: cwd, cwd }, workspace, task.id, "task");
  store.updateSession(session.id, { cwd });
  await host.botLeads.holders.request(task.id, { operationId: "missing-checkout", botId: second.id });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toMatchObject({ state: "failed", error: expect.stringContaining("独立工作树不可用") }));
  expect(store.getTask(task.id)?.holderBot?.id).toBe(first.id);
  expect(live()).toMatchObject([{ id: session.id }]);
});

it("waits for the running turn to end before switching", async () => {
  const { host, store, second, task, session, live } = await start();
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "running" }) });
  const view = await host.botLeads.holders.request(task.id, { operationId: "wait", botId: second.id });
  expect(view.switch?.state).toBe("waiting");
  expect(view.blockers.length).toBeGreaterThan(0);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(store.getTask(task.id)?.holderGeneration).toBe(1);
  expect(store.getTask(task.id)?.holderSwitch).toMatchObject({ state: "waiting" });
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "idle" }) });
  await vi.waitFor(() => expect(store.getTask(task.id)).toMatchObject({ holderBot: { id: second.id }, holderGeneration: 2 }));
  await vi.waitFor(() => expect(live()).toHaveLength(1));
  expect(live()[0]!.id).not.toBe(session.id);
});

it("cancels a waiting switch", async () => {
  const { host, store, first, second, task, session } = await start();
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "running" }) });
  await host.botLeads.holders.request(task.id, { operationId: "cancel-me", botId: second.id });
  await expect(host.botLeads.holders.request(task.id, { operationId: "another", botId: second.id })).rejects.toThrow("先取消");
  expect(host.botLeads.holders.cancel(task.id, { operationId: "cancel-me" }).switch).toBeUndefined();
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "idle" }) });
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(store.getTask(task.id)).toMatchObject({ holderBot: { id: first.id }, holderGeneration: 1 });
  expect(store.getSession(session.id)?.archivedAt).toBeFalsy();
});

it("retargets a card waiting in the start queue without starting it", async () => {
  const { host, store, workspace, first, second } = await start();
  // A dispatched card that has not started: held by 甲, waiting for its prerequisite.
  const task = host.tasks.createTaskRecord({ title: "排队的卡", workspaceId: workspace.id });
  store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify(host.tasks.botExecutor(first.id, "lead")));
  const live = () => store.listSessions({ taskId: task.id }).filter((s) => !s.archivedAt);
  const blocker = host.tasks.createTaskRecord({ title: "前置", workspaceId: workspace.id });
  const queued = { taskId: task.id, planId: "plan", managerTaskId: null, dependsOn: [blocker.id], profileId: "mock", text: "等前置", options: { model: "a-model" } };
  store.setKv("taskplans.pending-starts", JSON.stringify({ [task.id]: queued }));
  await host.botLeads.holders.request(task.id, { operationId: "queued", botId: second.id });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderGeneration).toBe(2));
  const entry = JSON.parse(store.getKv("taskplans.pending-starts")!.value)[task.id];
  expect(entry).toMatchObject({ profileId: "mock", options: { model: "b-model", effort: "high" }, text: "等前置" });
  expect(live()).toEqual([]);
});

it("takes the Bot off a card and keeps counting its generation", async () => {
  const { host, store, task, session, live } = await start();
  await host.botLeads.holders.request(task.id, { operationId: "off", botId: null, reason: "人自己来" });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderBot).toBeUndefined());
  expect(holderSwitch(store, task.id)).toMatchObject({ generation: 2, retired: [session.id], done: "off" });
  expect(live()).toEqual([]);
  expect(() => host.orchestration.submit(session.id, "旧会话交付", "已核对", { acceptanceChecks: [{ criterion: "旧会话", status: "verified", detail: "已核对" }] })).toThrow();
  await expect(host.botLeads.holders.request(task.id, { operationId: "off-again", botId: null })).rejects.toThrow("没有持卡 Bot");
});

it("finishes a switch that stopped before the new holder's session started", async () => {
  const { host, store, second, task, session, live } = await start();
  // Host stopped right after the switch's transaction: holder rewritten, old session archived, new one not started.
  const executor = host.tasks.botExecutor(second.id, "person", 2);
  store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify(executor));
  store.archiveSubtree(session.id);
  saveHolderSwitch(store, { taskId: task.id, generation: 2, retired: [session.id], done: "crash", pending: {
    operationId: "crash", botId: second.id, to: executor.bot, state: "starting", requestedAt: new Date().toISOString(), handoff: "换持卡人交接：继续审核",
  } });
  await host.botLeads.flush();
  await vi.waitFor(() => expect(live()).toHaveLength(1));
  expect(live()[0]).toMatchObject({ options: { model: "b-model" } });
  await vi.waitFor(() => expect(store.getTask(task.id)?.holderSwitch).toBeUndefined());
  await host.botLeads.flush();
  expect(live()).toHaveLength(1);
});

it("recovers the empty replacement session and delivers the handoff exactly once across repeated restarts", async () => {
  const { host, store, second, task, session, live } = await start();
  const executor = host.tasks.botExecutor(second.id, "person", 2);
  store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify(executor));
  store.archiveSubtree(session.id);
  const target = await host.tasks.addSession(task.id, { profileId: "mock" });
  const pending = { operationId: "empty", botId: second.id, to: executor.bot, state: "starting" as const, requestedAt: new Date().toISOString(), handoff: "接着做上一个 Bot 的审核" };
  const record = { taskId: task.id, generation: 2, retired: [session.id], done: "empty", pending };
  saveHolderSwitch(store, record);
  await host.botLeads.flush();
  await vi.waitFor(() => expect(holderSwitch(store, task.id)?.pending).toBeUndefined());
  // The same recovery after delivery, before clearing the pending switch.
  saveHolderSwitch(store, { ...record, pending: { ...pending, sessionId: target.id } });
  await host.botLeads.flush();
  await vi.waitFor(() => expect(holderSwitch(store, task.id)?.pending).toBeUndefined());
  expect(live().map((s) => s.id)).toEqual([target.id]);
  expect(store.findItems(target.id, "user").filter((it) => it.type === "user" && it.text.includes(pending.handoff))).toHaveLength(1);
});

it("records the person's model change on a held card without changing its holder", async () => {
  const { host, store, first, task, session } = await start();
  await host.sessions.updateSessionOptions(session.id, { model: "other-model" });
  expect(store.getTask(task.id)).toMatchObject({
    holderBot: { id: first.id }, holderGeneration: 1,
    modelOverride: { from: { profileId: "mock", model: "a-model" }, to: { profileId: "mock", model: "other-model" } },
  });
  await host.sessions.updateSessionOptions(session.id, { model: "a-model" });
  expect(store.getTask(task.id)?.modelOverride).toBeUndefined();
});

it("refuses a switch the card cannot take", async () => {
  const { host, store, workspace, first, second, task } = await start();
  await expect(host.botLeads.holders.request(task.id, { operationId: "same", botId: first.id })).rejects.toThrow("已经持有");
  await expect(host.botLeads.holders.request(task.id, { operationId: "", botId: second.id })).rejects.toThrow("operationId");
  // 乙 leads the card's direct manager.
  const manager = host.tasks.createTaskRecord({ title: "主控", workspaceId: workspace.id, lead: true }, (created) => {
    new BotLeadStore(store).appoint(created.id, second.id, { name: "乙", purpose: bot.purpose, profileId: "mock", runtime: "codex", options: { permission: "read-only" } }, { kind: "manual" }, "", "appoint");
  });
  store.updateTask(task.id, { managerTaskId: manager.id });
  await expect(host.botLeads.holders.request(task.id, { operationId: "manager", botId: second.id })).rejects.toThrow("直属主控");
  store.updateTask(task.id, { managerTaskId: null, column: "review" });
  await expect(host.botLeads.holders.request(task.id, { operationId: "review", botId: second.id })).rejects.toThrow("待验收");
  expect(holderSwitch(store, task.id)).toBeUndefined();
});
