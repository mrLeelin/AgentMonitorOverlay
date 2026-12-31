import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { BOT_COMMISSION_PREFIX } from "../../store/kv-keys.js";
import { enableLeadTree } from "../../store/lead-tree.js";
import { Store } from "../../store/store.js";
import { RESULTS_KEY } from "../../store/task-results.js";
import { leadTreeKey, TASK_WORKTREE_PREFIX } from "../../store/task-worktree.js";
import { rememberDirectWorktree, worktreeId } from "../checkout/registry.js";
import { readWorktreeSettings, writeWorktreeSettings } from "../checkout/settings.js";
import { git } from "../repository/git.js";
import { ResponsibilitySnapshot } from "../responsibility/service.js";
import { archiveBotTree, botArchiveDirectory } from "../checkout/bot-archive.js";
import { assertBotTreeAvailable, botDeliverySource, registerBotDelivery } from "../checkout/bot-delivery-state.js";
import { previewLocalApply } from "../checkout/local-apply.js";

const day = 86400000, now = Date.now(), due = now + 3 * day;
const dispose: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of dispose.splice(0)) await close();
});

async function fixture(lead = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-bot-cleanup-")));
  const store = new Store(join(root, "studio.db")), servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  dispose.push(async () => { await host.worktrees.shutdown(); await servers.close(); store.close(); removeTempDir(root); });
  const project = join(root, "project"), id = "checkout-aaa92c8b-b431-498c-b9a6-4917fa5a022f";
  const directory = join(root, "project-amo-" + id), cwd = join(directory, "worktree");
  mkdirSync(project);
  writeFileSync(join(project, ".gitignore"), "output/\n");
  writeFileSync(join(project, "src.txt"), "base");
  await git(project, ["init", "-qb", "main"]);
  await git(project, ["add", "."]);
  await git(project, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "base"]);
  const baseCommit = (await git(project, ["rev-parse", "HEAD"])).trim();
  await git(project, ["worktree", "add", "--detach", cwd, baseCommit]);
  const ws = store.addWorkspace({ path: project, name: "任务开发" });
  const task = store.createTask({ title: "开发任务", column: "done", workspaceId: ws.id, lead, ...(lead && { leadMode: "local" as const }) });
  if (!lead) store.setKv(BOT_COMMISSION_PREFIX + task.id, "1");
  const attach = (taskId: string) => store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null, cwd });
  const managed = TASK_WORKTREE_PREFIX + leadTreeKey(task.id, ws.id);
  if (lead) {
    enableLeadTree(store, task.id);
    store.setKv(managed, JSON.stringify({ id, workspaceId: ws.id, baseCommit, mode: "full", target: { id, cwd, baseCommit }, ready: true, prerequisites: [], receipts: [] }));
  }
  rememberDirectWorktree(store, { checkout: cwd, directory, cwd, baseCommit }, ws, task.id, lead ? "lead" : "task");
  registerBotDelivery(store, task.id);
  const session = attach(task.id);
  async function deliver(discard = false) {
    const source = botDeliverySource(store, task, session)!;
    const resultId = "r1";
    const { digest } = await previewLocalApply(source);
    await archiveBotTree(store, cwd, task.id, resultId, project, baseCommit);
    const archiveDirectory = botArchiveDirectory(store, cwd)!;
    store.setKv(RESULTS_KEY + task.id, JSON.stringify([{ id: resultId, taskId: task.id, sessionId: session.id, state: discard ? "manual" : "accepted",
      reviewedBy: "user", createdAt: new Date(now).toISOString(), summary: "已验证", updatedAt: new Date(now).toISOString(),
      botDelivery: { status: discard ? "discarded" : "adopted", digest, archiveDirectory } }]));
    return archiveDirectory;
  }
  const run = (ms = due) => host.worktrees.runAutoCleanup("schedule", ms);
  return { host, store, project, cwd, baseCommit, task, session, ws, managed, attach, deliver, run };
}

it("never applies ordinary merged, unchanged or inactivity rules to a robot checkout without a user decision", async () => {
  const { host, task, store, cwd } = await fixture();
  await host.tasks.archiveTask(task.id);
  const settings = readWorktreeSettings(store);
  writeWorktreeSettings(store, { ...settings, cleanup: { ...settings.cleanup, deleteOnSessionDelete: true, deleteInactive: true, deleteCompleted: true,
    completedDays: 0, deleteMerged: true, deleteUnchanged: true, keepDirty: "tracked" } });
  store.setKv(RESULTS_KEY + task.id, JSON.stringify([{ id: "automatic", state: "delivered" }]));
  for (const trigger of ["schedule", "manual", "session-deleted", "completed"] as const) {
    expect((await host.worktrees.runAutoCleanup(trigger, now + 90 * day)).removed).toEqual([]);
  }
  expect(existsSync(cwd)).toBe(true);
  expect(await host.worktrees.list()).toMatchObject([{ state: "blocked", reclaimAt: null }]);
  const [entry] = await host.worktrees.list();
  await expect(host.worktrees.remove(entry!.id)).rejects.toThrow("交付流程");
  await expect(host.worktrees.queueRemoval(entry!.id, { head: entry!.head })).rejects.toThrow("交付流程");
}, 30000);

