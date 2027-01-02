import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { UNITY_FRAME_RETENTION_KEY } from "../../store/retention.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { reclaimUnityArchives } from "./shared-retention.js";
import { requestStamp } from "./shared-reuse.js";
import { git } from "../repository/git.js";
import { readyToRemove } from "../checkout/snapshot.js";
import { HostService } from "../../service.js";
import { startHostServer } from "../../http/server.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";

vi.mock("../repository/git.js", { spy: true });
vi.mock("../checkout/snapshot.js", { spy: true });

const day = 86_400_000;
const roots: { path: string; store: Store; plugin: ReturnType<typeof bindUnityTestPlugin> }[] = [];
afterEach(async () => {
  for (const { path, store, plugin } of roots.splice(0)) { await plugin.stop(); store.close(); removeTempDir(path); }
});

function fixture() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-retention-")));
  const store = new Store(join(path, "studio.db"));
  roots.push({ path, store, plugin: bindUnityTestPlugin(store) });
  const workspace = store.addWorkspace({ name: "Unity", path });
  const changed = vi.fn();
  const queue = new SharedUnityReviews(() => store, () => false, changed, () => true);
  const key = "a".repeat(24), base = join(path, "plane-unity", key);
  const checkout = join(base, "worktree");
  mkdirSync(checkout, { recursive: true });
  function add(state: "ready" | "failed", column: "doing" | "done" = "done") {
    const task = store.createTask({ title: "review", workspaceId: workspace.id });
    store.updateTask(task.id, { column });
    const run: UnityReviewRun = { key, id: randomUUID(), taskId: task.id, jobId: randomUUID(), item: "#1", resultId: randomUUID(),
      state, editor: "fixture", video: true, path, commit: "a".repeat(40), seconds: 3, project: checkout, finishedAt: Date.now() };
    const dir = join(base, "runs", run.id);
    for (const name of ["frames", "frames-after-gap"]) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, "frame-0001.png"), "frame");
    }
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state }));
    for (const name of ["runtime.mp4", "editor.log", "tests.xml", "frame-index.tsv", "observations.tsv"]) writeFileSync(join(dir, name), "evidence");
    store.setKv("plane-unity.runs", JSON.stringify([...JSON.parse(store.getKv("plane-unity.runs")?.value ?? "[]"), run]));
    return { dir, run };
  }
  const scan = (days: number) => queue.reclaimStorage(Date.now() + days * day, () => false, message => {
    if (message.includes("skipped")) throw new Error(message);
  }, true);
  return { store, checkout, add, scan, changed, queue };
}

it("binds the current PNG to its run, retains it after cleanup and refuses a missing image or a leftover MP4", async () => {
  const { store, queue, add, scan } = fixture();
  const { run, dir } = add("ready");
  delete run.video;
  run.image = "png";
  run.base = run.commit;
  store.setKv("plane-unity.runs", JSON.stringify([run]));
  const path = join(dir, "runtime.png");
  expect(queue.proof(run)).toBeUndefined();
  expect(() => queue.media(run.taskId, run.id, "video")).toThrow();
  writeFileSync(path, Buffer.from(TINY_PNG_BASE64, "base64"));
  expect(queue.proof(run)?.tested).toContain("保存试玩画面");
  expect(queue.proof(run, run.id)).toBeDefined();
  expect(queue.matchesDeliveryMedia({ ...run, base: run.commit }, run.id, "png")).toBe(true);
  expect(queue.matchesDeliveryMedia({ ...run, base: run.commit }, run.id, "gif")).toBe(false);
  expect(queue.screenshots(run.taskId, run.id)).toEqual([path]);
  expect(() => queue.media("another-task", run.id, "image")).toThrow();
  expect(queue.media(run.taskId, run.id, "image").path).toBe(path);
  store.setKv(UNITY_FRAME_RETENTION_KEY, "14");
  await scan(16);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(join(dir, "frames", "frame-0001.png"))).toBe(false);
  writeFileSync(path, "wrong bytes");
  expect(queue.proof(run)).toBeUndefined();
  expect(() => queue.media(run.taskId, run.id, "image")).toThrow();
});

