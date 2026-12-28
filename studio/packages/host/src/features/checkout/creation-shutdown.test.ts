import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { startHostServer } from "../../http/server.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import { Store } from "../../store/store.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import * as forks from "./fork-worktree.js";
import { recordedWorktrees } from "./registry.js";
import { writeWorktreeSettings } from "./settings.js";

const profiles: ModelProfile[] = [{ id: "mock", label: "Test", runtime: "codex", provider: "amo-ds", model: "ds-model" }];
let root: string, store: Store, servers: FakeServers, host: HostService, project: Workspace;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { cwd: project.path, windowsHide: true, encoding: "utf8" }).trim();

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-create-stop-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  const path = join(root, "repo");
  mkdirSync(path);
  project = store.addWorkspace({ name: "app", path });
  git("init", "-qb", "main");
  writeFileSync(join(path, "readme.txt"), "base");
  git("add", ".");
  git("commit", "-qm", "base");
  writeWorktreeSettings(store, { startFromRemote: false, projects: { [project.id]: { checkoutMode: "sparse" } } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

function pauseAfterCheckout() {
  const created = latch(), resume = latch();
  const create = forks.createForkWorktree;
  let checkout: string | undefined;
  vi.spyOn(forks, "createForkWorktree").mockImplementationOnce(async (...args) => {
    const tree = await create(...args);
    checkout = tree.checkout;
    created.resolve();
    await resume.promise;
    return tree;
  });
  return { created: created.promise, resume: resume.resolve, check() {
    expect(checkout).toBeDefined();
    expect(existsSync(checkout!)).toBe(false);
    expect(recordedWorktrees(store)).toEqual([]);
    expect(git("branch", "--list")).toBe("* main");
    expect(git("worktree", "list", "--porcelain")).not.toContain("-amo-");
  } };
}

async function stopDuringCheckout(resume: () => void) {
  let closed = false;
  const stopping = host.stopWorkflows().then(() => { closed = true; });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
  } finally {
    resume();
    await stopping;
  }
}

it("waits for cleanup when the first task creation client disconnects before registration", async () => {
  const http = await startHostServer({ service: host, token: "local", port: 0 });
  const gate = pauseAfterCheckout(), client = new AbortController();
  const request = fetch(http.url + "/api/tasks", {
    method: "POST", headers: { authorization: "Bearer local", "content-type": "application/json" }, signal: client.signal,
    body: JSON.stringify({ title: "首次检出", workspaceId: project.id, worktree: { sparse: true }, firstSession: { profileId: "mock" } }),
  }).then(async reply => { throw new Error(await reply.text()); }, error => { if (!client.signal.aborted) throw error; });
  try {
    await Promise.race([gate.created, request]);
    client.abort();
    await request;
    expect(host.worktrees.keepsHostAlive).toBe(true);
    await stopDuringCheckout(gate.resume);
    gate.check();
    expect(store.listTasks().filter(task => task.workspaceId === project.id)).toEqual([]);
  } finally {
    client.abort();
    gate.resume();
    await Promise.allSettled([request, http.close()]);
  }
}, 30_000);

it.each(["fork", "switch", "bot"] as const)("keeps the store open for %s rollback after the tree is created", async kind => {
  const task = store.createTask({ title: "执行", workspaceId: project.id, column: "doing" });
  const gate = pauseAfterCheckout();
  let originalCwd: string | undefined;
  const submit = async () => {
    if (kind === "bot") {
      const bot = host.bots.save({ name: "核对员", profileId: "mock", purpose: "Review", memory: "", workspaceId: project.id, enabled: true });
      const id = "retry";
      await host.bots.request(bot.id, { id, text: "检查结果" });
      await vi.waitFor(() => expect(host.bots.requests(null)[0]?.status).toBe("completed"), { timeout: 5000 });
      store.db.prepare("INSERT INTO studio_bot_workers (request_id, task_id) VALUES (?, ?)").run(id, task.id);
      return host.bots.worker(id, { workspaceId: project.id, title: "重试", text: "重新执行", link: () => {} });
    }
    const caller = await host.tasks.addSession(task.id, { profileId: "mock" });
    if (kind === "switch") {
      originalCwd = caller.cwd;
      await host.sessions.queueWorktreeSwitch(caller.id, { checkout: "sparse", branch: "main" });
      await gate.created;
      return caller;
    }
    const now = new Date().toISOString();
    const turn = store.appendItem({ id: "i-fork", sessionId: caller.id, createdAt: now, type: "turn", turnId: "turn", state: "completed", startedAt: now });
    return host.sessions.fork(caller.id, undefined, { turnItemId: turn.id, newWorktree: true });
  };
  const operation = submit();
  try {
    await Promise.race([gate.created, operation]);
    const result = operation.then(() => "", e => String(e));
    await stopDuringCheckout(gate.resume);
    if (kind !== "switch") expect(await result).toMatch(/关闭/);
    else {
      const [session] = store.listSessions({ taskId: task.id });
      expect(store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + session!.id)).toBeUndefined();
      expect(session!.cwd).toBe(originalCwd);
    }
    gate.check();
  } finally { gate.resume(); await operation.catch(() => {}); }
}, 30_000);

it("stops before registering a dispatch whose sparse preflight finished during shutdown", async () => {
  const topic = host.topics.createTopic({ title: "工作树" });
  const lead = store.createTask({ title: "主控", workspaceId: project.id, topicId: topic.id, lead: true });
  const caller = bindLeadFixture(host, store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "mock",
    workspaceId: project.id, title: "", status: "idle", writer: "workbench", runtimeRef: "lead" }));
  const now = new Date().toISOString();
  store.appendItem({ id: "lead-turn", sessionId: caller.id, type: "turn", turnId: "lead-turn", state: "running", createdAt: now, startedAt: now });
  const trees = host.taskPlans.worktrees, ready = latch(), release = latch();
  trees.startLeadTree(lead.id);
  const prepare = trees.preflightDispatch.bind(trees);
  vi.spyOn(trees, "preflightDispatch").mockImplementationOnce(async (...args) => {
    const verify = await prepare(...args);
    ready.resolve();
    await release.promise;
    return verify;
  });
  const proposal = host.taskPlans.propose(caller.id, { summary: "读取说明", tasks: [{ title: "执行", requiredPaths: ["readme.txt"] }] });
  try {
    await Promise.race([ready.promise, proposal]);
    const failure = expect(proposal).rejects.toThrow(/关闭/);
    await stopDuringCheckout(release.resolve);
    await failure;
    expect(store.listTaskPlans()).toEqual([]);
    expect(store.listTasks().filter(task => task.managerTaskId === lead.id)).toEqual([]);
  } finally { release.resolve(); await proposal.catch(() => {}); }
}, 30_000);
