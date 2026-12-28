import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type ModelProfile, type Session, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { startHostServer } from "../../http/server.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { enableLeadTree } from "../../store/lead-tree.js";
import { recordedWorktrees, rememberDirectWorktree, rollbackDirectCheckout, worktreeId } from "../checkout/registry.js";
import { createForkWorktree } from "../checkout/fork-worktree.js";
import * as repository from "../repository/git.js";
import * as sparseState from "../checkout/sparse-state.js";
import { writeWorktreeSettings } from "../checkout/settings.js";

const profiles: ModelProfile[] = [{ id: "test", label: "Test", runtime: "codex", provider: "test", model: "fake-model" }];
let root: string, repo: string, project: Workspace, service: HostService, servers: FakeServers, store: Store;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { cwd, windowsHide: true, encoding: "utf8" }).trim();
const policy = { alwaysInclude: ["BUILDING.md"], groups: { 单测: ["src/app.ts", "tests"] }, preventWholeDirectory: ["data"] };
const tools = (session: Session) => amoToolsFor(service, { sessionId: session.id }).filter(t => t.name.startsWith("task_worktree_"));
const start = async (sparse?: boolean) => (await service.tasks.createTask({
  workspaceId: project.id, title: "运行测试", worktree: { sparse }, firstSession: { profileId: "test" },
})).session!;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-sparse-tools-"));
  repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  for (const file of ["AGENTS.md", "root.txt", "app/BUILDING.md", "app/src/app.ts", "app/src/[id].ts", "app/tests/unit.ts", "app/data/raw.txt", "app/foo.meta", "app/foo/item"]) {
    mkdirSync(join(repo, file, ".."), { recursive: true });
    writeFileSync(join(repo, file), file);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  project = store.addWorkspace({ name: "app", path: join(repo, "app") });
  writeWorktreeSettings(store, { startFromRemote: false, projects: { [project.id]: { checkoutMode: "sparse", sparsePolicy: policy } } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  service.taskPlans.stop();
  await servers.close();
  store.close();
  removeTempDir(root);
});

it("blocks work and delivery after an interrupted direct expansion while keeping recovery tools available", async () => {
  const session = await start(), task = store.getTask(session.taskId!)!;
  const { key, record } = recordedWorktrees(store)[0]!;
  const state = await sparseState.sparseState(record.checkout, undefined, true);
  const path = "src/app.ts", file = join(record.cwd, path);
  store.setKv(key, JSON.stringify({ ...record, sparseState: { ...record.sparseState, pendingPaths: [path] } }));
  await sparseState.writeSparseRules(state, new Set([...state.oldRules, "app/" + path]));
  unlinkSync(file);
  expect(() => service.worktrees.assertAvailable(record.cwd)).toThrow(/核对/);
  expect(() => service.taskPlans.worktrees.assertStartable(task.id, record.cwd)).toThrow(/核对/);
  await expect(service.taskPlans.worktrees.prepareDelivery(task, session)).rejects.toThrow(/核对/);
  expect(() => service.taskPlans.worktrees.verifyDelivery(task, session, undefined)).toThrow(/核对/);
  await expect(service.sessions.sendMessage(session.id, "读取文件")).rejects.toThrow(/核对/);
  const [row] = await service.worktrees.list(project.id);
  expect(row?.sparse?.pending).toBe(true);
  const inspect = tools(session).find(t => t.name === "task_worktree_preview")!;
  const retry = tools(session).find(t => t.name === "task_worktree_add_paths")!;
  expect(JSON.parse((await inspect.run({})).content[0]!.text).pending).toEqual([path]);
  expect((await retry.run({ paths: [path] })).isError).toBe(true);
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, readFileSync(join(project.path, path)));
  const repaired = await retry.run({ paths: [path] });
  expect(repaired.isError, repaired.content[0]?.text).not.toBe(true);
  expect(() => service.taskPlans.worktrees.assertStartable(task.id, record.cwd)).not.toThrow();
  expect(existsSync(state.pending)).toBe(false);
  expect(recordedWorktrees(store)[0]?.record.sparseState?.pendingPaths).toBeUndefined();
}, 30_000);

