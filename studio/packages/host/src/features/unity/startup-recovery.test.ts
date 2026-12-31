import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import * as repository from "../repository/review-repository.js";
import * as git from "../repository/git.js";
import { REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { UnitySearchStartupFailure } from "./diagnostics.js";
import * as generated from "./generated.js";
import * as live from "./live-checkout.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { runUnityReviewProcess, type UnityProcessState } from "./shared-process.js";
import { invalidatedMessage, recordTeamRecoveryFailure, SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { editorStamp } from "./shared-reuse.js";

afterEach(() => { vi.restoreAllMocks(); });

const commit = "a".repeat(40), base = "b".repeat(40);
const candidate = { jobId: "job", taskId: "task", path: "fixture", resultId: "snapshot:snap", item: "test", commit, base,
  workspaceId: "workspace", executionSessionId: "session" };
const run: UnityReviewRun = { ...candidate, key: "project", id: "original", state: "opening", mode: "editmode", noGraphics: true,
  automated: true, requestedAt: 10, started: 20, buildTarget: "android", seconds: 60, editor: "fixture",
  method: "UnityTests.EditMode.Example.First", additionalTests: ["Example.Second"], unityTestSource: "Assets/Tests.cs",
  snapshot: { ephemeral: true, source: "working-tree-snapshot", snapshotId: "snap", taskId: "task", sessionId: "session", worktree: "fixture",
    head: base, commit, directory: "", tree: "c".repeat(40), digest: "d".repeat(64), changedPaths: ["Assets/Tests.cs"] } };

it("requeues the same frozen candidate once, after cleanup, with separate evidence and a single snapshot lease", async () => {
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  const dir = mkdtempSync(join(tmpdir(), "amo-search-retry-"));
  const editor = join(dir, "editor-stamp");
  writeFileSync(editor, "fixture");
  const original = { ...run, editor };
  const release = vi.spyOn(queue.snapshots, "release").mockResolvedValue(undefined);
  const rows = () => JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value) as UnityReviewRun[];
  const failed = { state: "failed", failureStage: "environment", report: { pid: 34, nunit: "unverified", environment: "failed",
    released: true, execution: "resident" } } as const;
  try {
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([original]));
    queue["startedEditors"].set(run.id, editorStamp(editor)!);
    vi.spyOn(queue["background"], "failedBeforeDispatch").mockReturnValue(true);
    queue["restoreStandalone"] = async () => { expect(rows()).toHaveLength(1); };
    await queue["finishRun"]({ ...original, ...failed, cleanup: { from: base }, message: "Search" });
    const [first, next] = rows();
    expect(first).toMatchObject({ id: run.id, state: "failed", message: expect.stringContaining(next!.id) });
    expect(next).toMatchObject({ ...candidate, state: "queued", recoveredFrom: run.id, snapshot: run.snapshot, noGraphics: true,
      method: run.method, mode: run.mode, automated: true, buildTarget: run.buildTarget, additionalTests: run.additionalTests,
      unityTestSource: run.unityTestSource, screeningAt: expect.any(Number) });
    expect(next!.id).not.toBe(run.id);
    expect(next!.report).toBeUndefined();
    expect(next!.cleanup).toBeUndefined();
    expect(release).not.toHaveBeenCalled();
    expect(await queue.botOutcome(candidate)).toMatchObject({ id: next!.id, recoveredFrom: run.id, waitReason: "preflight" });
    const waiting = queue.waitForRun(candidate, run.id);
    queue["startedEditors"].set(next!.id, editorStamp(editor)!);
    await queue["finishRun"]({ ...next!, ...failed });
    await waiting;
    expect(rows()).toHaveLength(2);
    expect(rows()[1]?.accounting?.retryOf).toBe(run.id);
    expect(release).toHaveBeenCalledExactlyOnceWith(run.snapshot);
  } finally { await queue.stop(); await plugin.stop(); store.close(); removeTempDir(dir); }
});

