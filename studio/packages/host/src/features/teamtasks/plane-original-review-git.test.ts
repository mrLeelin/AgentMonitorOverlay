import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { independentChanges, resolveUnityLayout } from "../unityproject/unity-layout.js";
import { unitySnapshotInputs } from "../unity/project.js";
import { testTreeSnapshot } from "../checkout/snapshot.js";
import { unityEditorPresent } from "../checkout/occupancy.js";
import { reviewBranch, reviewGit, reviewRef } from "../repository/review-repository.js";
import { editModeAssembly } from "../verification/editor-test.js";
import { PlaneOriginalReviews } from "./plane-original-review.js";
import { unityFixturePlan } from "./unity-fixtures.js";
import { checkManualPlayMode, fixturePaths, integrateReview, isFixtureFile, localReviewEdits, prepareReviewCommit, pushReview, reviewOrigin, switchReview, integrationCommit, unchangedConflictPaths } from "./plane-original-review-git.js";

const testTreeVersion = (cwd: string) => testTreeSnapshot(cwd, unitySnapshotInputs)?.version;
const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "amo-original-review-test-"));
  scratch.push(dir);
  const repo = join(dir, "dev"), worker = join(dir, "worker");
  mkdirSync(repo);
  const git = (...args: string[]) => reviewGit(repo, args).trim();
  const write = (file: string, content: string) => writeFileSync(join(repo, file), content);
  const record = (file: string, content: string) => {
    write(file, content);
    git("add", "--", file);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "dev");
  const baseCommit = record("release.md", "Original\n");
  git("worktree", "add", "--detach", worker, baseCommit);
  writeFileSync(join(worker, "release.md"), "Worker result\n");
  writeFileSync(join(worker, "asset.bin"), Buffer.from([0, 128, 255, 10]));
  const tree = { version: 1, taskId: "worker", sessionId: "worker-session", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md"] };
  const candidate = (target: string, pin = "first") => prepareReviewCommit(repo, tree, target, `refs/amo/test/${pin}`, () => {});
  return { repo, worker, git, write, record, baseCommit, candidate };
}

it.each([false, true])("awaits the last background evidence check before pinning a candidate (upstream changed: %s)", async moved => {
  const { repo, worker, baseCommit, record } = fixture();
  const pin = "refs/amo/test/revoked", target = moved ? record("elsewhere.md", "New upstream\n") : baseCommit;
  const evidence = { taskId: "worker", sessionId: "worker-session", cwd: worker, baseCommit, changedPaths: ["release.md", "asset.bin"] };
  let checks = 0;
  const check = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (++checks === 3) throw new Error("复核期间交付已换版");
  };
  await expect(prepareReviewCommit(repo, evidence, target, pin, check, [], true)).rejects.toThrow("复核期间交付已换版");
  expect(reviewRef(repo, pin)).toBeNull();
}, 30_000);

it("pins a single delivery on its exact approved target without cloning or transferring objects", async () => {
  const { repo, worker, git, baseCommit } = fixture();
  const trace = join(repo, ".git", "git-events.json");
  const changedPaths = ["release.md", "asset.bin"];
  for (let i = 0; i < 48; i++) {
    const path = "验收 [" + i + "].txt";
    writeFileSync(join(worker, path), "test");
    changedPaths.push(path);
  }
  const evidence = { taskId: "worker", sessionId: "worker-session", cwd: worker, baseCommit, changedPaths };
  const pin = "refs/amo/test/same-base";
  const checked = vi.fn();
  let candidate: string;
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  try {
    candidate = await prepareReviewCommit(repo, evidence, baseCommit, pin, checked, [], true);
    expect(localReviewEdits(repo, baseCommit, candidate)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
  const commands = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => row.event === "cmd_name").map(row => row.name);
  expect(commands).not.toContain("clone");
  expect(commands).not.toContain("merge-tree");
  expect(commands).not.toContain("fetch");
  expect(commands.filter(command => command === "ls-files").length).toBeLessThan(10);
  expect(checked.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(reviewRef(repo, pin)).toBe(candidate);
  expect(git("rev-parse", candidate + "^")).toBe(baseCommit);
  expect(git("show", candidate + ":" + changedPaths.at(-1))).toBe("test");
  expect(reviewRef(repo)).toBe(baseCommit);
}, 30_000);

it("queues a newer auto-preparation behind an obsolete result, even when repeated before drain", async () => {
  const { repo, worker, baseCommit } = fixture();
  const scope = { id: "job", taskId: "root", planHash: "approved", path: repo, base: baseCommit };
  const result = { id: "old", planePlanHash: scope.planHash, state: "submitted",
    worktrees: [{ taskId: "worker", sessionId: "s", cwd: worker, baseCommit, changeDigest: "proof", changedPaths: ["release.md", "asset.bin"] }] };
  let saved: string | undefined;
  const host = { store: { db: { isOpen: true }, getKv: () => saved && ({ value: saved }),
    setKv: (_key: string, value: string) => { saved = value; } },
    orchestration: { results: () => [{ ...result }], assertUserAcceptance: (_: string, id: string) => {
      if (id !== result.id) throw new Error("obsolete");
    } } };
  const changed = vi.fn();
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], changed);
  reviews.remember(scope, "dev");
  const prepare = () => reviews.prepare(scope, result.id, undefined, true);
  const old = prepare();
  result.id = "latest";
  const latest = prepare();
  const repeated = prepare();
  expect(reviews.busy).toBe(true);
  await reviews.drain();
  expect(reviews.busy).toBe(false);
  await Promise.all([old, latest, repeated]);
  expect(latest).toBe(repeated);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(reviews.view(scope, "latest")).toMatchObject({ resultId: "latest", state: "ready", target: baseCommit });
}, 30_000);

it("rejects a changed approval during background preflight and scans the checkout once per switch", async () => {
  const { repo, git, baseCommit, candidate } = fixture();
  const commit = await candidate(baseCommit), scope = { id: "job", taskId: "task", planHash: "plan", base: baseCommit, path: repo };
  const result = { id: "delivery", planePlanHash: scope.planHash, state: "submitted" };
  const approval = { scope, resultId: result.id, state: "ready", target: baseCommit, branch: "dev", commit };
  const action = { action: "switch" as const, resultId: result.id, commit };
  let saved = JSON.stringify(approval);
  const host = { store: { db: { isOpen: true, prepare: () => ({ all: () => [] }) }, getKv: () => ({ value: saved }),
    setKv: (_key: string, value: string) => { saved = value; } },
    orchestration: { results: () => [result], assertUserAcceptance: vi.fn(), assertUserAcceptanceAsync: vi.fn(async () => {}) } };
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {});
  host.orchestration.assertUserAcceptanceAsync.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    saved = JSON.stringify({ ...approval, state: "stale" });
  });
  const first = reviews.act(scope, action);
  await expect(reviews.act(scope, action)).rejects.toThrow("正在处理");
  await expect(first).rejects.toThrow("验收版本或证据已变化");
  expect(reviewBranch(repo)).toBe("refs/heads/dev");
  const next = "refs/heads/amo/review/job/" + commit;
  expect(reviewRef(repo, next)).toBeNull();
  const running = { ...approval, testAttempt: "attempt-1", selfTest: { state: "running", taskId: "test" } };
  saved = JSON.stringify(running);
  host.orchestration.assertUserAcceptanceAsync.mockImplementationOnce(async () => {
    saved = JSON.stringify({ ...running, selfTest: { ...running.selfTest, sessionId: "started-during-check" } });
  });
  const trace = join(repo, ".git", "scan-trace.json");
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  try { await reviews.act(scope, action); }
  finally { vi.unstubAllEnvs(); }
  const commands = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.event === "start");
  expect(commands.filter(row => row.argv.includes("diff") && row.argv.includes("--cached"))).toHaveLength(1);
  expect(JSON.parse(saved).selfTest).toMatchObject({ taskId: "test", sessionId: "started-during-check" });
  expect(reviewBranch(repo)).toBe(next);
  expect(git("rev-parse", "HEAD")).toBe(commit);
  await reviews.act(scope, { ...action, action: "back" });
  expect(reviewBranch(repo)).toBe("refs/heads/dev");
  expect(host.orchestration.assertUserAcceptance).not.toHaveBeenCalled();
  expect(host.orchestration.assertUserAcceptanceAsync).toHaveBeenCalledTimes(2);
}, 30_000);

it("does not push when the asynchronous landing or final evidence check rejects", async () => {
  const { repo, git, baseCommit, candidate } = fixture();
  const landing = await candidate(baseCommit), origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "dev");
  const reject = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    throw new Error("验收已失效");
  };
  const check = vi.fn();
  await expect(pushReview(repo, "dev", baseCommit, landing, check, undefined, reject)).rejects.toThrow("未能确认推送");
  expect(check).not.toHaveBeenCalled();
  await expect(pushReview(repo, "dev", baseCommit, landing, reject)).rejects.toThrow("未能确认推送");
  expect(reviewRef(origin, "refs/heads/dev")).toBe(baseCommit);
}, 30_000);