it("exposes repair pending paths in details preview when a direct tree has a stale journal without pendingPaths", async () => {
  const session = await start();
  const { record } = recordedWorktrees(store)[0]!;
  const [entry] = await service.worktrees.list(project.id);
  const first = await service.worktrees.previewSparse(entry!.id, { head: entry!.head, paths: ["src/app.ts"] });
  await service.worktrees.expandSparse(entry!.id, { head: entry!.head, paths: ["src/app.ts"], revision: first.revision });
  const state = await sparseState.sparseState(record.checkout, undefined, true);
  // Simulate a leftover journal without pendingPaths in KV.
  writeFileSync(state.pending, JSON.stringify({ head: state.head, original: state.raw }));
  expect(() => service.worktrees.assertAvailable(record.cwd)).toThrow(/核对|不符/);
  const scope = await service.worktrees.previewSparse(entry!.id, { head: entry!.head });
  expect(scope.pending).toEqual(["src/app.ts"]);
  const repair = await service.worktrees.previewSparse(entry!.id, { head: entry!.head, paths: scope.pending });
  await service.worktrees.expandSparse(entry!.id, { head: entry!.head, paths: scope.pending, revision: repair.revision });
  expect(existsSync(state.pending)).toBe(false);
  expect(() => service.worktrees.assertAvailable(record.cwd)).not.toThrow();
}, 30_000);

it("binds the details action to the original tree even when its only project member moves during preview", async () => {
  const home = join(root, "home");
  mkdirSync(home);
  const other = store.addWorkspace({ name: "home", path: home });
  const topic = store.createTopic({ title: "跨项目派工", workspaceIds: [other.id, project.id] });
  const trees = service.taskPlans.worktrees;
  const add = async (title: string) => {
    const lead = store.createTask({ title, topicId: topic.id, workspaceId: other.id, lead: true });
    enableLeadTree(store, lead.id);
    trees.assignLeadTree(lead.id, project.id, git(repo, "rev-parse", "HEAD"));
    const member = store.createTask({ title: "执行 " + title, workspaceId: project.id, managerTaskId: lead.id, topicId: topic.id });
    return { lead, member, target: (await trees.prepare(member.id))! };
  };
  const a = await add("A"), b = await add("B");
  const entry = (await service.worktrees.list(project.id)).find(row => row.taskId === a.lead.id)!;
  const input = { head: entry.head, paths: ["src/app.ts"] };
  const plan = await service.worktrees.previewSparse(entry.id, input);
  const resolve = trees.sparseContext.bind(trees);
  vi.spyOn(trees, "sparseContext").mockImplementationOnce(id => {
    const old = resolve(id);
    queueMicrotask(() => store.updateTask(a.member.id, { managerTaskId: b.lead.id }));
    return old;
  });
  await expect(service.worktrees.expandSparse(entry.id, { ...input, revision: plan.revision })).rejects.toThrow(/变化|归属/);
  expect(store.getTask(a.member.id)?.managerTaskId).toBe(b.lead.id);
  for (const { target } of [a, b]) expect(existsSync(join(target.cwd, "src/app.ts"))).toBe(false);
}, 30_000);

it("keeps a failed startup's registration and reports its recovery directory", async () => {
  await start();
  const { record } = recordedWorktrees(store)[0]!;
  const failed = await rollbackDirectCheckout(store, { ...record, async remove() { throw new Error("busy"); } }, new Error("未能启动会话"));
  expect(String(failed)).toContain("未能启动会话");
  expect(String(failed)).toContain(record.checkout);
  expect(recordedWorktrees(store)[0]?.record.rollbackBlocked).toBe(true);
  expect((await service.worktrees.list(project.id))[0]?.occupants.some(row => row.status.includes("未能安全回收"))).toBe(true);
}, 30_000);

