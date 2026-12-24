import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_EMPTY_TREE } from "@amo-studio/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { chunkPathGroups, isRepoCaseInsensitive, probeGitHead } from "./git.js";
import { captureSessionGitBase, readSessionChanges, readSessionGitBase, recordInitialPendingSegment, recordWorktreeBoundary } from "./session-changes.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
  }).trim();
}

describe("session-changes", () => {
  let root: string;
  let repo: string;
  let store: Store;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "amo-session-changes-"));
    repo = join(root, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "existing.ts"), "export const a = 1;\nexport const b = 2;\n");
    writeFileSync(join(repo, "other.ts"), "before\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    store = new Store(":memory:");
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("reads fresh session changes on cold and repeat opens amid unrelated tool history", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const create = (title: string) => store.createSession({
      taskId: store.createTask({ title, workspaceId: ws.id }).id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title, status: "idle", writer: "workbench", runtimeRef: null,
    });
    const current = create("current");
    const tool = { createdAt: "2026-12-23T01:00:00Z", type: "tool", status: "completed", summary: "test" } as const;
    const detail = "x".repeat(32768);
    store.transaction(() => {
      for (let i = 0; i < 80; i++) {
        const sessionId = create(`peer-${i}`).id;
        for (let j = 0; j < 32; j++) store.appendItem({ ...tool, sessionId, id: `read-${i}-${j}`, name: "read", detail });
        store.appendItem({ ...tool, sessionId, id: `edit-${i}`, name: "edit",
          files: [{ path: i ? "unrelated.ts" : "existing.ts", change: "update", added: 1, removed: 0, diff: "+peer" }] });
      }
    });
    const edit = store.appendItem({ ...tool, sessionId: current.id, id: "own", name: "edit",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 2, diff: "+first" }] });
    writeFileSync(join(repo, "existing.ts"), "first\n");
    const open = async (phase: string) => {
      const start = performance.now();
      const result = await readSessionChanges(store, current.id, { scope: "session", gitRange: "working" });
      console.info(`Q05 ${phase} host list ${Math.round(performance.now() - start)} ms`);
      return result.files;
    };
    const first = await open("cold");
    expect(first).toMatchObject([{ path: "existing.ts", sessionIds: [current.id], otherTasks: ["peer-0"],
      recorded: { patches: [{ diff: "+first" }] }, git: { additions: 1, deletions: 2 } }]);
    expect(await open("hot")).toEqual(first);
    if (edit.type !== "tool") throw new Error("expected tool");
    store.replaceItem({ ...edit, files: [{ path: "other.ts", change: "update", added: 2, removed: 1, diff: "+second\n+third" }] });
    writeFileSync(join(repo, "other.ts"), "second\nthird\n");
    const refreshed = await open("refresh");
    expect(refreshed).toMatchObject([{ path: "other.ts", sessionIds: [current.id],
      recorded: { patches: [{ diff: "+second\n+third" }] }, git: { additions: 2, deletions: 1 } }]);
    expect(refreshed[0]?.otherTasks).toBeUndefined();
  }, 20000);

  it("merges repeated edits via Git net diff and excludes untouched repo changes", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "重构导出", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    const base = await captureSessionGitBase(store, session);
    expect(base).toMatch(/^[0-9a-f]{40}$/);

    // Unrelated repo modification that must never appear in session changes.
    writeFileSync(join(repo, "other.ts"), "unrelated change\n");

    // Repeated edits to existing.ts: first a=1->10, then a=10->20.
    writeFileSync(join(repo, "existing.ts"), "export const a = 20;\nexport const b = 2;\n");
    store.appendItem({
      id: "e1", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 10;" }],
    });
    store.appendItem({
      id: "e2", sessionId: session.id, createdAt: "2026-12-22T01:01:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 10;\n+export const a = 20;" }],
    });

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(res.gitStatus.repo).toBe(true);
    expect(res.baseCommit).toBe(base);
    expect(res.baseState).toBe("commit");
    expect(res.files.map((f) => f.path)).toEqual(["existing.ts"]);
    const f = res.files[0]!;
    expect(f.recorded.edits).toBe(2);
    expect(f.recorded.added).toBe(2);
    expect(f.git).toMatchObject({ path: "existing.ts", status: "modified", additions: 1, deletions: 1 });
    expect(f.gitClean).toBeUndefined();
  });

  it("isolates historical edits across worktree switches (P0-1)", async () => {
    const treeB = join(root, "tree-b");
    git(repo, "worktree", "add", "-q", "-b", "branch-b", treeB);
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "切树隔离", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, session);

    // Edit existing.ts in tree A (repo).
    writeFileSync(join(repo, "existing.ts"), "export const a = 100;\nexport const b = 2;\n");
    store.appendItem({
      id: "tree-a-edit", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 100;" }],
    });

    // Switch session to tree B in one transaction with worktree boundary, then capture tree B's base.
    store.transaction(() => {
      store.updateSession(session.id, { cwd: treeB });
      recordWorktreeBoundary(store, session.id, repo, treeB);
    });
    await captureSessionGitBase(store, store.getSession(session.id)!, { force: true });

    // Someone else modifies existing.ts in tree B.
    writeFileSync(join(treeB, "existing.ts"), "export const a = 999;\nexport const b = 2;\n");

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    // Tree A's edit to existing.ts must NOT match tree B's unrelated change.
    expect(res.files).toEqual([]);
    expect(readSessionGitBase(store, session.id)?.cwd).toBe(treeB);
  });

  it("does not double-join subdirectory scriptWrites paths (P0-2)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "子目录脚本", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, session);

    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "b.cs"), "class B {}\n");
    // Observed scriptWrites/files are already relative to session root ("src/b.cs") even when item.cwd is "src".
    store.appendItem({
      id: "sub-shell", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "shell", kind: "command", cwd: join(repo, "src"),
      summary: "write b.cs", input: `node -e "require('fs').writeFileSync('b.cs', 'class B {}\\n')"`,
      status: "completed",
      scriptWrites: [{ path: "src/b.cs", result: "changed" }],
      files: [{ path: "src/b.cs", change: "add", added: 1, removed: 0, diff: "@@ -0,0 +1,1 @@\n+class B {}" }],
    });

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(res.files.map((f) => f.path)).toEqual(["src/b.cs"]);
    expect(res.files[0]!.git).toMatchObject({ path: "src/b.cs", status: "added", additions: 1, deletions: 0 });
  });

  it("never attributes Git diffs to unconfirmed script leads (conflict/unavailable/inferred/failed) (P0-3)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "脚本线索隔离", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, session);

    // Another session actually modified other.ts on disk.
    writeFileSync(join(repo, "other.ts"), "edited by someone else\n");

    // This session only had a failed conflicting shell write and an unavailable write.
    store.appendItem({
      id: "conflict-shell", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "shell", kind: "command", summary: "failed write",
      input: `node -e "require('fs').writeFileSync('other.ts', 'nope')"`,
      status: "failed",
      scriptWrites: [{ path: "other.ts", result: "conflict" }],
    });
    store.appendItem({
      id: "inferred-shell", sessionId: session.id, createdAt: "2026-12-22T01:01:00Z",
      type: "tool", name: "shell", kind: "command", summary: "historical write",
      input: `node -e "require('fs').writeFileSync('existing.ts', 'maybe')"`,
      status: "completed", exitCode: 0,
    });
    writeFileSync(join(repo, "existing.ts"), "changed externally\n");

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(res.files.map((f) => f.path)).toEqual(["existing.ts", "other.ts"]);
    for (const f of res.files) {
      expect(f.unconfirmed).toBe(true);
      expect(f.git).toBeUndefined();
      expect(f.gitClean).toBeUndefined();
    }
  });

  it("handles reverted files, mid-session commits, and empty-repo starting baseline (P1-4)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "提交与还原", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    const base = await captureSessionGitBase(store, session);

    // File 1: edited then reverted back to HEAD.
    writeFileSync(join(repo, "existing.ts"), "export const a = 1;\nexport const b = 2;\n");
    store.appendItem({
      id: "e-revert", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 9;" }],
    });

    // File 2: added then committed mid-session.
    writeFileSync(join(repo, "committed.ts"), "export const x = 1;\n");
    store.appendItem({
      id: "e-commit", sessionId: session.id, createdAt: "2026-12-22T01:01:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "committed.ts", status: "completed",
      files: [{ path: "committed.ts", change: "add", added: 1, removed: 0, diff: "+export const x = 1;" }],
    });
    git(repo, "add", "committed.ts");
    git(repo, "commit", "-q", "-m", "commit mid-session");

    const working = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(working.files.find((f) => f.path === "existing.ts")?.gitClean).toBe(true);
    expect(working.files.find((f) => f.path === "committed.ts")?.gitClean).toBe(true);

    const sinceStart = await readSessionChanges(store, session.id, { scope: "session", gitRange: "since-start" });
    expect(sinceStart.gitRange).toBe("since-start");
    expect(sinceStart.diffRange).toBe("branch");
    expect(sinceStart.diffBase).toBe(base);
    expect(sinceStart.files.find((f) => f.path === "existing.ts")?.gitClean).toBe(true);
    expect(sinceStart.files.find((f) => f.path === "committed.ts")?.git).toMatchObject({ path: "committed.ts", status: "added", additions: 1, deletions: 0 });

    // Empty-repo baseline: repo starts with no commits, then gets its first commit.
    const unborn = join(root, "unborn");
    mkdirSync(unborn);
    git(unborn, "init", "-q", "-b", "main");
    const wsUnborn = store.addWorkspace({ name: "unborn", path: unborn });
    const tUnborn = store.createTask({ title: "空仓库", workspaceId: wsUnborn.id });
    const sUnborn = store.createSession({
      taskId: tUnborn.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: wsUnborn.id, title: "u1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    expect(await captureSessionGitBase(store, sUnborn)).toBe(GIT_EMPTY_TREE);
    writeFileSync(join(unborn, "first.ts"), "export const first = true;\n");
    store.appendItem({
      id: "u-add", sessionId: sUnborn.id, createdAt: "2026-12-22T01:02:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "first.ts", status: "completed",
      files: [{ path: "first.ts", change: "add", added: 1, removed: 0, diff: "+export const first = true;" }],
    });
    git(unborn, "add", "first.ts");
    git(unborn, "commit", "-q", "-m", "initial commit");
    const unbornSince = await readSessionChanges(store, sUnborn.id, { scope: "session", gitRange: "since-start" });
    expect(unbornSince.baseState).toBe("empty-repo");
    expect(unbornSince.baseCommit).toBe(GIT_EMPTY_TREE);
    expect(unbornSince.files[0]!.git).toMatchObject({ path: "first.ts", status: "added", additions: 1, deletions: 0 });

    // Legacy session with existing items must not fabricate a mid-history baseline.
    const sLegacy = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "legacy", status: "idle", writer: "workbench", runtimeRef: null,
    });
    store.appendItem({
      id: "legacy-1", sessionId: sLegacy.id, createdAt: "2026-12-22T00:00:00Z",
      type: "user", text: "old message",
    });
    expect(await captureSessionGitBase(store, sLegacy)).toBeNull();
    expect(readSessionGitBase(store, sLegacy.id)).toBeNull();
  });

  it("flags rename plus recreated old path as ambiguous instead of guessing attribution (P1-C)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "重命名歧义", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, session);

    // Whether existing.ts was edited before or after another task renamed existing.ts -> renamed.ts and recreated existing.ts,
    // Git shows both R existing.ts->renamed.ts and ?? existing.ts, so we must refuse to guess and flag ambiguity.
    store.appendItem({
      id: "r1", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;" }],
    });
    git(repo, "mv", "existing.ts", "renamed.ts");
    writeFileSync(join(repo, "existing.ts"), "brand new unrelated file\n");

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(res.files).toHaveLength(1);
    expect(res.files[0]!.unconfirmed).toBe(true);
    expect(res.files[0]!.git).toBeUndefined();
    expect(res.files[0]!.ambiguityNote).toContain("renamed.ts");
  });

  it("backfills pending initial segment even if first item lands before async probe finishes (P1-A)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "异步竞态", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    recordInitialPendingSegment(store, session);
    expect(readSessionGitBase(store, session.id)?.state).toBe("pending");

    // First message arrives before async captureSessionGitBase runs.
    store.appendItem({ id: "u1", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z", type: "user", text: "first" });
    const sha = await captureSessionGitBase(store, session);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(readSessionGitBase(store, session.id)?.state).toBe("commit");
  });

  it("preserves exact casing and only enables case-folded lookup when core.ignorecase is explicitly true (P0-B)", async () => {
    git(repo, "config", "core.ignorecase", "false");
    expect(await isRepoCaseInsensitive(repo)).toBe(false);
    // Unset core.ignorecase or unreadable directory must also return false (no OS fallback).
    git(repo, "config", "--unset", "core.ignorecase");
    expect(await isRepoCaseInsensitive(repo)).toBe(false);
    expect(await isRepoCaseInsensitive(join(root, "missing-dir"))).toBe(false);

    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "大小写隔离", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, session);

    // With core.ignorecase unset, a session edit to Foo.cs must not cross-match a differently cased foo.cs.
    writeFileSync(join(repo, "foo.cs"), "class foo {}\n");
    store.appendItem({
      id: "c1", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "Foo.cs", status: "completed",
      files: [{ path: "Foo.cs", change: "add", added: 1, removed: 0, diff: "+class Foo {}" }],
    });
    const unsetRes = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(unsetRes.files.map((f) => f.path)).toEqual(["Foo.cs"]);
    expect(unsetRes.files[0]!.git).toBeUndefined();

    // Even when core.ignorecase is explicitly true, two distinct-case recorded entries are never merged together.
    git(repo, "config", "core.ignorecase", "true");
    expect(await isRepoCaseInsensitive(repo)).toBe(true);
    store.appendItem({
      id: "c2", sessionId: session.id, createdAt: "2026-12-22T01:01:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "foo.cs", status: "completed",
      files: [{ path: "foo.cs", change: "add", added: 1, removed: 0, diff: "+class foo {}" }],
    });

    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "working" });
    expect(res.files.map((f) => f.path)).toEqual(["Foo.cs", "foo.cs"]);
    expect(res.files[0]!.recorded.edits).toBe(1);
    expect(res.files[1]!.recorded.edits).toBe(1);
  });

  it("keeps rename pairs atomic in chunkPathGroups and selects task baseline by worktree entry time (P1-E, P1-I)", async () => {
    // 80 single paths + 1 rename pair at boundary must never split old.ts and new.ts across chunks.
    const groups: string[][] = Array.from({ length: 79 }, (_, i) => [`dir/file-${i}.ts`]);
    groups.push(["dir/old.ts", "dir/new.ts"]);
    const chunks = chunkPathGroups(groups, 80, 6000);
    expect(chunks.length).toBe(2);
    const pairChunk = chunks.find((c) => c.includes("dir/old.ts"));
    expect(pairChunk).toContain("dir/new.ts");

    // Task baseline by worktree entry time:
    // A created in treeX at 10:00; B created in treeY at 10:10 & commits at 10:20; A switches into treeY at 10:30.
    // Task baseline on treeY must be B's 10:10 commit, not A's 10:30 commit.
    const treeY = join(root, "tree-y");
    git(repo, "worktree", "add", "-q", "-b", "branch-y", treeY);
    const baseYBeforeB = git(treeY, "rev-parse", "HEAD");
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const task = store.createTask({ title: "切树基线顺序", workspaceId: ws.id });

    const sessionA = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "A", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, sessionA);

    const sessionB = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, cwd: treeY, title: "B", status: "idle", writer: "workbench", runtimeRef: null,
    });
    await captureSessionGitBase(store, sessionB);

    // B edits and commits on treeY before A arrives.
    writeFileSync(join(treeY, "b-only.ts"), "export const b = 1;\n");
    store.appendItem({
      id: "b-edit", sessionId: sessionB.id, createdAt: "2026-12-22T10:20:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "b-only.ts", status: "completed",
      files: [{ path: "b-only.ts", change: "add", added: 1, removed: 0, diff: "+export const b = 1;" }],
    });
    git(treeY, "add", "b-only.ts");
    git(treeY, "commit", "-q", "-m", "b commit");

    // A switches into treeY later (explicit later timestamp).
    store.transaction(() => {
      store.updateSession(sessionA.id, { cwd: treeY });
      recordWorktreeBoundary(store, sessionA.id, repo, treeY, "2099-01-01T00:00:00.000Z");
    });
    await captureSessionGitBase(store, store.getSession(sessionA.id)!, { force: true });

    const taskRes = await readSessionChanges(store, sessionA.id, { scope: "task", gitRange: "since-start" });
    expect(taskRes.baseCommit).toBe(baseYBeforeB);
    expect(taskRes.files.find((f) => f.path === "b-only.ts")?.git).toMatchObject({ path: "b-only.ts", status: "added", additions: 1 });

    // Non-existent directory must never be misclassified as empty-repo (P1-B).
    const missingProbe = await probeGitHead(join(root, "does-not-exist"), 500);
    expect(missingProbe.state).not.toBe("empty-repo");
  });

  it("aggregates same-directory task sessions in chronological order and preserves archived other-task conflict notice (P2-1, P2-2)", async () => {
    const ws = store.addWorkspace({ name: "repo", path: repo });
    const taskA = store.createTask({ title: "任务 A", workspaceId: ws.id });
    const taskB = store.createTask({ title: "任务 B", workspaceId: ws.id });
    const s1 = store.createSession({
      taskId: taskA.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "A1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    const base1 = await captureSessionGitBase(store, s1);

    const s2 = store.createSession({
      taskId: taskA.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "A2", status: "idle", writer: "workbench", runtimeRef: null,
    });

    // Interleaved edits across s1 and s2: s1 (01:00) -> s2 (01:01) -> s1 (01:02).
    writeFileSync(join(repo, "existing.ts"), "export const a = 3;\nexport const b = 2;\n");
    store.appendItem({
      id: "a1", sessionId: s1.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;" }],
    });
    store.appendItem({
      id: "a2", sessionId: s2.id, createdAt: "2026-12-22T01:01:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 2;\n+export const a = 2.5;" }],
    });
    store.appendItem({
      id: "a3", sessionId: s1.id, createdAt: "2026-12-22T01:02:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-export const a = 2.5;\n+export const a = 3;" }],
    });

    // Another task edits existing.ts and is later archived; its uncommitted change may still sit in the shared tree.
    const sb = store.createSession({
      taskId: taskB.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "B1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    store.appendItem({
      id: "b1", sessionId: sb.id, createdAt: "2026-12-22T01:04:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "existing.ts", status: "completed",
      files: [{ path: "existing.ts", change: "update", added: 1, removed: 0, diff: "+// b" }],
    });
    store.updateTask(taskB.id, { archivedAt: "2026-12-22T02:00:00Z" });

    const taskRes = await readSessionChanges(store, s2.id, { scope: "task", gitRange: "working" });
    expect(taskRes.scope).toBe("task");
    expect(taskRes.taskSessionCount).toBe(2);
    expect(taskRes.baseCommit).toBe(base1);
    const existing = taskRes.files[0]!;
    expect(existing.recorded.patches.map((p) => p.diff)).toEqual([
      expect.stringContaining("+export const a = 2;"),
      expect.stringContaining("+export const a = 2.5;"),
      expect.stringContaining("+export const a = 3;"),
    ]);
    expect(existing.otherTasks).toEqual(["任务 B（已归档）"]);
  });

  it("handles non-Git directories, outside-root paths, and force base refresh", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const ws = store.addWorkspace({ name: "plain", path: plain });
    const task = store.createTask({ title: "非Git", workspaceId: ws.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
      profileId: "p", workspaceId: ws.id, title: "s1", status: "idle", writer: "workbench", runtimeRef: null,
    });
    expect(await captureSessionGitBase(store, session)).toBeNull();
    expect(readSessionGitBase(store, session.id)?.state).toBe("non-git");

    const outsidePath = join(root, "external.py");
    store.appendItem({
      id: "p1", sessionId: session.id, createdAt: "2026-12-22T01:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "notes.md", status: "completed",
      files: [
        { path: "notes.md", change: "add", added: 1, removed: 0, diff: "+hi" },
        { path: outsidePath, change: "update", added: 1, removed: 0, diff: "+ext" },
      ],
    });
    const res = await readSessionChanges(store, session.id, { scope: "session", gitRange: "since-start" });
    expect(res.gitStatus.repo).toBe(false);
    expect(res.gitRange).toBe("working");
    expect(res.diffBase).toBeNull();
    expect(res.files.find((f) => f.path === "notes.md")?.outsideRoot).toBeUndefined();
    expect(res.files.find((f) => f.path === outsidePath)?.outsideRoot).toBe(true);

    // Initialize git later and verify force capture updates the stored state to the new commit.
    writeFileSync(join(plain, "notes.md"), "hi\n");
    git(plain, "init", "-q", "-b", "main");
    git(plain, "add", ".");
    git(plain, "commit", "-q", "-m", "first");
    const forced = await captureSessionGitBase(store, session, { force: true });
    expect(forced).toMatch(/^[0-9a-f]{40}$/);
    expect(readSessionGitBase(store, session.id)?.state).toBe("commit");
  });
});