it("keeps original frames while a named screenshot is missing or changed, and returns the complete ordered group after retention", async () => {
  const { store, queue, add, scan } = fixture();
  const { run, dir } = add("ready");
  delete run.video;
  unlinkSync(join(dir, "frame-index.tsv"));
  const bytes = Buffer.from(TINY_PNG_BASE64, "base64");
  const labels = ["打开", "刷新", "重开"];
  const paths = ["runtime.png", "runtime-0001.png", "runtime-0002.png"].map(file => join(dir, file));
  const original = join(dir, "frames", "frame-0001.png");
  const manifest = join(dir, "screenshots.json");
  run.image = "png";
  run.automated = true;
  run.method = "UnityTests.PlayMode.Panel.Render";
  run.base = run.commit;
  run.expectedChecks = 1;
  run.visualAudit = { frames: 3, changes: "AA==", warnings: [], screenshots: labels.map(label => ({ label, sha256: createHash("sha256").update(bytes).digest("hex") })) };
  const outcome = () => queue.botOutcome({ ...run, base: run.commit });
  writeFileSync(join(dir, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"ready"}\nAMO_UNITY_RUN_COMPLETE\n');
  writeFileSync(manifest, JSON.stringify(labels));
  store.setKv("plane-unity.runs", JSON.stringify([run]));
  store.setKv(UNITY_FRAME_RETENTION_KEY, "14");
  writeFileSync(paths[0]!, bytes);
  writeFileSync(paths[2]!, bytes);
  await scan(16);
  expect(existsSync(original)).toBe(true);
  await expect(queue.deliveryScreenshots(run.taskId, run.id)).rejects.toThrow("截图");
  expect(await outcome()).toMatchObject({ state: "failed", failureStage: "environment" });
  expect(queue.proof(run)).toBeUndefined();
  writeFileSync(paths[1]!, Buffer.concat([bytes, Buffer.from("changed")]));
  await scan(16);
  expect(existsSync(original)).toBe(true);
  writeFileSync(paths[1]!, bytes);
  writeFileSync(manifest, JSON.stringify(labels.slice().reverse()));
  await scan(16);
  expect(existsSync(original)).toBe(true);
  expect(queue.proof(run)).toBeUndefined();
  expect((await outcome())?.screenshotPaths).toBeUndefined();
  await expect(queue.deliveryScreenshots(run.taskId, run.id)).rejects.toThrow("截图");
  writeFileSync(manifest, JSON.stringify(labels));
  await scan(16);
  expect(existsSync(original)).toBe(false);
  expect(queue.proof(run)).toBeDefined();
  expect(queue.screenshots(run.taskId, run.id)).toEqual(paths);
  expect(await queue.deliveryScreenshots(run.taskId, run.id)).toEqual(paths.map((path, i) => ({ path, size: bytes.length, ...run.visualAudit!.screenshots![i] })));
  await expect(queue.deliveryScreenshots("other", run.id)).rejects.toThrow("截图");
  expect(await outcome()).toMatchObject({ state: "ready", complete: true, frameCount: 3, screenshotPaths: paths });
  const entries = run.visualAudit!.screenshots!;
  const candidate = { ...run, base: run.commit };
  expect(queue.proof(run, run.id)).toBeDefined();
  expect(queue.proof(run, "other")).toBeUndefined();
  run.editor = join(dir, "Unity.exe");
  writeFileSync(run.editor, "original");
  run.orderStamp = requestStamp(run, dir, true);
  expect(run.orderStamp).toBeTruthy();
  store.setKv("plane-unity.runs", JSON.stringify([run]));
  expect(queue.proof(run, run.id)).toBeDefined();
  writeFileSync(run.editor, "updated-editor");
  expect(queue.proof(run, run.id)).toBeUndefined();
  expect(queue.proof(run)).toBeDefined();
  expect(queue.matchesDeliveryMedia(candidate, run.id, "png", entries)).toBe(true);
  expect(queue.matchesDeliveryMedia(candidate, run.id, "png")).toBe(false);
  expect(queue.matchesDeliveryMedia(candidate, run.id, "gif", entries)).toBe(false);
  unlinkSync(paths[1]!);
  expect(queue.proof(run)).toBeUndefined();
  expect(queue.matchesDeliveryMedia(candidate, run.id, "png", entries)).toBe(true);
  expect(queue.matchesDeliveryMedia(candidate, run.id, "png", entries.slice().reverse())).toBe(false);
  expect(queue.matchesDeliveryMedia({ ...candidate, resultId: "another" }, run.id, "png", entries)).toBe(false);
  expect(queue.matchesDeliveryMedia({ ...candidate, commit: "another" }, run.id, "png", entries)).toBe(false);
  store.setKv("plane-unity.runs", JSON.stringify([run, { ...run, id: "new", state: "failed" }]));
  expect(queue.matchesDeliveryMedia(candidate, run.id, "png", entries)).toBe(false);
});

it.each(["png", "gif"] as const)("serves the correct %s from the current review only and keeps old video links readable", async format => {
  const { store, add } = fixture();
  const servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  const http = await startHostServer({ service: host, port: 0, token: "ui-fixture" });
  try {
    host.config.updateSettings({ teamTasksEnabled: true });
    const { run, dir } = add("ready"), old = add("ready");
    delete run.video;
    run.image = format;
    const bytes = readFileSync(fileURLToPath(new URL("../../../../../design/" + (format === "gif" ? "claude-runner-preview/preview.gif" : "icon/viewfinder-512.png"), import.meta.url)));
    writeFileSync(join(dir, "runtime." + format), bytes);
    store.setKv("plane-unity.runs", JSON.stringify([run, old.run]));
    const get = (task: string, id: string, kind: string, token = "ui-fixture") =>
      fetch(`${http.url}/api/team-board/local/${task}/bot/unity-review/${id}/${kind}?token=${token}`, { headers: { connection: "close" } });
    const image = await get(run.taskId, run.id, "image");
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/" + format);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
    expect((await get(run.taskId, run.id, "image", "invalid")).status).toBe(401);
    expect((await get(old.run.taskId, run.id, "image")).status).toBe(404);
    expect((await get(run.taskId, run.id, "video")).status).toBe(404);
    expect((await get(old.run.taskId, old.run.id, "image")).status).toBe(404);
    const history = await get(old.run.taskId, old.run.id, "video");
    expect(history.headers.get("content-type")).toBe("video/mp4");
    expect(await history.text()).toBe("evidence");
  } finally {
    await http.close();
    await host.stopWorkflows();
    await servers.close();
  }
});

it("expires failed diagnostics after seven days, keeps active work and does not wake completed jobs", async () => {
  const { store, checkout, add, scan, changed, queue } = fixture();
  const old = add("failed"), active = add("failed", "doing");
  await scan(6);
  expect(existsSync(old.dir)).toBe(true);
  await scan(8);
  expect(existsSync(old.dir)).toBe(false);
  expect(existsSync(active.dir)).toBe(true);
  expect(existsSync(checkout)).toBe(true);
  const { jobId, taskId, resultId } = old.run;
  expect(queue.latestRun(jobId, taskId, resultId)).toMatchObject({ state: "failed", message: expect.stringContaining("清理") });
  expect(queue.latestRun(jobId, taskId, resultId)?.video).toBeUndefined();
  store.updateTask(active.run.taskId, { column: "done" });
  await scan(9);
  expect(existsSync(active.dir)).toBe(false);
  expect(changed).not.toHaveBeenCalled();
});

it("expires only generated PNGs with a saved video, respecting the selected retention", async () => {
  const { store, add, scan } = fixture();
  const { dir } = add("ready");
  const frame = join(dir, "frames", "frame-0001.png");
  writeFileSync(join(dir, "frames", "manual.png"), "manual");
  const missing = add("ready");
  writeFileSync(join(missing.dir, "runtime.mp4"), "");
  await scan(29);
  expect(existsSync(frame)).toBe(true);
  store.setKv(UNITY_FRAME_RETENTION_KEY, "");
  await scan(91);
  expect(existsSync(frame)).toBe(true);
  store.setKv(UNITY_FRAME_RETENTION_KEY, "14");
  await scan(15);
  expect(existsSync(frame)).toBe(false);
  expect(existsSync(join(dir, "frames-after-gap", "frame-0001.png"))).toBe(false);
  expect(existsSync(join(missing.dir, "frames", "frame-0001.png"))).toBe(true);
  for (const file of ["runtime.mp4", "editor.log", "tests.xml", "frame-index.tsv", "observations.tsv", "frames/manual.png"]) expect(existsSync(join(dir, file))).toBe(true);
});

it("preserves recovery files, mismatched results and linked paths", async () => {
  const { checkout, add, scan } = fixture();
  const a = add("failed"), b = add("failed"), c = add("failed");
  mkdirSync(join(a.dir, "editor-modified"));
  writeFileSync(join(b.dir, "status.json"), JSON.stringify({ state: "ready" }));
  symlinkSync(checkout, join(c.dir, "external"), "junction");
  await scan(90);
  for (const x of [a, b, c]) expect(existsSync(x.dir)).toBe(true);
  expect(existsSync(checkout)).toBe(true);
});

it("runs independently of the execution tree policy, protects queued jobs and persists the frame setting", async () => {
  const { store, add } = fixture();
  const servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  try {
    const old = add("failed"), success = add("ready");
    expect(host.config.settings()).toMatchObject({ unityFrameRetentionDays: 30, planeWorktreeRetentionDays: null });
    expect(() => host.config.updateSettings({ unityFrameRetentionDays: -1 })).toThrow("截图保留时间");
    host.config.updateSettings({ unityFrameRetentionDays: 7 });
    expect(host.config.settings().unityFrameRetentionDays).toBe(7);
    const saved = store.getKv("plane-unity.runs")!.value;
    store.setKv("plane-unity.runs", JSON.stringify([...JSON.parse(saved), { ...old.run, id: randomUUID(), state: "queued" }]));
    await host.retention.run(Date.now() + 8 * day);
    expect(existsSync(old.dir)).toBe(true);
    store.setKv("plane-unity.runs", saved);
    await host.retention.run(Date.now() + 9 * day);
    expect(existsSync(old.dir)).toBe(false);
    expect(existsSync(join(success.dir, "frames", "frame-0001.png"))).toBe(false);
    expect(existsSync(join(success.dir, "runtime.mp4"))).toBe(true);
  } finally {
    host.taskPlans.stop();
    await host.retention.stop();
    await servers.close();
  }
});

it("runs the local policy without the platform while leaving orders, unknown owners and archives untouched", async () => {
  const { store, add } = fixture();
  const servers = new FakeServers([]);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { teamPlatform: false, deferWorkflows: true });
  const gitCalls = vi.mocked(git);
  gitCalls.mockClear();
  try {
    const local = add("ready"), failure = add("failed"), order = add("failed"), orphan = add("ready");
    const rows = JSON.parse(store.getKv("plane-unity.runs")!.value) as UnityReviewRun[];
    for (const run of rows) {
      if (run.id === order.run.id) continue;
      const task = store.getTask(run.taskId)!;
      const session = store.createSession({ taskId: task.id, workspaceId: task.workspaceId, parentId: null, topicId: null, kind: "main",
        runtime: "codex", profileId: "local", title: "isolated", status: "idle", writer: "workbench", runtimeRef: null });
      run.executionSessionId = run.id === orphan.run.id ? "unknown" : session.id;
      run.workspaceId = task.workspaceId;
      run.jobId = `local-task:${task.id}:${task.workspaceId}`;
    }
    const parked = { ...order.run, id: randomUUID(), state: "queued" };
    host.config.updateSettings({ unityFrameRetentionDays: 3 });
    const archive = join(roots[0]!.path, "plane-unity-archive", "worktree-before-android-1234abcd");
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, ".git"), "retained");
    const time = Date.now() + 8 * day;
    store.setKv("plane-unity.runs", JSON.stringify([...rows, { ...parked, state: "recording" }]));
    await host.retention.run(time);
    expect(existsSync(failure.dir)).toBe(true);
    store.setKv("plane-unity.runs", JSON.stringify([...rows, parked]));
    await host.retention.run(time + 3_600_000);
    const frame = (dir: string) => existsSync(join(dir, "frames", "frame-0001.png"));
    expect(frame(local.dir)).toBe(false);
    expect(existsSync(join(local.dir, "runtime.mp4"))).toBe(true);
    expect(existsSync(failure.dir)).toBe(false);
    expect(frame(order.dir)).toBe(true);
    expect(frame(orphan.dir)).toBe(true);
    expect(gitCalls).not.toHaveBeenCalled();
    expect(existsSync(archive)).toBe(true);
    const after = JSON.parse(store.getKv("plane-unity.runs")!.value) as UnityReviewRun[];
    expect(after.filter(row => row.expired).map(row => row.id)).toEqual([failure.run.id]);
    expect(after.find(row => row.id === order.run.id)).toEqual(order.run);
    expect(after.find(row => row.id === parked.id)).toEqual(parked);
  } finally { await host.stopWorkflows(); await servers.close(); }
});