it("requires an in-memory startup failure and rejects stale versions, cancellation, newer inputs and failed tests", async () => {
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  const current = vi.fn(() => true);
  const queue = new SharedUnityReviews(() => store, current, () => {}, () => true);
  const beforeDispatch = vi.spyOn(queue["background"], "failedBeforeDispatch");
  queue["sameEditor"] = () => true;
  vi.spyOn(queue.snapshots, "release").mockResolvedValue(undefined);
  const failed: UnityReviewRun = { ...run, state: "failed", failureStage: "environment", message: "Search LMDB",
    report: { execution: "resident", nunit: "unverified", environment: "failed", released: true } };
  try {
    for (const fault of ["restart", "cancel", "superseded", "changed", "nunit", "started", "cleanup"]) {
      const prior = [{ ...run, canceled: fault === "cancel" }, ...(fault === "superseded" ? [{ ...run, id: "newer" }] : [])];
      store.setKv(REVIEW_RUNS_KEY, JSON.stringify(prior));
      beforeDispatch.mockReturnValue(fault !== "restart");
      current.mockReturnValue(fault !== "changed");
      queue["restoreStandalone"] = async () => { throw new Error("cleanup"); };
      await queue["finishRun"]({ ...failed, ...(fault === "cleanup" && { cleanup: { from: base } }),
        ...(fault === "nunit" && { report: { ...failed.report, nunit: "failed" } }),
        ...(fault === "started" && { timings: { testReadyMs: 0 } }) });
      expect(JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value), fault).toHaveLength(prior.length);
    }
  } finally { await queue.stop(); await plugin.stop(); store.close(); }
});

it("distinguishes NUnit success on a stale snapshot from acceptance of the current head", () => {
  const detail = invalidatedMessage({ ...run, report: { nunit: "passed" } }, "c".repeat(40));
  for (const part of ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "NUnit 已通过", "未确认当前版本通过"]) expect(detail).toContain(part);
  expect(invalidatedMessage(run, null)).not.toContain("NUnit 已通过");
});

it.each(["nunit", "assertion", "canceled", "unverified", "passed", "lost-ownership"])("keeps independent recovery and test outcomes (%s)", fault => {
  const row: UnityReviewRun = { ...run, requestSource: "team", executionSessionId: undefined, snapshot: undefined,
    state: "failed", canceled: fault === "canceled", failureStage: fault === "lost-ownership" ? "environment" : undefined,
    message: "original result", report: { environment: "passed", nunit: fault === "unverified" ? "unverified" :
      fault === "assertion" || fault === "passed" ? "passed" : "failed",
      assertions: { state: fault === "assertion" ? "failed" : "unverified", total: 6, passed: 1 } } };
  const before = structuredClone(row.report);
  recordTeamRecoveryFailure(row, new live.UnknownEditorOutput("Tests.meta"));
  expect(row.report).toMatchObject({ ...before, environment: "failed", reason: "Tests.meta" });
  expect(row.message).toContain("original result");
  expect(row.message).toContain("Tests.meta");
  expect(row.state).toBe("failed");
  expect(row.failureStage).toBe(fault === "nunit" || fault === "assertion" ? undefined : "environment");
});

it("collects only ordinary modified material blobs, never a staged edit, untracked material or mixed diff", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "amo-material-check-"));
  const name = "Assets/Card.mat", observed = "e".repeat(40);
  let rows = " M " + name + "\0";
  try {
    mkdirSync(join(dir, "Assets"));
    writeFileSync(join(dir, name), "changed");
    writeFileSync(join(dir, ".git"), "mock");
    vi.spyOn(git, "git").mockImplementation(async (_, args) => {
      if (args.includes("rev-parse")) return args.includes("--abbrev-ref") ? "HEAD" : commit;
      if (args.includes("status")) return rows;
      if (args.includes("ls-tree")) return "100644 blob " + commit + "\t" + name + "\0";
      if (args.includes("hash-object")) return observed;
      throw new Error("unexpected command");
    });
    await expect(live.checkLiveTree(dir, dir, commit)).rejects.toMatchObject({ files: new Map([[name, observed]]) });
    for (const other of ["M  " + name, "?? " + name, " M " + name + "\0?? Assets/Extra.cs"]) {
      rows = other + "\0";
      const failure = await live.checkLiveTree(dir, dir, commit).catch(e => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(live.MaterialChanges);
    }
  } finally { removeTempDir(dir); }
});

