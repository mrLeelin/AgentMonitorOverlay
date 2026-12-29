import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { reviewProjectDirectory, reviewCheckouts, REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import * as disks from "../../plugins/refs-volumes.js";
import * as clone from "../checkout/unity-worktree.js";
import * as repo from "../repository/git.js";
import { unityPlacement, REVIEW_SETTINGS_KEY } from "../../store/review-layout.js";
import * as provider from "../../plugins/refs-storage.js";
import { configureUnity, setAutoBaseline, unityControlSchema, unitySettings } from "./acceptance-settings.js";
import { checkUnityVolume, createUnityCheckout, prepareUnityVolume, selectedVolume, unityProjectKey, unityVolumes } from "./refs-storage.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";

const root = parse(tmpdir()).root;
const disk = { root, refs: true, id: "fixture", healthy: true, freeBytes: 4 * 1024 ** 3 };
const volume = { drive: root[0]!.toUpperCase(), serial: String(statSync(root, { bigint: true }).dev), id: "a".repeat(64) };
const windows = it.runIf(process.platform === "win32");
afterEach(() => vi.restoreAllMocks());

it("keeps the legacy key, partitions profiles and disks, rejects arbitrary client and stored paths", () => {
  const project = join(root, "repo"), local = unityProjectKey(project, "data");
  expect(local).toBe(createHash("sha256").update(process.platform === "win32" ? project.toLowerCase() : project).digest("hex").slice(0, 24));
  const key = unityProjectKey(project, "data", volume);
  expect(new Set([local, key, unityProjectKey(project, "other", volume), unityProjectKey(project, "data", { ...volume, id: "b".repeat(64) })]).size).toBe(4);
  expect(reviewProjectDirectory("data", local)).toBe(join("data", local));
  expect(() => reviewProjectDirectory("data", key, { ...volume, drive: "../" })).toThrow();
  expect(() => reviewProjectDirectory("data", "..", volume)).toThrow();
  for (const input of [{ volume: "../" }, { volume: volume.id, path: "C:\\" }, { volume }, { volume: "R" }])
    expect(unityControlSchema.safeParse({ action: "storage", revision: 0, ...input }).success).toBe(false);
});

it("preserves original disk and data-directory projects across allocation changes and only assigns new projects", () => {
  const store = new Store(":memory:");
  try {
    const project = join(root, "repo"), data = join(tmpdir(), "amo-studio-sandbox", "original");
    const local = unityProjectKey(project, data);
    const key = unityProjectKey(project, data, volume);
    expect(unityPlacement(project, data, [], volume)).toEqual({ key, refs: volume });
    expect(unityPlacement(project, data, [{ key: local, project }], volume)).toEqual({ key: local, refs: undefined });
    expect(unityPlacement(project, data, [{ key, refs: volume, state: "queued" }])).toEqual({ key, refs: volume });
    expect(unityPlacement(project, data, [{ key, refs: volume, state: "failed" }])).toEqual({ key: local, refs: undefined });
    const replacement = { ...volume, id: "b".repeat(64) };
    expect(unityPlacement(project, data, [{ key, refs: volume, project }], replacement)).toEqual({ key, refs: volume });
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([{ key, refs: volume, project }]));
    expect(reviewCheckouts(store)[0]?.checkout).toBe(join(reviewProjectDirectory("data", key, volume), "worktree"));
    // Old preferences have no authority to allocate new projects with the provider off.
    store.setKv(REVIEW_SETTINGS_KEY, JSON.stringify({ team: "foreground", personal: "background", refs: volume, revision: 2, autoBaseline: true }));
    expect(unitySettings(store)).toEqual({ team: "foreground", personal: "background", revision: 2 });
    expect(unityControlSchema.safeParse({ action: "storage", volume: volume.id, revision: 2 }).success).toBe(false);
  } finally { store.close(); }
});

it("keeps a known checkout and the queue visible when a separate ReFS assignment is unreadable", async () => {
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  try {
    await plugin.manager.change("refs-drive", { action: "enable" });
    const path = join(tmpdir(), "amo-studio-sandbox", "repo");
    const key = unityProjectKey(path, queue["root"]());
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([{ key, id: "prior", project: path, path, state: "ready" }]));
    store.setKv("refs.storage.allocation", "{");
    expect(unitySettings(store).storageError).toMatch(/分配记录损坏/);
    expect(queue["placement"](path, "")).toEqual({ key, refs: undefined });
    expect(() => queue["placement"](path, "new")).toThrow(/分配记录损坏/);
    expect(queue["schedule"]()?.rows[0]?.id).toBe("prior");
    await plugin.manager.change("refs-drive", { action: "disable" });
    expect(queue["placement"](path, "new").refs).toBeUndefined();
    expect(store.getKv("refs.storage.allocation")?.value).toBe("{");
  } finally { await queue.stop(); await plugin.stop(); store.close(); }
});