it("reopens admission for a replacement Host without reviving old worktree requests", async () => {
  const session = await start();
  const cached = tools(session).find(t => t.name === "task_worktree_add_paths")!;
  const first = service;
  await first.stopWorkflows();
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  try {
    const args = { paths: ["src/app.ts"] };
    expect((await cached.run(args)).isError).toBe(true);
    await expect(first.taskPlans.worktrees.prepare(session.taskId!)).rejects.toThrow(/关闭/);
    expect(existsSync(join(session.cwd!, "src/app.ts"))).toBe(false);
    const reply = await tools(session).find(t => t.name === "task_worktree_add_paths")!.run(args);
    expect(reply.isError, reply.content[0]?.text).not.toBe(true);
    expect(existsSync(join(session.cwd!, "src/app.ts"))).toBe(true);
  } finally {
    await service.stopWorkflows();
  }
}, 30_000);

it.each(["pending", "rollback", "journal"] as const)("rechecks a late %s record before automatic cleanup", async mode => {
  const fork = await createForkWorktree(project.path, project.path, "main", undefined, { checkout: { kind: "sparse", referencedPaths: ["BUILDING.md"] } });
  rememberDirectWorktree(store, fork, project, undefined, "task");
  writeWorktreeSettings(store, { cleanup: { deleteUnchanged: true } });
  const { key, record } = recordedWorktrees(store)[0]!;
  const state = await sparseState.sparseState(record.checkout);
  let injected = false;
  const runGit = repository.git;
  vi.spyOn(repository, "git").mockImplementation(async (...args) => {
    const answer = await runGit(...args);
    if (!injected && args[1][0] === "rev-list" && args[1].includes("--count")) {
      injected = true;
      if (mode === "journal") writeFileSync(state.pending, JSON.stringify({ head: state.head, original: state.raw }));
      else store.setKv(key, JSON.stringify(mode === "pending" ? { ...record, sparseState: { ...record.sparseState, pendingPaths: ["tests"] } }
        : { ...record, rollbackBlocked: true }));
    }
    return answer;
  });
  const result = await service.worktrees.runAutoCleanup("manual");
  expect(injected).toBe(true);
  expect(result).toMatchObject({ checked: 1, removed: [], skipped: 1, errors: [] });
  expect(existsSync(join(record.cwd, "BUILDING.md"))).toBe(true);
  if (mode === "journal") unlinkSync(state.pending);
  else store.setKv(key, JSON.stringify(record));
  expect((await service.worktrees.runAutoCleanup("manual")).removed).toHaveLength(1);
}, 30_000);