it("keeps a confirmed push when the final review changes, then resumes without a second push", async () => {
  const { repo, git, baseCommit, candidate } = fixture();
  const commit = await candidate(baseCommit), origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "dev");
  const scope = { id: "job", taskId: "task", planHash: "plan", base: baseCommit, path: repo };
  const result = { id: "delivery", planePlanHash: scope.planHash, state: "submitted" };
  const evidence = { environment: "test", tested: "case", untested: "", artifacts: "" };
  let saved = JSON.stringify({ scope, resultId: result.id, state: "ready", target: baseCommit, branch: "dev", commit, evidence });
  let replaceEvidence = true;
  const approve = vi.fn(async (...args: unknown[]) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (replaceEvidence) {
      replaceEvidence = false;
      saved = JSON.stringify({ ...JSON.parse(saved), evidence: { ...evidence, tested: "updated" } });
    }
    (args[7] as () => void)();
    result.state = "accepted";
  });
  const host = { store: { db: { isOpen: true, prepare: () => ({ all: () => [] }) }, getKv: () => ({ value: saved }),
    setKv: (_key: string, value: string) => { saved = value; } },
    orchestration: { results: () => [result], assertUserAcceptanceAsync: vi.fn(async () => {}), reviewByUserAsync: approve } };
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {});
  const action = { action: "integrate" as const, resultId: result.id, commit };
  const first = reviews.act(scope, action);
  await expect(reviews.act(scope, action)).rejects.toThrow("正在处理");
  await expect(first).rejects.toThrow("验收版本或证据已变化");
  expect(reviewRef(origin, "refs/heads/dev")).toBe(commit);
  expect(JSON.parse(saved)).toMatchObject({ pushedCommit: commit, evidence: { tested: "updated" } });
  expect(result.state).toBe("submitted");
  git("remote", "remove", "origin");
  await reviews.act(scope, action);
  expect(result.state).toBe("accepted");
  expect(JSON.parse(saved).state).toBe("integrated");
  expect(approve).toHaveBeenCalledTimes(2);
}, 30_000);

it("checks a manual PlayMode entry in the frozen candidate even when the local checkout has the test", async () => {
  const { repo, baseCommit, write, record } = fixture();
  const entry = "UnityTests.PlayMode.Sample.IdleTests.ReturnsTwice";
  const frozen = record("Cases.cs", "namespace Sample { class IdleTests {\n public void ReturnsTwice() {}\n} }");
  await expect(checkManualPlayMode(repo, baseCommit, entry)).rejects.toThrow("冻结版本中未找到");
  await expect(checkManualPlayMode(repo, frozen, entry + "More")).rejects.toThrow("冻结版本中未找到");
  write("Cases.cs", "");
  await expect(checkManualPlayMode(repo, frozen, entry)).resolves.toBeUndefined();
  await expect(checkManualPlayMode(repo, baseCommit, "Editor.Start")).resolves.toBeUndefined();
  await expect(checkManualPlayMode(repo, "invalid", entry)).rejects.toThrow("无法读取冻结版本");
});

it("freezes a staged document outside a non-cone sparse selection without importing absent files or mutating the worker index", async () => {
  const { repo, worker, git, record } = fixture();
  mkdirSync(join(repo, "Doc/ai"), { recursive: true });
  record("Doc/ai/Guide.md", "Guide");
  const baseCommit = record("Doc/ai/Unrelated.md", "Keep");
  const inTree = (...args: string[]) => reviewGit(worker, args).trim();
  inTree("checkout", "--detach", baseCommit);
  inTree("sparse-checkout", "set", "--no-cone", "/release.md", "/Doc/ai/Guide.md");
  const path = "Doc/ai/新手引导-服务器对接.md";
  writeFileSync(join(worker, path), "First version");
  inTree("add", "--sparse", "-f", "--", path, "release.md", "asset.bin");
  writeFileSync(join(worker, path), "Latest version");
  const before = inTree("write-tree");
  const candidate = await prepareReviewCommit(repo, { taskId: "sparse", sessionId: "worker", cwd: worker, baseCommit,
    changedPaths: [path, "release.md", "asset.bin"] }, baseCommit, "refs/amo/test/sparse-document", () => {});
  expect(git("show", candidate + ":" + path)).toBe("Latest version");
  expect(git("show", candidate + ":Doc/ai/Unrelated.md")).toBe("Keep");
  expect(inTree("write-tree")).toBe(before);
  expect(inTree("show", ":" + path)).toBe("First version");
}, 30_000);

it("batches sparse staged additions and actual deletions without mixing their contents or changing the worker index", async () => {
  const { repo, worker, git, record } = fixture();
  const inTree = (...args: string[]) => reviewGit(worker, args).trim();
  const removed = Array.from({ length: 20 }, (_, i) => `Old/过期 [${i}].txt`);
  mkdirSync(join(repo, "Old"));
  for (const file of removed) writeFileSync(join(repo, file), file);
  git("add", "--", "Old");
  const baseCommit = record("keep.txt", "unchanged");
  inTree("checkout", "--detach", baseCommit);
  mkdirSync(join(worker, "Doc/ai"), { recursive: true });
  const staged = Array.from({ length: 20 }, (_, i) => `Doc/ai/新手引导, 文档 [${i}].md`);
  for (const file of staged) writeFileSync(join(worker, file), file);
  inTree("add", "--", "Doc", "release.md", "asset.bin");
  inTree("sparse-checkout", "set", "--no-cone", "/release.md", "/asset.bin", "/Doc/ai/Guide.md", "/Old/");
  for (const file of removed) unlinkSync(join(worker, file));
  const before = inTree("write-tree");
  expect(inTree("ls-files", "-t", "--", "Doc").split("\n").filter(row => row.startsWith("S "))).toHaveLength(staged.length);
  const trace = join(repo, ".git", "sparse-events.json");
  let candidate: string;
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  try {
    candidate = await prepareReviewCommit(repo, { taskId: "sparse", sessionId: "worker", cwd: worker, baseCommit,
      changedPaths: [...staged, ...removed, "release.md", "asset.bin"] }, baseCommit, "refs/amo/test/hidden-document", () => {});
  } finally { vi.unstubAllEnvs(); }
  expect(git("diff", "--name-only", "-z", before, candidate, "--").split("\0").filter(Boolean).sort()).toEqual([...removed].sort());
  expect(git("ls-tree", "-r", candidate, "--", "Old")).toBe("");
  expect(git("show", candidate + ":" + staged[0])).toBe(staged[0]);
  expect(inTree("write-tree")).toBe(before);
  expect(inTree("ls-files", "-t", "--", "Doc").split("\n").filter(row => row.startsWith("S "))).toHaveLength(staged.length);
  const commands = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => row.event === "cmd_name").map(row => row.name);
  expect(commands.filter(command => command === "ls-files" || command === "update-index")).toHaveLength(3);
}, 30_000);

it("pins untracked, ignored test inputs, working files and staged changes at the same HEAD", () => {
  const { repo, git, write, baseCommit } = fixture();
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name));
  write("Packages/manifest.json", "{}");
  write("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: fixture");
  write(".gitignore", "Assets/Local.cs\n");
  const versions = [testTreeVersion(repo)];
  write("Assets/Local.cs", "fixture v1");
  versions.push(testTreeVersion(repo));
  write("Assets/Local.cs", "fixture v2");
  versions.push(testTreeVersion(repo));
  write("Assets/Other.cs", "new fixture");
  versions.push(testTreeVersion(repo));
  write("release.md", "new source");
  versions.push(testTreeVersion(repo));
  git("add", "--", "release.md");
  versions.push(testTreeVersion(repo));
  expect(versions.every(v => v?.startsWith(baseCommit + "/"))).toBe(true);
  expect(new Set(versions).size).toBe(versions.length);
  expect(testTreeVersion(repo)).toBe(versions.at(-1));
}, 30_000); // Seven complete Git snapshots, including ignored files, can exceed five seconds on Windows.

it.each([false, true])("publishes on top of newer origin only with identical delivery blobs (overlap=%s)", async (overlap) => {
  const { repo, git, baseCommit, candidate, record } = fixture();
  const landing = await candidate(baseCommit);
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  const teammate = record(overlap ? "release.md" : "other.md", "Teammate\n");
  git("push", "-q", "origin", "dev");
  const publish = () => pushReview(repo, "dev", baseCommit, landing, () => {});
  if (overlap) {
    await expect(publish()).rejects.toThrow("冲突");
    expect(reviewRef(origin, "refs/heads/dev")).toBe(teammate);
    return;
  }
  const tip = await publish();
  expect(reviewRef(origin, "refs/heads/dev")).toBe(tip);
  expect(git("show", "-s", "--format=%P", tip)).toBe(teammate + " " + landing);
  expect(git("show", tip + ":other.md")).toBe("Teammate");
  expect(git("show", tip + ":release.md")).toBe("Worker result");
  await expect(pushReview(repo, "dev", baseCommit, landing, () => {}, tip)).resolves.toBe(tip);
  await expect(pushReview(repo, "dev", baseCommit, landing, () => {}, landing)).rejects.toThrow("手动合并");
  await publish();
  expect(reviewRef(origin, "refs/heads/dev")).toBe(tip);
}, 20000);