it("keeps automatic baselines opt-in per disk, rejects untrusted paths and detects stale windows", () => {
  const store = new Store(":memory:");
  try {
    expect(() => setAutoBaseline(store, 0, true, volume.id)).toThrow(/ReFS/);
    const grant = vi.spyOn(provider, "assignedVolume").mockReturnValue(volume);
    expect(unitySettings(store).autoBaseline).toBeUndefined();
    setAutoBaseline(store, 0, true, volume.id);
    setAutoBaseline(store, 1, true, volume.id);
    expect(unitySettings(store)).toMatchObject({ autoBaseline: true, revision: 1 });
    expect(() => setAutoBaseline(store, 0, false, volume.id)).toThrow(/其他窗口/);
    configureUnity(store, { action: "configure", source: "personal", mode: "foreground", revision: 1 });
    expect(unitySettings(store).autoBaseline).toBe(true);
    grant.mockReturnValue({ ...volume, id: "b".repeat(64) });
    expect(unitySettings(store).autoBaseline).toBeUndefined();
    expect(() => setAutoBaseline(store, 2, true, volume.id)).toThrow(/ReFS/);
    grant.mockReturnValue(volume);
    expect(unitySettings(store).autoBaseline).toBe(true);
    const control = { action: "rebuild-baseline", key: "a".repeat(24), revision: 2, volume: volume.id };
    expect(unityControlSchema.safeParse(control).success).toBe(true);
    for (const props of [{ key: "../" }, { key: "f".repeat(25) }, { path: root }, { revision: -1 }, { force: true }])
      expect(unityControlSchema.safeParse({ ...control, ...props }).success).toBe(false);
  } finally { store.close(); }
});

it("rejects a new disk at the same letter, low backing space, faulty or missing disks and failed scans", async () => {
  const probe = vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([disk]);
  const id = (await unityVolumes()).volumes[0]!.id;
  expect(await selectedVolume(id)).toEqual({ ...volume, id });
  probe.mockResolvedValue([{ ...disk, id: "replacement" }]);
  await expect(selectedVolume(id)).rejects.toThrow(/离线/);
  probe.mockResolvedValue([{ ...disk, backingBytes: 100 }]);
  await expect(selectedVolume(id)).rejects.toThrow(/空间不足/);
  probe.mockResolvedValue([{ ...disk, refs: false }, { ...disk, healthy: false }, { ...disk, root: null }]);
  expect((await unityVolumes()).volumes).toEqual([]);
  await expect(selectedVolume(id)).rejects.toThrow(/离线/);
  probe.mockResolvedValue(undefined);
  await expect(selectedVolume(id)).rejects.toThrow(/无法读取/);
});

windows("verifies drive identity and ancestor links before creation, and never creates on standby", async () => {
  const temp = mkdtempSync(join(tmpdir(), "amo-test-refs-"));
  try {
    vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([disk]);
    const refs = (await unityVolumes()).volumes[0]!;
    const parent = join(temp, "AMO"), directory = join(parent, "UnityAcceptance", "project");
    await expect(prepareUnityVolume(directory, refs, false)).rejects.toThrow(/归属记录/);
    expect(() => statSync(parent)).toThrow();
    expect(() => checkUnityVolume(directory, { ...refs, serial: "0" })).toThrow();
    const other = join(temp, "other");
    mkdirSync(other);
    symlinkSync(other, parent, "junction");
    await expect(prepareUnityVolume(directory, refs, true)).rejects.toThrow(/不可写/);
    expect(() => statSync(join(other, "UnityAcceptance"))).toThrow();
    const clean = join(temp, "safe", "UnityAcceptance", "project");
    await prepareUnityVolume(clean, refs, true);
    await prepareUnityVolume(clean, refs, false);
    await prepareUnityVolume(clean, refs, true);
    const foreign = join(temp, "safe", "UnityAcceptance", "unknown");
    mkdirSync(join(foreign, "worktree"), { recursive: true });
    await expect(prepareUnityVolume(foreign, refs, true)).rejects.toThrow(/未登记/);
    writeFileSync(join(foreign, ".amo-unity-owner"), "other owner");
    await expect(prepareUnityVolume(foreign, refs, true)).rejects.toThrow(/归属记录不匹配/);
    mkdirSync(join(clean, "worktree", "Game"), { recursive: true });
    symlinkSync(other, join(clean, "worktree", "Game", "Library"), "junction");
    expect(() => checkUnityVolume(clean, refs, "Game")).toThrow(/不可写/);
  } finally { removeTempDir(temp); }
});