it.each(["direct-mcp", "managed-http", "managed-details"] as const)("drains %s after Git writes even if the client disconnects during shutdown", async mode => {
  let pause!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { pause = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const trees = service.taskPlans.worktrees;
  const session = mode === "direct-mcp" ? await start() : undefined;
  const task = session ? store.getTask(session.taskId!)! : store.createTask({ title: "执行", workspaceId: project.id });
  if (!session) trees.assign(task, git(repo, "rev-parse", "HEAD"), [], undefined, ["BUILDING.md"]);
  const cwd = session?.cwd ?? (await trees.prepare(task.id))!.cwd;
  const http = session ? undefined : await startHostServer({ service, token: "local-test", port: 0 });
  const abort = new AbortController();
  const write = sparseState.writeSparseRules;
  vi.spyOn(sparseState, "writeSparseRules").mockImplementationOnce(async (...args) => {
    const finish = await write(...args);
    pause();
    await released;
    return finish;
  });
  const request = { paths: ["src/app.ts"] };
  const details = mode === "managed-details" ? (await service.worktrees.list(project.id))[0]! : undefined;
  const plan = details && await service.worktrees.previewSparse(details.id, { ...request, head: details.head });
  const result = session
    ? Promise.resolve(tools(session).find(t => t.name === "task_worktree_add_paths")!.run(request)).then(reply => { if (reply.isError) throw new Error(reply.content[0]?.text); })
    : fetch(http!.url + (details ? `/api/worktrees/${details.id}/sparse-expand` : `/api/tasks/${task.id}/worktree-paths`), { method: "POST", signal: abort.signal,
        headers: { authorization: "Bearer local-test", "content-type": "application/json" },
        body: JSON.stringify(details ? { ...request, head: details.head, revision: plan!.revision } : request) })
      .then(async reply => { if (!reply.ok) throw new Error(await reply.text()); })
      .catch(error => { if (!abort.signal.aborted) throw error; });
  let closed = false;
  try {
    await Promise.race([paused, result.then(() => { throw new Error("未到达写入核对阶段"); })]);
    expect(existsSync(join(cwd, "src/app.ts"))).toBe(true);
    expect(service.worktrees.keepsHostAlive).toBe(true);
    if (session) {
      const id = worktreeId(recordedWorktrees(store)[0]!.record.checkout), head = git(cwd, "rev-parse", "HEAD");
      await expect(service.worktrees.remove(id, { head })).rejects.toThrow(/检出/);
      await expect(service.worktrees.queueRemoval(id, { head })).rejects.toThrow(/检出/);
      expect(existsSync(join(cwd, "src/app.ts"))).toBe(true);
    }
    abort.abort();
    const shutdown = Promise.all([service.stopWorkflows(), http?.close()]).then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).toBe(false);
    release();
    await shutdown;
    await result;
    if (session) expect(recordedWorktrees(store)[0]?.record.sparseState).toMatchObject({ paths: ["src/app.ts"] });
    else expect(trees.sparseContext(task.id)?.needsCheck).toBe(false);
    expect(service.worktrees.keepsHostAlive).toBe(false);
    await expect(trees.expand(task.id, ["tests"])).rejects.toThrow(/关闭/);
  } finally {
    abort.abort();
    release();
    await Promise.allSettled([result, service.stopWorkflows(), http?.close()]);
  }
}, 30_000);

it("searches and previews a subproject without expanding it, then serializes additions and keeps local edits", async () => {
  const session = await start(), cwd = session.cwd!;
  const lookup = (op: string) => tools(session).find(t => t.name === "task_worktree_" + op)!;
  const expand = lookup("add_paths"), preview = lookup("preview"), search = lookup("search");
  expect(amoToolsFor(service, null).map(t => t.name)).not.toContain("task_worktree_search");
  expect(readFileSync(join(cwd, "BUILDING.md"), "utf8")).toBe("app/BUILDING.md");
  expect(existsSync(join(cwd, "..", "root.txt"))).toBe(false);
  const result = await search.run({ query: "unit.ts" });
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ matches: [{ path: "tests/unit.ts", state: "sparse" }] });
  const planned = await preview.run({ groups: ["单测"] });
  expect(JSON.parse(planned.content[0]!.text)).toMatchObject({ groups: ["单测"], files: 2 });
  expect(existsSync(join(cwd, "tests"))).toBe(false);
  writeFileSync(join(cwd, "BUILDING.md"), "staged");
  git(cwd, "add", "BUILDING.md");
  writeFileSync(join(cwd, "BUILDING.md"), "working");
  const before = git(cwd, "status", "--porcelain");
  const results = await Promise.all([expand.run({ groups: ["单测"] }), expand.run({ paths: ["src/[id].ts", "foo.meta"] })]);
  for (const reply of results) expect(reply.isError, reply.content[0]?.text).not.toBe(true);
  for (const name of ["src/[id].ts", "foo.meta", "tests/unit.ts", "src/app.ts"]) expect(existsSync(join(cwd, name)), name).toBe(true);
  expect(existsSync(join(cwd, "foo/item"))).toBe(false);
  expect(git(cwd, "status", "--porcelain")).toBe(before);
  expect(git(cwd, "show", ":app/BUILDING.md")).toBe("staged");
  expect(readFileSync(join(cwd, "BUILDING.md"), "utf8")).toBe("working");
  expect(recordedWorktrees(store)[0]?.record.sparseState?.pendingPaths).toBeUndefined();
  expect(git(repo, "status", "--porcelain")).toBe("");
}, 30_000);