it("compares literal repository paths at both origin commits from inside a project subdirectory", async () => {
  const { repo, record, git } = fixture();
  mkdirSync(join(repo, "project"));
  const name = "project/冲突 [1].cs";
  const before = record(name, "keep this\n");
  const after = record("release.md", "different upstream\n");
  const blob = git("rev-parse", "HEAD:release.md");
  const files = [name, "release.md", "missing.cs"].map(path => ({ path, blob }));
  const cwd = join(repo, "project");
  expect(await unchangedConflictPaths(cwd, before, after, files)).toEqual(new Set([name]));
  git("update-index", "--chmod=+x", "--", name);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "mode change");
  expect(await unchangedConflictPaths(cwd, before, git("rev-parse", "HEAD"), files)).toEqual(new Set());
}, 20_000);

it("re-freezes an already adapted worker file after an unrelated origin advance only with a lead explanation", async () => {
  const { repo, worker, git, baseCommit, record } = fixture();
  const scope = { id: "ticket", taskId: "root", planHash: "approved", path: repo, base: baseCommit };
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  record("release.md", "Remote change\n");
  git("push", "-q", "origin", "dev");
  writeFileSync(join(worker, "release.md"), "Remote change and worker change\n");
  const blob = git("hash-object", join(worker, "release.md"));
  const tree = { taskId: "writer", sessionId: "test", cwd: worker, baseCommit, changeDigest: "proof", changedPaths: ["release.md", "asset.bin"] };
  const first = { id: "first", taskId: "root", state: "submitted", planePlanHash: scope.planHash, planeBotVerification: {},
    worktrees: [tree], planeWorkerResultIds: ["first-worker"] };
  const second = { ...first, id: "second", planeWorkerResultIds: ["new-worker"] };
  const results = [first];
  let saved = "";
  const host = {
    stopping: true,
    store: { db: { isOpen: true }, listTasks: () => [{ id: "root", lead: true }, { id: "writer", managerTaskId: "root" }],
      getKv: (key: string) => key === "task.execution-permission:writer" ? { value: "workspace-write" } : saved ? { value: saved } : undefined,
      setKv: (_: string, value: string) => { saved = value; } },
    orchestration: { results: (id: string) => id === "root" ? results : [{ ...second, id: "new-worker", taskId: "writer", state: "accepted" }],
      assertUserAcceptance() {} },
  };
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {});
  await reviews.prepare(scope, first.id, "dev");
  expect(reviews.conflictReview(scope, first.id)?.canResolve).toBe(false);
  first.state = "returned";
  const target = record("unrelated.md", "keep upstream\n");
  git("push", "-q", "origin", "dev");
  results.push(second);
  await reviews.prepare(scope, second.id, undefined, true);
  expect(reviews.conflictReview(scope, second.id)).toMatchObject({ target, sameRounds: 2, needsReason: ["release.md"], canResolve: true });
  const confirmation = { sessionId: "lead", target, files: [{ path: "release.md", blob }], check() {} };
  await expect(reviews.prepare(scope, second.id, undefined, false, confirmation)).rejects.toThrow("reason");
  await reviews.prepare(scope, second.id, undefined, false, { ...confirmation,
    files: [{ path: "release.md", blob, reason: "保留 Remote change，在同一行追加 worker change" }] });
  const ready = reviews.view(scope, second.id)!;
  expect(ready.state).toBe("ready");
  expect(ready.evidence).toBeUndefined();
  expect(git("rev-parse", ready.commit + "^")).toBe(target);
  expect(git("show", ready.commit + ":release.md")).toBe("Remote change and worker change");
  expect(git("show", ready.commit + ":unrelated.md")).toBe("keep upstream");
  expect(reviewRef(origin, "refs/heads/dev")).toBe(target);
  // Reproduce an older Host losing the saved conflict row before a decision was answered.
  const recover = async (tip: string) => {
    saved = JSON.stringify({ scope, resultId: second.id, branch: "dev", target: tip, state: "blocked",
      message: "本任务或下辖还有未处理的业务问题，请先解决再交付。" });
    await reviews.prepare(scope, second.id, undefined, true);
    return reviews.conflictReview(scope, second.id);
  };
  const newer = record("unrelated.md", "later upstream\n");
  git("push", "-q", "origin", "dev");
  // The previous version actually ran. A fixture-only repair plus unrelated
  // upstream progress must still allow an explicit review after a Host restart.
  const beforeRetry = saved;
  const retry = { ...second, id: "fixture-retry", planeWorkerResultIds: ["fixed-fixture"] };
  Object.assign(second, { state: "returned", planeBotVerification: { documentId: "failed-test" } });
  results.push(retry);
  writeFileSync(join(worker, "asset.bin"), "fixture repair");
  const tested = vi.fn(() => ready.commit);
  const resumed = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {}, undefined, undefined, tested);
  await resumed.prepare(scope, retry.id, undefined, true);
  const blocked = saved;
  const pending = resumed.conflictReview(scope, retry.id);
  expect(pending).toMatchObject({ sameRounds: 3, target: newer, priorCandidate: ready.commit, canResolve: true, needsReason: ["release.md"] });
  expect(resumed.view(scope, retry.id)?.commit).toBeUndefined();
  tested.mockReturnValueOnce(undefined);
  expect(resumed.conflictReview(scope, retry.id)?.canResolve).toBe(false);
  tested.mockReturnValueOnce(target);
  expect(resumed.conflictReview(scope, retry.id)?.canResolve).toBe(false);
  await expect(resumed.prepare(scope, retry.id, undefined, false, { ...confirmation, target: newer })).rejects.toThrow("reason");
  await resumed.prepare(scope, retry.id, undefined, false, { ...confirmation, target: newer,
    files: [{ path: "release.md", blob, reason: "保留原逻辑和已确认改动，本轮只修验收用例" }] });
  const refreshed = resumed.view(scope, retry.id)!;
  expect(refreshed.state).toBe("ready");
  expect(refreshed.evidence).toBeUndefined();
  expect(git("rev-parse", refreshed.commit + "^")).toBe(newer);
  expect(git("show", refreshed.commit + ":asset.bin")).toBe("fixture repair");
  expect(git("show", refreshed.commit + ":unrelated.md")).toBe("later upstream");
  const against = (tip: string, testedBlob: string) => {
    const row = JSON.parse(blocked);
    row.conflicts.files[0].blob = row.conflicts.original[0].blob = testedBlob;
    row.target = row.conflicts.target = tip;
    saved = JSON.stringify(row);
    return resumed.conflictReview(scope, retry.id);
  };
  expect(against(newer, git("rev-parse", newer + ":release.md"))?.canResolve).toBe(false);
  results.pop();
  Object.assign(second, { state: "submitted", planeBotVerification: {} });
  saved = beforeRetry;
  expect(await recover(newer)).toMatchObject({ target: newer, canResolve: true, needsReason: ["release.md"] });
  expect(reviews.view(scope, second.id)?.commit).toBeUndefined();
  await expect(reviews.prepare(scope, second.id, undefined, false, { ...confirmation, target: newer })).rejects.toThrow("reason");
  writeFileSync(join(worker, "release.md"), "Unreviewed replacement\n");
  expect(await recover(newer)).toMatchObject({ canResolve: false });
  writeFileSync(join(worker, "release.md"), "Remote change and worker change\n");
  const changed = record("release.md", "new remote logic\n");
  git("push", "-q", "origin", "dev");
  expect(await recover(changed)).toMatchObject({ target: changed, canResolve: false });
  Object.assign(second, { state: "returned", planeBotVerification: { documentId: "failed-test" } });
  results.push(retry);
  expect(against(changed, blob)?.canResolve).toBe(false);
  expect(reviewRef(origin, "refs/heads/dev")).toBe(changed);
}, 60_000);

