import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { UnityRecordError } from "../../store/review-checkouts.js";
import { git } from "../repository/git.js";
import { rememberDirectWorktree, worktreeId } from "../checkout/registry.js";
import { baselineKey } from "../checkout/git-baselines.js";

vi.mock("../repository/git.js", { spy: true });

it("lists an existing Git baseline separately and rejects direct, forced and background deletion", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-worktrees-baseline-")));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    await git(repo, ["init", "-qb", "main"]);
    await git(repo, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
    const workspace = store.addWorkspace({ name: "Git 项目", path: repo });
    const volume = "a".repeat(64), head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const key = baselineKey(store, join(repo, ".git"), { id: volume }), generation = "89247270-f54e-4929-91aa-7f41d7e414de";
    const createdAt = Date.parse("2026-12-29T14:39:41Z");
    store.setKv("refs.git-baseline:" + key + ":" + generation, JSON.stringify({
      key, generation, volume, drive: "W", serial: "123", name: "repo", commit: head, createdAt, measuredAt: createdAt + 5000,
      indexHash: "0".repeat(64), stamp: "F".repeat(64), bytes: 42,
    }));
    const rows = await host.worktrees.list();
    expect(rows).toMatchObject([{ workspaceId: workspace.id, kind: "baseline", state: "blocked", head,
      baseline: { syncedAt: "2026-12-29T14:39:41.000Z", unavailable: true } }]);
    const id = rows[0]!.id;
    expect(await host.worktrees.list(workspace.id)).toEqual(rows);
    expect(await host.worktrees.list("other")).toEqual([]);
    await expect(host.worktrees.remove(id)).rejects.toThrow("永久保留");
    await expect(host.worktrees.remove(id, { head })).rejects.toThrow("永久保留");
    await expect(host.worktrees.queueRemoval(id, { head })).rejects.toThrow("永久保留");
    expect(host.worktrees.removals()).toEqual([]);
  } finally {
    await servers.close();
    store.close();
    removeTempDir(root);
  }
}, 30000);

it.each([false, true])("resumes a persisted deletion and checks the directory identity (replaced: %s)", async (replace) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-worktrees-removal-")));
  const repo = join(root, "repo");
  const directory = join(root, "checkout");
  const path = join(directory, "worktree");
  const db = join(root, "studio.db");
  const id = worktreeId(path);
  const key = `worktrees.force-job:${id}`;
  const servers = new FakeServers([]);
  const original = await vi.importActual<typeof import("../repository/git.js")>("../repository/git.js");
  let store = new Store(db);
  const host = () => new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  let interrupt = () => {};
  const interrupted = new Promise<void>((resolve) => { interrupt = resolve; });
  // The first worker stops just before Git writes to disk. Reopen the last durable queue record.
  vi.mocked(git).mockImplementation(async (cwd, args, ...options) => {
    if (args[0] !== "worktree" || args[1] !== "remove") return original.git(cwd, args, ...options);
    await interrupted;
    throw new Error("interrupted in test");
  });
  let first: HostService | undefined;
  let restarted: HostService | undefined;
  try {
    mkdirSync(repo);
    mkdirSync(directory);
    await git(repo, ["init", "-qb", "main"]);
    await git(repo, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await git(repo, ["worktree", "add", "--detach", "--", path, head]);
    first = host();
    const workspace = store.addWorkspace({ path: repo, name: "Worktree test" });
    rememberDirectWorktree(store, { checkout: path, cwd: path, directory }, workspace, undefined, "task");

    const runner = vi.spyOn(first.unity!.reviews, "worktreeCheckouts").mockReturnValue([{
      key: "runner", taskId: "previous-job", source: repo, name: "共享验收树", checkout: path, cwd: path, busy: false, releasedAt: new Date().toISOString(),
    }]);
    await expect(first.worktrees.list()).resolves.toMatchObject([{ kind: "unity", state: "blocked", reason: expect.stringContaining("永久保留") }]);
    await expect(first.worktrees.remove(id, { head })).rejects.toThrow("永久保留");
    await expect(first.worktrees.queueRemoval(id, { head })).rejects.toThrow("永久保留");
    expect(existsSync(path)).toBe(true);
    runner.mockImplementation(() => { throw new UnityRecordError(); });
    await expect(first.worktrees.list()).resolves.toMatchObject([{ kind: "task", state: "blocked", reason: expect.stringContaining("登记异常") }]);
    await expect(first.worktrees.remove(id, { head })).rejects.toThrow(/验收记录/);
    expect(existsSync(path)).toBe(true);
    runner.mockRestore();
    // An unavailable mount must stay visible by Git identity even if realpath has no result.
    rememberDirectWorktree(store, { checkout: path, cwd: path, directory, storage: { directory, volumeId: "isolated" } }, workspace, undefined, "task");
    const absent = join(root, "temporarily-offline");
    renameSync(directory, absent);
    await expect(first.worktrees.list()).resolves.toMatchObject([{ id, path, state: "blocked", reason: expect.stringContaining("不可用") }]);
    await expect(first.worktrees.remove(id, { head })).rejects.toThrow();
    renameSync(absent, directory);
    rememberDirectWorktree(store, { checkout: path, cwd: path, directory }, workspace, undefined, "task");

    await expect(first.worktrees.queueRemoval(id, { head })).resolves.toEqual({ ok: true, queued: true });
    expect(first.worktrees.removals()).toEqual([{ id, error: undefined }]);
    await expect(first.worktrees.list()).resolves.toEqual([expect.objectContaining({ id, removal: { id } })]);
    expect(existsSync(path)).toBe(true);
    expect(() => first!.worktrees.assertAvailable(path)).toThrow("工作树正在删除");
    await expect(first.worktrees.queueRemoval(id, { head })).rejects.toThrow("工作树正在删除");
    const queued = store.getKv(key)!.value;
    await vi.waitFor(() => expect(vi.mocked(git).mock.calls.some(([, args]) => args[0] === "worktree" && args[1] === "remove")).toBe(true));
    interrupt();
    await vi.waitFor(() => expect(first!.worktrees.removals()[0]?.error).toContain("interrupted"));

    if (replace) {
      // Keep the old directory elsewhere so the replacement has a different file identity even with the same Git link and HEAD.
      renameSync(path, join(root, "old-worktree"));
      mkdirSync(path);
      copyFileSync(join(root, "old-worktree", ".git"), join(path, ".git"));
    }
    store.setKv(key, queued);
    store.close();
    store = new Store(db);
    vi.mocked(git).mockRestore();
    restarted = host();
    restarted.startWorkflows();
    if (replace) {
      await vi.waitFor(() => expect(restarted!.worktrees.removals()[0]?.error).toContain("目录已变化"));
      expect(existsSync(path)).toBe(true);
    } else {
      await vi.waitFor(() => expect(restarted!.worktrees.removals()).toEqual([]));
      expect(existsSync(path)).toBe(false);
      expect(await git(repo, ["rev-parse", `refs/amo/removed-worktrees/${id}/${head}`])).toBe(head + "\n");
    }
  } finally {
    // Release a held Git call even when an assertion failed.
    interrupt();
    if (first && !restarted && first.worktrees.removals().some(({ error }) => error === undefined)) {
      await vi.waitFor(() => expect(first!.worktrees.removals()[0]?.error).toBeDefined());
    }
    vi.mocked(git).mockRestore();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
});

it("drains a second queued force removal even when enqueued right as the first finishes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-worktrees-drain-")));
  const repo = join(root, "repo");
  const dirA = join(root, "checkout-a"), pathA = join(dirA, "worktree");
  const dirB = join(root, "checkout-b"), pathB = join(dirB, "worktree");
  const servers = new FakeServers([]);
  const store = new Store(join(root, "studio.db"));
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  try {
    mkdirSync(repo);
    mkdirSync(dirA);
    mkdirSync(dirB);
    await git(repo, ["init", "-qb", "main"]);
    await git(repo, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
    const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
    await git(repo, ["worktree", "add", "--detach", "--", pathA, head]);
    await git(repo, ["worktree", "add", "--detach", "--", pathB, head]);
    const workspace = store.addWorkspace({ path: repo, name: "Drain test" });
    rememberDirectWorktree(store, { checkout: pathA, cwd: pathA, directory: dirA }, workspace, undefined, "task");
    rememberDirectWorktree(store, { checkout: pathB, cwd: pathB, directory: dirB }, workspace, undefined, "task");

    const idA = worktreeId(pathA), idB = worktreeId(pathB);
    await expect(Promise.all([
      host.worktrees.queueRemoval(idA, { head }),
      host.worktrees.queueRemoval(idB, { head }),
    ])).resolves.toEqual([{ ok: true, queued: true }, { ok: true, queued: true }]);
    // The queue deliberately serializes real Git removals, including when the test runner is under disk load.
    await vi.waitFor(() => expect(host.worktrees.removals()).toEqual([]), { timeout: 10_000 });
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
  } finally {
    await host.worktrees.shutdown();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
}, 20_000);

