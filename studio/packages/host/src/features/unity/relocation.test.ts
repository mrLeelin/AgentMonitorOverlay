import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import * as layout from "../../store/review-checkouts.js";
import { PLACEMENTS_KEY, REVIEW_RUNS_KEY, unityProjectKey } from "../../store/review-layout.js";
import * as disks from "../../plugins/refs-volumes.js";
import { reviewGit } from "../repository/review-repository.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { BackgroundUnity } from "./background.js";
import { configureStandby, pauseUnity, standbyPreference, unityControlSchema, unityPaused } from "./acceptance-settings.js";
import * as volumes from "./refs-storage.js";
import { baselineRows } from "./relocation.js";

const git = (cwd: string, ...args: string[]) => reviewGit(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
const volume = { drive: "Q", serial: "100", id: "b".repeat(64) };
let root: string, source: string, local: string, external: string, saved: string, row: UnityReviewRun;
let store: Store, plugin: ReturnType<typeof bindUnityTestPlugin>, reviews: SharedUnityReviews;
const create = () => new SharedUnityReviews(() => store, () => true, () => {}, () => true);
const status = () => reviews.consoleState().relocations![0]!;
const move = () => reviews.control({ action: "relocate", key: status().key, revision: status().revision, volume: status().volume });
const settle = async () => {
  await Promise.all(reviews["running"].values());
  expect(status().phase).toBeUndefined();
  return status();
};

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "amo-move-review-")));
  source = join(root, "repo");
  const project = join(source, "Game");
  mkdirSync(join(project, "ProjectSettings"), { recursive: true });
  mkdirSync(join(project, "Assets"));
  mkdirSync(join(project, "Packages"));
  writeFileSync(join(project, "Packages", "manifest.json"), '{"dependencies":{}}');
  writeFileSync(join(project, "Assets", "file.txt"), "contents");
  writeFileSync(join(project, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  writeFileSync(join(source, ".gitignore"), "Library/\nTemp/\n");
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "commit", "-qm", "source");
  const commit = git(source, "rev-parse", "HEAD"), tree = git(source, "rev-parse", "HEAD^{tree}");
  store = new Store(join(root, "studio.db"));
  plugin = bindUnityTestPlugin(store);
  await plugin.manager.change("refs-drive", { action: "enable" });
  const data = layout.claimReviewCheckoutRoot(store);
  const key = unityProjectKey(project, data);
  local = join(data, key);
  external = join(root, "disk", unityProjectKey(project, data, volume));
  const checkout = join(local, "worktree"), cwd = join(checkout, "Game");
  git(source, "worktree", "add", "--detach", checkout, commit);
  mkdirSync(join(cwd, "Library"));
  writeFileSync(join(cwd, "Library", "ArtifactDB"), "original");
  writeFileSync(join(local, "history"), "keep");
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "inert");
  vi.stubEnv("AMO_STUDIO_UNITY_EDITOR", editor);
  row = { key, id: "run-1", taskId: "task", executionSessionId: "session", workspaceId: store.addWorkspace({ name: "game", path: source }).id,
    path: source, unityDirectory: "Game", state: "ready", started: 100, finishedAt: 120, project: cwd, item: "first",
    snapshot: { head: commit, testSource: "standalone" }, restoredTree: tree, base: commit, commit: "d".repeat(40), editor, automated: true } as unknown as UnityReviewRun;
  saved = JSON.stringify([row]);
  store.setKv(REVIEW_RUNS_KEY, saved);
  store.setKv("refs.storage.allocation", JSON.stringify({ revision: 1, acceptance: volume }));
  configureStandby(store, { action: "standby", revision: 0, projectKey: key, enabled: true }, [key]);
  pauseUnity(store, true);
  const directory = layout.reviewProjectDirectory;
  vi.spyOn(layout, "reviewProjectDirectory").mockImplementation((base, id, refs) => refs ? join(root, "disk", id) : directory(base, id));
  vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([{ root, refs: true, id: "isolated" }]);
  vi.spyOn(disks, "describeVolume").mockReturnValue({ ...volume, freeBytes: 8 * 1024 ** 3 });
  vi.spyOn(volumes, "checkUnityVolume").mockImplementation(() => {});
  vi.spyOn(volumes, "prepareUnityVolume").mockImplementation(async dir => { mkdirSync(dir, { recursive: true }); });
  vi.spyOn(BackgroundUnity.prototype, "reserveCleanup").mockResolvedValue(undefined);
  vi.spyOn(BackgroundUnity.prototype, "reserve").mockResolvedValue(undefined);
  vi.spyOn(BackgroundUnity.prototype, "warm").mockResolvedValue(undefined);
  reviews = create();
  vi.spyOn(reviews["background"].resident, "canReuse").mockReturnValue(true);
}, 30000);

afterEach(async () => {
  await reviews.stop();
  await plugin.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.close();
  removeTempDir(root);
});