it("uses the returned passing candidate as a comparison, never as approval, even if origin moves again", async () => {
  const { repo, worker, git, baseCommit, record } = fixture();
  const scope = { id: "ticket", taskId: "root", planHash: "plan", path: repo, base: baseCommit };
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  const target = record("release.md", "upstream\n");
  git("push", "-q", "origin", "dev");
  writeFileSync(join(worker, "release.md"), "upstream with worker result\n");
  const tree = { taskId: "writer", sessionId: "session", cwd: worker, baseCommit, changeDigest: "digest", changedPaths: ["release.md", "asset.bin"] };
  const first = { id: "first", taskId: "root", state: "submitted", planePlanHash: scope.planHash, planeBotVerification: {},
    worktrees: [tree], planeWorkerResultIds: ["writer", "reader"] };
  const results = [first];
  let saved = "";
  const host = { stopping: true, store: { db: { isOpen: true }, getKv: () => saved ? { value: saved } : undefined,
    setKv: (_: string, value: string) => { saved = value; } },
    orchestration: { results: () => results, assertUserAcceptance() {} } };
  const compared = vi.fn<(_scope: unknown, result: { id: string }) => string | undefined>();
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {}, undefined, undefined, compared);
  await reviews.prepare(scope, first.id, "dev");
  const initial = JSON.parse(saved);
  // Start from an earlier lead-confirmed conflict, as persisted by the previous Host.
  initial.conflicts.rechecked = ["release.md"];
  saved = JSON.stringify(initial);
  const files = [{ path: "release.md", blob: git("hash-object", join(worker, "release.md")), reason: "已核对两侧" }];
  const confirm = (id: string, tip: string) => reviews.prepare(scope, id, undefined, false, { sessionId: "lead", target: tip, files, check() {} });
  await confirm(first.id, target);
  const old = reviews.view(scope, first.id)!.commit!;
  const pinned = git("for-each-ref", "--format=%(refname)", "refs/amo/plane-review/ticket/");
  expect(reviewRef(repo, pinned)).toBe(old);
  const current = { ...first, id: "next", planeWorkerResultIds: ["reader", "writer"] };
  Object.assign(first, { state: "returned", reviewedBy: "user", userReview: { state: "returned", review: "核对改动范围" },
    planeBotVerification: { documentId: "report" } });
  results.push(current);
  compared.mockImplementation((_, result) => result.id === first.id ? old : undefined);
  const pending = () => reviews.conflictReview(scope, current.id);
  await reviews.prepare(scope, current.id, undefined, true);
  expect(pending()).toMatchObject({ target, canResolve: true, priorCandidate: old, needsReason: ["release.md"] });
  expect(reviews.view(scope, current.id)?.commit).toBeUndefined();
  const advance = (text: string) => {
    const tip = record("other.md", text);
    git("push", "-q", "origin", "dev");
    return tip;
  };
  const moved = advance("new unrelated upstream\n");
  await expect(confirm(current.id, target)).rejects.toThrow();
  await reviews.prepare(scope, current.id, undefined, true);
  expect(pending()).toMatchObject({ target: moved, canResolve: true, priorCandidate: old, needsReason: ["release.md"] });
  for (const change of [{ changeDigest: "different" }, { baseCommit: moved }, { cwd: repo }]) {
    current.worktrees = [{ ...tree, ...change }];
    expect(pending()?.canResolve).toBe(false);
  }
  current.worktrees = [tree];
  current.planeWorkerResultIds = ["writer", "other"];
  expect(pending()?.canResolve).toBe(false);
  current.planeWorkerResultIds = first.planeWorkerResultIds;
  git("update-ref", pinned, moved, old);
  expect(pending()?.canResolve).toBe(false);
  git("update-ref", pinned, old, moved);
  await confirm(current.id, moved);
  const next = reviews.view(scope, current.id)!;
  expect(next.state).toBe("ready");
  expect(next.evidence).toBeUndefined();
  expect(git("rev-parse", next.commit + "^")).toBe(moved);
  expect(git("show", next.commit + ":other.md")).toBe("new unrelated upstream");
  expect(git("show", next.commit + ":release.md")).toBe("upstream with worker result");
  expect(git("rev-parse", next.commit + ":release.md")).toBe(files[0]!.blob);
  // The reported version can itself become stale while waiting for final acceptance.
  current.planeBotVerification = { documentId: "new-report" };
  const later = advance("another change\n");
  await reviews.prepare(scope, current.id, undefined, true);
  expect(pending()?.canResolve).toBe(false);
  compared.mockImplementation((_, result) => result.id === current.id ? next.commit : undefined);
  expect(pending()).toMatchObject({ target: later, canResolve: true, priorCandidate: next.commit, needsReason: ["release.md"] });
  const changed = record("release.md", "upstream changed here\n");
  git("push", "-q", "origin", "dev");
  await reviews.prepare(scope, current.id, undefined, true);
  expect(pending()).toMatchObject({ target: changed, canResolve: false });
  expect(reviewRef(origin, "refs/heads/dev")).toBe(changed);
}, 60_000);

it("scopes conflict review to the exact revised blob, then freezes only that worker's changes on origin", async () => {
  const { repo, worker, baseCommit, git, record } = fixture();
  const remote = record("release.md", "Remote content\n");
  const local = record("unrelated.txt", "Only in my local branch");
  const base = { taskId: "t", sessionId: "s", cwd: worker, baseCommit, changedPaths: ["release.md", "asset.bin"] };
  const prepare = (blob?: string) => prepareReviewCommit(repo, base, remote, "refs/amo/test/conflict", () => {}, [], true,
    blob ? [{ path: "release.md", blob }] : undefined);
  const old = git("hash-object", join(worker, "release.md"));
  await expect(prepare()).rejects.toMatchObject({ files: [{ path: "release.md", blob: old }] });
  writeFileSync(join(worker, "release.md"), "Remote content and revised worker change\n");
  const revised = git("hash-object", join(worker, "release.md"));
  await expect(prepare(old)).rejects.toMatchObject({ files: [{ path: "release.md", blob: revised }] });
  const candidate = await prepare(revised);
  expect(git("rev-parse", candidate + "^")).toBe(remote);
  expect(git("show", candidate + ":release.md")).toBe("Remote content and revised worker change");
  expect(git("diff", "--name-only", remote, candidate)).toBe("asset.bin\nrelease.md");
  expect(git("rev-parse", "HEAD")).toBe(local);
}, 30_000);

it("recovers a previously landed ticket after divergence and requires a revised, confirmed and retested candidate", async () => {
  const { repo, worker, git, baseCommit, record, write, candidate } = fixture();
  const scope = { id: "ticket", taskId: "task", planHash: "approved", path: repo, base: baseCommit };
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  const remote = record("release.md", "Remote improvement\n");
  git("push", "-q", "origin", "dev");
  git("switch", "-qc", "old-local", baseCommit);
  const local = record("private.txt", "local only");
  const old = await candidate(local);
  integrateReview(repo, "old-local", local, old, undefined);
  git("branch", "-m", "dev", "backup");
  git("branch", "-m", "dev");
  write("private.txt", "my staged change");
  git("add", "private.txt");
  write("private.txt", "my current edit");
  const status = git("status", "--porcelain");
  const evidence = { environment: "isolated", tested: "passed", untested: "", artifacts: "" };
  let saved = JSON.stringify({ scope, resultId: "first", branch: "dev", state: "ready", target: local, commit: old,
    integration: "waiting", integrationCommit: old, message: "origin/dev 缺少本地基线提交，已阻止推送其他改动。", evidence });
  let accepted = 0;
  const result = { id: "first", planePlanHash: scope.planHash, state: "submitted", planeBotVerification: {},
    worktrees: [{ taskId: "worker", sessionId: "test", cwd: worker, baseCommit, changeDigest: "proof", changedPaths: ["release.md", "asset.bin"] }] };
  const history: Array<typeof result & { planeBotVerification: { documentId: string } }> = [];
  const host = { store: { db: { isOpen: true, prepare: () => ({ all: () => [] }) }, getKv: () => ({ value: saved }),
    setKv: (_key: string, value: string) => { saved = value; } },
    orchestration: { results: () => [...history, result], assertUserAcceptance: () => {}, reviewByUser: () => { accepted++; } } };
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {});
  const prepare = () => reviews.prepare(scope, result.id, undefined, true);
  await prepare();
  expect(reviews.view(scope, result.id)).toMatchObject({ state: "blocked", target: remote, preserveLocal: true, previous: [{ commit: old }] });
  expect(reviews.conflictReview(scope, result.id)?.revised).toBe(false);
  writeFileSync(join(worker, "release.md"), "Remote improvement with reviewed repair\n");
  result.id = "second";
  await prepare();
  const conflict = reviews.conflictReview(scope, result.id)!;
  expect(conflict.revised).toBe(true);
  const confirm = (target: string) => reviews.prepare(scope, result.id, undefined, false, { target, files: conflict.files, sessionId: "lead", check: () => {} });
  await expect(confirm(local)).rejects.toThrow("核对");
  await confirm(remote);
  const checked = reviews.view(scope, result.id)!;
  expect(checked.state).toBe("ready");
  expect(checked).not.toHaveProperty("conflicts");
  // A new result can fix only the test evidence. Reuse the exact reviewed source blob,
  // but never its previous evidence. Switching the source again still needs review.
  await reviews.act(scope, { action: "evidence", resultId: result.id, commit: checked.commit!, evidence });
  writeFileSync(join(worker, "asset.bin"), "updated evidence fixture");
  result.id = "test-only";
  await prepare();
  const again = reviews.view(scope, result.id)!;
  expect(again.state).toBe("ready");
  expect(again.commit).not.toBe(checked.commit);
  expect(again.evidence).toBeUndefined();
  expect(git("rev-parse", again.commit + ":release.md")).toBe(conflict.files[0]!.blob);
  expect(git("show", again.commit + ":asset.bin")).toBe("updated evidence fixture");
  history.push({ ...result, state: "returned", planeBotVerification: { documentId: "previous-report" } });
  // A saved review from before confirmedBy existed must get a fresh explicit decision.
  const legacy = JSON.parse(saved);
  delete legacy.conflicts;
  saved = JSON.stringify(legacy);
  result.id = "old-host-retry";
  await prepare();
  expect(reviews.view(scope, result.id)?.state).toBe("blocked");
  expect(reviews.conflictReview(scope, result.id)).toMatchObject({ revised: false, priorCandidate: again.commit });
  await confirm(remote);
  expect(reviews.view(scope, result.id)?.state).toBe("ready");
  writeFileSync(join(worker, "release.md"), "A new version of the reviewed repair\n");
  result.id = "revised-again";
  await prepare();
  expect(reviews.view(scope, result.id)?.state).toBe("blocked");
  expect(reviews.conflictReview(scope, result.id)?.priorCandidate).toBeUndefined();
  await expect(confirm(remote)).rejects.toThrow("核对");
  const changed = reviews.conflictReview(scope, result.id)!;
  await reviews.prepare(scope, result.id, undefined, false, { target: remote, files: changed.files, sessionId: "lead", check: () => {} });
  const review = reviews.view(scope, result.id)!;
  expect(review.state).toBe("ready");
  expect(review.evidence).toBeUndefined();
  const action = { action: "integrate" as const, resultId: result.id, commit: review.commit!, preserveLocal: true };
  await expect(reviews.act(scope, action, true)).rejects.toThrow("验证记录");
  await reviews.act(scope, { ...action, action: "evidence", evidence });
  await expect(reviews.act(scope, { ...action, preserveLocal: undefined }, true)).rejects.toThrow("接入方式");
  expect(accepted).toBe(0);
  expect(reviewRef(origin, "refs/heads/dev")).toBe(remote);
  await reviews.act(scope, action, true);
  expect(reviewRef(origin, "refs/heads/dev")).toBe(review.commit);
  expect(git("rev-parse", review.commit + "^")).toBe(remote);
  expect(git("ls-tree", review.commit!, "--", "private.txt")).toBe("");
  expect(git("rev-parse", "dev")).toBe(old);
  expect(git("status", "--porcelain")).toBe(status);
  expect(git("show", ":private.txt")).toBe("my staged change");
  expect(readFileSync(join(repo, "private.txt"), "utf8")).toBe("my current edit");
  expect(accepted).toBe(1);
}, 60_000);