it("filters worktrees by workspaceId and exposes linked taskId and sessionId", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-worktrees-scope-")));
  const repoA = join(root, "repo-a"), repoB = join(root, "repo-b");
  const dirA = join(root, "checkout-a"), pathA = join(dirA, "worktree");
  const dirB = join(root, "checkout-b"), pathB = join(dirB, "worktree");
  const servers = new FakeServers([]);
  const store = new Store(join(root, "studio.db"));
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  try {
    for (const [repo, dir, path] of [[repoA, dirA, pathA], [repoB, dirB, pathB]] as const) {
      mkdirSync(repo);
      mkdirSync(dir);
      await git(repo, ["init", "-qb", "main"]);
      await git(repo, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
      const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
      await git(repo, ["worktree", "add", "--detach", "--", path, head]);
    }
    const wsA = store.addWorkspace({ path: repoA, name: "Alpha" });
    const wsB = store.addWorkspace({ path: repoB, name: "Beta" });
    const taskA = store.createTask({ workspaceId: wsA.id, title: "Alpha 共享任务" });
    const sessionA = store.createSession({ workspaceId: wsA.id, taskId: taskA.id, topicId: null, parentId: null, kind: "main", title: "Alpha 会话", runtime: "codex", profileId: "p", status: "idle", writer: "workbench", runtimeRef: null, cwd: pathA });
    rememberDirectWorktree(store, { checkout: pathA, cwd: pathA, directory: dirA }, wsA, taskA.id, "task");
    rememberDirectWorktree(store, { checkout: pathB, cwd: pathB, directory: dirB }, wsB, undefined, "task");

    const scoped = await host.worktrees.list(wsA.id);
    expect(scoped).toHaveLength(1);
    expect(scoped[0]).toMatchObject({ workspaceId: wsA.id, taskId: taskA.id, sessionId: sessionA.id, path: pathA });
    expect(await host.worktrees.list(wsB.id)).toHaveLength(1);
    expect(await host.worktrees.list()).toHaveLength(2);
  } finally {
    await servers.close();
    store.close();
    removeTempDir(root);
  }
});
