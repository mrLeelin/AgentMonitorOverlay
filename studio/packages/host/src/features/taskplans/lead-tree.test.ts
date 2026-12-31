import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { enableLeadTree, usesLeadTree } from "../../store/lead-tree.js";
import { planeProjectPathBlocked } from "../../store/plane-bot.js";
import { roleCard } from "../guide/role.js";
import { Store } from "../../store/store.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { writeWorktreeSettings } from "../checkout/settings.js";

// 总主控的共享执行树 (2026-12-02, plans/lead-shared-worktree.md): only the top lead owns checkouts, one per project.

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string, store: Store, servers: FakeServers, service: HostService;
let alpha: Workspace, beta: Workspace, topic: Topic, leadTask: Task, leadSession: Session;

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=lead-tree@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const repo = (path: string) => { git(path, "init", "-q"); git(path, "commit", "-q", "--allow-empty", "-m", "base"); return git(path, "rev-parse", "HEAD"); };
const checkouts = (path: string) => git(path, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
const turn = (sessionId: string, id: string) => store.appendItem({ id, sessionId, createdAt: new Date().toISOString(), type: "turn", turnId: id, state: "running", startedAt: new Date().toISOString() });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-lead-tree-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
  for (const name of ["alpha", "beta"]) mkdirSync(join(root, name));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
  beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
  topic = service.topics.createTopic({ title: "共享执行树" });
  leadTask = store.createTask({ title: "总主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
  leadSession = bindLeadFixture(service, store.createSession({ taskId: leadTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: `thr-${leadTask.id}` }));
  turn(leadSession.id, "lead-turn");
  vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  removeTempDir(root);
});

// Include the synchronous tail after the last worker reply. Counting ticks alone misses a blocked commit.
async function duringOtherSession<T>(run: () => Promise<T>) {
  let last = performance.now(), longest = 0, ticks = 0;
  const sample = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(() => {
    sample();
    if (++ticks === 1) store.appendItem({ type: "agent", sessionId: leadSession.id, id: "other-" + performance.now(), createdAt: new Date().toISOString(), markdown: "仍在处理", streaming: false });
  }, 10);
  try {
    const value = await run();
    sample();
    expect(ticks).toBeGreaterThan(0);
    expect(longest, "另一个会话最长连续等待（毫秒）").toBeLessThan(500);
    return value;
  } finally { clearInterval(timer); }
}

const scopedSubmission = {
  testScope: "isolated",
  acceptanceChecks: [{ criterion: "只用测试数据", status: "verified" as const, detail: "已核对", testEvidence: { isolation: "只向测试实例注入内存数据", diffReview: "已检查正式路径" } }],
};

function scopedWorker() {
  repo(alpha.path);
  const task = store.createTask({ workspaceId: alpha.id, topicId: topic.id, title: "验证", managerTaskId: leadTask.id });
  const worker = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "验证", status: "idle", writer: "workbench", runtimeRef: null });
  const submit = () => service.orchestration.submitAsync(worker.id, "已实现", "检查", scopedSubmission, (t, s) => service.taskPlans.worktrees.prepareDelivery(t, s));
  return { task, worker, submit };
}

it("keeps scoped submission and review responsive and checks dirty files again without a commit", async () => {
  const { task, submit } = scopedWorker();
  const api = service.orchestration;
  writeFileSync(join(alpha.path, "feature.txt"), "before");
  const expected = api.currentTestSnapshot!(alpha.path);
  expect(expected?.changedPaths).toContain("feature.txt");
  api.currentTestSnapshot = api.currentTestVersion = () => { throw new Error("unexpected synchronous scan"); };
  const prepare = api.prepareTestSnapshot!;
  api.prepareTestSnapshot = async (...args) => {
    expect(store.db.isTransaction).toBe(false);
    return prepare(...args);
  };
  const result = await duringOtherSession(submit);
  expect(result.acceptanceChecks?.[0]?.testEvidence?.source?.version).toBe(expected!.version);
  writeFileSync(join(alpha.path, "feature.txt"), "changed");
  await expect(api.reviewAsync(leadSession.id, result.id, true, "通过")).rejects.toThrow(/夹具已变化/);
  expect(api.results(task.id).at(-1)?.state).toBe("submitted");
  writeFileSync(join(alpha.path, "feature.txt"), "before");
  const accepted = await duringOtherSession(() => api.reviewAsync(leadSession.id, result.id, true, "通过"));
  expect(accepted.state).toBe("accepted");
}, 30_000);

it("does not turn another writer's first file into the input of a clean local review", async () => {
  const { submit } = scopedWorker();
  const result = await submit();
  expect(result.acceptanceChecks?.[0]?.testEvidence?.source?.scope).toEqual([]);
  expect(result.acceptanceChecks?.[0]?.detail).toContain("独立核对验证证据");
  writeFileSync(join(alpha.path, "other.txt"), "unrelated");
  await expect(service.orchestration.reviewAsync(leadSession.id, result.id, true, "核对通过")).resolves.toMatchObject({ state: "accepted" });
}, 15_000);

it("rejects a changed HEAD or worker failure before saving scoped evidence", async () => {
  const { task, submit } = scopedWorker();
  const api = service.orchestration, prepare = api.prepareTestSnapshot!;
  api.prepareTestSnapshot = async (...args) => {
    const read = await prepare(...args);
    git(alpha.path, "commit", "-q", "--allow-empty", "-m", "sibling");
    return read;
  };
  await expect(submit()).rejects.toThrow(/工程版本已变化/);
  api.prepareTestSnapshot = async () => { throw new Error("worker unavailable"); };
  await expect(submit()).rejects.toThrow(/worker unavailable/);
  expect(api.results(task.id)).toHaveLength(0);
}, 15_000);

it.each(["full-auto","read-only"])("rechecks the current read-only grant on resume and fork after %s", async permission => {
  const plan = await service.taskPlans.propose(leadSession.id, {summary:"复验", tasks:[{title:"核验",execution:{kind:"project"}}]});
  const id = plan.created![0]!.taskId;
  const session = store.listSessions({taskId:id})[0]!;
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  setTaskExecutionPermission(store,id,"read-only");
  store.updateSession(session.id,{ options:{...session.options,permission} });
  const last = (method:string) => servers.fakes.get("p-ds")!.calls.filter(c => c.method === method).at(-1)?.params;
  await service.sessions.archive(session.id);
  await service.sessions.unarchive(session.id);
  expect(last("thread/resume")).toMatchObject({sandbox:"read-only"});
  await service.sessions.fork(session.id);
  expect(last("thread/fork")).toMatchObject({sandbox:"read-only"});
});