it("does not publish unrelated local commits or create missing remote branches", async () => {
  const { repo, git, baseCommit, record, candidate } = fixture();
  await expect(reviewOrigin(repo, "dev")).resolves.toBeNull();
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "dev");
  const target = record("unrelated.txt", "Local only");
  const landing = await candidate(target);
  await expect(reviewOrigin(repo, "dev")).resolves.toBe(baseCommit);
  let localMoves = 0;
  await expect(pushReview(repo, "dev", target, landing, () => {}, undefined, () => { localMoves++; })).rejects.toThrow("重新准备验收");
  expect(localMoves).toBe(0);
  expect(git("rev-parse", "HEAD")).toBe(target);
  await expect(pushReview(repo, "dev", target, landing, () => {})).rejects.toThrow("基线");
  await expect(pushReview(repo, "missing", target, landing, () => {})).rejects.toThrow("推送");
  expect(reviewRef(origin, "refs/heads/dev")).toBe(baseCommit);
  expect(reviewRef(origin, "refs/heads/missing")).toBeNull();
}, 20000);

it("rejects ambiguous and overlapping fixture directories and ignores a candidate's attempt to suppress business changes", () => {
  const { repo, record } = fixture();
  mkdirSync(join(repo, ".amo"));
  const manifest = (paths: string[]) => record(".amo/acceptance.json", JSON.stringify({ fixturePaths: paths }));
  for (const paths of [["../outside"], ["Assets/../Core"], ["Assets/QA", "assets/qa/sub"], ["Assets/*"], ["C:/project"]]) {
    const target = manifest(paths);
    expect(() => fixturePaths(repo, target)).toThrow(/fixturePaths/);
  }
  const base = manifest(["Assets/ReviewOnly"]);
  mkdirSync(join(repo, "Assets/Production"), { recursive: true });
  manifest(["Assets/Production"]);
  const changed = record("Assets/Production/View.cs", "production");
  expect(fixturePaths(repo, base)).toEqual(["Assets/ReviewOnly"]);
  expect(integrationCommit(repo, base, changed)).toBe(changed);
});

it.each([false, true])("checks meta only under the registered Unity Assets root (merged: %s)", async merged => {
  const { repo, worker, record, git, write } = fixture();
  const unity = "Game/Assets/Tools/Assets/Tests", docs = "Game/Tools/Assets/Tests";
  for (const folder of ["Game/Packages", "Game/ProjectSettings", "Game/Assets", ".amo"]) mkdirSync(join(repo, folder), { recursive: true });
  write("Game/Assets/Main.asset", "asset");
  write("Game/Packages/manifest.json", "{}");
  write("Game/ProjectSettings/ProjectVersion.txt", "version");
  git("add", "--", "Game");
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [unity, docs] }));
  const target = merged ? record("extra.txt", "upstream") : baseCommit;
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  const changedPaths = ["asset.bin", "release.md", docs + "/Notes.txt"];
  const freeze = () => prepareReviewCommit(repo, { taskId: "t", sessionId: "s", cwd: worker, baseCommit, changedPaths },
    target, "refs/amo/test/fixture-root", () => {});
  mkdirSync(join(worker, docs), { recursive: true });
  writeFileSync(join(worker, docs, "Notes.txt"), "not imported by Unity");
  reviewGit(worker, ["add", "--", docs]);
  const candidate = await freeze();
  expect(git("show", candidate + ":" + docs + "/Notes.txt")).toBe("not imported by Unity");
  mkdirSync(join(worker, unity), { recursive: true });
  writeFileSync(join(worker, unity, "Case.cs"), "probe");
  reviewGit(worker, ["add", "--", unity]);
  changedPaths.push(unity + "/Case.cs");
  await expect(freeze()).rejects.toThrow(/Game\/Assets\/Tools\/Assets\/Tests\.meta/);
}, 30_000);

it.each([false, true])("checks the complete test folder before pinning, including ignored root meta (merged: %s)", async merged => {
  const { repo, worker, record, git } = fixture();
  const dir = "Client/Assets/QA/Combat", sub = dir + "/Nested", file = sub + "/Case.cs";
  mkdirSync(join(repo, ".amo"));
  record(".gitignore", dir + "/\n" + dir + ".meta\n");
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const target = merged ? record("other.txt", "upstream") : baseCommit;
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, sub), { recursive: true });
  const changedPaths = ["asset.bin", "release.md"];
  const stage = (path: string, data: string) => {
    writeFileSync(join(worker, path), data);
    reviewGit(worker, ["add", "-f", "--", path]);
    if (!changedPaths.includes(path)) changedPaths.push(path);
  };
  const meta = (id: string, folder = true) => "fileFormatVersion: 2\nguid: " + id.repeat(32) + "\n" + (folder ? "folderAsset: yes\n" : "");
  const pin = "refs/amo/test/metadata";
  const freeze = () => prepareReviewCommit(repo, { taskId:"t", sessionId:"s", cwd:worker, baseCommit, changedPaths }, target, pin, () => {});
  stage(file, "probe");
  stage(file + ".meta", meta("1", false));
  writeFileSync(join(worker, dir + ".meta"), meta("2"));
  await expect(freeze()).rejects.toThrow(/Combat\.meta.*Nested\.meta/);
  expect(reviewRef(repo, pin)).toBeNull();
  stage(dir + ".meta", meta("2"));
  stage(sub + ".meta", meta("1"));
  await expect(freeze()).rejects.toThrow(/GUID 重复/);
  stage(sub + ".meta", meta("3"));
  const candidate = await freeze();
  expect(git("show", candidate + ":" + dir + ".meta")).toBe(meta("2").trim());
  const business = integrationCommit(repo, target, candidate);
  expect(git("diff", "--name-only", target, business, "--", dir, dir + ".meta")).toBe("");
  stage(file + ".meta", "guid: invalid\n");
  await expect(freeze()).rejects.toThrow(/Case.cs.meta/);
  expect(reviewRef(repo, pin)).toBe(candidate);
}, 60_000);

it.each([false, true])("rejects named dependencies on a stripped order EditMode assembly (merged: %s)", async merged => {
  const { repo, worker, record, write, git } = fixture();
  const dir = "Game/Assets/QA", file = dir + "/AmoEditMode/Probe.cs", name = editModeAssembly(file);
  for (const folder of ["Game/Packages", "Game/ProjectSettings", "Game/Assets", ".amo"]) mkdirSync(join(repo, folder), { recursive: true });
  write("Game/Packages/manifest.json", "{}");
  write("Game/ProjectSettings/ProjectVersion.txt", "version");
  write("Game/Assets/Core.asmdef", JSON.stringify({ name: "Core", rootNamespace: name, references: [name + ".Other"] }));
  git("add", "--", "Game");
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const upstream = "Game/Assets/Runtime/Shared.asmref";
  mkdirSync(join(repo, "Game/Assets/Runtime"));
  const target = merged ? record(upstream, '\uFEFF{"reference":"' + name.replace("Amo.", "\\u0041mo.") + '"}') : baseCommit;
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, dir, "AmoEditMode"), { recursive: true });
  writeFileSync(join(worker, file), "public class Probe { [Test] public void Open() {} }");
  const changedPaths = ["asset.bin", "release.md", file];
  const freeze = () => prepareReviewCommit(repo, { taskId: "t", sessionId: "s", cwd: worker, baseCommit, changedPaths },
    target, "refs/amo/test/independent", () => {}, [dir], false, undefined, { file });
  const candidate = await freeze();
  const definition = dir + "/AmoEditMode/" + name + ".asmdef";
  expect(JSON.parse(git("show", candidate + ":" + definition)).name).toBe(name);
  if (!merged) {
    const row = { commit: candidate, method: "Probe.Open", file, editMode: true as const, title: "打开背包" };
    const plan = await unityFixturePlan(repo, baseCommit, target, undefined, [{ ...row, frozenRef: "refs/amo/test/independent" }], "editmode");
    expect(plan).toMatchObject({ assemblies: [], sources: [], recommendations: [{ commit: candidate, file, method: row.method, mode: "editmode", name, title: row.title, recorded: true }] });
    expect((await unityFixturePlan(repo, baseCommit, target, undefined, [{ ...row, frozenRef: "refs/heads/dev" }])).recommendations).toEqual([]);
    expect((await unityFixturePlan(repo, baseCommit, target, undefined, [{ ...row, method: "Probe.Other" }])).recommendations).toEqual([]);
  }
  if (merged) {
    expect(() => integrationCommit(repo, target, candidate)).toThrow(/测试程序集.*Shared\.asmref/);
  } else {
    const business = integrationCommit(repo, target, candidate);
    expect(git("ls-tree", "-r", "--name-only", business, "--", dir, dir + ".meta")).toBe("");
    expect(git("show", business + ":Game/Assets/Core.asmdef")).toContain(name + ".Other");
    const core = "Game/Assets/Core.asmdef";
    changedPaths.push(core);
    writeFileSync(join(worker, core), JSON.stringify({ name: "Core", references: ["Shared", name] }, null, 2));
    const polluted = await freeze();
    writeFileSync(join(worker, core), JSON.stringify({ name: "Core", references: [] }));
    expect(() => integrationCommit(repo, target, polluted)).toThrow(/测试程序集.*Core\.asmdef/);
  }
  expect(git("rev-parse", "HEAD")).toBe(target);
}, 30_000);

