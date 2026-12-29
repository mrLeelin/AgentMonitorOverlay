import { expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { WorktreesFeature } from "./service.js";
import { rememberDirectWorktree } from "../checkout/registry.js";
import { missingPath } from "../checkout/snapshot.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("../checkout/snapshot.js", { spy: true });
import { realpath } from "node:fs/promises";

it.skipIf(process.platform !== "win32")("guards live sessions, junctions, unlisted registrations and retained Unity checkouts on the requested volume", async () => {
  const store = new Store(":memory:");
  const checkout = "W:\\AMO\\Worktrees\\tree\\worktree";
  const alias = "X:\\fixture\\junction";
  const ws = store.addWorkspace({ name: "隔离项目", path: "X:\\fixture" });
  const rows: { path: string; occupants: string[]; state: string; kind?: string; reason?: string }[] = [];
  const managed: unknown[] = [];
  const reviews: unknown[] = [];
  const context = { store, list: async () => rows, f: { taskPlans: { worktrees: { managedCheckouts: () => managed } } }, reviewCheckouts: () => reviews };
  const idle = (release = false) => WorktreesFeature.prototype.assertVolumeIdle.call(context as unknown as WorktreesFeature, "W", release, "volume");
  vi.mocked(realpath).mockImplementation(async p => String(p) === alias ? checkout : String(p));
  try {
    await expect(idle(true)).resolves.toBeUndefined();
    reviews.push({ checkout, busy: true });
    await expect(idle()).rejects.toThrow(/占用/);
    reviews[0] = { checkout, busy: false };
    rows.push({ path: checkout, kind: "unity", reason: "共享 Unity 验收树永久保留，空闲时供下一次验收复用。", occupants: [], state: "blocked" });
    await expect(idle()).resolves.toBeUndefined();
    await expect(idle(true)).rejects.toThrow(/占用/);
    reviews[0] = { checkout, busy: true };
    await expect(idle()).rejects.toThrow(/占用/);
    rows.length = 0;
    reviews.length = 0;
    managed.push({ cwd: alias, storage: { directory: "X:\\elsewhere", volumeId: "volume" } });
    await expect(idle()).rejects.toThrow(/占用/);
    managed.length = 0;
    const retained = { cwd: alias, storage: { directory: "W:\\AMO\\Worktrees\\tree", volumeId: "volume" }, ready: false, busy: false };
    managed.push(retained);
    vi.mocked(missingPath).mockReturnValue(true);
    await expect(idle(true)).resolves.toBeUndefined();
    await expect(idle()).resolves.toBeUndefined();
    retained.busy = true;
    await expect(idle()).rejects.toThrow(/占用/);
    retained.busy = false;
    vi.mocked(missingPath).mockReturnValue(false);
    await expect(idle(true)).rejects.toThrow(/占用/);
    managed.length = 0;
    rememberDirectWorktree(store, { checkout, cwd: alias, directory: "W:\\AMO\\Worktrees\\tree" }, ws, undefined, "task");
    await expect(idle()).rejects.toThrow(/占用/);
    rows.push({ path: checkout, state: "ready", occupants: [] });
    await expect(idle()).resolves.toBeUndefined();
    await expect(idle(true)).rejects.toThrow(/占用/);
    rows[0]!.occupants.push("Unity Editor");
    await expect(idle()).rejects.toThrow(/占用/);
    rows[0]!.occupants.length = 0;
    const task = store.createTask({ title: "隔离任务", workspaceId: ws.id });
    store.createSession({ workspaceId: ws.id, taskId: task.id, topicId: null, parentId: null, kind: "main", title: "隔离会话", runtime: "codex", profileId: "p", status: "running", writer: "workbench", runtimeRef: null, cwd: alias });
    await expect(idle()).rejects.toThrow(/占用/);
  } finally {
    vi.restoreAllMocks();
    store.close();
  }
});