it("only asks Git to remove a clean, registered, detached archive whose HEAD is already retained", async () => {
  const { store, checkout } = fixture();
  const data = roots[0]!.path;
  const source = join(data, "repo"), admin = join(source, ".git"), head = "a".repeat(40);
  const old = join(data, "plane-unity-archive", "worktree-before-android-1234abcd");
  mkdirSync(old, { recursive: true });
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(old, ".git"), "fixture");
  const removed: string[] = [];
  let retained = false;
  vi.mocked(git).mockImplementation(async (_, args) => {
    if (args[0] === "worktree" && args[1] === "list") return `worktree ${source}\0\0worktree ${old}\0HEAD ${head}\0detached\0\0`;
    if (args[0] === "ls-files") return "";
    if (args[0] === "for-each-ref") return retained ? "refs/heads/main" : "";
    if (args[0] === "rev-parse") return args.includes("--git-common-dir") ? admin : args.includes("--show-toplevel") ? old : head;
    expect(args).toEqual(["worktree", "remove", "--", old]);
    removed.push(args[3]!);
    return "";
  });
  const clean = vi.mocked(readyToRemove).mockReturnValue(true);
  const scan = () => reclaimUnityArchives(store, join(data, "plane-unity"), [source], () => true);
  expect(await scan()).toBe(0);
  retained = true;
  clean.mockReturnValue(false);
  expect(await scan()).toBe(0);
  clean.mockReturnValue(true);
  const lock = join(old, "Client", "Temp", "UnityLockfile");
  mkdirSync(join(old, "Client", "Temp"), { recursive: true });
  writeFileSync(lock, "");
  expect(await scan()).toBe(0);
  expect(removed).toEqual([]);
  unlinkSync(lock);
  expect(await scan()).toBe(1);
  expect(removed).toEqual([old]);
  expect(existsSync(checkout)).toBe(true);
});