it("retains named references to a tracked assembly restored from the target", () => {
  const { repo, git, record } = fixture();
  const dir = "Assets/QA", name = editModeAssembly(dir + "/AmoEditMode/Old.cs");
  const file = dir + "/AmoEditMode/" + name + ".asmdef";
  mkdirSync(join(repo, dir, "AmoEditMode"), { recursive: true });
  record(file, JSON.stringify({ name }));
  const target = record("Assets/Kept.asmref", JSON.stringify({ reference: name }));
  git("rm", "--", file);
  const candidate = record("release.md", "new");
  const business = integrationCommit(repo, target, candidate, [dir]);
  expect(git("diff", "--name-only", target, business)).toBe("release.md");
});

it("uses the target's fixture list, keeps unrelated Tests and detects production links to an omitted asset", async () => {
  const { repo, worker, git, record } = fixture();
  const dir = "Assets/ReviewOnly", test = dir + "/Case.cs";
  mkdirSync(join(repo, ".amo"));
  record(".gitignore", dir + "/\n");
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, dir), { recursive: true });
  mkdirSync(join(worker, "Tests"));
  const guid = "guid: 1234567890abcdef1234567890abcdef";
  writeFileSync(join(worker, dir + ".meta"), "guid: " + "b".repeat(32) + "\nfolderAsset: yes\n");
  writeFileSync(join(worker, test), "probe");
  writeFileSync(join(worker, test + ".meta"), guid + "\n");
  writeFileSync(join(worker, "Tests/Kept.cs"), "maintained");
  reviewGit(worker, ["add", "-f", "--", test, test + ".meta"]);
  const changedPaths = ["asset.bin", "release.md", test, test + ".meta", dir + ".meta", "Tests/Kept.cs"];
  const build = (pin: string) => prepareReviewCommit(repo, { taskId:"t", sessionId:"s", cwd:worker, baseCommit, changedPaths }, baseCommit, "refs/amo/test/" + pin, () => {});
  const candidate = await build("isolated");
  expect(git("show", candidate + ":" + test)).toBe("probe");
  const landing = integrationCommit(repo, baseCommit, candidate);
  expect(git("ls-tree", "-r", "--name-only", landing, "--", dir)).toBe("");
  expect(git("show", landing + ":Tests/Kept.cs")).toBe("maintained");
  writeFileSync(join(worker, "Assets/View.prefab"), "sprite: {" + guid + "}\n");
  changedPaths.push("Assets/View.prefab");
  const polluted = await build("linked");
  expect(() => integrationCommit(repo, baseCommit, polluted)).toThrow(/View.prefab/);
  writeFileSync(join(worker, "Assets/View.prefab"), "fixed design\n");
  writeFileSync(join(worker, "Assets/Core.asmdef"), JSON.stringify({ references: ["GUID:" + guid.slice(6)] }));
  changedPaths.push("Assets/Core.asmdef");
  const linkedAssembly = await build("assembly");
  expect(() => integrationCommit(repo, baseCommit, linkedAssembly)).toThrow(/Core.asmdef/);
  git("branch", "amo/review/scoped", candidate);
  switchReview(repo, "amo/review/scoped", baseCommit, candidate);
  const land = () => integrateReview(repo, "dev", baseCommit, landing, "amo/review/scoped", [], false, candidate);
  writeFileSync(join(repo, test), "local edit");
  expect(land).toThrow(/Case.cs/);
  expect(git("rev-parse", "dev")).toBe(baseCommit);
  writeFileSync(join(repo, test), "probe");
  land();
  expect(git("rev-parse", "HEAD")).toBe(landing);
  expect(git("ls-files", "--", dir)).toBe("");
  expect(git("show", "HEAD:Tests/Kept.cs")).toBe("maintained");
}, 30_000);

it("freezes explicitly staged ignored fixtures, then lands only business files on an idle branch without touching a dirty checkout", async () => {
  const { repo, worker, git, write, record } = fixture();
  const dir = "JellybeanUnity/Assets/MagicWarrior/Tests", test = dir + "/Probe.cs";
  record(".gitignore", dir + "/\n" + dir + ".meta\n");
  mkdirSync(join(repo, ".amo"));
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const dirs = fixturePaths(repo, baseCommit);
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, dir), { recursive: true });
  writeFileSync(join(worker, test), "probe");
  writeFileSync(join(worker, dir + ".meta"), "guid: " + "a".repeat(32) + "\nfolderAsset: yes\n");
  writeFileSync(join(worker, test + ".meta"), "guid: " + "b".repeat(32) + "\n");
  writeFileSync(join(worker, dir, "unrelated.txt"), "ignored");
  reviewGit(worker, ["add", "-f", "--", test, test + ".meta", dir + ".meta"]);
  const changedPaths = ["asset.bin", "release.md", test, test + ".meta", dir + ".meta"];
  const candidate = await prepareReviewCommit(repo, { taskId: "t", sessionId: "s", cwd: worker, baseCommit, changedPaths }, baseCommit, "refs/amo/test/full", () => {});
  expect(git("show", candidate + ":" + test)).toBe("probe");
  expect(git("ls-tree", "-r", "--name-only", candidate, "--", dir).split("\n")).toEqual([test, test + ".meta"]);
  git("switch", "-c", "feature");
  write("release.md", "my staged change");
  git("add", "release.md");
  write("release.md", "my unstaged change");
  mkdirSync(join(repo, dir), { recursive: true });
  write(test, "local test");
  const before = git("status", "--porcelain");
  const landing = integrationCommit(repo, baseCommit, candidate);
  expect(git("rev-parse", landing + "^")).toBe(baseCommit);
  expect(git("ls-tree", "-r", "--name-only", landing, "--", dir, dir + ".meta")).toBe("");
  expect(git("show", landing + ":release.md")).toBe("Worker result");
  expect(isFixtureFile(dir + "Extra/real.cs", dirs)).toBe(false);
  expect(isFixtureFile("Assets/Other/Tests/real.cs", dirs)).toBe(false);
  const deliver = () => integrateReview(repo, "dev", baseCommit, landing, undefined, changedPaths.filter((file) => !isFixtureFile(file, dirs)), true);
  git("worktree", "add", join(repo, ".git", "busy"), "dev");
  expect(deliver).toThrow("另一个工作树");
  git("worktree", "remove", join(repo, ".git", "busy"));
  deliver();
  expect(deliver).toThrow("分支已变化");
  expect(git("rev-parse", "dev")).toBe(landing);
  expect(reviewBranch(repo)).toBe("refs/heads/feature");
  expect(reviewRef(repo)).toBe(baseCommit);
  expect(git("status", "--porcelain")).toBe(before);
  expect(git("show", ":release.md")).toBe("my staged change");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("my unstaged change");
  expect(readFileSync(join(repo, test), "utf8")).toBe("local test");
}, 30_000);

it("keeps tracked fixtures at their target version, including when the delivery removes them", () => {
  const { repo, git, record } = fixture();
  const dir = "JellybeanUnity/Assets/MagicWarrior/Tests", file = dir + "/Probe.cs";
  mkdirSync(join(repo, dir), { recursive: true });
  mkdirSync(join(repo, ".amo"));
  record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const target = record(file, "old");
  const onlyTests = record(file, "new");
  expect(integrationCommit(repo, target, onlyTests)).toBe(target);
  git("rm", "--", file);
  const candidate = record("release.md", "new");
  const business = integrationCommit(repo, target, candidate);
  expect(git("show", business + ":" + file)).toBe("old");
  expect(git("diff", "--name-only", target, business)).toBe("release.md");
}, 30_000);

