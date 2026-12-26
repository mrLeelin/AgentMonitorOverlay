import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { claimReviewCheckoutRoot, REVIEW_ROOT_KEY, REVIEW_RUNS_KEY, reviewCheckoutRoot, reviewCheckouts } from "../../store/review-checkouts.js";
import { getUnityStorage, stopUnityStorage } from "./plugin-storage.js";

const fixtures: { data: string; store: Store }[] = [];
const key = "c".repeat(24);

function fixture() {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-storage-")));
  const store = new Store(join(data, "studio.db"));
  fixtures.push({ data, store });
  return { data, store, current: join(data, "plugins", "unity"), legacy: join(data, "plane-unity") };
}
afterEach(() => {
  for (const { store, data } of fixtures.splice(0)) {
    stopUnityStorage(store);
    store.close();
    removeTempDir(data);
  }
});

async function measured(store: Store) {
  return vi.waitFor(async () => {
    const storage = await getUnityStorage(store);
    expect(storage.scanning).toBe(false);
    return storage;
  }, { timeout: 5000 });
}

it("does not share a temporary data root between independent in-memory Hosts", () => {
  const one = new Store(":memory:"), two = new Store(":memory:");
  try {
    const root = reviewCheckoutRoot(one);
    expect(reviewCheckoutRoot(two)).not.toBe(root);
    expect(claimReviewCheckoutRoot(one)).toBe(root);
  } finally { one.close(); two.close(); }
});

it("chooses the plugin layout only on admission, keeps it through a late legacy directory and reopens it on restart", async () => {
  const { data, store, current, legacy } = fixture();
  const empty = await getUnityStorage(store);
  expect(empty).toMatchObject({ root: current, legacy: false, scanning: false });
  expect(empty.entries.find(e => e.kind === "root")?.directory).toBeUndefined();
  expect(store.getKv(REVIEW_ROOT_KEY)).toBeUndefined();
  claimReviewCheckoutRoot(store);
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([{ key, path: data }]));
  mkdirSync(legacy);
  expect(reviewCheckoutRoot(store)).toBe(current);
  expect(reviewCheckouts(store)[0]?.checkout).toBe(join(current, key, "worktree"));
  const reopened = new Store(store.path);
  try { expect(reviewCheckoutRoot(reopened)).toBe(current); }
  finally { reopened.close(); }
});

it("registers a legacy tree before its first new run and never silently moves its historical evidence", async () => {
  const { store, legacy, current } = fixture();
  mkdirSync(legacy);
  claimReviewCheckoutRoot(store);
  mkdirSync(current, { recursive: true });
  expect(store.getKv(REVIEW_ROOT_KEY)?.value).toBe("legacy");
  expect(await getUnityStorage(store)).toMatchObject({ root: legacy, legacy: true });
});

it.each([true, false])("keeps sparse CLI discovery aligned with the registered data directory (legacy: %s)", useLegacy => {
  const { data, store, current, legacy } = fixture();
  if (useLegacy) mkdirSync(legacy);
  claimReviewCheckoutRoot(store);
  const repo = join(data, "repo"), source = join(repo, "Assets"), editor = join(data, "Editor");
  const projectKey = createHash("sha256").update(process.platform === "win32" ? repo.toLowerCase() : repo).digest("hex").slice(0, 24);
  for (const dir of [source, join(repo, ".git"), join(repo, "ProjectSettings"), join(editor, "Data", "netcorerun"),
    join(editor, "Data", "DotNetSdkRoslyn"), ...[current, legacy].map(base => join(base, projectKey, "worktree", "Library", "ScriptAssemblies"))]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "fixture");
  writeFileSync(join(source, "Test.asmdef"), JSON.stringify({ name: "Test" }));
  writeFileSync(join(source, "Test.cs"), "class Test {}");
  writeFileSync(join(source, "Test.asmdef.meta"), "guid: " + "1".repeat(32));
  writeFileSync(join(source, "Test.cs.meta"), "guid: " + "2".repeat(32));
  writeFileSync(join(editor, "Data", "netcorerun", process.platform === "win32" ? "netcorerun.exe" : "netcorerun"), "fixture");
  writeFileSync(join(editor, "Data", "DotNetSdkRoslyn", "csc.dll"), "fixture");
  const script = fileURLToPath(new URL("../../../../../scripts/unity-precompile-check.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [script, join(source, "Test.asmdef"), "--editor", join(editor, "Unity.exe"), "--emit-rsp", join(data, "test.rsp")],
    { env: { ...process.env, AMO_STUDIO_DATA_DIR: data }, windowsHide: true, encoding: "utf8", timeout: 5000 });
  expect(JSON.parse(output).unityProject).toBe(join(useLegacy ? legacy : current, projectKey, "worktree"));
});

it("honours old runs without an available worktree and never treats a corrupt layout value as a path", () => {
  const { store, data, legacy } = fixture();
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([{ key, path: data }]));
  expect(reviewCheckoutRoot(store)).toBe(legacy);
  store.setKv(REVIEW_ROOT_KEY, data);
  expect(() => claimReviewCheckoutRoot(store)).toThrow(/目录登记/);
  expect(store.getKv(REVIEW_ROOT_KEY)?.value).toBe(data);
});