it("lists the lead's tree, binds previews to the HEAD and selection, and exposes only read tools to its lead", async () => {
  const lead = store.createTask({ title: "主控", workspaceId: project.id, lead: true });
  enableLeadTree(store, lead.id);
  const trees = service.taskPlans.worktrees;
  trees.assignLeadTree(lead.id, project.id, git(repo, "rev-parse", "HEAD"));
  const target = (await trees.prepareLead(lead.id))!;
  const session = store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test",
    workspaceId: project.id, cwd: target.cwd, title: "主控", status: "idle", writer: "workbench", runtimeRef: null });
  expect(tools(session).map(t => t.name).sort()).toEqual(["task_worktree_preview", "task_worktree_search"]);
  const [entry] = await service.worktrees.list(project.id);
  expect(entry?.sparse).toEqual({ pending: false, shared: true });
  const { id, head } = entry!;
  const selection = { head, groups: ["单测"] };
  const preview = await service.worktrees.previewSparse(id, selection);
  expect(preview).toMatchObject({ files: 2, groups: ["单测"], appliedPaths: [] });
  expect((await service.worktrees.searchSparse(id, { head, query: "unit.ts" })).matches).toEqual([{ path: "tests/unit.ts", state: "sparse" }]);
  await expect(service.worktrees.expandSparse(id, { head, paths: ["src/[id].ts"], revision: preview.revision })).rejects.toThrow(/重新预览/);
  await expect(service.worktrees.previewSparse(id, { head: "a".repeat(40) })).rejects.toThrow(/变化/);
  expect(existsSync(join(target.cwd, "src"))).toBe(false);
  await expect(service.worktrees.expandSparse(id, { ...selection, revision: preview.revision })).resolves.toEqual({ ok: true });
  expect(readFileSync(join(target.cwd, "src/app.ts"), "utf8")).toBe("app/src/app.ts");
  expect(trees.sparseContext(lead.id)?.appliedPaths).toEqual(["src/app.ts", "tests"]);
  await expect(service.worktrees.expandSparse(id, { ...selection, revision: preview.revision })).rejects.toThrow(/重新预览/);
}, 30_000);

it("freezes the policy, refuses unsafe requests and cannot follow a session to the original project", async () => {
  const session = await start();
  const add = tools(session).find(t => t.name === "task_worktree_add_paths")!;
  writeWorktreeSettings(store, { startFromRemote: false, projects: { [project.id]: { checkoutMode: "full" } } });
  const prior = recordedWorktrees(store)[0]!.record;
  for (const args of [{}, { groups: ["constructor"] }, { paths: ["../root.txt"] }, { paths: ["data", "src/app.ts"] }]) {
    expect((await add.run(args)).isError).toBe(true);
  }
  expect(recordedWorktrees(store)[0]!.record).toEqual(prior);
  expect(existsSync(join(session.cwd!, "src/app.ts"))).toBe(false);
  store.updateSession(session.id, { cwd: project.path });
  expect((await add.run({ paths: ["src/app.ts"] })).isError).toBe(true);
  expect(tools(session)).toEqual([]);
  expect(existsSync(join(session.cwd!, "src/app.ts"))).toBe(false);
  const full = await start();
  expect(tools(full)).toEqual([]);
  expect(existsSync(join(full.cwd!, "data/raw.txt"))).toBe(true);
  expect(tools(await start(true)).map(t => t.name)).toContain("task_worktree_preview");
}, 30_000);