it.each(["format", "changed", "unverified", "other-owner", "other-file"])("checks ownership and verifies the restored checkout before accepting material output (%s)", async fault => {
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  const cwd = mkdtempSync(join(tmpdir(), "amo-material-run-"));
  const row = { ...run, project: cwd, recipe: { kind: "test" as const, waitForCompletion: false } };
  const phases: string[] = [];
  try {
    queue["directory"] = () => cwd;
    queue["runTree"] = () => ({ checkout: cwd, cwd, directory: cwd, source: "fixture", unityDirectory: "" });
    queue["assertSharedCheckout"] = () => {};
    vi.spyOn(queue.snapshots, "release").mockResolvedValue(undefined);
    vi.spyOn(repository, "reviewRef").mockImplementation(root => root === cwd ? commit : base);
    vi.spyOn(repository, "reviewBranch").mockReturnValue(null);
    const background = queue["background"];
    const status = vi.spyOn(background.resident, "status", "get").mockReturnValue({
      state: "idle", runId: fault === "other-owner" ? "different" : row.id, cwd, pid: 42, started: 12,
    });
    vi.spyOn(background.resident, "release").mockImplementation(async cause => {
      if (cause === "restore") phases.push("stop");
      status.mockReturnValue({ state: "closed" });
    });
    vi.spyOn(background, "reserveCleanup").mockImplementation(async () => { phases.push("lease"); return undefined; });
    vi.spyOn(live, "checkLiveTree").mockImplementationOnce(async () => {
      if (fault === "other-file") throw new Error("unknown");
      throw new live.MaterialChanges(new Map([["Assets/card.mat", "changed"]]));
    }).mockImplementation(async () => {
      phases.push("verify");
      if (fault === "unverified") throw new Error("new residue");
    });
    vi.spyOn(generated, "restoreMaterials").mockImplementation(async (_, version, archive, files, verify) => {
      verify();
      expect(version).toBe(commit);
      expect(archive).toBe(join(cwd, "editor-modified"));
      expect(files.get("Assets/card.mat")).toBe("changed");
      phases.push("restore");
      return fault === "format" || fault === "unverified";
    });
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row]));
    writeFileSync(join(cwd, "status.json"), JSON.stringify({ state: "ready",
      report: { execution: "resident", pid: 42, nunit: "passed", nunitCount: 1, environment: "passed" },
      evidence: { nunitPassed: true, logVerified: true, completion: false, video: false, assertions: null } }));
    await queue["advance"](row);
    const [result] = JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value) as UnityReviewRun[];
    expect(phases, result?.message).toEqual(fault.startsWith("other-") ? [] : ["stop", "lease", "restore", "verify"]);
    expect(result).toMatchObject({ state: fault === "format" ? "ready" : "failed", report: { released: true, nunit: "passed" } });
    if (fault === "changed") expect(result?.message).toContain("材质内容与冻结版本不一致");
    if (fault !== "format") expect(result?.failureStage).toBe("environment");
  } finally { await queue.stop(); await plugin.stop(); store.close(); removeTempDir(cwd); }
});

it.each(["startup", "partial-xml", "dispatched", "cleanup", "ordinary", "abort"])("authorizes a retry only for a pre-test failure with no receipt (%s)", async fault => {
  const dir = mkdtempSync(join(tmpdir(), "amo-search-process-"));
  const flag = vi.fn(), controller = new AbortController();
  vi.spyOn(generated, "archiveSequenceEditorOutput").mockResolvedValue(undefined);
  vi.spyOn(generated, "restoreTrackedEditorModifications").mockImplementation(async () => {
    if (fault === "cleanup") throw new Error("cannot restore");
    return [];
  });
  try {
    await runUnityReviewProcess(dir, {
      signal: controller.signal, searchStartupFailed: flag,
      spec: { ...run, cwd: dir, runId: run.id, recipe: { kind: "test", args: ["-batchmode"], waitForCompletion: false } },
      async run(_, start, executing) {
        await start(23);
        writeFileSync(join(dir, "editor.log"), "Search\n");
        if (fault === "partial-xml") writeFileSync(join(dir, "tests.xml"), "<test-run>");
        if (fault === "dispatched") await executing();
        if (fault === "abort") controller.abort();
        if (fault === "ordinary") throw new Error("Search LMDB");
        throw new UnitySearchStartupFailure("Search LMDB");
      },
    });
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as UnityProcessState;
    expect(status.state).toBe("failed");
    expect(flag).toHaveBeenCalledTimes(fault === "startup" ? 1 : 0);
  } finally { removeTempDir(dir); }
});
