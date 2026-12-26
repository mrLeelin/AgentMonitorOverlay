import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { recordWorktreeBoundary } from "../repository/session-changes.js";
import { checkSnapshotOwners } from "./working-snapshot-owners.js";

let store: Store, root: string, main: string, other: string, sessionId: string;
const panel = "Assets/Panel.cs";
const check = (worktree = main, path = panel) => checkSnapshotOwners(store, { taskId: "owner", worktree, changedPaths: [path] }, []);
function turn(id: string, state: "running" | "completed") {
  const now = new Date().toISOString();
  store.appendItem({ id, turnId: id, type: "turn", sessionId, state, createdAt: now, startedAt: now });
}
function edit(id: string, path: string, shell?: "changed" | "unchanged") {
  store.appendItem({ id, sessionId, type: "tool", name: shell ? "shell" : "edit", createdAt: new Date().toISOString(), summary: "update",
    ...(shell ? { cwd: "Assets", status: "failed" as const, scriptWrites: [{ path, result: shell }] } : { status: "completed" as const }),
    files: [{ path, change: "update", added: 1, removed: 1 }] });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-owners-"));
  main = join(root, "main");
  other = join(root, "other");
  for (const dir of [main, other]) mkdirSync(join(dir, "Assets"), { recursive: true });
  store = new Store(":memory:");
  const workspaceId = store.addWorkspace({ name: "Unity", path: main }).id;
  const taskId = store.createTask({ title: "other task", workspaceId }).id;
  sessionId = store.createSession({ workspaceId, taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", runtimeRef: null,
    title: "other", status: "running", profileId: "test", writer: "workbench", options: { permission: "workspace-write" } }).id;
});
afterEach(() => { store.close(); removeTempDir(root); });

it("filters prior turns, reads and unconfirmed writes, including after a new turn starts", () => {
  turn("old-turn", "completed");
  edit("old", panel);
  turn("new-turn", "running");
  store.appendItem({ id: "read", sessionId, type: "tool", name: "read", kind: "read", status: "completed", createdAt: new Date().toISOString(),
    summary: panel, files: [{ path: panel, change: "update", added: 0, removed: 0 }] });
  edit("unchanged", panel, "unchanged");
  expect(() => check()).not.toThrow();
  edit("partial", panel, "changed");
  expect(() => check()).toThrow(/Panel\.cs.*写入记录/);
  expect(() => check(main, panel + ".meta")).not.toThrow();
  store.updateSession(sessionId, { status: "idle" });
  expect(() => check()).not.toThrow();
});

it("does not hold a previous request's edits in legacy sessions without turn items", () => {
  edit("previous", panel);
  store.appendItem({ id: "new", sessionId, type: "user", createdAt: new Date().toISOString(), text: "new request" });
  expect(() => check()).not.toThrow();
  edit("actual", panel);
  expect(() => check()).toThrow(/Panel\.cs/);
});

it("attributes edits to the physical cwd at the time of the edit, even after a session switches checkout", () => {
  turn("turn", "running");
  edit("old-tree", panel);
  store.transaction(() => {
    store.updateSession(sessionId, { cwd: other });
    recordWorktreeBoundary(store, sessionId, main, other);
  });
  edit("new-tree", "Assets/Other.cs");
  expect(() => check()).toThrow(/Panel\.cs/);
  expect(() => check(other)).not.toThrow();
  expect(() => check(other, "Assets/Other.cs")).toThrow(/Other\.cs/);
  expect(() => check(main, "Assets/Other.cs")).not.toThrow();
});

it("maps a relative or absolute edit from a junction to its real path, including a file already deleted", () => {
  const alias = join(root, "alias");
  symlinkSync(join(main, "Assets"), alias, "junction");
  store.updateSession(sessionId, { cwd: alias });
  edit("relative", "Panel.cs");
  edit("absolute", join(alias, "Other.cs"));
  expect(() => check()).toThrow(/Panel\.cs/);
  expect(() => check(main, "Assets/Other.cs")).toThrow(/Other\.cs/);
  expect(() => check(other, "Assets/Other.cs")).not.toThrow();
});

it("resolves a junction below an ordinary cwd, including absolute edits and deletions of nested directories", () => {
  const alias = join(main, "Alias");
  symlinkSync(join(main, "Assets"), alias, "junction");
  writeFileSync(join(main, panel), "panel");
  writeFileSync(join(main, "Assets", "Other.cs"), "other");
  mkdirSync(join(main, "Assets", "Removed", "Nested"), { recursive: true });
  writeFileSync(join(main, "Assets", "Removed", "Nested", "Gone.cs"), "gone");
  edit("relative", "Alias/Panel.cs");
  edit("absolute", join(alias, "Other.cs"));
  edit("extended", toNamespacedPath(join(alias, "Extended.cs")));
  edit("deleted", join(alias, "Removed", "Nested", "Gone.cs"));
  rmSync(join(main, "Assets", "Removed"), { recursive: true });
  expect(() => check()).toThrow(/Panel\.cs/);
  expect(() => check(main, "Assets/Other.cs")).toThrow(/Other\.cs/);
  expect(() => check(main, "Assets/Extended.cs")).toThrow(/Extended\.cs/);
  expect(() => check(main, "Assets/Removed/Nested/Gone.cs")).toThrow(/Gone\.cs/);
  expect(() => check(other, "Assets/Removed/Nested/Gone.cs")).not.toThrow();
});

it("normalizes both the requesting and the reserved paths without treating the whole directory as occupied", () => {
  symlinkSync(join(main, "Assets"), join(main, "Alias"), "junction");
  const verify = (path: string, busy: string) => checkSnapshotOwners(store,
    { taskId: "new", worktree: main, changedPaths: [path] }, [{ taskId: "other", worktree: main, changedPaths: [busy] }]);
  expect(() => verify("Alias/Panel.cs", panel)).toThrow(/Panel\.cs/);
  expect(() => verify(panel, "Alias/Panel.cs")).toThrow(/Panel\.cs/);
  expect(() => verify(panel, "Alias/Other.cs")).not.toThrow();
  expect(() => verify("../outside", panel)).toThrow(/相对/);
});