it("freezes binary and unstaged delivery changes and preserves index, worktree and untracked files through a switch and integration", async () => {
  const { repo, worker, git, write, record, baseCommit, candidate } = fixture();
  record("dev-one.txt", "one");
  record("dev-two.txt", "two");
  const target = record("dev-three.txt", "three");
  write("staged.txt", "staged");
  git("add", "staged.txt");
  write("staged.txt", "unstaged");
  write("untracked.txt", "untracked");
  const status = git("status", "--porcelain");
  const commit = await candidate(target);
  expect(git("rev-parse", `${commit}^`)).toBe(target);
  expect(git("show", `${commit}:dev-three.txt`)).toBe("three");
  expect(git("show", `${commit}:release.md`)).toBe("Worker result");
  expect(reviewRef(worker)).toBe(baseCommit);
  expect(reviewGit(worker, ["diff", "--cached", "--name-only"])).toBe("");
  expect(reviewRef(repo)).toBe(target);
  git("branch", "amo/review/test", commit);
  expect(switchReview(repo, "amo/review/test", target, commit)).toEqual(["staged.txt", "untracked.txt"]);
  expect(readFileSync(join(repo, "asset.bin"))).toEqual(Buffer.from([0, 128, 255, 10]));
  switchReview(repo, "dev", commit, target);
  expect(git("status", "--porcelain")).toBe(status);
  integrateReview(repo, "dev", target, commit, undefined);
  expect(reviewRef(repo)).toBe(commit);
  expect(git("status", "--porcelain")).toBe(status);
}, 30_000);

it("protects local edits and rejects the old candidate after the development branch advances", async () => {
  const { repo, git, write, record, baseCommit, candidate } = fixture();
  const first = await candidate(baseCommit);
  const exclude = join(repo, ".git", "info", "exclude"), previousExclude = readFileSync(exclude);
  appendFileSync(exclude, "\nasset.bin\n");
  write("asset.bin", "local ignored binary");
  expect(() => integrateReview(repo, "dev", baseCommit, first, undefined)).toThrow("asset.bin");
  expect(readFileSync(join(repo, "asset.bin"), "utf8")).toBe("local ignored binary");
  unlinkSync(join(repo, "asset.bin"));
  writeFileSync(exclude, previousExclude);
  write("release.md", "My unsaved revision\n");
  expect(() => integrateReview(repo, "dev", baseCommit, first, undefined)).toThrow("release.md");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("My unsaved revision\n");
  write("release.md", "Original\n");
  git("branch", "amo/review/test", first);
  switchReview(repo, "amo/review/test", baseCommit, first);
  git("worktree", "add", join(repo, ".git", "dev-worktree"), "dev");
  const developer = join(repo, ".git", "dev-worktree");
  writeFileSync(join(developer, "later.txt"), "new development");
  reviewGit(developer, ["add", "later.txt"]);
  reviewGit(developer, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "developer advanced"]);
  const target = reviewRef(developer)!;
  expect(() => integrateReview(repo, "dev", baseCommit, first, "amo/review/test")).toThrow("开发分支已变化");
  expect(reviewBranch(repo)).toBe("refs/heads/amo/review/test");
  git("worktree", "remove", developer);
  switchReview(repo, "dev", first, target);
  const rebased = await candidate(target, "newer");
  expect(rebased).not.toBe(first);
  expect(git("show", `${rebased}:later.txt`)).toBe("new development");
  expect(git("show", `${rebased}:release.md`)).toBe("Worker result");
  git("branch", "amo/review/latest", rebased);
  switchReview(repo, "amo/review/latest", target, rebased);
  integrateReview(repo, "dev", target, rebased, "amo/review/latest");
  expect(reviewBranch(repo)).toBe("refs/heads/dev");
  expect(reviewRef(repo)).toBe(rebased);
  const divergent = record("release.md", "Independent conflicting revision\n");
  await expect(candidate(divergent, "conflict")).rejects.toThrow("release.md");
  expect(reviewRef(repo)).toBe(divergent);
}, 30_000);

it("aggregates separate worker deliveries at the common baseline and refuses conflicts between them", async () => {
  const { repo, worker, git, baseCommit } = fixture();
  const other = join(worker, "..", "other-worker");
  git("worktree", "add", "--detach", other, baseCommit);
  writeFileSync(join(other, "effect.prefab.meta"), "guid: QA");
  const first = { taskId: "first", sessionId: "a", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md"] };
  const second = { taskId: "second", sessionId: "b", cwd: other, baseCommit, changedPaths: ["effect.prefab.meta"] };
  const merge = () => prepareReviewCommit(repo, [first, second], baseCommit, "refs/amo/test/parallel", () => {});
  const commit = await merge();
  expect(git("rev-parse", `${commit}^`)).toBe(baseCommit);
  expect(git("show", `${commit}:release.md`)).toBe("Worker result");
  expect(git("show", `${commit}:effect.prefab.meta`)).toBe("guid: QA");
  writeFileSync(join(other, "release.md"), "Conflicting worker result");
  second.changedPaths.push("release.md");
  await expect(merge()).rejects.toThrow("release.md");
  expect(reviewRef(repo)).toBe(baseCommit);
}, 30_000);

it.each([false, true])("protects delivery paths already contained in the branch (all=%s)", async (all) => {
  const { repo, worker, git, write, record, candidate } = fixture();
  record("release.md", "Worker result\n");
  if (all) {
    writeFileSync(join(repo, "asset.bin"), readFileSync(join(worker, "asset.bin")));
    git("add", "asset.bin");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "developer binary");
  }
  const target = reviewRef(repo)!;
  const commit = await candidate(target);
  expect(commit === target).toBe(all);
  expect(git("diff", "--name-only", target, commit)).not.toContain("release.md");
  git("branch", "amo/review/already-delivered", commit);
  write("release.md", "Staged developer revision\n");
  git("add", "release.md");
  write("release.md", "Unstaged developer revision\n");
  const delivery = ["asset.bin", "release.md"];
  expect(() => switchReview(repo, "amo/review/already-delivered", target, commit, delivery)).toThrow("release.md");
  expect(() => integrateReview(repo, "dev", target, commit, undefined, delivery)).toThrow("release.md");
  expect(git("show", ":release.md")).toBe("Staged developer revision");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("Unstaged developer revision\n");
  expect(reviewRef(repo)).toBe(target);
  write("release.md", "Worker result\n");
  git("add", "release.md");
  write("unrelated.txt", "keep me");
  integrateReview(repo, "dev", target, commit, undefined, delivery);
  expect(readFileSync(join(repo, "unrelated.txt"), "utf8")).toBe("keep me");
}, 30_000);

it("ignores 512 sibling Unity cache files and catches ignored files and directories on the actual replacement paths", () => {
  const { repo, git, record } = fixture();
  const project = join(repo, "Game"), assets = join(project, "Assets"), library = join(project, "Library");
  mkdirSync(assets, { recursive: true });
  mkdirSync(library);
  record(".gitignore", "Game/Library/\nGame/Assets/Blocked\nGame/Assets/Replacement\n");
  const target = record("Game/Assets/Rate.txt", "old rate\n");
  const candidate = record("Game/Assets/Rate.txt", "new rate\n");
  for (let i = 0; i < 512; i++) writeFileSync(join(library, `cache-${i}`), "ignored");
  expect(git("status", "--porcelain")).toBe("");
  expect(localReviewEdits(project, target, candidate)).toEqual([]);
  writeFileSync(join(assets, "Blocked"), "ignored file in the way");
  expect(() => localReviewEdits(project, target, candidate, ["Game/Assets/Blocked/Descendant.txt"])).toThrow("Game/Assets/Blocked");
  mkdirSync(join(assets, "Replacement"));
  writeFileSync(join(assets, "Replacement", "local.bin"), "ignored descendant in the way");
  expect(() => localReviewEdits(project, target, candidate, ["Game/Assets/Replacement"])).toThrow("Game/Assets/Replacement/local.bin");
  expect(localReviewEdits(project, target, candidate)).toEqual([]);
}, 30_000);

it("includes ignored fixtures in a nested project and protects its live editor", () => {
  const { repo, write } = fixture();
  const project = "Client";
  for (const name of ["Assets", "Packages", "ProjectSettings", "Temp"]) mkdirSync(join(repo, project, name), { recursive: true });
  write(project + "/Packages/manifest.json", "{}");
  write(project + "/ProjectSettings/ProjectVersion.txt", "m_EditorVersion: fixture");
  write(".gitignore", "Client/Assets/OnlyLocal.cs\nClient/Temp/\n");
  write("Client/Assets/OnlyLocal.cs", "version one");
  const before = testTreeVersion(repo);
  expect(before).toBeTruthy();
  write("Client/Assets/OnlyLocal.cs", "version two");
  const after = testTreeVersion(repo);
  expect(after).toBeTruthy();
  expect(before).not.toBe(after);
  expect(unityEditorPresent(repo, true)).toBe(false);
  write("Client/Temp/UnityLockfile", "");
  expect(unityEditorPresent(repo, true)).toBe(true);
  expect(testTreeVersion(repo)).toBe(after);
});