it("runs the top lead and every card it dispatches in one checkout, with no integration wait between them", async () => {
  const base = repo(alpha.path);
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  expect(git(tree.cwd, "rev-parse", "HEAD")).toBe(base);

  await expect(service.taskPlans.propose(leadSession.id, { summary: "不能另指定目录", tasks: [{ title: "实现", execution: { kind: "worktree", baseCommit: base } }] })).rejects.toThrow(/不要另指定工作树/);
  // kind "project" is what older lead prompts send: the card still works in the tree.
  const plan = await service.taskPlans.propose(leadSession.id, { summary: "先实现再验证", tasks: [{ key: "a", title: "实现", permission: "workspace-write", execution: { kind: "project" } }, { key: "b", title: "验证", dependsOn: ["a"] }] });
  const [first, second] = plan.created!.map((row) => row.taskId) as [string, string];
  const source = store.listSessions({ taskId: first })[0]!;
  expect(source.cwd).toBe(tree.cwd);
  expect(() => service.taskPlans.worktrees.assign(store.getTask(first)!, base, [])).toThrow(/不能另建工作树/);

  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  // A branch of the card stays in the tree as well: it offers no checkout of its own and refuses one.
  expect(await service.sessions.forkOptions(source.id)).toEqual({ git: null, permissionLocked: true });
  const [done] = store.findItems(source.id, "turn", {}, { newest: true, limit: 1 });
  await expect(service.sessions.fork(source.id, undefined, { newWorktree: true, turnItemId: done!.id })).rejects.toThrow(/在总主控的执行树里工作，分支会话也留在这棵树里/);
  const result = service.orchestration.submit(source.id, "已实现", "单测通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(result.worktrees).toEqual([expect.objectContaining({ taskId: first, cwd: tree.cwd, baseCommit: base })]);
  service.orchestration.review(leadSession.id, result.id, true, "验收通过");
  await service.taskPlans.startReady();
  expect(service.taskPlans.worktreeIntegrations(second).waiting).toEqual([]);
  expect(store.listSessions({ taskId: second })[0]?.cwd).toBe(tree.cwd);
  expect(checkouts(alpha.path)).toBe(2);
}, 20_000);

it("builds the top lead's tree for another project at the first card there, one per project, and only for the top lead", async () => {
  repo(alpha.path);
  const betaBase = repo(beta.path);
  // The person already put beta in this tree's scope.
  const existing = store.createTask({ title: "beta 现有卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
  enableLeadTree(store, leadTask.id);
  expect(service.taskPlans.worktrees.hasLeadTree(leadTask.id, beta.id)).toBe(false);

  const plan = await service.taskPlans.propose(leadSession.id, { summary: "beta 两张卡", tasks: [{ title: "界面", project: "beta" }, { title: "音效", project: "beta" }] });
  expect(service.taskPlans.worktrees.hasLeadTree(leadTask.id, beta.id)).toBe(true);
  const cwds = plan.created!.map((row) => store.listSessions({ taskId: row.taskId })[0]?.cwd);
  expect(cwds[0]).toBeTruthy();
  expect(new Set(cwds).size).toBe(1);
  expect(git(cwds[0]!, "rev-parse", "HEAD")).toBe(betaBase);
  expect((await service.taskPlans.worktrees.prepare(existing.id))?.cwd).toBe(cwds[0]);
  expect(checkouts(beta.path)).toBe(2);
  expect(() => service.taskPlans.worktrees.assignLeadTree(existing.id, beta.id, betaBase)).toThrow(/总主控/);
}, 20_000);

it("rechecks the next card's shared checkout when the first card's start is cancelled during allocation", async () => {
  const base = repo(alpha.path);
  enableLeadTree(store, leadTask.id);
  const worktrees = service.taskPlans.worktrees;
  worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const createCard = (title: string) => store.createTask({ title, workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  const first = createCard("暂停的执行卡"), second = createCard("继续的执行卡");
  const cancelled = new Error("这张卡的启动已暂停");
  const [a, b] = await Promise.allSettled([
    worktrees.prepare(first.id, () => { throw cancelled; }),
    worktrees.prepare(second.id),
  ]);
  expect(a).toEqual({ status: "rejected", reason: cancelled });
  expect(b).toMatchObject({ status: "fulfilled", value: { baseCommit: base } });
  expect(checkouts(alpha.path)).toBe(2);
}, 20_000);

it("recovers queued sparse path expansion when an earlier expansion rejects", async () => {
  repo(alpha.path);
  writeFileSync(join(alpha.path, "a.txt"), "a\n");
  mkdirSync(join(alpha.path, "docs"), { recursive: true });
  writeFileSync(join(alpha.path, "docs", "guide.md"), "guide\n");
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-m", "docs");
  const head = git(alpha.path, "rev-parse", "HEAD");
  const card = store.createTask({ title: "稀疏卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  service.taskPlans.worktrees.assign(card, head, [], undefined, ["a.txt"]);
  await service.taskPlans.worktrees.prepare(card.id);
  const tooMany = Array.from({ length: 100 }, (_, i) => `p${i}`);
  const [failed, ok] = await Promise.allSettled([
    service.taskPlans.worktrees.expand(card.id, tooMany),
    service.taskPlans.worktrees.expand(card.id, ["docs"]),
  ]);
  expect(failed.status).toBe("rejected");
  expect(ok).toMatchObject({ status: "fulfilled", value: { sparsePaths: ["a.txt", "docs"] } });
  expect(existsSync(join((ok as PromiseFulfilledResult<{ cwd: string }>).value.cwd, "docs", "guide.md"))).toBe(true);
}, 20_000);

it("lets a non-Unity lead request disjoint inputs on one project tree without changing checkout ownership or its frozen limits", async () => {
  repo(alpha.path);
  for (const name of ["BUILDING.md", "src/page.ts", "src/page.ts.meta", "test/fixture", "extra/one", "extra/two", "data/large"]) {
    mkdirSync(join(alpha.path, name, ".."), { recursive: true });
    writeFileSync(join(alpha.path, name), name);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "ordinary web project");
  const policy = { alwaysInclude: ["BUILDING.md"], preventWholeDirectory: ["data"], maxFiles: 5 };
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse", sparsePolicy: policy } } });
  const trees = service.taskPlans.worktrees;
  expect(trees.startLeadTree(leadTask.id)).toBe(true);
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "full" } } });
  const initial = (await trees.prepareLead(leadTask.id))!;
  expect(initial.sparsePaths).toEqual([]);
  expect(readFileSync(join(initial.cwd, "BUILDING.md"), "utf8")).toBe("BUILDING.md");
  expect(existsSync(join(initial.cwd, "src/page.ts"))).toBe(false);
  const send = (paths: string[]) => service.taskPlans.propose(leadSession.id, { summary: "受限路径", tasks: [{ title: "补检出", requiredPaths: paths }] });
  await expect(send(["data"])).rejects.toThrow();
  await expect(send(["src", "extra", "test"])).rejects.toThrow();
  expect(trees.sparseContext(leadTask.id)).toMatchObject({ policy, paths: [], appliedPaths: [] });
  const plan = await service.taskPlans.propose(leadSession.id, { summary: "源码和测试", tasks: [
    { key: "source", title: "查看源码", requiredPaths: ["src/page.ts"] },
    { key: "test", title: "查看测试", execution: { kind: "project" }, requiredPaths: ["test/fixture"], dependsOn: ["source"] },
  ] });
  const ids = plan.created!.map(item => item.taskId);
  expect(plan.tasks.map(t => t.requiredPaths)).toEqual([["src/page.ts"], ["test/fixture"]]);
  for (const taskId of ids) expect(trees.sparseContext(taskId)).toMatchObject({ cwd: initial.cwd, appliedPaths: ["src/page.ts", "test/fixture"] });
  expect(existsSync(join(initial.cwd, "src/page.ts.meta"))).toBe(false);
  expect(existsSync(join(initial.cwd, "test/fixture"))).toBe(true);
  const before = await trees.prepareDelivery(leadTask, leadSession);
  await Promise.all([trees.expand(ids[0]!, ["extra/one"]), trees.expand(ids[1]!, ["extra/two"])]);
  expect(() => before!(leadTask, leadSession, undefined)).toThrow(/差异期间/);
  await expect(trees.expand(ids[0]!, ["data/large"])).rejects.toThrow();
  expect(trees.sparseContext(leadTask.id)).toMatchObject({ paths: ["extra/one", "extra/two", "src/page.ts", "test/fixture"] });
  expect(checkouts(alpha.path)).toBe(2);
  const frozen = trees.verifyDelivery(leadTask, leadSession, undefined)!;
  expect(frozen[0]?.changedPaths).toEqual([]);
  expect(() => trees.assertLeadTreeEvidence(leadTask, frozen)).not.toThrow();
}, 45_000);

it("keeps per-request limits on new trees and rechecks ownership before mutating the tree", async () => {
  repo(alpha.path);
  const paths = Array.from({ length: 101 }, (_, index) => "file" + index);
  for (const path of paths) writeFileSync(join(alpha.path, path), "tracked");
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "many files");
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse" } } });
  const card = store.createTask({ title: "稀疏卡", workspaceId: alpha.id, topicId: topic.id });
  const trees = service.taskPlans.worktrees, baseCommit = git(alpha.path, "rev-parse", "HEAD");
  trees.assign(card, baseCommit, []);
  const target = (await trees.prepare(card.id))!;
  await expect(trees.expand(card.id, paths)).rejects.toThrow(/100/);
  let checked = 0;
  await expect(trees.expand(card.id, ["file0"], () => { if (++checked > 1) throw new Error("会话已切走"); })).rejects.toThrow("会话已切走");
  expect(existsSync(join(target.cwd, "file0"))).toBe(false);
  await trees.expand(card.id, paths.slice(0, 100));
  await trees.expand(card.id, paths.slice(100));
  expect(trees.sparseContext(card.id)?.appliedPaths).toHaveLength(101);
  expect(readFileSync(join(target.cwd, "file100"), "utf8")).toBe("tracked");
  await expect(service.taskPlans.propose(leadSession.id, { summary: "错误派工", tasks: [
    { title: "路径不一致", execution: { kind: "worktree", baseCommit, sparsePaths: ["file0"] }, requiredPaths: ["file1"] },
  ] })).rejects.toThrow(/不一致/);
}, 30_000);

it("rechecks the actual sparse rules before admission, freezing and acceptance, without losing edits or rejecting a literal addition", async () => {
  repo(alpha.path);
  for (const path of ["required", "optional", "BUILDING.md", "new/child", "AGENTS.md"]) {
    mkdirSync(dirname(join(alpha.path, path)), { recursive: true });
    writeFileSync(join(alpha.path, path), path);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "inputs");
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse", sparsePolicy: { alwaysInclude: ["BUILDING.md"] } } } });
  const trees = service.taskPlans.worktrees;
  trees.startLeadTree(leadTask.id);
  const card = store.createTask({ title: "使用已登记输入", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  trees.requirePaths(card, ["required"]);
  const { cwd } = (await trees.prepare(card.id))!;
  const frozen = trees.verifyDelivery(leadTask, leadSession, undefined)!;
  git(cwd, "sparse-checkout", "add", "--", "/optional");
  expect(() => trees.assertStartable(card.id, cwd)).not.toThrow();
  for (const omitted of ["required", "BUILDING.md", "AGENTS.md"]) {
    git(cwd, "sparse-checkout", "set", "--no-cone", "--", ...["required", "optional", "BUILDING.md", "AGENTS.md"].filter(path => path !== omitted).map(p => "/" + p));
    expect(existsSync(join(cwd, omitted))).toBe(false);
    await expect(trees.prepare(card.id)).rejects.toThrow(/稀疏检出范围/);
    expect(() => trees.assertStartable(card.id, cwd)).toThrow(/稀疏检出范围/);
    expect(() => trees.verifyDelivery(leadTask, leadSession, undefined)).toThrow(/稀疏检出范围/);
    expect(() => trees.assertLeadTreeEvidence(leadTask, frozen)).toThrow(/稀疏检出范围/);
    expect(trees.sparseContext(card.id)?.needsCheck).toBe(true);
    await trees.expand(card.id, ["required"]);
    expect(existsSync(join(cwd, omitted))).toBe(true);
    expect(existsSync(join(cwd, "optional"))).toBe(true);
    expect(trees.sparseContext(card.id)?.needsCheck).toBe(false);
  }
  writeFileSync(join(cwd, "required"), "staged");
  git(cwd, "add", "required");
  rmSync(join(cwd, "required"));
  expect(() => trees.assertStartable(card.id, cwd)).not.toThrow();
  await trees.prepare(card.id);
  expect(git(cwd, "show", ":required")).toBe("staged");
  expect(existsSync(join(cwd, "required"))).toBe(false);
  expect(trees.verifyDelivery(leadTask, leadSession, undefined)?.[0]?.changedPaths).toContain("required");
}, 45_000);

it("checks mandatory companions against the current HEAD instead of reusing a prior commit's coverage", async () => {
  repo(alpha.path);
  for (const name of ["Game/ProjectSettings/ProjectVersion.txt", "Game/Assets/UI/item.prefab", "Game/Assets/UI.meta"]) {
    mkdirSync(dirname(join(alpha.path, name)), { recursive: true });
    writeFileSync(join(alpha.path, name), name);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "unity");
  const trees = service.taskPlans.worktrees, asset = "Game/Assets/UI/item.prefab", marker = "Game/Assets/UI.meta";
  const card = store.createTask({ title: "资源输入", workspaceId: alpha.id, topicId: topic.id });
  trees.assign(card, git(alpha.path, "rev-parse", "HEAD"), [], undefined, [asset]);
  const { cwd } = (await trees.prepare(card.id))!;
  expect(() => trees.assertStartable(card.id, cwd)).not.toThrow();
  git(cwd, "sparse-checkout", "set", "--no-cone", "--", "/" + asset);
  expect(() => trees.assertStartable(card.id, cwd)).toThrow(/UI\.meta/);
  await trees.expand(card.id, [asset]);
  expect(existsSync(join(cwd, marker))).toBe(true);
  writeFileSync(join(alpha.path, asset + ".meta"), "new sidecar");
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "add sidecar");
  git(cwd, "merge", "--ff-only", git(alpha.path, "rev-parse", "HEAD"));
  expect(() => trees.assertStartable(card.id, cwd)).toThrow(/item\.prefab\.meta/);
  await trees.expand(card.id, [asset]);
  expect(readFileSync(join(cwd, asset + ".meta"), "utf8")).toBe("new sidecar");
  expect(() => trees.assertStartable(card.id, cwd)).not.toThrow();
}, 30_000);

it("does not trust a restored rules file while the index still skips registered inputs", async () => {
  repo(alpha.path);
  const required = ["a", "src/nested/item", "AGENTS.md", "BUILDING.md"];
  for (const path of [...required, "other"]) {
    mkdirSync(dirname(join(alpha.path, path)), { recursive: true });
    writeFileSync(join(alpha.path, path), path);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "inputs");
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse", sparsePolicy: { alwaysInclude: ["BUILDING.md"] } } } });
  const trees = service.taskPlans.worktrees;
  trees.startLeadTree(leadTask.id);
  const card = store.createTask({ title: "登记输入", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  trees.requirePaths(card, ["a", "src"]);
  const { cwd } = (await trees.prepare(card.id))!;
  const rules = join(git(cwd, "rev-parse", "--absolute-git-dir"), "info", "sparse-checkout");
  const originalRules = readFileSync(rules);
  const frozen = trees.verifyDelivery(leadTask, leadSession, undefined)!;
  for (const omitted of required) {
    trees.assertStartable(card.id, cwd);
    // Simulate an interrupted external update: same commit, same rules, different index.
    git(cwd, "sparse-checkout", "set", "--no-cone", "--", ...[...required, "other"].filter(p => p !== omitted).map(p => "/" + p));
    writeFileSync(rules, originalRules);
    expect(git(cwd, "ls-files", "-t", "--", omitted)).toBe("S " + omitted);
    expect(existsSync(join(cwd, omitted))).toBe(false);
    await expect(trees.prepare(card.id)).rejects.toThrow(/索引/);
    expect(() => trees.assertStartable(card.id, cwd)).toThrow(/索引/);
    expect(() => trees.verifyDelivery(leadTask, leadSession, undefined)).toThrow(/索引/);
    expect(() => trees.assertLeadTreeEvidence(leadTask, frozen)).toThrow(/索引/);
    expect(trees.sparseContext(card.id)?.needsCheck).toBe(true);
    git(cwd, "sparse-checkout", "reapply");
    await trees.prepare(card.id);
    expect(readFileSync(join(cwd, omitted), "utf8")).toBe(omitted);
    expect(trees.sparseContext(card.id)?.needsCheck).toBe(false);
  }
  await trees.expand(card.id, ["other"]);
  expect(readFileSync(join(cwd, "other"), "utf8")).toBe("other");
  git(cwd, "update-index", "--assume-unchanged", "src/nested/item");
  writeFileSync(join(cwd, "src/nested/item"), "hidden local edit");
  git(cwd, "rm", "-q", "--", "a");
  expect(() => trees.assertStartable(card.id, cwd)).not.toThrow();
  expect(trees.verifyDelivery(leadTask, leadSession, undefined)?.[0]?.changedPaths).toEqual(expect.arrayContaining(["src/nested/item", "a"]));
}, 50_000);

it("binds expansion to the preview's owner, checkout and revision through queueing and the final write", async () => {
  repo(alpha.path);
  for (const path of ["first", "second", "third"]) writeFileSync(join(alpha.path, path), path);
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "inputs");
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse" } } });
  const trees = service.taskPlans.worktrees;
  const other = store.createTask({ title: "另一位主控", workspaceId: alpha.id, topicId: topic.id, lead: true });
  trees.startLeadTree(leadTask.id);
  trees.startLeadTree(other.id);
  const card = store.createTask({ title: "可移交的卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  const a = (await trees.prepare(card.id))!, b = (await trees.prepare(other.id))!;
  const before = trees.sparseContext(card.id)!;
  store.updateTask(card.id, { managerTaskId: other.id });
  await expect(trees.expand(card.id, ["first"], undefined, before)).rejects.toThrow(/重新预览/);
  expect(existsSync(join(a.cwd, "first"))).toBe(false);
  expect(existsSync(join(b.cwd, "first"))).toBe(false);
  store.updateTask(card.id, { managerTaskId: leadTask.id });
  const results = await Promise.allSettled([
    trees.expand(card.id, ["first"], undefined, before),
    trees.expand(card.id, ["second"], undefined, before),
  ]);
  expect(results[0]?.status).toBe("fulfilled");
  expect(results[1]?.status).toBe("rejected");
  expect(existsSync(join(a.cwd, "second"))).toBe(false);
  let checks = 0;
  await expect(trees.expand(card.id, ["third"], () => {
    if (++checks === 2) store.updateTask(card.id, { managerTaskId: other.id });
  }, trees.sparseContext(card.id)!)).rejects.toThrow(/离开|归属/);
  for (const target of [a, b]) expect(existsSync(join(target.cwd, "third"))).toBe(false);
}, 35_000);

it("retains an admission made during Git preparation and recovers a post-write interruption before delivery or cleanup", async () => {
  repo(alpha.path);
  for (const path of ["first", "next", "last"]) writeFileSync(join(alpha.path, path), path);
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-qm", "inputs");
  writeWorktreeSettings(store, { projects: { [alpha.id]: { checkoutMode: "sparse" } } });
  const trees = service.taskPlans.worktrees;
  trees.startLeadTree(leadTask.id);
  const one = store.createTask({ title: "执行一", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  const two = store.createTask({ title: "执行二", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  let duringPreparation = false;
  const prepared = (await trees.prepare(one.id, () => {
    if (!duringPreparation) {
      duringPreparation = true;
      trees.requirePaths(two, ["first"]);
    }
  }))!;
  expect(readFileSync(join(prepared.cwd, "first"), "utf8")).toBe("first");
  let checks = 0;
  await expect(trees.expand(one.id, ["next"], () => {
    if (++checks === 2) trees.requirePaths(two, ["last"]);
    if (checks === 3) throw new Error("检出后会话结束");
  })).rejects.toThrow("检出后会话结束");
  expect(trees.sparseContext(two.id)).toMatchObject({ needsCheck: true, paths: ["first", "last", "next"], appliedPaths: ["first"] });
  expect(trees.managedCheckouts().find(entry => entry.id === prepared.id)).toMatchObject({ ready: false, sparse: { pending: true, shared: true } });
  expect(() => trees.verifyDelivery(leadTask, leadSession, undefined)).toThrow(/检出核对/);
  expect((await trees.prepare(two.id))!.sparsePaths).toEqual(["first", "last", "next"]);
  expect(trees.sparseContext(one.id)?.needsCheck).toBe(false);
  for (const name of ["first", "last", "next"]) expect(readFileSync(join(prepared.cwd, name), "utf8")).toBe(name);
  expect(git(prepared.cwd, "status", "--porcelain")).toBe("");
}, 30_000);

it("keeps a card's own earlier checkout and leaves trees of unregistered leads per card", async () => {
  const base = repo(alpha.path);
  const earlier = store.createTask({ title: "旧卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  service.taskPlans.worktrees.assign(earlier, base, []);
  const own = (await service.taskPlans.worktrees.prepare(earlier.id))!;

  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  expect(tree.cwd).not.toBe(own.cwd);
  expect((await service.taskPlans.worktrees.prepare(earlier.id))?.cwd).toBe(own.cwd);
  await expect(service.tasks.createTask({ title: "手动卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id, worktree: {}, firstSession: { profileId: "p-ds", text: "开始" } }))
    .rejects.toThrow(/不能另建工作树/);
}, 20_000);

it("refuses explicit isolation for a detached HEAD missing the project without leaving a card in the original directory", async () => {
  repo(alpha.path);
  git(alpha.path, "switch", "--detach", "HEAD");
  const path = join(alpha.path, "untracked-project");
  mkdirSync(path);
  const workspace = store.addWorkspace({ path, name: "本地子项目" });
  const lead = { title: "需要隔离", workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local" as const };
  const before = store.listTasks().length;
  for (const choice of [{ leadWorktree: true }, { leadCheckoutMode: "full" as const }, { leadCheckoutMode: "sparse" as const }]) {
    await expect(service.tasks.createTask({ ...lead, ...choice })).rejects.toThrow(/无法创建独立工作树/);
  }
  expect(store.listTasks()).toHaveLength(before);
  expect(checkouts(alpha.path)).toBe(1);
  const { task } = await service.tasks.createTask({ ...lead, leadWorktree: false });
  expect(usesLeadTree(store, task.id)).toBe(false);
}, 30_000);

it("previews mandatory sparse inputs on the selected lead baseline before filing a task", async () => {
  repo(alpha.path);
  const original = git(alpha.path, "branch", "--show-current");
  git(alpha.path, "switch", "-qc", "with-assets");
  mkdirSync(join(alpha.path, "src"));
  for (const name of ["one", "two"]) writeFileSync(join(alpha.path, "src", name), name);
  git(alpha.path, "add", "src");
  git(alpha.path, "commit", "-qm", "assets");
  git(alpha.path, "switch", "-q", original);
  const configure = (checkoutMode: "full" | "sparse", maxFiles: number) => writeWorktreeSettings(store, {
    checkoutMode, projects: { [alpha.id]: { sparsePolicy: { alwaysInclude: ["src"], maxFiles } } },
  });
  const input = { title: "预算预检", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" as const, leadBranch: "with-assets" };
  const before = store.listTasks().length;
  configure("full", 1);
  await expect(service.tasks.createTask({ ...input, leadCheckoutMode: "sparse" })).rejects.toThrow(/上限/);
  configure("sparse", 1);
  await expect(service.tasks.createTask(input)).rejects.toThrow(/上限/);
  expect(store.listTasks()).toHaveLength(before);
  expect(checkouts(alpha.path)).toBe(1);
  configure("sparse", 2);
  const { task } = await service.tasks.createTask(input);
  const target = await service.taskPlans.worktrees.prepare(task.id);
  expect(readFileSync(join(target!.cwd, "src", "two"), "utf8")).toBe("two");
  expect(git(alpha.path, "branch", "--show-current")).toBe(original);
}, 45_000);

it("rejects a new full project changing to sparse while a sibling preview is pending", async () => {
  repo(alpha.path);
  repo(beta.path);
  for (const ws of [alpha, beta]) {
    mkdirSync(join(ws.path, "src"));
    for (const name of ["one", "two"]) writeFileSync(join(ws.path, "src", name), name);
    git(ws.path, "add", "src");
    git(ws.path, "commit", "-qm", "inputs");
  }
  const configure = (checkoutMode: "full" | "sparse") => writeWorktreeSettings(store, {
    checkoutMode, projects: { [alpha.id]: { checkoutMode: "sparse" }, [beta.id]: { sparsePolicy: { maxFiles: 1 } } },
  });
  configure("full");
  const trees = service.taskPlans.worktrees;
  trees.startLeadTree(leadTask.id);
  const bases = new Map([[beta.id, trees.projectHead(beta.id)!]]);
  const pending = trees.preflightDispatch([
    { workspaceId: beta.id, key: "B", title: "B", requiredPaths: ["src"], dependsOn: [] },
    { workspaceId: alpha.id, key: "A", title: "A", requiredPaths: ["src/one"], dependsOn: [] },
  ], undefined, leadTask.id, bases);
  configure("sparse");
  expect(await pending).toThrow(/预览期间/);
  expect(trees.hasLeadTree(leadTask.id, beta.id)).toBe(false);
  expect(checkouts(beta.path)).toBe(1);
}, 30_000);

it("can retry a blocked legacy first allocation with a higher budget without changing frozen inputs", async () => {
  repo(alpha.path);
  mkdirSync(join(alpha.path, "src"));
  for (const name of ["one", "two"]) writeFileSync(join(alpha.path, "src", name), name);
  git(alpha.path, "add", "src");
  git(alpha.path, "commit", "-qm", "inputs");
  const configure = (maxFiles: number, path = "src") => writeWorktreeSettings(store, {
    projects: { [alpha.id]: { checkoutMode: "sparse", sparsePolicy: { alwaysInclude: [path], maxFiles } } },
  });
  const trees = service.taskPlans.worktrees;
  configure(1);
  trees.startLeadTree(leadTask.id);
  await expect(trees.prepare(leadTask.id)).rejects.toThrow(/上限/);
  expect(checkouts(alpha.path)).toBe(1);
  configure(2, "other");
  await expect(trees.prepare(leadTask.id)).rejects.toThrow(/上限/);
  configure(2);
  const target = await trees.prepare(leadTask.id);
  expect(readFileSync(join(target!.cwd, "src", "two"), "utf8")).toBe("two");
  configure(10);
  expect(trees.sparseContext(leadTask.id)?.policy?.maxFiles).toBe(2);
}, 30_000);

it("uses the reclaimed head, not the original base, when budgeting a new sparse dispatch", async () => {
  repo(alpha.path);
  mkdirSync(join(alpha.path, "src"));
  writeFileSync(join(alpha.path, "src/one"), "one");
  git(alpha.path, "add", "src");
  git(alpha.path, "commit", "-qm", "one file");
  writeWorktreeSettings(store, { checkoutMode: "sparse", projects: { [alpha.id]: { sparsePolicy: { maxFiles: 1 } } } });
  const trees = service.taskPlans.worktrees;
  trees.startLeadTree(leadTask.id);
  const { cwd, id } = (await trees.prepare(leadTask.id))!;
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src/two"), "two");
  git(cwd, "add", "--sparse", "src/two");
  git(cwd, "commit", "-qm", "added input");
  const entry = trees.managedCheckouts().find(e => e.id === id)!;
  const head = git(cwd, "rev-parse", "HEAD");
  await trees.removeManagedCheckout(entry, head, async () => { git(alpha.path, "worktree", "remove", "--", cwd); });
  const request = [{ workspaceId: alpha.id, key: "A", title: "A", requiredPaths: ["src"], dependsOn: [] }];
  await expect(trees.preflightDispatch(request, undefined, leadTask.id, new Map())).rejects.toThrow(/上限/);
  expect(trees.managedCheckouts().find(e => e.id === id)?.ready).toBe(false);
}, 30_000);

it("keeps the lead's one-off checkout choice on its home project only", async () => {
  repo(alpha.path);
  const betaBase = repo(beta.path);
  writeWorktreeSettings(store, { checkoutMode: "sparse", projects: { [alpha.id]: { checkoutMode: "full" } } });
  const lead = { title: "本次检出", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" as const };
  await expect(service.tasks.createTask({ ...lead, leadWorktree: false, leadCheckoutMode: "full" })).rejects.toThrow(/检出方式/);
  const { task } = await service.tasks.createTask({ ...lead, leadCheckoutMode: "sparse" });
  const { task: inherited } = await service.tasks.createTask(lead);
  writeWorktreeSettings(store, { checkoutMode: "full" });
  const trees = service.taskPlans.worktrees;
  expect((await trees.prepare(task.id))!.sparsePaths).toEqual([]);
  expect((await trees.prepare(inherited.id))!.sparsePaths).toBeUndefined();
  trees.assignLeadTree(task.id, beta.id, betaBase);
  const other = store.createTask({ title: "另一项目", workspaceId: beta.id, topicId: topic.id, managerTaskId: task.id });
  const target = await trees.prepare(other.id);
  expect(target?.cwd).toBeTruthy();
  expect(target?.sparsePaths).toBeUndefined();
}, 45_000);

it("gives a new local top lead its tree when it is created, its session starts there read-only, and the person may turn it off", async () => {
  const base = repo(alpha.path);
  const { task: local } = await service.tasks.createTask({ title: "本地总主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
  expect(usesLeadTree(store, local.id)).toBe(true);
  expect(service.taskPlans.worktrees.hasLeadTree(local.id, alpha.id)).toBe(true);
  const session = await service.tasks.addSession(local.id, { profileId: "p-ds" });
  expect(session.options.permission).toBe("read-only");
  expect(session.cwd).toBeTruthy();
  expect(session.cwd).not.toBe(alpha.path);
  expect(git(session.cwd!, "rev-parse", "HEAD")).toBe(base);
  expect(roleCard(service, session.id)).toContain("- 执行树：");
  // A replacement goes on in the same tree.
  await service.sessions.archive(session.id);
  expect((await service.tasks.addSession(local.id, { profileId: "p-ds" })).cwd).toBe(session.cwd);

  const { task: plain } = await service.tasks.createTask({ title: "不用工作树", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false });
  expect(usesLeadTree(store, plain.id)).toBe(false);
  const inPlace = await service.tasks.addSession(plain.id, { profileId: "p-ds" });
  expect(inPlace.cwd ?? alpha.path).toBe(alpha.path);
  expect(roleCard(service, inPlace.id)).not.toContain("- 执行树：");
  expect(roleCard(service, inPlace.id)).toContain("- 执行位置：");
  // Turned off means everyone in the project folder: no card under it gets a checkout of its own either.
  await expect(service.tasks.createTask({ title: "原目录下的手动卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: plain.id, worktree: {}, firstSession: { profileId: "p-ds", text: "开始" } }))
    .rejects.toThrow(/选择了不用工作树/);
  await expect(service.taskPlans.propose(inPlace.id, { summary: "不能另建", tasks: [{ title: "实现", execution: { kind: "worktree", baseCommit: base } }] })).rejects.toThrow(/选择了不用工作树/);
  expect(() => service.taskPlans.worktrees.assign(store.createTask({ title: "直接分配", workspaceId: alpha.id, topicId: topic.id, managerTaskId: plain.id }), base, [])).toThrow(/选择了不用工作树/);
  // Nor does a branch of a card working in the project folder.
  const inPlacePlan = await service.taskPlans.propose(inPlace.id, { summary: "原目录派一张", tasks: [{ title: "原目录卡", permission: "workspace-write", requiredPaths: ["missing.txt"] }] });
  expect(service.taskPlans.dispatchWarnings(inPlacePlan).join(" ")).toContain("missing.txt");
  expect(git(alpha.path, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout")).toBe("false");
  const inPlaceCard = store.listSessions({ taskId: inPlacePlan.created![0]!.taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(inPlaceCard.id)?.status).toBe("idle"));
  expect(await service.sessions.forkOptions(inPlaceCard.id)).toEqual({ git: null, permissionLocked: true });
  const [inPlaceTurn] = store.findItems(inPlaceCard.id, "turn", {}, { newest: true, limit: 1 });
  await expect(service.sessions.fork(inPlaceCard.id, undefined, { newWorktree: true, turnItemId: inPlaceTurn!.id })).rejects.toThrow(/选择了不用工作树，分支会话也在原项目目录/);
  // The lead created before the tree existed keeps working where it was (decision C: no migration).
  expect(usesLeadTree(store, leadTask.id)).toBe(false);

  // A lead in a project without a commit, or in a folder only on this machine, still has the policy and runs in place.
  mkdirSync(join(root, "gamma"));
  mkdirSync(join(alpha.path, "local-only"));
  for (const [name, path] of [["gamma", join(root, "gamma")], ["local-only", join(alpha.path, "local-only")]] as const) {
    const workspace = store.addWorkspace({ path, name });
    const { task } = await service.tasks.createTask({ title: `${name} 总主控`, workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local" });
    expect(usesLeadTree(store, task.id)).toBe(true);
    expect(service.taskPlans.worktrees.hasLeadTree(task.id, workspace.id)).toBe(false);
    expect((await service.tasks.addSession(task.id, { profileId: "p-ds" })).cwd ?? path).toBe(path);
  }
}, 30_000);

it("keeps a lead whose project had no commit at its appointment, and that project's cards, in the folder after a first commit", async () => {
  repo(alpha.path);
  const gammaPath = join(root, "gamma");
  mkdirSync(gammaPath);
  const gamma = store.addWorkspace({ path: gammaPath, name: "gamma" });
  const { task: lead } = await service.tasks.createTask({ title: "gamma 总主控", workspaceId: gamma.id, topicId: topic.id, lead: true, leadMode: "local" });
  const session = await service.tasks.addSession(lead.id, { profileId: "p-ds" });
  expect(session.cwd ?? gammaPath).toBe(gammaPath);
  // The person put alpha in this tree's scope; gamma gets its first commit afterwards.
  store.createTask({ title: "alpha 授权卡", workspaceId: alpha.id, topicId: topic.id, managerTaskId: lead.id });
  const gammaHead = repo(gammaPath);

  const plan = await service.taskPlans.propose(session.id, { summary: "两个项目各一张", tasks: [{ title: "gamma 实现" }, { title: "alpha 实现", project: "alpha" }] });
  const [gammaCard, alphaCard] = plan.created!.map((row) => store.listSessions({ taskId: row.taskId })[0]!) as [Session, Session];
  expect(service.taskPlans.worktrees.hasLeadTree(lead.id, gamma.id)).toBe(false);
  expect(gammaCard.cwd ?? gammaPath).toBe(gammaPath);
  // Another project still gets the lead's tree at its first card.
  expect(service.taskPlans.worktrees.hasLeadTree(lead.id, alpha.id)).toBe(true);
  expect(alphaCard.cwd).toBeTruthy();
  expect(alphaCard.cwd).not.toBe(alpha.path);
  expect(() => service.taskPlans.worktrees.assignLeadTree(lead.id, gamma.id, gammaHead)).toThrow(/没有提交/);
  expect(await service.taskPlans.worktrees.prepareLead(lead.id)).toBeNull();
}, 30_000);

it("switches the original checkout only at start and preserves files Git refuses to overwrite", async () => {
  repo(alpha.path);
  const original = git(alpha.path, "branch", "--show-current");
  git(alpha.path, "switch", "-qc", "feature/lead-start");
  writeFileSync(join(alpha.path, "branch.txt"), "selected");
  git(alpha.path, "add", "branch.txt");
  git(alpha.path, "commit", "-qm", "selected branch");
  const selected = git(alpha.path, "rev-parse", "HEAD");
  git(alpha.path, "switch", "-q", original);
  writeFileSync(join(alpha.path, "branch.txt"), "local");
  const input = { title: "指定分支的主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" as const, leadWorktree: false, leadBranch: "feature/lead-start" };
  await expect(service.tasks.createTask(input)).rejects.toThrow(/需要直接开始/);
  const firstSession = { profileId: "p-ds" };
  await expect(service.tasks.createTask({ ...input, firstSession, leadBranch: "missing~1" })).rejects.toThrow(/所选本地分支已不存在/);
  await expect(service.tasks.createTask({ ...input, firstSession })).rejects.toThrow(/无法把项目原目录切换/);
  expect(store.listTasks().some((task) => task.title === input.title)).toBe(false);
  expect(git(alpha.path, "branch", "--show-current")).toBe(original);
  expect(readFileSync(join(alpha.path, "branch.txt"), "utf8")).toBe("local");
  rmSync(join(alpha.path, "branch.txt"));
  const { task, session } = await service.tasks.createTask({ ...input, firstSession });
  expect(session?.cwd ?? alpha.path).toBe(alpha.path);
  expect(git(alpha.path, "rev-parse", "HEAD")).toBe(selected);
  expect(usesLeadTree(store, task.id)).toBe(false);
  expect(checkouts(alpha.path)).toBe(1);
}, 20_000);

it("records the tree with a Bot appointment or a plain task's upgrade to top lead, not for a lead under a manager or when turned off", async () => {
  repo(alpha.path);
  const bot = service.bots.save({ name: "带队", purpose: "安排并验收", memory: "", workspaceId: alpha.id, profileId: "p-ds", enabled: true });
  const appoint = (operationId: string, useWorktree?: boolean) => service.botLeads.appoint({ operationId, source: { kind: "manual" }, intent: "create", workspaceId: alpha.id, title: operationId,
    firstMessage: "开始", start: false, topic: { topicId: topic.id }, botId: bot.id, ...(useWorktree === undefined ? {} : { useWorktree }) });
  expect(usesLeadTree(store, appoint("任命").taskId)).toBe(true);
  expect(usesLeadTree(store, appoint("任命不用树", false).taskId)).toBe(false);

  const plain = store.createTask({ title: "普通转主控", workspaceId: alpha.id, topicId: topic.id });
  // Promoting a running task must keep both its uncommitted input and its existing registration.
  service.taskPlans.worktrees.assign(plain, git(alpha.path, "rev-parse", "HEAD"), []);
  const own = (await service.taskPlans.worktrees.prepare(plain.id))!;
  writeFileSync(join(own.cwd, "draft.txt"), "keep this draft");
  service.botLeads.appoint({ operationId: "升级", intent: "upgrade", taskId: plain.id, expectedTerm: null, botId: bot.id, source: { kind: "manual" }, summary: "接着带队" });
  await service.botLeads.flush();
  expect(usesLeadTree(store, plain.id)).toBe(true);
  const term = service.botLeads.currentTerm(plain.id)!;
  await vi.waitFor(() => expect(term.sessionId && store.getSession(term.sessionId)?.cwd).toBeTruthy());
  const tree = (await service.taskPlans.worktrees.prepare(plain.id))!;
  expect(tree.cwd).toBe(own.cwd);
  expect(readFileSync(join(tree.cwd, "draft.txt"), "utf8")).toBe("keep this draft");
  expect(service.taskPlans.worktrees.managedCheckouts().filter(entry => entry.cwd === own.cwd)).toHaveLength(1);
  expect(store.getSession(service.botLeads.currentTerm(plain.id)!.sessionId!)?.cwd).toBe(tree.cwd);

  const under = store.createTask({ title: "下级转主控", workspaceId: alpha.id, topicId: topic.id, managerTaskId: leadTask.id });
  service.botLeads.appoint({ operationId: "下级升级", intent: "upgrade", taskId: under.id, expectedTerm: null, botId: bot.id, source: { kind: "manual" }, summary: "中控" });
  await service.botLeads.flush();
  expect(usesLeadTree(store, under.id)).toBe(false);
  const off = store.createTask({ title: "升级不用树", workspaceId: alpha.id, topicId: topic.id });
  service.botLeads.appoint({ operationId: "升级不用树", intent: "upgrade", taskId: off.id, expectedTerm: null, botId: bot.id, source: { kind: "manual" }, summary: "原目录", useWorktree: false });
  await service.botLeads.flush();
  expect(usesLeadTree(store, off.id)).toBe(false);
}, 30_000);

it("records what a card changed in the shared tree, and the person accepts the top lead's delivery only with its trees as frozen", async () => {
  repo(alpha.path);
  writeFileSync(join(alpha.path, "tracked.txt"), "v1");
  git(alpha.path, "add", "tracked.txt");
  git(alpha.path, "commit", "-q", "-m", "tracked");
  const base = git(alpha.path, "rev-parse", "HEAD"), betaBase = repo(beta.path);
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  // The person put beta in this tree's scope with a card that is later archived.
  const scope = store.createTask({ title: "beta 授权卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
  const plan = await service.taskPlans.propose(leadSession.id, { summary: "两个项目各一张", tasks: [{ title: "实现" }, { title: "beta 实现", project: "beta" }] });
  await service.tasks.archiveTask(scope.id);
  const sources = plan.created!.map((row) => store.listSessions({ taskId: row.taskId })[0]!);
  for (const source of sources) {
    await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
    writeFileSync(join(source.cwd!, "feature.txt"), "done");
    // Listing the row itself records the same changes as leaving it to the Host.
    const listed = source === sources[0] ? { worktrees: [{ taskId: source.taskId!, sessionId: source.id, cwd: source.cwd!, baseCommit: base }] } : undefined;
    const trees = service.taskPlans.worktrees;
    const expected = trees.verifyDelivery(store.getTask(source.taskId!)!, source, listed?.worktrees);
    const result = await duringOtherSession(() => service.orchestration.submitAsync(source.id, "已实现", "单测通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }], ...(listed) },
      (task, session) => trees.prepareDelivery(task, session)));
    expect(result.worktrees).toEqual(expected);
    expect(result.worktrees).toEqual([expect.objectContaining({ cwd: source.cwd, changedPaths: ["feature.txt"], workingTreeDirty: true, changeDigest: expect.any(String) })]);
    service.orchestration.review(leadSession.id, result.id, true, "验收通过");
  }
  const [alphaCard, betaCard] = sources as [Session, Session];
  expect(alphaCard.cwd).toBe(tree.cwd);
  writeFileSync(join(tree.cwd, "tracked.txt"), "v2");
  // A file only in the staging area (added, then deleted on disk) is part of what a commit of the tree would hold.
  writeFileSync(join(tree.cwd, "staged.txt"), "index only");
  git(tree.cwd, "add", "staged.txt");
  rmSync(join(tree.cwd, "staged.txt"));
  // A project archived since the work keeps its tree in the delivery while the checkout is on disk.
  await service.projects.archiveWorkspace(beta.id);

  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  // The lead's own project first, then the others.
  expect(final.worktrees).toEqual([
    expect.objectContaining({ taskId: leadTask.id, sessionId: alphaCard.id, workspaceId: alpha.id, cwd: tree.cwd, baseCommit: base, headCommit: base, title: "总主控执行树", changedPaths: ["feature.txt", "staged.txt", "tracked.txt"] }),
    expect.objectContaining({ taskId: leadTask.id, sessionId: betaCard.id, workspaceId: beta.id, cwd: betaCard.cwd, baseCommit: betaBase, title: "总主控执行树" }),
  ]);
  writeFileSync(join(betaCard.cwd!, "late.txt"), "after the delivery");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  rmSync(join(betaCard.cwd!, "late.txt"));
  // Staging the same content changes what a commit of the tree would hold.
  git(tree.cwd, "add", "tracked.txt");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  git(tree.cwd, "reset", "-q", "--", "tracked.txt");
  expect(service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过").state).toBe("accepted");
}, 30_000);

it("pins a frozen tree's submodules, nested repositories and hidden files, and keeps the digest earlier Hosts recorded for a card's row", async () => {
  const library = (name: string, file: string) => {
    const path = join(root, name);
    mkdirSync(path);
    const first = repo(path);
    writeFileSync(join(path, file), "v1");
    git(path, "add", file);
    git(path, "commit", "-q", "-m", name);
    return { path, first, head: git(path, "rev-parse", "HEAD") };
  };
  const lib = library("lib", "lib.txt"), lib2 = library("lib2", "cfg.txt");
  repo(alpha.path);
  for (const [url, path] of [[lib.path, "mod"], [lib2.path, "vendor"], [lib.path, "ext"]] as const) git(alpha.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", url, path);
  // The project hides its submodule's local edits from status and diff.
  git(alpha.path, "config", "-f", ".gitmodules", "submodule.mod.ignore", "dirty");
  writeFileSync(join(alpha.path, "conf.txt"), "shared");
  writeFileSync(join(alpha.path, "skip.txt"), "shared");
  writeFileSync(join(alpha.path, "gone.txt"), "shared");
  git(alpha.path, "add", ".gitmodules", "conf.txt", "skip.txt", "gone.txt");
  git(alpha.path, "commit", "-q", "-m", "submodules");
  const base = git(alpha.path, "rev-parse", "HEAD");
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  // ext stays not checked out in the tree.
  git(tree.cwd, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q", "--", "mod", "vendor");
  const plan = await service.taskPlans.propose(leadSession.id, { summary: "改子模块", tasks: [{ title: "实现" }] });
  const source = store.listSessions({ taskId: plan.created![0]!.taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  writeFileSync(join(tree.cwd, "mod", "lib.txt"), "v2");
  writeFileSync(join(tree.cwd, "top.txt"), "top");
  const card = service.orchestration.submit(source.id, "已实现", "单测通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  // A card's row keeps the digest earlier Hosts recorded (Plane compares against them): the binary diff, then each untracked file.
  const expected = createHash("sha256").update(execFileSync("git", ["diff", "--binary", "--no-ext-diff", "--no-textconv", base, "--"], { cwd: tree.cwd, windowsHide: true }))
    .update(JSON.stringify(["top.txt", lstatSync(join(tree.cwd, "top.txt")).mode, 3])).update("top").digest("hex");
  expect(card.worktrees).toEqual([expect.objectContaining({ changedPaths: ["top.txt"], changeDigest: expected })]);
  service.orchestration.review(leadSession.id, card.id, true, "验收通过");

  // Tracked files whose changes the index hides (in the tree and inside a submodule), a dependency cloned into the tree
  // (not yet with a commit), and a staged commit of a submodule nobody checked out, with the repository told to ignore it.
  git(tree.cwd, "update-index", "--assume-unchanged", "conf.txt");
  writeFileSync(join(tree.cwd, "conf.txt"), "local");
  git(tree.cwd, "update-index", "--skip-worktree", "skip.txt");
  writeFileSync(join(tree.cwd, "skip.txt"), "local");
  // In a full checkout a skip-worktree file that is gone was deleted, not left out by sparse rules.
  git(tree.cwd, "update-index", "--skip-worktree", "gone.txt");
  rmSync(join(tree.cwd, "gone.txt"));
  git(join(tree.cwd, "vendor"), "update-index", "--assume-unchanged", "cfg.txt");
  writeFileSync(join(tree.cwd, "vendor", "cfg.txt"), "local");
  mkdirSync(join(tree.cwd, "dep"));
  git(join(tree.cwd, "dep"), "init", "-q");
  writeFileSync(join(tree.cwd, "dep", "n.txt"), "n1");
  git(tree.cwd, "config", "diff.ignoreSubmodules", "all");
  const stageExt = (commit: string) => git(tree.cwd, "update-index", "--cacheinfo", `160000,${commit},ext`);
  stageExt(lib.first);
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  // The frozen row lists them all.
  expect(final.worktrees).toEqual([expect.objectContaining({ title: "总主控执行树", changedPaths: ["conf.txt", "dep/", "ext", "gone.txt", "mod", "skip.txt", "top.txt", "vendor"], workingTreeDirty: true })]);
  // Edited again after the delivery: each edit stops the acceptance, put back it passes.
  for (const [file, later, delivered] of [["mod/lib.txt", "v3", "v2"], ["conf.txt", "later", "local"], ["skip.txt", "later", "local"], ["vendor/cfg.txt", "later", "local"], ["dep/n.txt", "n2", "n1"]] as const) {
    writeFileSync(join(tree.cwd, file), later);
    expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
    writeFileSync(join(tree.cwd, file), delivered);
  }
  writeFileSync(join(tree.cwd, "gone.txt"), "shared");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  rmSync(join(tree.cwd, "gone.txt"));
  // Files put in the folder of a submodule nobody checked out: Git does not look there, the acceptance does.
  mkdirSync(join(tree.cwd, "ext"), { recursive: true });
  writeFileSync(join(tree.cwd, "ext", "vendor.cs"), "src");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  rmSync(join(tree.cwd, "ext", "vendor.cs"));
  stageExt(lib.head);
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  stageExt(lib.first);
  expect(service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过").state).toBe("accepted");
}, 60_000);

const hasLfs = (() => { try { execFileSync("git", ["lfs", "version"], { windowsHide: true, stdio: "ignore" }); return true; } catch { return false; } })();

it.skipIf(!hasLfs)("pins whether a frozen tree's Git LFS files are the assets or only their pointers", async () => {
  repo(alpha.path);
  git(alpha.path, "lfs", "install", "--local");
  writeFileSync(join(alpha.path, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n");
  writeFileSync(join(alpha.path, "a.png"), "REAL TEXTURE DATA");
  git(alpha.path, "add", ".gitattributes", "a.png");
  git(alpha.path, "commit", "-q", "-m", "asset");
  const base = git(alpha.path, "rev-parse", "HEAD");
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  expect(readFileSync(join(tree.cwd, "a.png"), "utf8")).toBe("REAL TEXTURE DATA");
  writeFileSync(join(tree.cwd, "b.txt"), "b");
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([expect.objectContaining({ changedPaths: ["b.txt"] })]);
  // Put back from the commit without the download: Git sees no change, the acceptance does.
  writeFileSync(join(tree.cwd, "a.png"), execFileSync("git", ["cat-file", "blob", `${base}:a.png`], { cwd: alpha.path, windowsHide: true }));
  expect(git(tree.cwd, "diff", "--name-only", base, "--")).toBe("");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  writeFileSync(join(tree.cwd, "a.png"), "REAL TEXTURE DATA");
  expect(service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过").state).toBe("accepted");
}, 30_000);

it("lists a deleted skip-worktree file a sparse tree's rules keep, and not the files they leave out", async () => {
  repo(alpha.path);
  for (const file of ["in/a.txt", "out/b.txt"]) {
    mkdirSync(join(alpha.path, file, ".."), { recursive: true });
    writeFileSync(join(alpha.path, file), file);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-q", "-m", "files");
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, git(alpha.path, "rev-parse", "HEAD"));
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  git(tree.cwd, "sparse-checkout", "set", "in");
  expect(existsSync(join(tree.cwd, "out", "b.txt"))).toBe(false);
  // Left out by the rules and also marked assume-unchanged (tag s): still not a deletion.
  git(tree.cwd, "update-index", "--assume-unchanged", "out/b.txt");
  git(tree.cwd, "update-index", "--skip-worktree", "in/a.txt");
  rmSync(join(tree.cwd, "in", "a.txt"));
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([expect.objectContaining({ changedPaths: ["in/a.txt"], workingTreeDirty: true })]);
}, 30_000);

it("lists a submodule checked out at another commit than its index records, even with its gitlink hidden", async () => {
  const lib = join(root, "lib");
  mkdirSync(lib);
  const first = repo(lib);
  writeFileSync(join(lib, "x.txt"), "x");
  git(lib, "add", "x.txt");
  git(lib, "commit", "-q", "-m", "x");
  repo(alpha.path);
  git(alpha.path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "mod");
  git(alpha.path, "commit", "-q", "-m", "submodule");
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, git(alpha.path, "rev-parse", "HEAD"));
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  git(tree.cwd, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q", "--", "mod");
  git(tree.cwd, "update-index", "--skip-worktree", "mod");
  git(join(tree.cwd, "mod"), "checkout", "-q", first);
  expect(git(tree.cwd, "status", "--porcelain", "--ignore-submodules=none")).toBe("");
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([expect.objectContaining({ changedPaths: ["mod"], workingTreeDirty: true })]);
}, 30_000);

it("makes a project folder its base commit does not have yet in a full checkout", async () => {
  const base = repo(alpha.path);
  mkdirSync(join(alpha.path, "apps", "tool"), { recursive: true });
  const tool = store.addWorkspace({ path: join(alpha.path, "apps", "tool"), name: "tool" });
  const lead = store.createTask({ title: "tool 总主控", workspaceId: tool.id, topicId: topic.id, lead: true });
  // A Plane job can approve such a folder at its base (a topic lead's own project stays in place instead).
  enableLeadTree(store, lead.id);
  service.taskPlans.worktrees.assignLeadTree(lead.id, tool.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(lead.id))!;
  expect(tree.cwd).toMatch(/[\\/]worktree[\\/]apps[\\/]tool$/);
  expect(existsSync(tree.cwd)).toBe(true);
}, 30_000);

it("refuses a Plane project folder its base commit records as a file", () => {
  repo(alpha.path);
  mkdirSync(join(alpha.path, "apps"));
  writeFileSync(join(alpha.path, "apps", "tool"), "file");
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-q", "-m", "file");
  const base = git(alpha.path, "rev-parse", "HEAD");
  rmSync(join(alpha.path, "apps", "tool"));
  mkdirSync(join(alpha.path, "apps", "tool", "src"), { recursive: true });
  mkdirSync(join(alpha.path, "new"));
  expect(planeProjectPathBlocked(join(alpha.path, "apps", "tool", "src"), base)).toBe("apps/tool");
  expect(planeProjectPathBlocked(join(alpha.path, "apps"), base)).toBeNull();
  expect(planeProjectPathBlocked(join(alpha.path, "new"), base)).toBeNull();
  expect(planeProjectPathBlocked(alpha.path, base)).toBeNull();
}, 30_000);

it("pins the versions of a conflict left unresolved in a frozen tree", async () => {
  repo(alpha.path);
  writeFileSync(join(alpha.path, "settings.json"), "base");
  git(alpha.path, "add", "settings.json");
  git(alpha.path, "commit", "-q", "-m", "settings");
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, git(alpha.path, "rev-parse", "HEAD"));
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  const blob = (text: string) => execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: tree.cwd, input: text, encoding: "utf8", windowsHide: true }).trim();
  const conflict = (theirs: string) => execFileSync("git", ["update-index", "--index-info"], { cwd: tree.cwd, windowsHide: true,
    input: `0 ${"0".repeat(40)}\tsettings.json\n100644 ${blob("base")} 1\tsettings.json\n100644 ${blob("ours")} 2\tsettings.json\n100644 ${blob(theirs)} 3\tsettings.json\n` });
  conflict("theirs A");
  writeFileSync(join(tree.cwd, "settings.json"), "merged by hand");
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([expect.objectContaining({ changedPaths: ["settings.json"], workingTreeDirty: true })]);
  // Another merge leaves the same file on disk and other versions in the conflict.
  conflict("theirs B");
  expect(() => service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过")).toThrow(/最终交付后又有改动/);
  conflict("theirs A");
  expect(service.orchestration.reviewByUser(leadTask.id, final.id, true, "通过").state).toBe("accepted");
}, 30_000);

it("moves a top lead's own tree with it when it changes project before it ran, and keeps one that ran in its project", async () => {
  repo(alpha.path);
  const betaBase = repo(beta.path);
  const { task: todo } = await service.tasks.createTask({ title: "待办总主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
  expect(service.taskPlans.worktrees.hasLeadTree(todo.id, alpha.id)).toBe(true);
  service.tasks.updateTask(todo.id, { workspaceId: beta.id });
  expect(service.taskPlans.worktrees.hasLeadTree(todo.id, beta.id)).toBe(true);
  const session = await service.tasks.addSession(todo.id, { profileId: "p-ds" });
  expect(session.cwd).toBeTruthy();
  expect(session.cwd).not.toBe(beta.path);
  expect(git(session.cwd!, "rev-parse", "HEAD")).toBe(betaBase);
  // Its cards in beta work in the same tree.
  const plan = await service.taskPlans.propose(session.id, { summary: "beta 派一张", tasks: [{ title: "beta 卡" }] });
  expect(store.listSessions({ taskId: plan.created![0]!.taskId })[0]?.cwd).toBe(session.cwd);
  // It ran in beta's tree: it stays there.
  expect(() => service.tasks.updateTask(todo.id, { workspaceId: alpha.id })).toThrow(/新建主控任务/);

  // Moved to a project without a commit, its own project stays in the folder there.
  mkdirSync(join(root, "gamma"));
  const gamma = store.addWorkspace({ path: join(root, "gamma"), name: "gamma" });
  const { task: other } = await service.tasks.createTask({ title: "另一个待办总主控", workspaceId: alpha.id, topicId: topic.id, lead: true, leadMode: "local" });
  service.tasks.updateTask(other.id, { workspaceId: gamma.id });
  expect(service.taskPlans.worktrees.hasLeadTree(other.id, gamma.id)).toBe(false);
  expect((await service.tasks.addSession(other.id, { profileId: "p-ds" })).cwd ?? gamma.path).toBe(gamma.path);
}, 30_000);

it("records the repository's root files for a project that is a subfolder of it", async () => {
  repo(alpha.path);
  mkdirSync(join(alpha.path, "apps", "game"), { recursive: true });
  writeFileSync(join(alpha.path, "apps", "game", "main.txt"), "game");
  writeFileSync(join(alpha.path, "package-lock.json"), "{}");
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-q", "-m", "app");
  const game = store.addWorkspace({ path: join(alpha.path, "apps", "game"), name: "game" });
  const { task: lead } = await service.tasks.createTask({ title: "game 总主控", workspaceId: game.id, topicId: topic.id, lead: true, leadMode: "local" });
  expect(service.taskPlans.worktrees.hasLeadTree(lead.id, game.id)).toBe(true);
  const session = await service.tasks.addSession(lead.id, { profileId: "p-ds" });
  const plan = await service.taskPlans.propose(session.id, { summary: "升级依赖", tasks: [{ title: "升级" }] });
  const source = store.listSessions({ taskId: plan.created![0]!.taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  // The card works in the project's folder inside the tree; the lock file sits at the repository's root.
  writeFileSync(join(git(source.cwd!, "rev-parse", "--show-toplevel"), "package-lock.json"), '{"v":2}');
  writeFileSync(join(source.cwd!, "main.txt"), "game v2");
  const card = service.orchestration.submit(source.id, "已升级", "检查过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(card.worktrees).toEqual([expect.objectContaining({ changedPaths: ["apps/game/main.txt", "package-lock.json"] })]);
  service.orchestration.review(session.id, card.id, true, "验收通过");
  const final = service.orchestration.submit(session.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([expect.objectContaining({ title: "总主控执行树", changedPaths: ["apps/game/main.txt", "package-lock.json"] })]);
}, 30_000);

it("leaves cards that already ran in their project there when a tree comes to them, and a former execution card's checkout out of its lead session", async () => {
  repo(alpha.path);
  repo(beta.path);
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, git(alpha.path, "rev-parse", "HEAD"));
  // The person started a card in beta before the lead dispatched there.
  const manual = store.createTask({ title: "beta 手动卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
  const manualSession = await service.tasks.addSession(manual.id, { profileId: "p-ds" });
  expect(manualSession.cwd ?? beta.path).toBe(beta.path);
  // Another ran there and was archived before the tree came; restored later, it goes on where it ran.
  const archived = store.createTask({ title: "beta 归档卡", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
  await service.tasks.addSession(archived.id, { profileId: "p-ds" });
  await service.tasks.archiveTask(archived.id);
  // A running task moved under the tree lead.
  const moved = store.createTask({ title: "转来的卡", workspaceId: alpha.id, topicId: topic.id });
  const movedSession = await service.tasks.addSession(moved.id, { profileId: "p-ds" });
  service.tasks.setManager(moved.id, leadTask.id);

  const plan = await service.taskPlans.propose(leadSession.id, { summary: "beta 派一张", tasks: [{ title: "beta 新卡", project: "beta" }] });
  const fresh = store.listSessions({ taskId: plan.created![0]!.taskId })[0]!;
  expect(fresh.cwd).toBeTruthy();
  expect(fresh.cwd).not.toBe(beta.path);
  await service.tasks.unarchiveTask(archived.id);
  expect(service.taskPlans.worktrees.sharesTree(archived.id)).toBe(false);
  expect((await service.tasks.addSession(archived.id, { profileId: "p-ds" })).cwd ?? beta.path).toBe(beta.path);
  // A move within the same management tree changes nothing: the card stays in the tree.
  await vi.waitFor(() => expect(store.getSession(fresh.id)?.status).toBe("idle"));
  const mid = store.createTask({ title: "beta 中控", workspaceId: beta.id, topicId: topic.id, lead: true, managerTaskId: leadTask.id });
  service.tasks.setManager(fresh.taskId!, mid.id);
  expect(service.taskPlans.worktrees.sharesTree(fresh.taskId!)).toBe(true);
  expect((await service.taskPlans.worktrees.prepare(fresh.taskId!))?.cwd).toBe(fresh.cwd);
  for (const [task, session] of [[manual, manualSession], [moved, movedSession]] as const) {
    expect(service.taskPlans.worktrees.sharesTree(task.id)).toBe(false);
    expect(await service.taskPlans.worktrees.prepare(task.id)).toBeNull();
    expect(() => service.taskPlans.worktrees.assertStartable(task.id, session.cwd ?? undefined)).not.toThrow();
    await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
    expect(service.orchestration.submit(session.id, "原目录完成", "检查过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }).worktrees).toBeUndefined();
  }

  // An execution card with its own checkout, then made a lead: the lead session does not move into that checkout.
  const card = store.createTask({ title: "旧执行卡", workspaceId: alpha.id, topicId: topic.id });
  service.taskPlans.worktrees.assign(card, git(alpha.path, "rev-parse", "HEAD"), []);
  const own = (await service.taskPlans.worktrees.prepare(card.id))!;
  store.updateTask(card.id, { lead: true });
  expect(await service.taskPlans.worktrees.prepareLead(card.id)).toBeNull();
  expect(service.taskPlans.worktrees.isLeadCheckout(card.id, own.cwd)).toBe(false);
  expect(service.taskPlans.worktrees.isLeadCheckout(leadTask.id, (await service.taskPlans.worktrees.prepareLead(leadTask.id))!.cwd)).toBe(true);
}, 30_000);

it("reads a card's commit itself, and leaves the lead's session on a frozen tree nobody worked in", async () => {
  const base = repo(alpha.path), betaBase = repo(beta.path);
  enableLeadTree(store, leadTask.id);
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, alpha.id, base);
  const tree = (await service.taskPlans.worktrees.prepare(leadTask.id))!;
  const plan = await service.taskPlans.propose(leadSession.id, { summary: "一张卡", tasks: [{ title: "实现" }] });
  const source = store.listSessions({ taskId: plan.created![0]!.taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  writeFileSync(join(tree.cwd, "a.txt"), "a");
  git(tree.cwd, "add", "a.txt");
  const beforeCommit = await service.taskPlans.worktrees.prepareDelivery(store.getTask(source.taskId!)!, source);
  git(tree.cwd, "commit", "-q", "-m", "c2");
  expect(() => beforeCommit!(store.getTask(source.taskId!)!, source, undefined)).toThrow(/计算差异期间工作树或提交已变化/);
  const head = git(tree.cwd, "rev-parse", "HEAD");
  // The card names the base as its commit; the row records the tree's actual commit beside its files.
  const result = service.orchestration.submit(source.id, "已实现", "单测通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }], worktrees: [{ taskId: source.taskId!, sessionId: source.id, cwd: tree.cwd, baseCommit: base, headCommit: base }] });
  expect(result.worktrees).toEqual([expect.objectContaining({ headCommit: head, changedPaths: ["a.txt"], workingTreeDirty: false })]);
  service.orchestration.review(leadSession.id, result.id, true, "验收通过");

  // beta's tree was made ready for a card archived before it ran: no session of beta works in it.
  service.taskPlans.worktrees.assignLeadTree(leadTask.id, beta.id, betaBase);
  const unused = store.createTask({ title: "beta 未开工", workspaceId: beta.id, topicId: topic.id, managerTaskId: leadTask.id });
  const betaTree = (await service.taskPlans.worktrees.prepare(unused.id))!;
  await service.tasks.archiveTask(unused.id);
  const final = service.orchestration.submit(leadSession.id, "全部完成", "核对过执行树", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.worktrees).toEqual([
    expect.objectContaining({ workspaceId: alpha.id, sessionId: source.id, headCommit: head }),
    expect.objectContaining({ workspaceId: beta.id, sessionId: leadSession.id, cwd: betaTree.cwd }),
  ]);
}, 30_000);

it("applies sparse paths saved for a ready checkout at its next start", async () => {
  repo(alpha.path);
  for (const file of ["docs/a.md", "src/b.txt"]) {
    mkdirSync(join(alpha.path, file, ".."), { recursive: true });
    writeFileSync(join(alpha.path, file), file);
  }
  git(alpha.path, "add", ".");
  git(alpha.path, "commit", "-q", "-m", "files");
  const card = store.createTask({ title: "稀疏卡", workspaceId: alpha.id, topicId: topic.id });
  service.taskPlans.worktrees.assign(card, git(alpha.path, "rev-parse", "HEAD"), [], undefined, ["docs"]);
  const first = (await service.taskPlans.worktrees.prepare(card.id))!;
  expect(existsSync(join(first.cwd, "src", "b.txt"))).toBe(false);
  // A dispatch saved another path, and the Host stopped (or git failed) before the checkout had it.
  const key = `taskplans.worktree:${card.id}`;
  const spec = JSON.parse(store.getKv(key)!.value) as { sparsePaths: string[]; mode?: string };
  delete spec.mode;
  store.setKv(key, JSON.stringify({ ...spec, sparsePaths: ["docs", "src"] }));
  expect(service.taskPlans.worktrees.managedCheckouts().find(row => row.id === first.id)?.ready).toBe(false);
  expect(() => service.taskPlans.worktrees.assertStartable(card.id, first.cwd)).toThrow(/检出核对/);
  expect(service.taskPlans.worktrees.sparseContext(card.id)).toMatchObject({ paths: ["docs", "src"], appliedPaths: ["docs"], cumulativeLimit: 100 });
  const next = (await service.taskPlans.worktrees.prepare(card.id))!;
  expect(next.sparsePaths).toEqual(["docs", "src"]);
  expect(readFileSync(join(next.cwd, "src", "b.txt"), "utf8")).toBe("src/b.txt");
}, 30_000);