it.each([false, true])("archives a quiet completed assignment and removes only its delivered checkout at 72h (lead: %s)", async lead => {
  const { host, store, cwd, session, task, ws, managed, run, deliver, attach, project, baseCommit } = await fixture(lead);
  const child = lead && store.createTask({ title: "下级", managerTaskId: task.id, workspaceId: ws.id, column: "done" });
  const helper = child && attach(child.id);
  writeFileSync(join(cwd, "src.txt"), "done");
  mkdirSync(join(cwd, "output"));
  writeFileSync(join(cwd, "output", "result.html"), "game");
  const saved = await deliver(!lead);
  expect(await host.worktrees.list()).toMatchObject([{ kind: lead ? "lead" : "task", reclaimAt: new Date(due).toISOString() }]);
  expect((await run(due - 1)).removed).toEqual([]);
  expect(store.getSession(session.id)?.archivedAt).toBeNull();
  const result = await run();
  expect(result.errors).toEqual([]);
  expect(result.removed).toHaveLength(1);
  expect(existsSync(cwd)).toBe(false);
  expect(readFileSync(join(saved, "output", "result.html"), "utf8")).toBe("game");
  expect(readFileSync(join(saved, "src.txt"), "utf8")).toBe("done");
  expect(store.getTask(task.id)?.archivedAt).toBeNull();
  expect(store.getSession(session.id)?.archivedAt).toBeTruthy();
  expect(new ResponsibilitySnapshot(host).deliveries("task", task.id)).toMatchObject([{ id: "r1", botDelivery: { archiveDirectory: saved } }]);
  expect(() => assertBotTreeAvailable(store, task)).toThrow(/已回收/);
  if (helper) {
    expect(store.getSession(helper.id)?.archivedAt).toBeTruthy();
    expect(JSON.parse(store.getKv(managed)!.value)).toMatchObject({ manualRemovalHead: baseCommit });
  }
  expect((await git(project, ["rev-parse", `refs/amo/removed-worktrees/${worktreeId(cwd)}/${baseCommit}`])).trim()).toBe(baseCommit);
  expect((await run()).removed).toEqual([]);
}, 30000);

it("leaves a reopened, queued, externally occupied or staged delivery alone, including when only ignored files drift", async () => {
  const { host, store, task, cwd, session, ws, deliver, run, attach } = await fixture();
  mkdirSync(join(cwd, "output"));
  const file = join(cwd, "output", "evidence.txt");
  writeFileSync(file, "report");
  const saved = await deliver();
  const check = async () => {
    expect((await run()).removed).toEqual([]);
    expect(store.getTask(task.id)?.archivedAt).toBeNull();
    expect(store.getSession(session.id)?.archivedAt).toBeNull();
    expect(existsSync(cwd)).toBe(true);
  };
  store.updateTask(task.id, { column: "doing" });
  await check();
  store.updateTask(task.id, { column: "done" });
  store.updateSession(session.id, { status: "running" });
  await check();
  store.updateSession(session.id, { status: "idle" });
  store.setKv("execution.wait:" + task.id, "true");
  await check();
  store.deleteKv("execution.wait:" + task.id);
  const other = store.createTask({ title: "其他任务", workspaceId: ws.id });
  attach(other.id);
  await check();
  await host.tasks.archiveTask(other.id);
  writeFileSync(join(cwd, "src.txt"), "staged");
  await git(cwd, ["add", "src.txt"]);
  writeFileSync(join(cwd, "src.txt"), "base");
  await check();
  await git(cwd, ["add", "src.txt"]);
  writeFileSync(file, "newer");
  await check();
  writeFileSync(file, "report");
  writeFileSync(join(saved, "output", "evidence.txt"), "changed");
  await check();
}, 30000);

it("rechecks the decision if the assignment reopens while idle sessions are being archived", async () => {
  const { host, task, store, cwd, deliver, run } = await fixture();
  writeFileSync(join(cwd, "src.txt"), "delivery");
  await deliver();
  const archive = host.tasks.archiveSessions.bind(host.tasks);
  vi.spyOn(host.tasks, "archiveSessions").mockImplementationOnce(async sessions => {
    await archive(sessions);
    store.updateTask(task.id, { column: "doing" });
  });
  expect((await run()).removed).toEqual([]);
  expect(store.getTask(task.id)?.column).toBe("doing");
  expect(readFileSync(join(cwd, "src.txt"), "utf8")).toBe("delivery");
}, 30000);