it("validates a second checkout before cutover, survives restart, moves back and retires only the backup", async () => {
  expect(status()).toMatchObject({ current: local, target: external, volume: volume.id });
  vi.mocked(BackgroundUnity.prototype.warm).mockRejectedValueOnce(new Error("预热失败"));
  await move();
  expect(reviews.fenceRestart(true)).toBe(false);
  await expect(reviews.control({ action: "resume" })).rejects.toThrow(/正在处理/);
  expect(await settle()).toMatchObject({ failed: true, current: local, message: expect.stringContaining("预热失败") });
  expect(status().progress).toMatchObject({ percent: 70, finishedAt: expect.any(Number) });
  expect(store.getKv(PLACEMENTS_KEY)).toBeFalsy();
  expect(standbyPreference(store).projectKey).toBe(row.key);
  const samples: number[] = [];
  vi.mocked(BackgroundUnity.prototype.warm).mockImplementationOnce(async (_dir, _target, _signal, progress) => {
    for (const stage of ["started", "refresh", "refreshed", "connected", "refresh", "ready"] as const) {
      progress!(stage);
      if (stage === "refresh") progress!("activity", { pid: 100, deadlineAt: Date.now() + 1000, imports: 4 });
      samples.push(status().progress!.percent);
    }
  });
  await move();
  const moved = await settle();
  expect(samples).toEqual([75, 80, 86, 89, 89, 92]);
  expect(moved.progress).toMatchObject({ percent: 100, finishedAt: expect.any(Number), editor: { pid: 100, imports: 4 } });
  expect(moved.progress?.steps?.filter(s => s.label.includes("首次资源刷新"))).toHaveLength(1);
  expect(moved, moved.message).toMatchObject({ current: external, target: local, backup: local, revision: 1 });
  expect(readFileSync(join(external, "worktree", "Game", "Library", "ArtifactDB"), "utf8")).toBe("original");
  expect(standbyPreference(store).projectKey).toBe(moved.key);
  expect(layout.registeredProject({ ...row, path: join(source, "Game") }, layout.reviewCheckoutRoot(store))?.source).toBe(source);
  expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(saved);
  expect(unityPaused(store)).toBe(true);
  expect(layout.reviewCheckouts(store).map(r => r.key)).toEqual(expect.arrayContaining([row.key, moved.key]));
  await reviews.stop();
  reviews = create();
  vi.spyOn(reviews["background"].resident, "canReuse").mockReturnValue(true);
  expect(reviews["placement"](source, "Game")).toEqual({ key: moved.key, refs: volume });
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row, { ...row, id: "older-copy", started: Date.now() + 1 }]));
  expect(reviews["placement"](source, "Game")).toEqual({ key: moved.key, refs: volume });
  store.setKv(REVIEW_RUNS_KEY, saved);
  expect(reviews["targets"]([row])).toMatchObject([{ key: moved.key, commit: row.base }]);
  await expect(reviews.control({ action: "relocate", key: moved.key, revision: 0 })).rejects.toThrow(/变化/);
  await move();
  const back = await settle();
  expect(back, back.message).toMatchObject({ current: local, backup: external, revision: 2 });
  expect(standbyPreference(store).projectKey).toBe(row.key);
  const command = { action: "remove-backup" as const, key: row.key, revision: 2, backupKey: moved.key };
  await expect(reviews.control({ ...command, backupKey: row.key })).rejects.toThrow(/变化/);
  await reviews.control(command);
  expect((await settle()).backup).toBeUndefined();
  expect(status().current).toBe(local);
  expect(existsSync(join(external, "worktree"))).toBe(false);
  expect(readFileSync(join(local, "history"), "utf8")).toBe("keep");
  expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(saved);
}, 90000);

it("rejects pending work, untrusted inputs, stale disk grants and unreadable placement records", async () => {
  const request = { action: "relocate" as const, key: row.key, revision: 0, volume: volume.id };
  expect(unityControlSchema.safeParse({ ...request, path: root }).success).toBe(false);
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row, { ...row, state: "queued", id: "pending" }]));
  await expect(reviews.control(request)).rejects.toThrow(/队列/);
  store.setKv(REVIEW_RUNS_KEY, saved);
  await expect(reviews.control({ ...request, volume: undefined })).rejects.toThrow(/变化/);
  vi.mocked(BackgroundUnity.prototype.reserveCleanup).mockImplementationOnce(async () => {
    store.setKv("refs.storage.allocation", JSON.stringify({ revision: 2 }));
    return undefined;
  });
  await reviews.control(request);
  expect(await settle()).toMatchObject({ current: local, failed: true });
  expect(existsSync(external)).toBe(false);
  store.setKv(PLACEMENTS_KEY, "{");
  expect(() => reviews["placement"](source, "Game")).toThrow(/迁移登记/);
  expect(reviews.summary().state).toBe("error");
  expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(saved);
}, 30000);

it("does not turn an old or moved receipt into a new automatic baseline", () => {
  const data = layout.reviewCheckoutRoot(store);
  const r = { ...row, refs: volume, key: unityProjectKey(join(source, "Game"), data, volume) };
  const active = { local: row.key, key: r.key, refs: volume, revision: 1, anchor: row.id, switchedAt: 200 };
  expect(baselineRows([r], [active], data)).toEqual([]);
  expect(baselineRows([{ ...r, started: 201 }], [active], data)).toHaveLength(1);
  expect(baselineRows([{ ...r, started: 301 }], [{ ...active, key: row.key, refs: undefined }], data)).toEqual([]);
});