it("retains disk ownership for crash recovery and standby when provider defaults change", () => {
  const store = new Store(":memory:");
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  const row = { id: "old", key: "f".repeat(24), refs: volume, started: 10, workspaceId: "workspace", path: "repo",
    project: "project", commit: "commit", automated: true, editor: "editor" } as UnityReviewRun;
  try {
    const retry = queue["crashRecovery"](row);
    expect(retry).toMatchObject({ recoveredFrom: "old", key: row.key, refs: volume });
    expect(queue["targets"]([row])).toEqual([row]);
    vi.spyOn(provider, "assignedVolume").mockReturnValue({ ...volume, id: "b".repeat(64) });
    expect(queue["targets"]([row])).toEqual([row]);
  } finally { store.close(); }
});

windows("uses Git Bash with an isolated UWT cache, literal paths, no force or repository hooks", async () => {
  const temp = mkdtempSync(join(tmpdir(), "amo-test-uwt-"));
  try {
    const script = join(temp, "test tool.sh"), cache = join(temp, "中文 cache & (test)");
    mkdirSync(cache);
    writeFileSync(script, [
      "set -eu",
      'test "$#" = 1',
      // MSYS reports the Windows null device as "nul" when passing /dev/null to Git.
      'case "$(git config core.hooksPath)" in /dev/null|nul) ;; *) exit 1 ;; esac',
      'test "$(git config core.fsmonitor)" = false',
      'test "$GIT_TERMINAL_PROMPT" = 0',
      'printf "%s" "$1" > "$UWT_CACHE_ROOT/$1.txt"',
    ].join("\n"));
    vi.stubEnv("AMO_STUDIO_UWT_SCRIPT", script);
    for (const action of ["seed", "hydrate"] as const) {
      await clone.runUnityCacheTool(temp, cache, action);
      expect(readFileSync(join(cache, action + ".txt"), "utf8")).toBe(action);
    }
    vi.stubEnv("AMO_STUDIO_UWT_SCRIPT", join(temp, "missing"));
    await expect(clone.runUnityCacheTool(temp, cache, "seed")).rejects.toThrow(/找不到内置/);
  } finally { vi.unstubAllEnvs(); removeTempDir(temp); }
}, 15_000);

windows("clones only a matching snapshot and never retries git add after an interrupted clone", async () => {
  const temp = mkdtempSync(join(tmpdir(), "amo-test-refs-"));
  try {
    const directory = join(temp, "AMO", "UnityAcceptance", "project"), checkout = join(directory, "worktree");
    const cwd = join(temp, "repo"), commit = "a".repeat(40), cache = join(temp, "cache");
    mkdirSync(cache);
    const git = vi.spyOn(repo, "git").mockResolvedValue("");
    const cacheRoot = vi.spyOn(clone, "unityCacheRoot").mockResolvedValue(cache);
    const projects = vi.spyOn(clone, "unityProjects").mockResolvedValue([{ prefix: "Game", version: "6000" }]);
    const copy = vi.spyOn(clone, "tryUnityClone").mockResolvedValue(true);
    await createUnityCheckout(cwd, directory, "Game", commit, volume);
    expect(copy).toHaveBeenCalledWith(cwd, checkout, commit, [{ prefix: "Game", version: "6000" }], cache, true);
    expect(git).not.toHaveBeenCalled();
    copy.mockRejectedValueOnce(new Error("克隆中断"));
    await expect(createUnityCheckout(cwd, directory, "Game", commit, volume)).rejects.toThrow("克隆中断");
    expect(git).not.toHaveBeenCalled();
    copy.mockResolvedValue(false);
    await createUnityCheckout(cwd, directory, "Game", commit, volume);
    expect(git.mock.calls[0]?.[1]).toEqual(["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, commit]);
    projects.mockResolvedValue([]);
    await createUnityCheckout(cwd, directory, "Game", commit, volume);
    cacheRoot.mockResolvedValue(join(temp, "missing"));
    await createUnityCheckout(cwd, directory, "Game", commit, volume);
    expect(git).toHaveBeenCalledTimes(3);
    expect(copy).toHaveBeenCalledTimes(3);
    projects.mockResolvedValue([{ prefix: "Game", version: "6000" }]);
    const managed = join(temp, "managed");
    mkdirSync(managed);
    copy.mockResolvedValueOnce(true);
    cacheRoot.mockClear();
    await createUnityCheckout(cwd, directory, "Game", commit, volume, managed);
    expect(cacheRoot).not.toHaveBeenCalled();
    expect(copy).toHaveBeenLastCalledWith(cwd, checkout, commit, [{ prefix: "Game", version: "6000" }], managed, true);
    mkdirSync(directory, { recursive: true });
    writeFileSync(checkout, "unrecognized data");
    await expect(createUnityCheckout(cwd, directory, "Game", commit, volume)).rejects.toThrow(/不可写/);
    expect(git).toHaveBeenCalledTimes(3);
  } finally { removeTempDir(temp); }
});