it("reports the actual program, editor and nested project, measures each folder once and keeps evidence separate", async () => {
  const { store, data, current } = fixture();
  claimReviewCheckoutRoot(store);
  const checkout = join(current, key, "worktree"), project = join(checkout, "Game"), editor = join(data, "Unity.exe");
  const evidence = join(current, key, "runs"), framework = join(current, "test-framework");
  for (const path of [evidence, framework, join(project, "Library", "ScriptAssemblies"), join(project, "Assets")])
    mkdirSync(path, { recursive: true });
  writeFileSync(editor, "editor");
  writeFileSync(join(project, "Library", "ScriptAssemblies", "Game.dll"), "cache");
  writeFileSync(join(project, "Assets", "file"), "asset-data");
  writeFileSync(join(evidence, "test.xml"), "proof");
  writeFileSync(join(framework, "kit.dll"), "kit");
  const row = { key, path: data, editor, unityDirectory: "Game" };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row, row]));
  await Promise.all([getUnityStorage(store), getUnityStorage(store)]);
  const { entries, freeBytes } = await measured(store);
  expect(entries).toHaveLength(9);
  expect(entries.find(e => e.kind === "plugin")?.directory).toBeTruthy();
  expect(entries.find(e => e.kind === "runner")?.directory).toBeTruthy();
  expect(entries.find(e => e.kind === "editor")).toMatchObject({ directory: data, path: editor, bytes: 6 });
  expect(entries.find(e => e.kind === "project")).toMatchObject({ projectName: "Game", directory: project, bytes: 10, partial: false });
  expect(entries.find(e => e.kind === "checkout")).toMatchObject({ directory: checkout });
  expect(entries.find(e => e.kind === "library")).toMatchObject({ directory: join(project, "Library"), bytes: 5, partial: false });
  expect(entries.find(e => e.kind === "evidence")).toMatchObject({ directory: evidence, bytes: 5, partial: false });
  expect(entries.find(e => e.kind === "framework")).toMatchObject({ directory: framework, bytes: 3, partial: false });
  expect(freeBytes).toBeGreaterThan(0);
  writeFileSync(join(evidence, "new.xml"), "another proof");
  expect((await getUnityStorage(store)).entries.find(e => e.kind === "evidence")?.bytes).toBe(5);
  await getUnityStorage(store, true);
  expect((await measured(store)).entries.find(e => e.kind === "evidence")?.bytes).toBe(18);
  const mirror = join(current, key, "assemblies-stable");
  mkdirSync(mirror);
  writeFileSync(join(mirror, "test.dll"), "cache");
  expect((await measured(store)).entries.find(e => e.kind === "assemblies")).toMatchObject({ directory: mirror, bytes: 5 });
});

it("rejects out-of-tree assignments and does not open or count a linked Library or project child", async () => {
  const { store, data, current } = fixture();
  claimReviewCheckoutRoot(store);
  const checkout = join(current, key, "worktree");
  const outside = join(data, "unrelated");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "file"), "should never be measured");
  symlinkSync(outside, join(checkout, "Library"), "junction");
  symlinkSync(outside, join(checkout, "LinkedAsset"), "junction");
  const row = { key, path: data, project: checkout };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row, { ...row, key: "a".repeat(24), unityDirectory: ".." }, { ...row, key: "../../outside" }]));
  const { entries } = await measured(store);
  expect(entries.filter(e => e.kind === "project")).toMatchObject([{ projectKey: key, directory: checkout, bytes: 0, partial: true }]);
  expect(entries.find(e => e.kind === "library")?.directory).toBeUndefined();
  expect(entries.some(e => e.path === outside)).toBe(false);
});
