import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import * as uwt from "../checkout/unity-worktree.js";
import { baselineInventory, type BaselineTree, checkHydration, hydrateBaseline, latestBaselineSources, UnityBaselines } from "./auto-baseline.js";
import type { UnityReviewRun as Run } from "./shared-review.js";

const volume = "a".repeat(64);
const row = { id: "one", key: "b".repeat(24), refs: { drive: "Q", id: volume, serial: "7" }, state: "ready", automated: true,
  project: "isolated", path: "repo", tree: "c".repeat(40), commit: "a".repeat(40), started: 100 } as Run;
let tree: BaselineTree;
const cache = { path: "inert", commit: row.commit, version: "6000.0.30f1" };
const tool = () => vi.mocked(uwt.runUnityCacheTool);
const restore = () => hydrateBaseline(tree, cache, () => {});
beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), "amo-test-baseline-")), cwd = join(directory, "worktree");
  mkdirSync(cwd);
  tree = { directory, cwd, checkout: cwd, source: directory, unityDirectory: "" };
  vi.spyOn(uwt, "runUnityCacheTool").mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); removeTempDir(tree.directory); });

it("uses the most recent actual launch per volume and never seeds an older run from a changed checkout", () => {
  const newest = { ...row, id: "two", started: 101 };
  expect(latestBaselineSources([row, newest], volume)).toEqual([newest]);
  expect(latestBaselineSources([newest, row], volume)).toEqual([newest]);
  expect(latestBaselineSources([row], "e".repeat(64))).toEqual([]);
  for (const change of [{ state: "failed" }, { state: "running" }, { interrupted: true }, { canceled: true }, { snapshot: {} },
    { invalidatedAt: "execution" }, { expired: true }, { automated: undefined }, { cleanup: {} }, { tree: undefined }, { project: undefined }])
    expect(latestBaselineSources([row, { ...newest, ...change } as Run], volume)).toEqual([]);
  for (const change of [{ reusedFrom: { runId: row.id, commit: row.commit } }, { started: undefined }])
    expect(latestBaselineSources([row, { ...newest, ...change }], volume)).toEqual([row]);
});

it("does not trust a corrupted registry or let it hide the failed state", async () => {
  const store = new Store(":memory:");
  try {
    const manager = new UnityBaselines(() => store), value = JSON.stringify({ [row.key]: { generation: "../", volume } });
    store.setKv("unity.acceptance.baselines", value);
    expect(await manager.cache(row, tree)).toBeUndefined();
    expect(manager.status([row], volume)[0]).toMatchObject({ phase: "invalid", canRebuild: false });
    expect(baselineInventory(store)(tree.directory, row.key, volume)).toBeUndefined();
    expect(store.getKv("unity.acceptance.baselines")?.value).toBe(value);
  } finally { store.close(); }
});

it.each(["Library", "Library.uwt-new", "Library.uwt-old"])("never overwrites %s while restoring a missing import", async name => {
  const dir = join(tree.cwd, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "keep"), "untouched");
  await expect(restore()).rejects.toThrow(/Library/);
  expect(readFileSync(join(dir, "keep"), "utf8")).toBe("untouched");
  expect(tool()).not.toHaveBeenCalled();
});

it("allows normal import after an early refusal, fences concurrent hydration and protects uncertain writes after a restart", async () => {
  tool().mockRejectedValueOnce(new Error("unsupported"));
  await restore();
  await checkHydration(tree);
  tool().mockImplementationOnce(async () => {
    await expect(restore()).rejects.toThrow(/上次还原/);
    throw new uwt.UnityCacheInterrupted("conflict", "timeout");
  });
  await expect(restore()).rejects.toThrow("timeout");
  await expect(checkHydration(tree)).rejects.toThrow(/上次还原/);
  expect(tool()).toHaveBeenCalledTimes(2);
});

it.each(["partial", "commit", "version", "receipt"])("protects incomplete Library and incorrect %s on hydration", async failure => {
  const lib = join(tree.cwd, "Library");
  tool().mockImplementation(async () => {
    mkdirSync(lib);
    if (failure === "partial") throw new Error("disk full");
    writeFileSync(join(lib, "ArtifactDB"), "ok");
    const commit = failure === "commit" ? "b".repeat(40) : row.commit, version = failure === "version" ? "other" : cache.version;
    if (failure !== "receipt") writeFileSync(join(lib, ".uwt-hydration.txt"), "golden_commit=" + commit + "\ngolden_unity=" + version);
  });
  await expect(restore()).rejects.toThrow();
  expect(existsSync(lib)).toBe(true);
  await expect(restore()).rejects.toThrow(/上次还原/);
  expect(tool()).toHaveBeenCalledOnce();
});
