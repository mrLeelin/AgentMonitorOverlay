import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../store/store.js";
import { InternalPluginManager } from "./manager.js";
import { bindPluginManager } from "./ports.js";
import * as disks from "./refs-volumes.js";
import { assignedVolume, readAllocation, refsStorage } from "./refs-storage.js";

let store: Store, manager: InternalPluginManager, unbind: () => void;
const drive = parse(tmpdir()).root;
const available = { id: "fixture", root: drive, refs: true, healthy: true, freeBytes: 20 * 1024 ** 3, backingBytes: 8 * 1024 ** 3 };
const inspect = () => refsStorage(manager, store, { action: "inspect" });
const assign = (revision: number, worktrees: string | null, acceptance?: string | null) =>
  refsStorage(manager, store, { action: "assign", revision, worktrees, acceptance });

beforeEach(() => {
  store = new Store(":memory:");
  manager = new InternalPluginManager({ store, refresh() {}, changed() {}, subscribe: () => () => {} });
  unbind = bindPluginManager(store, manager);
  vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([available]);
});
afterEach(async () => { unbind(); await manager.stop(); store.close(); vi.restoreAllMocks(); });

it("does not scan on plugin opt-out and rejects client paths and unsolicited volume IDs", async () => {
  await expect(inspect()).rejects.toThrow(/停用/);
  expect(assignedVolume(store, "worktrees")).toBeUndefined();
  expect(disks.fixedRefsVolumes).not.toHaveBeenCalled();
  await manager.change("refs-drive", { action: "enable" });
  await expect(refsStorage(manager, store, { action: "assign", worktrees: null, path: drive, revision: 0 })).rejects.toThrow();
  await expect(assign(0, "a".repeat(64))).rejects.toThrow(/离线/);
  expect(readAllocation(store)).toEqual({ revision: 0 });
});

it.runIf(process.platform === "win32")("assigns one verified drive to independent consumers, remembers disabled preferences and rejects stale edits", async () => {
  await manager.change("refs-drive", { action: "enable" });
  const scan = await inspect();
  expect(scan.allocation).toEqual({ revision: 0 });
  expect(scan.volumes[0]?.freeBytes).toBe(available.backingBytes);
  const { id, drive, serial } = scan.volumes[0]!;
  const volume = { id, drive, serial };
  await assign(0, id, id);
  expect(assignedVolume(store, "worktrees")).toEqual(volume);
  expect(assignedVolume(store, "acceptance")).toEqual(volume);
  await expect(assign(0, null, id)).rejects.toThrow(/其他窗口/);
  await manager.change("unity", { action: "disable" });
  expect((await inspect()).acceptanceEnabled).toBe(false);
  await expect(assign(1, null, null)).rejects.toThrow(/已停用/);
  expect((await assign(1, null)).allocation).toEqual({ revision: 2, acceptance: volume });
  await manager.change("refs-drive", { action: "disable" });
  expect(assignedVolume(store, "acceptance")).toBeUndefined();
  expect(readAllocation(store).acceptance).toEqual(volume);
  await manager.change("refs-drive", { action: "enable" });
  await manager.change("unity", { action: "enable" });
  expect((await inspect()).allocation).toEqual({ revision: 2, acceptance: volume });
  vi.mocked(disks.fixedRefsVolumes).mockResolvedValue([]);
  expect((await assign(2, null, null)).allocation).toEqual({ revision: 3 });
});

it.runIf(process.platform === "win32")("preserves the other page's assignment and rejects stale or empty changes", async () => {
  await manager.change("refs-drive", { action: "enable" });
  const { id, serial, drive } = (await inspect()).volumes[0]!;
  const saved = { id, serial, drive };
  const update = (revision: number, acceptance?: string | null) => refsStorage(manager, store, { action: "assign", revision, acceptance });
  await expect(update(0)).rejects.toThrow(/分配用途/);
  await assign(0, id);
  await expect(update(0, id)).rejects.toThrow(/其他窗口/);
  expect((await update(1, id)).allocation).toEqual({ revision: 2, worktrees: saved, acceptance: saved });
  expect((await update(2, null)).allocation).toEqual({ revision: 3, worktrees: saved });
  await manager.change("unity", { action: "disable" });
  await expect(update(3, id)).rejects.toThrow(/已停用/);
  expect(readAllocation(store)).toEqual({ revision: 3, worktrees: saved });
});

it.runIf(process.platform === "win32")("refuses replacement, low backing space and maintenance, and checks activation after a late inventory", async () => {
  await manager.change("refs-drive", { action: "enable" });
  const { id, drive } = (await inspect()).volumes[0]!;
  vi.mocked(disks.fixedRefsVolumes).mockResolvedValueOnce([{ ...available, id: "new-disk" }]);
  await expect(assign(0, id)).rejects.toThrow(/离线/);
  vi.mocked(disks.fixedRefsVolumes).mockResolvedValueOnce([{ ...available, backingBytes: 10 }]);
  await expect(assign(0, id)).rejects.toThrow(/不足/);
  const release = disks.reserveMaintenance(drive);
  try { await expect(assign(0, id)).rejects.toThrow(/维护/); } finally { release(); }
  const done = disks.reserveVolume(drive);
  try { expect(() => disks.reserveMaintenance(drive)).toThrow(/正在准备/); } finally { done(); }
  let resolve!: (values: typeof available[]) => void;
  vi.mocked(disks.fixedRefsVolumes).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const pending = assign(0, id);
  await manager.change("refs-drive", { action: "disable" });
  await manager.change("refs-drive", { action: "enable" });
  resolve([available]);
  await expect(pending).rejects.toThrow(/已切换/);
  expect(readAllocation(store)).toEqual({ revision: 0 });
});