it("ranks two attributed fixture entries across three authorized commits without mixing same-path versions", async () => {
  const { repo, record, write, git } = fixture();
  const dir = "Game/Assets/Client/Tests", folder = dir + "/ZPanel", file = folder + "/Probe.cs";
  for (const path of ["Game/Packages", "Game/ProjectSettings", folder, folder + "/Nested"]) mkdirSync(join(repo, path), { recursive: true });
  write("Game/Packages/manifest.json", "{}");
  write("Game/ProjectSettings/ProjectVersion.txt", "version");
  write("Game/Assets/Main.asset", "main");
  git("add", "Game");
  const base = record(".gitignore", dir + "/\n");
  const freeze = (label: string) => {
    git("add", "-f", "--", dir);
    return record("release.md", label);
  };
  write(dir + "/Empty.asmdef", '{"name":"Empty"}');
  const empty = freeze("no tests");
  for (let i = 0; i < 12; i++) {
    const sub = dir + "/A" + i;
    mkdirSync(join(repo, sub));
    write(sub + "/Test.asmdef", '{"name":"Editor","includePlatforms":["Editor"]}');
    write(sub + "/DummyTests.cs", "class Wrong { [Test] public void Panel() {} }");
  }
  write(folder + "/Panel.asmdef", '{"name":"Panel.Tests"}');
  write(folder + "/Nested/Other.asmref", "{}");
  write(folder + "/Nested/PanelTests.cs", "class Other { [Test] public void Panel() {} }");
  const entry = (name: string) => {
    const attributes = name === "ShowPanel" ? '[UnityTest, Category("UI")]' : '[Category("UI"), UnityEngine.TestTools.UnityTest]';
    write(file, "namespace Client; class Probe { /* [Test] */ public void PanelHelper() {} " + attributes + " public IEnumerator " + name + "() {} }");
    return { commit: freeze(name), file, method: "Client.Probe." + name };
  };
  const other = entry("Other"), first = entry("ShowPanel"), second = entry("ClosePanel"), excluded = entry("ShowPanelAgain");
  const plan = await unityFixturePlan(repo, base, base, empty, [other, first, second, excluded], "playmode");
  expect(plan.recommendations).toEqual([other, first].map(row => ({ ...row, assembly: folder + "/Panel.asmdef", name: "Panel.Tests", source: "history", mode: "playmode", recorded: true })));
  expect(plan).toMatchObject({ partial: true, alternatives: [{ ...second, mode: "playmode" }] });
  expect(JSON.stringify(plan)).not.toContain(excluded.commit);
  const current = await unityFixturePlan(repo, base, base, first.commit, [first, second]);
  expect(current.recommendations.map(r => [r.source, r.method])).toEqual([["candidate", first.method], ["history", second.method]]);
  const missing = "a".repeat(40);
  expect(await unityFixturePlan(repo, base, base, empty, [missing, empty])).toMatchObject({ recommendations: [], unreadableCommits: [missing] });
}, 30_000);

it("discovers approved fixture paths and only suggests assemblies from the selected project and immutable references", async () => {
  const { repo, record, write, git } = fixture();
  const dir = "Game/Assets/Client/Tests";
  for (const folder of ["Game/Packages", "Game/ProjectSettings", dir, "Server/Tests", ".amo"])
    mkdirSync(join(repo, folder), { recursive: true });
  write("Game/Assets/Main.asset", "asset");
  write("Game/Packages/manifest.json", "{}");
  write("Game/ProjectSettings/ProjectVersion.txt", "version");
  git("add", "--", "Game");
  const base = record(".gitignore", dir + "/\n");
  const source = dir + "/Client.Tests.asmdef";
  write(source, JSON.stringify({ name: "Historical.Tests" }));
  for (const folder of ["Editor", "Nested"]) mkdirSync(join(repo, dir, folder));
  for (const file of ["Helper.cs", "WindowTests.cs", "Editor/HiddenTests.cs", "Nested/Other.cs"])
    write(dir + "/" + file, "// isolated fixture");
  write(dir + "/Editor/Test.asmdef", JSON.stringify({ name: "Editor", includePlatforms: ["Editor"] }));
  write(dir + "/Nested/Test.asmref", "{}");
  write(dir + "/Nested/Test.asmdef", JSON.stringify({ name: "Ambiguous" }));
  git("add", "-f", "--", dir);
  git("update-index", "--add", "--cacheinfo", "120000," + git("rev-parse", ":" + source) + "," + dir + "/Linked/A.asmref");
  git("update-index", "--add", "--cacheinfo", "100644," + git("rev-parse", ":" + source) + "," + dir + "/Linked/A.asmdef");
  git("update-index", "--add", "--cacheinfo", "100644," + git("rev-parse", ":" + dir + "/Helper.cs") + "," + dir + "/Linked/A.cs");
  write("Server/Tests/Other.asmdef", JSON.stringify({ name: "Other.Tests" }));
  git("add", "-f", "--", source, "Server/Tests/Other.asmdef");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "old isolated tests");
  const old = git("rev-parse", "HEAD");
  write(source, JSON.stringify({ name: "Local.Untrusted" }));
  const plan = await unityFixturePlan(repo, base, base, undefined, [old]);
  expect(plan).toMatchObject({ target: base, source: "gitignore", projectDirectory: "Game", fixturePaths: [dir] });
  expect(plan.assemblies).toEqual([{ path: source, name: "Historical.Tests", source: "history", commit: old }]);
  expect(plan.sources).toEqual([dir + "/WindowTests.cs", dir + "/Helper.cs"]);
  expect(plan.recommendations).toEqual([]);
  expect((await unityFixturePlan(repo, base, base)).sources).toEqual([]);
  expect((await unityFixturePlan(repo, base, base, old)).assemblies).toEqual([{ path: source, name: "Historical.Tests", source: "candidate", commit: old }]);
  expect((await unityFixturePlan(repo, old, old, undefined, [old])).fixturePaths).toEqual([]);
  const manifest = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir, "Server/Tests"] }));
  expect(await unityFixturePlan(repo, manifest, manifest)).toMatchObject({ source: "manifest", fixturePaths: [dir] });
  const changed = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: ["Game/Assets/Isolated"] }));
  expect(await unityFixturePlan(repo, manifest, changed)).toMatchObject({ fixturePaths: [], blocked: expect.stringContaining("变化") });
  const invalid = record(".amo/acceptance.json", "{");
  expect(await unityFixturePlan(repo, invalid, invalid)).toMatchObject({ fixturePaths: [], blocked: expect.stringContaining("fixturePaths") });
}, 30_000);

it("requires a scoped policy for a shared candidate, never for an ordinary unconfigured repository", () => {
  const { repo, baseCommit, git, record, write } = fixture();
  expect(fixturePaths(repo, baseCommit)).toEqual([]);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, "Client", name), { recursive: true });
  write("Client/Assets/Icon.asset", "asset");
  write("Client/ProjectSettings/ProjectVersion.txt", "version");
  git("add", "--", "Client");
  const base = record("Client/Packages/manifest.json", "{}");
  expect(resolveUnityLayout(repo, base)?.directory).toBe("Client");
  expect(() => fixturePaths(repo, base, "Client")).toThrow(/fixturePaths/);
  expect(independentChanges(repo, base, ["Server/service.ts"])).toBe(true);
  expect(independentChanges(repo, base, ["Server/service.ts", "Client/Assets/Icon.asset"])).toBe(false);
  expect(independentChanges(repo, base, ["root.json"])).toBe(false);
  const external = record("Client/Packages/manifest.json", JSON.stringify({ dependencies: { local: "file:../../Server" } }));
  expect(independentChanges(repo, base, ["Server/service.ts"], external)).toBe(false);
  const legacy = record(".gitignore", "Client/Assets/Game/Tests/\n");
  expect(fixturePaths(repo, legacy, "Client")).toEqual(["Client/Assets/Game/Tests"]);
  expect(fixturePaths(repo, legacy)).toEqual([]);
  mkdirSync(join(repo, ".amo"));
  const scoped = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: ["Server/Acceptance", "Client/QA"] }));
  expect(fixturePaths(repo, scoped, "Client")).toEqual(["Client/QA"]);
  expect(fixturePaths(join(repo, "Client"), scoped)).toEqual(["Client/QA"]);
  expect(() => fixturePaths(repo, scoped, "Other")).toThrow(/fixturePaths/);
});

it("refuses a forced ignored input outside the target policy before freezing", async () => {
  const { repo, worker, record, git } = fixture();
  const baseCommit = record(".gitignore", "fixture.dat\n");
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  writeFileSync(join(worker, "fixture.dat"), "not for delivery");
  reviewGit(worker, ["add", "-f", "--", "fixture.dat"]);
  const evidence = { taskId: "a", sessionId: "b", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md", "fixture.dat"] };
  await expect(prepareReviewCommit(repo, evidence, baseCommit, "refs/amo/test/ignored", () => {})).rejects.toThrow(/fixturePaths.*fixture.dat/);
  expect(git("rev-parse", "HEAD")).toBe(baseCommit);
  expect(reviewRef(repo, "refs/amo/test/ignored")).toBeNull();
});

it("checks non-engine imports and keeps unrelated maintained tests", () => {
  const { repo, record, git } = fixture();
  for (const name of [".amo", "test-data", "src", "tests"]) mkdirSync(join(repo, name));
  const base = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: ["test-data"] }));
  record("test-data/input.ts", "export const value = 123;");
  record("tests/real.ts", "export const test = true;");
  const polluted = record("src/load.ts", "import {value} from '../test-data/input';");
  expect(() => integrationCommit(repo, base, polluted)).toThrow(/src\/load.ts/);
  const fixed = record("src/load.ts", "export const load = () => {};");
  const landed = integrationCommit(repo, base, fixed);
  expect(git("ls-tree", "-r", "--name-only", landed, "--", "tests", "test-data", "src")).toBe("src/load.ts\ntests/real.ts");
});
