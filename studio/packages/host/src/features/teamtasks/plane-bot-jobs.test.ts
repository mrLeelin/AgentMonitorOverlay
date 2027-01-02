import { TEAM_TASKS_ENABLED_KEY } from "../../store/work-order-keys.js";
import { EDITMODE_KIT_SOURCE, EDITMODE_KIT_VERSION } from "../verification/editmode-kit.js";
import { ResponsibilitySnapshot, respondAtEntry } from "../responsibility/service.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DEFAULT_BOT_PREFERENCES, gorillaBoardSource, gorillaCardUrl, sessionRoutingRef, splitRoleUpdate, type ModelProfile, type PlaneBotExecutionChoice, type TaskResult } from "@amo-studio/protocol";
import { PERSONAL_INPUT_PREFIX, SESSION_ROUTING_PREFIX } from "../../store/kv-keys.js";
import { removeTempDir, startFakeAppServer, TINY_PNG_BASE64, TurnInterrupted } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import * as gitReview from "../repository/git.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { queueMessagePurpose, startTurnPurpose } from "../../runtime/message-purpose.js";
import { HostError } from "../../core/shared.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { RpcError } from "../../runtime/codex/rpc-client.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { registerPlaneSharedUnity } from "../../store/plane-bot.js";
import { GorillaTeamBoard } from "../gorilla/board.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { roleCard } from "../guide/role.js";
import { messageBudgets } from "../../core/communication.js";
import { workerGuidance } from "../../guidance/work-order.js";
import { writeWorktreeSettings } from "../checkout/settings.js";
import { leadPatchScope } from "../taskfiles/lead-patch-scope.js";
import { originalItemFacts, originalItemIndex, workerItemIndex } from "./dispatch-facts.js";
import { PlaneOriginalReviews } from "./plane-original-review.js";
import * as deliveryValidation from "./delivery-validation.js";

const project = "pj_fixture";
const itemId = "cd_fixtureone";
const otherItemId = "cd_fixturetwo";
const thirdItemId = "cd_fixturethree";
const fourthItemId = "cd_fixturefour";
const source = gorillaBoardSource(project);
const viewerId = "rb_fixture";
const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test" }];
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function start(root: string, deferWorkflows = false) {
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), deferWorkflows });
  const jobs = host.teamTasks.planeBots;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await host.stopWorkflows();
    await servers.close();
    store.close();
  };
  cleanup.push(close);
  return { host, store, servers, runtime, close, jobs };
}

it("creates a local todo once per destination with a detachable read-only reference and no robot access", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-gorilla-todo-"));
  cleanup.push(() => { removeTempDir(root); });
  const { host, store } = start(root);
  host.config.updateSettings({ teamTasksEnabled: true });
  const board = host.teamTasks.board;
  const card = { projectId: project, key: "DEMO-3", title: "核对原单", description: "原单说明".repeat(600) };
  const workspaceId = store.addWorkspace({ name: "本地项目", path: root }).id;
  const topicId = store.createTopic({ title: "独立专题" }).id;
  expect(() => board.createTodo(itemId, card)).toThrow();
  expect(() => board.createTodo(itemId, { ...card, topicId, workspaceId })).toThrow();
  expect(() => board.createTodo("invalid", { ...card, workspaceId })).toThrow();
  const local = board.createTodo(itemId, { ...card, topicId });
  expect(local.existing).toBe(false);
  expect(store.getTask(local.taskId)).toMatchObject({ title: card.title, topicId, workspaceId: host.commonWorkspace().id, column: "todo" });
  expect(store.getTask(local.taskId)?.description).toMatch(/完整说明见猩球原单/);
  expect(store.listSessions({ taskId: local.taskId })).toEqual([]);
  expect(board.reference(local.taskId)).toEqual({ number: card.key, title: card.title, url: gorillaCardUrl(project, itemId) });
  expect(board.contextInstruction(local.taskId)).toContain("team_task_get");
  await expect(board.context(local.taskId, {})).rejects.toThrow(/打开 AMO Studio/);
  host.liveWindows = 1;
  const read = (query = {}) => {
    const result = board.context(local.taskId, query);
    const event = store.listEvents(0).at(-1)!;
    if (event.type !== "gorilla.card.read") throw new Error("Expected desktop read");
    return { result, id: event.requestId };
  };
  const raw = { card: { ...card, id: itemId, role: "doing", createdBy: { name: "策划", id: "u_a" }, sprint: "五月迭代",
      subtasks: [{ title: "复核", done: false }], links: [{ kind: "web", url: "https://example.com/design" }] },
    history: [{ action: "更新标题" }], members: [{ name: "小张" }], comments: [{ id: "c1", text: "核对".repeat(3500) }], token: "must-not-be-shared" };
  const reply = (id: string, data: unknown) => board.desktop.finish(id, Buffer.from(JSON.stringify(data)), false);
  const first = read({ section: "description" });
  expect(board.desktop.target(first.id)).toEqual({ projectId: project, itemId });
  reply(first.id, raw);
  expect(await first.result).toMatchObject({ description: { text: card.description }, item: { state: "doing", creator: "策划" } });
  expect(board.desktop.target(first.id)).toBeNull();
  const tail = read({ section: "comment", commentId: "c1", offset: 6000 });
  reply(tail.id, raw);
  expect(await tail.result).toMatchObject({ comment: { text: "核对".repeat(500), nextOffset: null } });
  const details = read({ section: "details" });
  reply(details.id, { ...raw, comments: [] });
  const full = JSON.stringify(await details.result);
  expect(full).toContain("更新标题");
  expect(full).toContain("小张");
  expect(full).toContain("五月迭代");
  expect(full).toContain("复核");
  expect(full).toContain("https://example.com/design");
  expect(full).not.toContain("must-not-be-shared");
  const mismatch = read();
  reply(mismatch.id, { ...raw, card: { ...raw.card, id: otherItemId } });
  await expect(mismatch.result).rejects.toThrow(/找不到/);
  expect(board.createTodo(itemId, { ...card, topicId })).toEqual({ ...local, existing: true });
  const other = board.createTodo(itemId, { ...card, workspaceId });
  expect(other.taskId).not.toBe(local.taskId);
  board.detach(other.taskId);
  expect(board.reference(other.taskId)).toBeNull();
  expect(board.createTodo(itemId, { ...card, workspaceId }).existing).toBe(false);
  const detached = read();
  board.detach(local.taskId);
  reply(detached.id, raw);
  await expect(detached.result).rejects.toThrow(/关联已变更/);
  expect(board.contextInstruction(local.taskId)).toBe("");
  await expect(board.context(local.taskId, {})).rejects.toThrow(/没有关联/);
  store.updateTopic(topicId, { archivedAt: new Date().toISOString() });
  expect(() => board.createTodo(itemId, { ...card, topicId })).toThrow();
});

function gitAt(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { windowsHide: true, encoding: "utf8" }).trim();
}

function seedOrigin(git: (...args: string[]) => string) {
  const remote = join(git("rev-parse", "--show-toplevel"), ".git", "test-origin.git");
  git("init", "--bare", "-q", remote);
  git("remote", "add", "origin", remote);
  git("push", "--quiet", "origin", "main");
  return remote;
}

function prepare(writeback?: "lost-receipt", projectSubdir?: string, legacy = true) {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-plane-bot-"));
  cleanup.push(() => { removeTempDir(root); });
  const repo = join(root, "project");
  mkdirSync(repo);
  const git = (...args: string[]) => gitAt(repo, ...args);
  git("init", "--quiet", "-b", "main");
  const projectDir = projectSubdir ? join(repo, projectSubdir) : repo;
  if (projectSubdir) mkdirSync(projectDir);
  writeFileSync(join(projectDir, "fixture.txt"), "committed");
  gitAt(projectDir, "add", "fixture.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");

  let account = viewerId;
  const robot = () => ({ id: account, name: "工单机器人" });
  vi.spyOn(GorillaTeamBoard.prototype, "cachedIdentity").mockImplementation(robot);
  vi.spyOn(GorillaTeamBoard.prototype, "currentRobot").mockImplementation(async () => robot());
  const item = { id: itemId, number: "DEMO-3", title: "修正处理流程", description: "工单详情。".repeat(800), url: gorillaCardUrl(project, itemId), creator: "测试成员", archived: false };
  const ids = [itemId, otherItemId, thirdItemId, fourthItemId];
  const roles = new Map<string, string>();
  const card = (id: string, robotId: string) => {
    if (robotId !== account) throw new HostError("conflict", "机器人账号已变更。");
    if (!ids.includes(id)) throw new HostError("not_found", "工单不存在。");
    return {
      project: { id: project, name: "Git 夹具" },
      card: { id, projectId: project, key: `DEMO-${3 + ids.indexOf(id)}`, title: id === itemId ? item.title : "另一张猩球工单",
        description: item.description, role: roles.get(id) ?? "todo", creator: item.creator,
        assignee: { ...robot(), kind: "robot" } },
    };
  };
  const boardCall = vi.fn<(action: "read" | "claim" | "submit", itemId: string) => void>();
  vi.spyOn(GorillaTeamBoard.prototype, "readCardForRobot").mockImplementation(async (id, _, robotId) => {
    boardCall("read", id);
    return { robot: robot(), detail: card(id, robotId) };
  });
  vi.spyOn(GorillaTeamBoard.prototype, "startCardForRobot").mockImplementation(async function (this: GorillaTeamBoard, id, _, robotId) {
    boardCall("claim", id);
    card(id, robotId);
    roles.set(id, "doing");
    return this.workItemDetail(card(id, robotId));
  });
  vi.spyOn(GorillaTeamBoard.prototype, "readArchiveStates").mockImplementation(async () => new Map());
  const comments = new Map<string, string>();
  const commentIds = new Map<string, string>();
  const writes: string[] = [];
  const writeTargets = new Map<string, string>();
  let receiptVisible = false;
  vi.spyOn(GorillaTeamBoard.prototype, "submitCardForRobot").mockImplementation(async ({ itemId: id, robotId, resultId, summary, reconcile, beforeSubmit }) => {
    card(id, robotId);
    const receipt = commentIds.get(resultId);
    if (reconcile && receipt && receiptVisible) return receipt;
    if (!writeback || receipt) throw new HostError("runtime_error", "提交后的回执暂时不可用。");
    beforeSubmit();
    boardCall("submit", id);
    writes.push(resultId);
    const count = [...writeTargets.values()].filter((target) => target === id).length + 1;
    writeTargets.set(resultId, id);
    commentIds.set(resultId, count > 1 ? `board-comment-${count}` : "board-comment");
    comments.set(resultId, summary);
    if (!receiptVisible) throw new HostError("runtime_error", "连接在原单提交后断开。");
    return commentIds.get(resultId)!;
  });

  const instance = start(root);
  const { host, store } = instance;
  const workspace = store.addWorkspace({ name: "Git 夹具", path: projectDir });
  const bot = host.bots.save({ name: "审核员", purpose: "审查并计划", memory: "", profileId: "test", workspaceId: null, enabled: true });
  const request = { botId: bot.id, workspaceId: workspace.id, source, viewerId };
  // The older plan/approval and independent-worker scenarios start with an intake already on disk.
  const seedLegacy = (id: string, botId = bot.id) => store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?)`)
    .run(`old-${id}`, `old-request-${id}`, source, viewerId, id, botId, workspace.id, JSON.stringify({ ...item, id }));
  if (legacy) seedLegacy(itemId);
  return { ...instance, root, repo, git, workspace, bot, item, request, comments, writes, writeTargets, roles, boardCall, seedLegacy, switchAccount: (id: string) => { account = id; }, revealReceipt: () => { receiptVisible = true; } };
}

const approvalTarget = { source, viewerId };
const waitOptions = { timeout: 10_000 };

function intakePreflightFixture() {
  const fixture = prepare(undefined, undefined, false);
  const { host, git, repo, jobs, request } = fixture;
  const board = host.teamTasks.board, read = board.planeBotItem.bind(board);
  // Model a card that still needs the browser-side PATCH before the robot can claim it.
  vi.spyOn(board, "planeBotItem").mockImplementation(async (...args) => ({ ...await read(...args), assigneeIds: [] }));
  const validate = (startBranch?: string, checkoutMode?: "full" | "sparse", useWorktree = true) =>
    jobs.validateGorillaIntake(itemId, { projectId: project, robotId: viewerId, botId: request.botId, workspaceId: request.workspaceId,
      useWorktree, startBranch, checkoutMode });
  const addUnity = (folder: string) => {
    const game = join(repo, folder);
    for (const part of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(game, part), { recursive: true });
    writeFileSync(join(game, "Assets", "sample.txt"), "asset");
    writeFileSync(join(game, "Packages", "manifest.json"), "{}");
    writeFileSync(join(game, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
    git("add", "--", folder);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Unity " + folder);
  };
  return { ...fixture, validate, addUnity };
}

it.skipIf(process.platform !== "win32")("preflights the selected Unity branch before assignment and automatic intake without blocking plain Git or in-place work", async () => {
  const { host, jobs, git, store, request, boardCall, validate, addUnity } = intakePreflightFixture();
  git("switch", "-qc", "client");
  addUnity("Game");
  git("switch", "-q", "main");
  await host.internalPlugins.change("unity", { action: "disable" });
  await expect(validate()).resolves.toMatchObject({ needsAssign: true });
  await expect(validate("client", undefined, false)).resolves.toMatchObject({ needsAssign: true });
  for (const mode of ["full", "sparse"] as const) await expect(validate("client", mode)).rejects.toThrow("完整的 Unity 验收");
  await expect(jobs.intake(otherItemId, { ...request, startBranch: "client" }, { check: vi.fn(), checkCard: vi.fn() }))
    .rejects.toThrow("完整的 Unity 验收");
  expect(store.db.prepare("SELECT id FROM plane_bot_jobs").all()).toEqual([]);
  expect(boardCall).not.toHaveBeenCalledWith("claim", expect.anything());
  expect(git("branch", "--show-current")).toBe("main");
}, 30_000);

it.skipIf(process.platform !== "win32")("preflights the same origin commit as isolated intake even when local branches disagree about Unity", async () => {
  const { host, git, boardCall, validate, addUnity } = intakePreflightFixture();
  git("branch", "client");
  seedOrigin(git);
  addUnity("Game");
  git("push", "--quiet", "origin", "HEAD:refs/heads/client");
  const head = git("rev-parse", "HEAD");
  await host.internalPlugins.change("unity", { action: "disable" });
  // Local main is Unity and origin/main is plain. Local client is plain and origin/client is Unity.
  await expect(validate()).resolves.toMatchObject({ needsAssign: true });
  await expect(validate("client", "full")).rejects.toThrow("完整的 Unity 验收");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(boardCall).not.toHaveBeenCalledWith("claim", expect.anything());
}, 30_000);

it.skipIf(process.platform !== "win32")("rejects ambiguous Unity roots before assignment and rechecks before claim with the plugin enabled", async () => {
  const { jobs, request, boardCall, validate, addUnity } = intakePreflightFixture();
  addUnity("GameA");
  await expect(validate()).resolves.toMatchObject({ needsAssign: true });
  addUnity("GameB");
  await expect(validate()).rejects.toThrow("多个 Unity 工程");
  const failed = await jobs.intake(itemId, request);
  expect(failed).toMatchObject({ state: "failed", error: expect.stringContaining("多个 Unity 工程") });
  expect(boardCall).not.toHaveBeenCalledWith("claim", itemId);
  await expect(validate()).resolves.toMatchObject({ existing: true, needsAssign: false });
}, 30_000);

it("preflights mandatory sparse files against the selected origin tree before assignment, automatic intake and claim", async () => {
  const { jobs, git, repo, store, request, validate, boardCall } = intakePreflightFixture();
  git("branch", "release");
  seedOrigin(git);
  writeFileSync(join(repo, "extra.txt"), "extra");
  git("add", "extra.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "additional input");
  git("push", "--quiet", "origin", "HEAD:refs/heads/release");
  const sparsePolicy = { alwaysInclude: ["fixture.txt", "extra.txt"], maxFiles: 1 };
  const settings = { checkoutMode: "sparse", projects: { [request.workspaceId]: { sparsePolicy } } };
  writeWorktreeSettings(store, settings);
  // Only origin/release and local main contain the second mandatory file.
  await expect(validate()).resolves.toMatchObject({ needsAssign: true });
  await expect(validate("release")).rejects.toThrow("文件数上限");
  await expect(validate("release", "full")).resolves.toMatchObject({ needsAssign: true });
  await expect(validate("main", undefined, false)).resolves.toMatchObject({ needsAssign: true });
  await expect(jobs.intake(otherItemId, { ...request, startBranch: "release" }, { check: vi.fn(), checkCard: vi.fn() }))
    .rejects.toThrow("文件数上限");
  expect(store.db.prepare("SELECT id FROM plane_bot_jobs").all()).toEqual([]);
  writeWorktreeSettings(store, { ...settings, projects: { [request.workspaceId]: { sparsePolicy, checkoutMode: "full" } } });
  await expect(validate("release")).resolves.toMatchObject({ needsAssign: true });
  await expect(validate("release", "sparse")).rejects.toThrow("文件数上限");
  const failed = await jobs.intake(itemId, { ...request, startBranch: "release", checkoutMode: "sparse" });
  expect(failed).toMatchObject({ state: "failed", error: expect.stringContaining("文件数上限") });
  expect(boardCall).not.toHaveBeenCalledWith("claim", expect.anything());
}, 45_000);

it.skipIf(process.platform !== "win32")("honors the old mandatory sparse Unity mode when resuming an unclaimed legacy order", async () => {
  const { jobs, request, store, git, repo, boardCall, addUnity, seedLegacy } = intakePreflightFixture();
  addUnity("Game");
  seedLegacy(itemId);
  store.db.prepare("UPDATE plane_bot_jobs SET manual_intake = 1, base_commit = ?, planned_project_path = ? WHERE item_id = ?")
    .run(git("rev-parse", "HEAD"), repo, itemId);
  const sparsePolicy = { alwaysInclude: ["Game/Assets/sample.txt", "Game/Packages/manifest.json"], maxFiles: 1 };
  writeWorktreeSettings(store, { checkoutMode: "full", projects: { [request.workspaceId]: { sparsePolicy } } });
  const resumed = await jobs.intake(itemId, { ...request, checkoutMode: "full" });
  expect(resumed).toMatchObject({ state: "failed", error: expect.stringContaining("文件数上限") });
  expect(boardCall).not.toHaveBeenCalledWith("claim", itemId);
}, 30_000);

it("keeps orders active while an intake or a durable Bot request is pending", async () => {
  const { host, store, bot, seedLegacy } = prepare(undefined, undefined, false);
  seedLegacy(itemId);
  expect(host.teamTasks.planeBots.pluginBusy).toBe(true);
  await expect(host.internalPlugins.change("orders", { action: "disable" })).rejects.toThrow(/仍有任务或资源在使用/);

  const jobId = `old-${itemId}`, requestId = `old-request-${itemId}`;
  store.db.prepare("UPDATE plane_bot_jobs SET error = ? WHERE id = ?").run("夹具：已结束", jobId);
  await vi.waitFor(() => expect(host.teamTasks.planeBots.pluginBusy).toBe(false));
  store.db.prepare("INSERT INTO studio_bot_requests (id, bot_id, created_at, data) VALUES (?, ?, ?, ?)")
    .run(requestId, bot.id, new Date().toISOString(), JSON.stringify({ status: "waiting" }));
  expect(host.teamTasks.planeBots.pluginBusy).toBe(true);
  await expect(host.internalPlugins.change("orders", { action: "disable" })).rejects.toThrow(/仍有任务或资源在使用/);
});

it("keeps both saved Unity order modes protected across plugin disable and enable", async () => {
  const { host, store, jobs, workspace, repo, git, seedLegacy, request, boardCall } = prepare(undefined, undefined, false);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name), { recursive: true });
  writeFileSync(join(repo, "Assets", "sample.txt"), "test fixture");
  writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "isolated Unity order");
  const base = git("rev-parse", "HEAD"), now = new Date().toISOString();
  const root = store.createTask({ title: "验收夹具", workspaceId: workspace.id, lead: true });
  const session = store.createSession({ taskId: root.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test",
    workspaceId: workspace.id, title: "验收夹具", status: "idle", writer: "workbench", runtimeRef: null, options: { permission: "read-only" } });
  seedLegacy(itemId);
  const id = `old-${itemId}`;
  store.db.prepare("UPDATE plane_bot_jobs SET root_task_id = ?, approved_plan_hash = 'v1', approved_at = ?, use_worktree = 1 WHERE id = ?").run(root.id, now, id);
  store.db.prepare(`INSERT INTO plane_bot_approvals
    (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
    VALUES (?, 'v1', 'approve', '{}', ?, ?, ?, '{}', ?)`).run(id, base, workspace.id, repo, now);
  const result: TaskResult = {
    id: "fixture-result", taskId: root.id, sessionId: session.id, managerTaskId: null, summary: "测试交付", verification: "测试记录",
    state: "submitted", createdAt: now, updatedAt: now, planePlanHash: "v1",
    worktrees: [{ taskId: root.id, sessionId: session.id, cwd: repo, baseCommit: base, changedPaths: ["Assets/sample.txt"] }],
  };
  const mode = `plane-bot.shared-unity:${root.id}`;
  store.setKv(mode, "2");
  const worker = store.createTask({ title: "核对执行指引", workspaceId: workspace.id, managerTaskId: root.id });
  const guide = () => workerGuidance(store, { taskId: worker.id })?.text ?? "";
  expect(guide()).toContain('amo_guide({section:"unity-test"})');
  expect(jobs.canVerifyUnity(session.id)).toBe(true);
  const reviews = jobs.unityReviews;
  await host.internalPlugins.change("unity", { action: "disable" });
  expect(guide()).not.toContain("unity-test");
  if (process.platform === "win32") {
    const intake = await jobs.intake(otherItemId, { ...request, useWorktree: true });
    expect(intake).toMatchObject({ state: "failed", taskId: null, error: expect.stringContaining("完整的 Unity 验收") });
    expect(intake.rootTaskId).toBeUndefined();
    expect(boardCall).not.toHaveBeenCalledWith("claim", otherItemId);
  }
  expect(jobs.canVerifyUnity(session.id)).toBe(false);
  expect(() => jobs.assertSharedUnityAcceptance(root.id, result, true)).toThrow(/装配 Unity/);
  expect(() => jobs.assertSharedUnityAcceptance(root.id, { ...result, independentVerification: true }, true)).not.toThrow();
  store.setKv(mode, "1");
  expect(() => jobs.assertSharedUnityAcceptance(root.id, result, true)).toThrow(/装配 Unity/);
  await host.internalPlugins.change("unity", { action: "enable" });
  expect(guide()).toContain('amo_guide({section:"unity-test"})');
  expect(jobs.unityReviews).toBe(reviews);
  expect(() => jobs.assertSharedUnityAcceptance(root.id, result, true)).toThrow(/保存对应截图或 GIF/);
  store.setKv(mode, "2");
  expect(jobs.canVerifyUnity(session.id)).toBe(true);
  expect(() => jobs.assertSharedUnityAcceptance(root.id, result, true)).toThrow(/生成验收文档/);
});

it.skipIf(process.platform !== "win32").each([true, false])("cleans only the registered shared Unity tree and tests the calling task's commit without Plane (platform=%s)", async teamPlatform => {
  const fixture = prepare(undefined, undefined, false);
  const { repo, root, git, boardCall } = fixture;
  let { host, store, workspace } = fixture;
  if (!teamPlatform) {
    await fixture.close();
    store = new Store(join(root, "studio.db"));
    const servers = new FakeServers(profiles);
    host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { teamPlatform, commonDir: join(root, "common") });
    cleanup.push(async () => {
      await host.stopWorkflows();
      await servers.close();
      store.close();
    });
    workspace = store.getWorkspace(workspace.id)!;
    expect(host.hasTeamPlatform).toBe(false);
  }
  store.setKv(TEAM_TASKS_ENABLED_KEY, "0");
  for (const dir of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, "Game", dir), { recursive: true });
  writeFileSync(join(repo, "Game", "Assets", "Zh.asset"), "baseline");
  writeFileSync(join(repo, "Game", "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "Game", "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  const commitHere = (path: string) => {
    gitAt(path, "add", "--", ".");
    gitAt(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Unity fixture");
    return gitAt(path, "rev-parse", "HEAD");
  };
  const playModeFile = "Game/Assets/Cases.cs";
  writeFileSync(join(repo, playModeFile), "namespace Fixture { class Cases { public void Verify() {} public void Second() {} } }");
  writeFileSync(join(repo, playModeFile + ".meta"), "fileFormatVersion: 2\nguid: 2c13280907314e888dc384692ea512b8\n");
  const base = commitHere(repo), worker = join(root, "worker");
  git("worktree", "add", "--detach", worker, base);
  writeFileSync(join(worker, "Game", "Assets", "Zh.asset"), "candidate");
  const commit = commitHere(worker);
  const task = store.createTask({ title: "普通任务", workspaceId: workspace.id });
  const other = store.createTask({ title: "另一张任务", workspaceId: workspace.id });
  const session = (taskId: string, cwd?: string) => store.createSession({ taskId, cwd, topicId: null, workspaceId: workspace.id, runtime: "codex",
    profileId: "test", kind: "main", parentId: null, title: "执行", status: "idle", runtimeRef: null, writer: "workbench" });
  const ownSession = session(task.id, worker);
  const verification = (id: string) => amoToolsFor(host, { sessionId: id }).find((tool) => tool.name === "team_unity_verification")!;
  const tool = verification(ownSession.id), otherTool = verification(session(other.id).id);
  const call = (args: Record<string, unknown>) => Promise.resolve(tool.run(args));
  const value = (result: Awaited<ReturnType<typeof call>>) => JSON.parse((result.content[0] as { text: string }).text);
  const method = "UnityTests.PlayMode.Fixture.Cases.Verify";
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "test fixture");
  const editorVar = process.env.AMO_STUDIO_UNITY_EDITOR;
  process.env.AMO_STUDIO_UNITY_EDITOR = editor;
  cleanup.push(() => { if (editorVar === undefined) delete process.env.AMO_STUDIO_UNITY_EDITOR; else process.env.AMO_STUDIO_UNITY_EDITOR = editorVar; });

  // Personal runs may now provision the first tree. A status query must still leave the disk alone.
  const initial = value(await call({ action: "status" }));
  expect(initial.commit).toBe(commit);
  expect(initial.blocked).toBeUndefined();
  expect(await call({ action: "start", method, commit: base })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("不一致") }] });
  expect(existsSync(join(root, "plane-unity"))).toBe(false);
  expect(existsSync(join(root, "plugins", "unity"))).toBe(false);
  expect(await call({ action: "start", method, commit, taskId: other.id })).toMatchObject({ isError: true });
  expect(await call({ action: "report" })).toMatchObject({ isError: true });

  const projectPathOnDisk = git("rev-parse", "--show-toplevel").replaceAll("/", "\\") + "\\Game";
  const key = createHash("sha256").update(projectPathOnDisk.toLowerCase()).digest("hex").slice(0, 24);
  const parent = join(root, "plane-unity", key), shared = join(parent, "worktree");
  mkdirSync(parent, { recursive: true });
  git("worktree", "add", "--detach", shared, base);
  const zh = join(shared, "Game", "Assets", "Zh.asset");
  const leftover = join(shared, "Game", "Assets", "leftover.txt");
  writeFileSync(zh, "shared checkout residue");
  writeFileSync(leftover, "old editor output");
  expect(value(await call({ action: "status" })).blocked).toBeUndefined();
  writeFileSync(join(worker, "Game", "Assets", "Zh.asset"), "uncommitted worker change");
  expect(value(await call({ action: "plan", checks: ["test"], method }))).toMatchObject({ previewOnly: true, launches: 0,
    shared: { plannedLaunches: 0 }, blocked: [expect.stringContaining("未提交")] });
  expect(await call({ action: "start", method, commit })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("未提交") }] });
  gitAt(worker, "restore", "Game/Assets/Zh.asset");

  let runDirectory = "";
  const launched = vi.fn((dir: string) => {
    expect(JSON.parse(readFileSync(join(dir, "launch.json"), "utf8"))).toMatchObject({ commit, cwd: join(shared, "Game") });
    expect(readFileSync(zh, "utf8")).toBe("candidate");
    expect(existsSync(leftover)).toBe(false);
    expect(readFileSync(join(worker, "Game", "Assets", "Zh.asset"), "utf8")).toBe("candidate");
    writeFileSync(join(dir, "editor.log"), 'Fixture log for the ordinary task\nAMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"Matched fixture"}\nAMO_UNITY_RUN_COMPLETE\n');
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "recording", editorPid: process.pid }));
    runDirectory = dir;
  });
  Object.assign(host.unity!.reviews, { startProcess: launched });
  expect(await call({ action: "start", method: "UnityEditor.EditorApplication.QueuePlayerLoopUpdate", commit })).toMatchObject({ isError: true });
  expect(await call({ action: "start", mode: "compile", method, commit })).toMatchObject({ isError: true });
  expect(await call({ action: "start", mode: "test", commit })).toMatchObject({ isError: true });
  const started = value(await call({ action: "start", method, commit }));
  expect(started).toMatchObject({ commit, runId: expect.any(String) });
  // Preparing the checkout runs real Git commands. Avoid competing with them by querying status on every poll.
  await vi.waitFor(() => expect(launched).toHaveBeenCalledTimes(1), { timeout: 25_000 });
  await vi.waitFor(async () => expect(value(await call({ action: "status" })).outcome).toMatchObject({ id: started.runId, commit, state: "recording" }), waitOptions);
  expect(value(await call({ action: "start", method, commit })).runId).toBe(started.runId);
  expect(await otherTool.run({ action: "log", runId: started.runId })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("找不到") }] });
  expect(await otherTool.run({ action: "start", method, commit })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("不一致") }] });
  const queued = value(await otherTool.run({ action: "start", method, commit: base }));
  expect(value(await otherTool.run({ action: "status" }))).toMatchObject({ position: 1, outcome: { id: queued.runId, state: "queued" } });
  writeFileSync(join(repo, "Game", "Assets", "advanced.txt"), "new version");
  const advanced = commitHere(repo);
  mkdirSync(join(runDirectory, "frames"));
  for (const n of ["0000", "0001", "0002"]) writeFileSync(join(runDirectory, "frames", "frame-" + n + ".png"), "fixture");
  writeFileSync(join(runDirectory, "runtime.mp4"), "fixture recording bytes");
  writeFileSync(join(runDirectory, "status.json"), JSON.stringify({ state: "ready", video: true,
    evidence: { nunitPassed: true, logVerified: false, video: true, completion: false, assertions: { complete: true, count: 1, passed: true } },
  }));
  await vi.waitFor(async () => expect(value(await call({ action: "status" }))).toMatchObject({ videoPath: join(runDirectory, "runtime.mp4"), screenshotPaths: ["0000", "0001", "0002"].map((n) => join(runDirectory, "frames", "frame-" + n + ".png")),
    outcome: { id: started.runId, commit, state: "ready", complete: true, checks: [{ index: 1, passed: true, observed: "Matched fixture" }] } }), waitOptions);
  await vi.waitFor(async () => expect(value(await otherTool.run({ action: "status" }))).toMatchObject({ commit: advanced,
    history: [expect.objectContaining({ id: queued.runId, commit: base, state: "failed" })] }), waitOptions);
  expect(launched).toHaveBeenCalledTimes(1);
  expect(value(await call({ action: "log", runId: started.runId }))).toMatchObject({ commit, runId: started.runId, content: expect.stringContaining("Fixture log") });
  for (const mode of ["compile", "test"] as const) {
    const args = { action: "start", mode, commit, ...(mode === "test" ? { method, playModeFile, additionalTests: ["Fixture.Cases.Second"] } : {}) };
    expect(await call({ ...args, additionalTests: ["Fixture.Cases.Verify"] })).toMatchObject({ isError: true });
    const preview = value(await call({ action: "plan", checks: [mode], method: args.method, playModeFile: args.playModeFile, additionalTests: args.additionalTests }));
    expect(preview.shared.startFields.playModeFile).toBe(args.playModeFile);
    expect(preview.shared).toMatchObject({ mode, plannedLaunches: 1, startFields: { mode } });
    expect(launched).toHaveBeenCalledTimes(mode === "compile" ? 1 : 2);
    const check = value(await call({ action: "start", commit: preview.commit, ...preview.shared.startFields }));
    expect(check).toMatchObject({ mode, commit, runId: expect.any(String) });
    expect(check.runId).not.toBe(started.runId);
    await vi.waitFor(() => expect(launched).toHaveBeenCalledTimes(mode === "compile" ? 2 : 3), { timeout: 25000 });
    const launch = JSON.parse(readFileSync(join(runDirectory, "launch.json"), "utf8"));
    expect(launch.mode).toBe(mode);
    expect(launch.method).toBe(args.method);
    expect(launch.additionalTests).toEqual(args.additionalTests);
    if (mode === "test") expect(value(await call({ action: "status" })).outcome.timings.preflightMs).toEqual(expect.any(Number));
    expect(await call({ action: "start", mode: "visual", method, commit })).toMatchObject({ isError: true });
    if (mode === "test") writeFileSync(join(runDirectory, "tests.xml"), '<test-run result="Passed" />');
    writeFileSync(join(runDirectory, "status.json"), JSON.stringify({ state: "ready",
      evidence: { nunitPassed: mode === "test", logVerified: true, video: false, completion: false, assertions: null },
    }));
    await vi.waitFor(async () => expect(value(await call({ action: "status" })).outcome).toMatchObject({ mode, id: check.runId, complete: true, checks: [], state: "ready" }), waitOptions);
    expect(value(await call(args)).runId).toBe(check.runId);
  }
  const mismatched = session(task.id, root);
  expect(await verification(mismatched.id).run({ action: "start", method, commit })).toMatchObject({ isError: true });
  expect(boardCall).not.toHaveBeenCalled();
}, 90_000);

async function proposeAsLead(
  host: HostService,
  store: Store,
  sessionId: string,
  input: Parameters<HostService["taskPlans"]["propose"]>[1],
) {
  // External test dispatches may overlap Plane's one-time automatic lead-dispatch follow-up while
  // propose() awaits permission/model checks; if that single turn starts mid-call, wait for it to finish and retry once.
  for (let attempt = 0; ; attempt++) {
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), waitOptions);
    try {
      return await host.taskPlans.propose(sessionId, input);
    } catch (error) {
      if (attempt >= 1 || !(error instanceof HostError) || !error.message.includes("提案期间会话回合已变化")) throw error;
    }
  }
}

it.skipIf(process.platform !== "win32")("keeps a full Unity checkout shared across the order without relaxing its verification", async () => {
  const { host, jobs, request, repo, git, store, servers, item } = prepare(undefined, undefined, false);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name));
  writeFileSync(join(repo, "Assets/sample.txt"), "base");
  writeFileSync(join(repo, "Packages/manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Unity");
  const turns: string[] = [];
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => {
    turns.push(ctx.userText);
    return ctx.agentMessage("已核对。");
  } }));
  writeWorktreeSettings(store, { checkoutMode: "sparse" });
  await expect(jobs.intake(itemId, { ...request, useWorktree: false, checkoutMode: "full" })).rejects.toThrow(/检出方式/);
  const order = await jobs.intake(itemId, { ...request, useWorktree: true, checkoutMode: "full" });
  expect(order.checkoutMode).toBe("full");
  const root = order.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(root)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    expect(session?.cwd).toBeTruthy();
    expect(turns[0]).toContain("【猩球机器人接单】");
    return session!;
  }, { timeout: 25_000 });
  const kickoff = splitRoleUpdate(turns[0]!).text;
  // A longer OS temp path should not change the allowance for the generated instructions.
  expect(kickoff.replace(repo, "project").length).toBeLessThan(messageBudgets.assignment);
  for (const key of [item.number, item.title, order.baseCommit!, request.workspaceId, repo, order.planHash!, "approved-plan", "task_plan_propose", "task_submit_result", "主控只读", "完整检出", "plane-requester", 'amo_guide({section:"order"})', "unity-plan"]) expect(kickoff).toContain(key);
  expect(kickoff).not.toMatch(/AMO_UNITY_|playModeFile|frame-index|unityReuse|repairPaths|功能检查：|工单详情。/);
  const leadTools = amoToolsFor(host, { sessionId: lead.id });
  const get = leadTools.find(t => t.name === "team_task_get")!;
  const approved = await get.run({ section: "approved-plan", planHash: order.planHash });
  expect(JSON.parse(approved.content[0]!.text)).toMatchObject({ planHash: order.planHash, text: item.title + "\n\n" + item.description });
  const guide = leadTools.find(t => t.name === "amo_guide")!;
  expect(guide.readOnly).toBe(true);
  expect((await guide.run({ section: "order" })).content[0]!.text).toContain("completionCriteria");
  expect((await guide.run({ section: "unity-plan" })).content[0]!.text).toContain("fixturePaths");
  expect((await guide.run({ section: "unity-submit" })).content[0]!.text).toContain("unityPlayModeTest");
  expect((await guide.run({ section: "unity-rework" })).content[0]!.text).toContain("correct-repair-paths");
  expect(roleCard(host, lead.id)).not.toMatch(/AMO_UNITY_RUN_ID|frame-index|仅给确实依赖结果/);
  expect(jobs.canVerifyUnity(lead.id)).toBe(true);
  expect(host.taskPlans.worktrees.hasSparse(root)).toBe(false);
  expect(readFileSync(join(lead.cwd!, "Assets/sample.txt"), "utf8")).toBe("base");
  expect((await jobs.intake(itemId, { ...request, checkoutMode: "sparse" })).checkoutMode).toBe("full");
  const plan = await proposeAsLead(host, store, lead.id, { summary: "核对", tasks: [{ title: "检查文件", firstMessage: "核对文件" }] });
  const child = plan.created![0]!.taskId;
  await vi.waitFor(() => expect(store.listSessions({ taskId: child })[0]?.cwd).toBe(lead.cwd), waitOptions);
  const worker = store.listSessions({ taskId: child })[0]!;
  const opening = workerGuidance(store, { taskId: child })?.text;
  expect(opening).toContain('amo_guide({section:"unity-test"})');
  expect(opening).not.toMatch(/AMO_UNITY_RUN_ID|task_worktree_add_paths/);
  const workerTools = amoToolsFor(host, { sessionId: worker.id });
  const workerGuide = workerTools.find(t => t.name === "amo_guide")!;
  expect((await workerGuide.run({ section: "unity-test" })).content[0]!.text).toContain("AMO_UNITY_RUN_ID");
  expect((await workerGuide.run({ section: "unity-visual" })).content[0]!.text).toContain("screenshots.json");
  expect(workerTools.some(t => t.name === "team_unity_verification")).toBe(false);
}, 60_000);

it.skipIf(process.platform !== "win32").each(["ordinary", "legacy report", "manual", "writable", "runtime", "legacy criteria"])("checks a bound Unity version order without running Unity or pushing (%s)", async scenario => {
  const { host, jobs, request, repo, git, store, servers } = prepare(undefined, undefined, false);
  for (const folder of ["Client/Assets", "Client/Packages", "Client/ProjectSettings"]) mkdirSync(join(repo, folder), { recursive: true });
  writeFileSync(join(repo, "Client/Assets/entry.txt"), "base");
  if (scenario === "runtime" || scenario === "ordinary") writeFileSync(join(repo, "Client/Assets/Panel.cs"), "namespace Client { class Panel { [Test] public void Open() {} } }");
  writeFileSync(join(repo, "Client/Packages/manifest.json"), "{}");
  const versionFile = "Client/ProjectSettings/ProjectVersion.txt";
  const version = "m_EditorVersion: 6000.0.1f1";
  writeFileSync(join(repo, versionFile), version);
  git("add", "--", "Client");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "client");
  const origin = seedOrigin(git), before = git("rev-parse", "HEAD");
  const delivery = { branch: "main", mode: scenario === "manual" ? "manual" as const : "auto" as const };
  store.setKv("team-board:intake-center", JSON.stringify({ version: 2, enabled: false, assignments: [],
    scopes: [{ id: "demo", workspaceId: request.workspaceId, conditions: { enabled: true, keywords: [], requesters: [], projectIds: [project], delivery } }] }));
  const sent: string[] = [];
  vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockImplementation(async input => { sent.push(input.summary); return "receipt"; });
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("只读核对") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: true, checkoutMode: "full", startBranch: delivery.branch, expectedDelivery: delivery });
  const id = job.rootTaskId!;
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(id)!.sessionId!;
  if (scenario === "runtime") {
    await expect(proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "复核", permission: "read-only", completionCriteria: "必须实机点击开关并截图" }] })).rejects.toThrow(/共享实测/);
    for (const phase of [undefined, "review"] as const)
      await expect(proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "复核", phase, permission: "read-only", testScope: "dynamic-ui", completionCriteria: "[静态复核] 版本" }] })).rejects.toThrow(/纯静态复核/);
    await expect(proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "复核", permission: "read-only", completionCriteria: "[共享实测] 点击\n[共享实测] 点击" }] })).rejects.toThrow(/不能重复/);
    for (const completionCriteria of [undefined, "必须实机点击开关并截图", "[静态复核] 核对版本\n必须实机点击开关并截图"]) {
      await expect(proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "核对版本", firstMessage: "读取版本", phase: "review", permission: "read-only", completionCriteria }] })).rejects.toThrow(/静态复核/);
    }
  }
  const extra = scenario === "runtime" ? "[共享实测] 验证启动首屏" : "[静态复核] 核对文件路径";
  const versionCriterion = ["ordinary", "runtime", "legacy criteria"].includes(scenario) ? "[静态复核] 确认版本" : "确认版本";
  const completionCriteria = ["ordinary", "runtime", "legacy criteria"].includes(scenario) ? versionCriterion + "\r\n  " + extra : undefined;
  const plan = await proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "核对版本", firstMessage: "读取版本", completionCriteria, ...(scenario === "runtime" ? { phase: "review" as const } : {}), permission: scenario === "writable" ? "workspace-write" : "read-only" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect(readFileSync(join(worker.cwd!, versionFile), "utf8")).toBe(version);
  const acceptanceChecks = [{ criterion: versionCriterion, status: "verified" as const, detail: version }];
  const api = host.orchestration;
  if (scenario === "legacy criteria") store.db.prepare("DELETE FROM kv WHERE key = ?").run("task.brief:" + worker.taskId);
  const required = store.getTask(worker.taskId!)!.requiredChecks ?? [];
  if (completionCriteria && scenario !== "legacy criteria") {
    const first = { ...acceptanceChecks[0]!, requiredId: required[0]?.id };
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: [first] })).toThrow(extra);
    expect(required.map(row => row.criterion)).toEqual([versionCriterion, extra]);
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: [first, first] })).toThrow("重复");
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: [first, { ...first, requiredId: required[1]!.id }] })).toThrow("替换");
    acceptanceChecks.push({ criterion: extra, status: "verified", detail: scenario === "runtime" ? "仅核对源码，未启动 Unity。" : versionFile });
  }
  const workerChecks = acceptanceChecks.map((row, i) => ({ ...row, requiredId: required[i]?.id }));
  const runFields = { playModeFile: "Client/Assets/Panel.cs", playModeMethod: "Client.Panel.Open" };
  const outside = { criterion: "卡外点击", status: "unverified" as const, deferTo: "shared" as const, detail: "待测", videoStep: "点击" };
  if (scenario === "ordinary") {
    for (const rows of [workerChecks, [...workerChecks, outside]]) {
      expect(() => api.submit(worker.id, version, versionFile, { ...runFields, acceptanceChecks: rows })).toThrow(/只读卡仅可提交/);
    }
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: [...workerChecks, {
      criterion: "额外绑定", status: "verified", detail: "核对样本",
      testEvidence: { isolation: "隔离", diffReview: "核对", binding: { entry: "Panel.Bind", samples: [
        { input: "A", expected: "甲", display: "甲" }, { input: "B", expected: "乙", display: "乙" },
      ] } },
    }] })).toThrow(/只读卡仅可提交/);
    expect(api.results(worker.taskId!)).toEqual([]);
  }
  if (scenario === "runtime") {
    expect(required[1]?.runtime).toBe(true);
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: workerChecks })).toThrow("共享实测");
    const pending = [workerChecks[0]!, { ...workerChecks[1]!, status: "unverified" as const, deferTo: "shared" as const }];
    expect(() => api.submit(worker.id, version, versionFile, { ...runFields, acceptanceChecks: [...pending, outside] })).toThrow(/只读卡仅可提交/);
    expect(() => api.submit(worker.id, version, versionFile, { acceptanceChecks: pending })).toThrow("playModeFile");
    const opening = store.findItems(worker.id, "user")[0]!;
    for (const part of ["最早异常", "卡外", "deferTo=shared", "playModeMethod"]) expect(opening).toMatchObject({ text: expect.stringContaining(part) });
    expect(api.results(worker.taskId!)).toEqual([]);
    const acceptedSource = api.submit(worker.id, version, versionFile, { acceptanceChecks: pending,
      ...runFields, playModeCheckCount: 2 });
    expect(acceptedSource.acceptanceChecks?.[1]).toMatchObject({ status: "unverified", deferTo: "shared" });
    expect(api.results(id)).toEqual([]);
    expect(sent).toEqual([]);
    return;
  }
  const leaf = api.submit(worker.id, version, versionFile, { acceptanceChecks: workerChecks });
  await vi.waitFor(() => api.review(lead, leaf.id, true, "版本一致"), waitOptions);
  await vi.waitFor(() => expect(store.getSession(lead)?.status).toBe("idle"), waitOptions);
  const send = amoToolsFor(host, { sessionId: lead }).find(tool => tool.name === "task_submit_result")!;
  const input = { summary: version, verification: versionFile, acceptanceChecks };
  const report = { ...input, deliveryBody: version, reportOnly: true };
  if (scenario === "legacy criteria" || scenario === "ordinary") {
    const partial = await send.run({ ...input, acceptanceChecks: [acceptanceChecks[0]] });
    expect(partial.isError).toBe(true);
    expect(partial.content[0]!.text).toContain(extra);
    expect(api.results(id)).toEqual([]);
    expect(sent).toEqual([]);
    if (scenario === "legacy criteria") return;
  }
  if (scenario === "writable") {
    expect((await send.run(input)).content[0]!.text).toContain("team_unity_verification");
    expect((await send.run(report)).isError).toBe(true);
    expect(api.results(id)).toEqual([]);
    expect(sent).toEqual([]);
    return;
  }
  expect((await send.run({ ...report, acceptanceChecks: [{ ...acceptanceChecks[0], status: "needs-human" }] })).isError).toBe(true);
  const entry = join(worker.cwd!, "Client/Assets/entry.txt");
  writeFileSync(entry, "dirty");
  expect((await send.run(report)).isError).toBe(true);
  writeFileSync(entry, "base");
  if (scenario === "legacy report") {
    // Simulate an older push on this checkout. A fresh report must not enter the Git replay queue.
    if (!job.jobId) throw new Error("missing job id for legacy report");
    store.db.prepare("UPDATE plane_bot_jobs SET sent_result_id = ? WHERE id = ?").run("prior", job.jobId);
    store.setKv(`plane-delivery-push:${job.jobId}:prior`, worker.cwd!);
  }
  const filed = await send.run(scenario === "legacy report" ? report : input);
  expect(filed.isError, filed.content[0]!.text).toBeFalsy();
  if (scenario === "manual") {
    await vi.waitFor(() => expect(jobs.keepsHostAlive).toBe(false), waitOptions);
    expect(sent).toEqual([]);
    const pending = api.results(id).at(-1)!;
    expect(pending.state).toBe("submitted");
    const prepared = await jobs.originalReview(id, { action: "prepare", resultId: pending.id });
    expect(prepared.originalReview).toMatchObject({ state: "ready", commit: before });
    await api.reviewByUserAsync(id, pending.id, true, "版本已核对");
  }
  await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 20000 });
  const result = api.results(id).at(-1)!;
  expect(result).toMatchObject({ state: "accepted", reviewedBy: scenario === "manual" ? "user" : "automation", independentVerification: true, planeWorkerResultIds: [leaf.id] });
  expect(result.reportOnly).toBeUndefined();
  expect(result.planeBotVerification).toBeUndefined();
  expect(sent[0]).toContain(version);
  expect(sent[0]).toContain("无代码推送");
  expect(sent[0]).toContain(scenario === "manual" ? "人工验收通过" : "自动核验通过");
  expect(gitAt(origin, "rev-parse", "main")).toBe(before);
}, 60000);

it.skipIf(process.platform !== "win32").each(["return", "receive", "submit", "resubmit", "reopen"])("files an unchanged Unity order report for explicit disposition without passing gameplay (%s)", async action => {
  const { host, jobs, request, repo, git, store, servers, writes, root, close } = prepare(undefined, undefined, false);
  for (const folder of ["Client/Assets", "Client/Packages", "Client/ProjectSettings"]) mkdirSync(join(repo, folder), { recursive: true });
  writeFileSync(join(repo, "Client/Assets/entry.txt"), "base");
  writeFileSync(join(repo, "Client/Packages/manifest.json"), "{}");
  writeFileSync(join(repo, "Client/ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: fixture");
  git("add", "--", "Client");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "client");
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("只读核对") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: true, checkoutMode: "full" });
  const id = job.rootTaskId!;
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(id)!.sessionId!;
  const plan = await proposeAsLead(host, store, lead, { summary: "检查", tasks: [{ title: "核对项目入口", firstMessage: "只核对已完成项目" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    expect(session?.cwd).toBeTruthy();
    return session!;
  }, waitOptions);
  const acceptanceChecks = [
    { criterion: "首屏画面", status: "needs-human" as const, detail: "未启动游戏，没有截图，需人工复核。", nonBindingReason: "只做静态核对" },
    { criterion: "工程基准", status: "verified" as const, detail: "分配目录与批准版本相同。" },
  ];
  const api = host.orchestration;
  const leaf = api.submit(worker.id, "检查报告", "只核对版本", { acceptanceChecks });
  await vi.waitFor(() => api.review(lead, leaf.id, true, "接受静态报告，保留未实测项"), waitOptions);
  await vi.waitFor(() => expect(store.getSession(lead)?.status).toBe("idle"), waitOptions);
  const send = amoToolsFor(host, { sessionId: lead }).find(tool => tool.name === "task_submit_result")!;
  const input = { summary: "未运行游戏", verification: "无工程改动", deliveryBody: "## 核对报告\n未执行首屏测试。", acceptanceChecks };
  const report = { ...input, reportOnly: true };
  expect((await send.run({ ...report, acceptanceChecks: [acceptanceChecks[1]] })).content[0]!.text).toContain("needs-human");
  expect((await send.run({ ...report, unityEditorMethod: "Fixture.Run" })).isError).toBe(true);
  const entry = join(worker.cwd!, "Client/Assets/entry.txt");
  writeFileSync(entry, "dirty");
  expect((await send.run(report)).isError).toBe(true);
  writeFileSync(entry, "base");
  const filed = await send.run(input);
  expect(filed.isError, filed.content[0]!.text).toBeFalsy();
  const result = api.results(id).at(-1)!;
  expect(result).toMatchObject({ state: "submitted", reportOnly: true, deliveryBody: input.deliveryBody, planeWorkerResultIds: [leaf.id] });
  expect(result.planeBotVerification).toBeUndefined();
  expect((await send.run(report)).isError).toBeFalsy();
  expect(api.results(id)).toHaveLength(1);
  const pending = { state: "review", delivery: { resultId: result.id, reportOnly: true } };
  expect(await jobs.forTask(id)).toMatchObject(pending);
  expect(await jobs.forTask(id)).not.toHaveProperty("originalReview");
  await expect(api.acceptPlaneDelivery(id, result.id, vi.fn())).rejects.toThrow("不能自动验收");
  expect(() => api.reviewByUser(id, result.id, true, "误点验收")).toThrow("不能作为游戏验收通过");
  await expect(jobs.originalReview(id, { action: "prepare", resultId: result.id })).rejects.toThrow("没有可接入的工程候选");
  expect(writes).toEqual([]);
  await close();
  const reopened = start(root);
  expect(await reopened.jobs.forTask(id)).toMatchObject(pending);
  expect((await reopened.jobs.attention()).find(row => row.rootTaskId === id)).toMatchObject({ state: "review", reportOnly: true });
  if (action !== "return") {
    const decide = (choice: "submit" | "local" | "reopen") => reopened.jobs.decideReport(id, { resultId: result.id, action: choice });
    const finish = vi.spyOn(reopened.host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("board-report");
    await expect(reopened.jobs.decideReport(id, { resultId: "stale", action: "submit" })).rejects.toThrow();
    if (action === "receive") await decide("local");
    else if (action !== "submit") await reopened.host.orchestration.completeManuallyAsync(id, result.id);
    if (action !== "submit") {
      expect(reopened.store.getTask(id)?.column).toBe("done");
      expect(await reopened.jobs.forTask(id)).toMatchObject({ state: "reported", delivery: { state: "manual", reportOnly: true } });
      expect(reopened.host.orchestration.assertCurrentOrderReport(id, result.id).state).toBe("manual");
    }
    expect(finish).not.toHaveBeenCalled();
    if (action === "reopen") {
      reopened.servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("继续补测") }));
      await decide("reopen");
      await vi.waitFor(() => expect(reopened.store.getTask(id)?.column).toBe("doing"), waitOptions);
      expect(reopened.host.orchestration.results(id).at(-1)?.state).toBe("returned");
      expect(finish).not.toHaveBeenCalled();
      await reopened.host.botLeads.flush();
      return;
    }
    if (action !== "receive") {
      writeFileSync(entry, "changed");
      await expect(decide("submit")).rejects.toThrow();
      writeFileSync(entry, "base");
      expect(finish).not.toHaveBeenCalled();
      if (action === "resubmit") finish.mockRejectedValueOnce(new HostError("conflict", "测试看板暂时无法送审"));
      await decide("submit");
      await expect(decide("submit")).rejects.toThrow();
      if (action === "resubmit") {
        await vi.waitFor(async () => expect(await reopened.jobs.forTask(id)).toMatchObject({ state: "failed", failureStage: "writeback", canRetry: true }), waitOptions);
        await reopened.jobs.retry(id);
      }
      await vi.waitFor(async () => {
        const live = await reopened.jobs.forTask(id);
        expect(live?.state, live?.error).toBe("sent");
      }, waitOptions);
      expect(finish).toHaveBeenCalledTimes(action === "resubmit" ? 2 : 1);
      const [{ summary, image }] = finish.mock.calls[0]!;
      expect(summary).toContain("存在未完成事项");
      expect(summary).toContain("【需人工验证】首屏画面");
      expect(summary).not.toContain("人工验收通过");
      expect(image).toBeUndefined();
      expect(reopened.host.orchestration.currentPlaneAcceptance(id, result.id)).toBe(false);
      const feedback = reopened.host.teamTasks.planeFeedback;
      feedback.resumePlugin();
      if (action === "resubmit") {
        reopened.servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("按打回说明继续") }));
        vi.spyOn(reopened.host.teamTasks.board, "readPlaneBotFeedback").mockResolvedValue({ status: "returned", note: "请补测", at: Date.now() + 100 });
        await feedback.check();
        await vi.waitFor(() => expect(reopened.store.getTask(id)?.column).toBe("doing"), waitOptions);
        await reopened.host.botLeads.flush();
      } else {
        vi.spyOn(reopened.host.teamTasks.board, "readPlaneBotFeedback").mockResolvedValue({ status: "confirmed", commentId: "confirmed" });
        await feedback.check();
        expect((await reopened.jobs.forTask(id))?.requesterReview).toBe("confirmed");
      }
      return;
    }
    expect(await reopened.jobs.forTask(id)).toMatchObject({ state: "reported", delivery: { state: "manual", reportOnly: true } });
    const saved = reopened.host.orchestration.results(id).at(-1)!;
    expect(saved.reviewedBy).toBeUndefined();
    expect(saved.acceptanceChecks?.[0]?.status).toBe("needs-human");
    expect(reopened.store.db.prepare("SELECT count(*) AS n FROM plane_bot_writebacks").get()).toMatchObject({ n: 0 });
    return;
  }
  expect(reopened.host.orchestration.reviewByUser(id, result.id, false, "请补充缺失的实测")).toMatchObject({ state: "returned" });
  expect(reopened.store.getTask(id)?.column).toBe("doing");
}, 60000);

it.skipIf(process.platform !== "win32")("shares each Plane execution tree, queues bot gameplay, and gates human acceptance on its report", async () => {
  const { host, jobs, request, repo, root, git, store, servers } = prepare(undefined, undefined, false);
  const board = host.teamTasks.board;
  const game = join(repo, "JellybeanUnity");
  mkdirSync(join(game, "Assets"), { recursive: true });
  mkdirSync(join(game, "Packages"));
  mkdirSync(join(game, "ProjectSettings"));
  writeFileSync(join(game, "Assets", "seed.txt"), "base");
  writeFileSync(join(repo, ".gitignore"), "JellybeanUnity/Assets/MagicWarrior/Tests/\n");
  writeFileSync(join(game, "Packages", "manifest.json"), "{}");
  writeFileSync(join(game, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Unity baseline");
  const base = git("rev-parse", "HEAD");
  let finishReview!: () => void;
  const reviewGate = new Promise<void>(resolve => { finishReview = resolve; });
  const inquiries: string[] = [];
  const fake = await startFakeAppServer({ script: async ctx => {
    const hash = /本次冻结提交 ([a-f0-9]{40})。/.exec(ctx.userText)?.[1];
    if (hash && ctx.userText.includes("【冻结版本增量复核】")) {
      inquiries.push(hash);
      await reviewGate;
      await ctx.agentMessage("隔离夹具与原断言均已核对。\nAMO_REVIEW_PASS " + hash);
    } else await ctx.agentMessage("夹具回合已结束。");
  } });
  servers.fakes.set("test", fake);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 2 } } }, request.botId);
  const later = { timeout: 25_000 };
  const playModeFile = "JellybeanUnity/Assets/MagicWarrior/Tests/Probe.cs";
  const probe = "namespace Fixture { public class Tests { [NUnit.Framework.Test] public void Play() {} [NUnit.Framework.Test] public void Extra() {} } }";
  const deliver = async (item: string, name: string, unityPlayModeTest?: string, conflict = false) => {
    const intake = await jobs.intake(item, { ...request, useWorktree: true, checkoutMode: "sparse" });
    expect(intake.checkoutMode).toBe("sparse");
    // This multi-card order predates lead-selected runners. Existing workers must still be able to finish.
    store.db.prepare("UPDATE plane_bot_jobs SET item_data=json_remove(item_data,'$.leadSelectsRunner') WHERE id=?").run(intake.jobId!);
    const rootTaskId = intake.rootTaskId!;
    const lead = await vi.waitFor(() => {
      const session = store.getSession(host.botLeads.currentTerm(rootTaskId)?.sessionId ?? "");
      expect(session?.status).toBe("idle");
      expect(store.findItems(session!.id, "turn")).toContainEqual(expect.objectContaining({ state: "completed" }));
      return session!;
    }, later);
    const task = { key: "first", title: name, firstMessage: name, permission: "workspace-write" as const, execution: { kind: "worktree" as const, baseCommit: intake.baseCommit!, sparsePaths: ["JellybeanUnity/Assets/seed.txt"] } };
    // 总主控的共享执行树 (2026-12-02): the lead reads in the job's sparse tree from approval; the first card adds its paths.
    expect(lead.cwd).toMatch(/[\\/]worktree$/);
    expect(existsSync(join(lead.cwd!, "JellybeanUnity", "Assets", "seed.txt"))).toBe(false);
    // Its instructions and first message agree: a card names the paths it needs that are not checked out yet.
    const said = JSON.stringify(fake.calls.filter((call) => call.method === "thread/start" || call.method === "turn/start"));
    expect(said).toContain("只在执行卡要用还没检出的路径时");
    expect(said).toContain("原执行卡可修复批准范围内的生产缺陷");
    expect(said).toContain("unity-plan");
    expect(said).not.toContain("派工时省略 execution");
    const parallel = name === "Second";
    const proposal = await proposeAsLead(host, store, lead.id, { summary: name, tasks: [task, { key: "second", title: "第二个执行任务", dependsOn: ["first"] },
      ...(parallel ? [{ key: "checker", title: "独立只读复核", permission: "read-only" as const, dependsOn: ["second"] }] : [])] });
    const worker = await vi.waitFor(() => {
      const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
      expect(session?.status).toBe("idle");
      return session!;
    }, later);
    expect(await host.sessions.forkOptions(worker.id)).toEqual({ permissionLocked: true, git: null });
    expect(worker.cwd).toBe(lead.cwd);
    expect(readFileSync(join(worker.cwd!, "JellybeanUnity", "Assets", "seed.txt"), "utf8")).toBe("base");
    expect(fake.calls).toContainEqual(expect.objectContaining({ method: "turn/start", params: expect.objectContaining({
      threadId: worker.runtimeRef, approvalPolicy: "never",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
    }) }));
    writeFileSync(join(worker.cwd!, "JellybeanUnity", "Assets", name + ".bytes"), Buffer.from(name));
    if (name === "Second") {
      const fixtures = join(worker.cwd!, "JellybeanUnity/Assets/MagicWarrior/Tests");
      mkdirSync(fixtures, { recursive: true });
      writeFileSync(join(fixtures, "Probe.cs"), probe);
      const paths = ["JellybeanUnity/Assets/MagicWarrior/Tests/Probe.cs"];
      expect(gitAt(worker.cwd!, "check-ignore", "--", ...paths)).toBe(paths[0]);
      // 2026-12-28: Coordinating leads never stage/commit Git directly; writable execution cards stage accepted files in independent worktrees.
      expect(amoToolsFor(host, { sessionId: lead.id }).some(t => t.name === "task_git")).toBe(false);
      const tool = amoToolsFor(host, { sessionId: worker.id }).find(t => t.name === "task_git")!;
      // A notification can be the last idle turn. Simulate the person's inquiry followed by explicit work.
      queueMessagePurpose(store, worker.id, "inquiry", false);
      expect((await tool.run({ action: "stage", paths, force: true })).isError).toBe(true);
      queueMessagePurpose(store, worker.id, "work", false);
      const result = await tool.run({ action: "stage", paths, force: true });
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      expect(gitAt(worker.cwd!, "diff", "--cached", "--name-only")).toBe(paths[0]);
      expect((await tool.run({ action: "commit", paths, message: "forbidden" })).isError).toBe(true);
      expect(git("diff", "--cached", "--name-only")).toBe("");
    }
    if (unityPlayModeTest) {
      const evidence = { isolation: "内存夹具", diffReview: "已核对差异" };
      const row = { criterion: "静态证据", status: "unverified" as const, detail: "未核对", testEvidence: evidence };
      expect(() => host.orchestration.submit(worker.id, name, "待验证", { acceptanceChecks: [row] })).toThrow(/测试项尚未通过/);
      expect(() => host.orchestration.submit(worker.id, name, "待验证", { acceptanceChecks: [{ ...row, deferTo: "shared" }] })).toThrow(/playModeFile/);
      expect(host.orchestration.results(worker.taskId!)).toEqual([]);
      writeFileSync(join(worker.cwd!, playModeFile), probe + " // revised");
      const tool = amoToolsFor(host, { sessionId: worker.id }).find(t => t.name === "task_git")!;
      const retry = await tool.run({ action: "stage", paths: [playModeFile] });
      expect(JSON.stringify(retry.content)).toContain("无需重复暂存");
      expect(gitAt(worker.cwd!, "show", ":" + playModeFile)).toBe(probe);
      stageProbeMetas(worker.cwd!, playModeFile);
    }
    const leaf = host.orchestration.submit(worker.id, name, "核对自己的二进制文件", {
      ...(unityPlayModeTest && { testScope: "dynamic-ui", playModeFile, playModeMethod: unityPlayModeTest }),
      acceptanceChecks: unityPlayModeTest
        ? [{ criterion: "游戏场景加载后能显示工单指定内容", status: "unverified", deferTo: "shared-unity", detail: "等主控提交候选后由 Host 运行", ...(parallel && { videoStep: "加载主界面" }),
          testEvidence: { isolation: "内存夹具", diffReview: "核对新增文件", binding: { entry: "Panel.Bind", samples: [] } } }]
        : [{ criterion: `完成 ${name}`, status: "verified", detail: "核对自己的二进制文件" }],
    });
    if (unityPlayModeTest) {
      expect(leaf.earlyUnity).toBeUndefined();
      expect(host.orchestration.results(leaf.taskId).at(-1)).toMatchObject({ id: leaf.id, state: "submitted" });
      const notices = JSON.parse(store.getKv("orchestration.outbox")!.value) as { resultId?: string; text: string }[];
      expect(notices.filter((notice) => notice.resultId === leaf.id && notice.text.includes("总主控提交候选后运行"))).toHaveLength(1);
    }
    host.orchestration.review(lead.id, leaf.id, true, "通过");
    const second = await vi.waitFor(() => {
      const session = store.listSessions({ taskId: proposal.created![1]!.taskId })[0];
      expect(session?.status).toBe("idle");
      expect(store.findItems(session!.id, "turn", {}).some((turn) => turn.type === "turn" && turn.state === "completed")).toBe(true);
      return session!;
    }, later);
    expect(second.cwd).toBe(worker.cwd);
    writeFileSync(join(second.cwd!, "JellybeanUnity", "Assets", name + "-second.bytes"), Buffer.from(name));
    if (conflict) {
      writeFileSync(join(second.cwd!, "JellybeanUnity", "Assets", "seed.txt"), "worker change");
      writeFileSync(join(game, "Assets", "seed.txt"), "developer change");
      git("add", "--", "JellybeanUnity/Assets/seed.txt");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "conflicting development change");
      git("push", "--quiet", "origin", "main");
    }
    const next = host.orchestration.submit(second.id, "第二张卡完成", "验证共享执行目录", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    host.orchestration.review(lead.id, next.id, true, "通过");
    const reviewIds: string[] = [];
    const unityReviewTaskId = proposal.created![2]?.taskId;
    if (unityReviewTaskId) {
      const reviewer = await vi.waitFor(() => {
        const s = store.listSessions({ taskId: unityReviewTaskId })[0];
        expect(s?.status).toBe("idle");
        expect(host.tasks.hasStartingSession(unityReviewTaskId)).toBe(false);
        expect(store.findItems(s!.id, "turn", { state: "completed" })).toHaveLength(1);
        return s!;
      }, later);
      const checked = host.orchestration.submit(reviewer.id, "核对上一版", "已核对源码和测试", { acceptanceChecks: [{ criterion: "核对入口", status: "verified", detail: "确认测试隔离" }] });
      host.orchestration.review(lead.id, checked.id, true, "已核对");
      reviewIds.push(checked.id);
    }
    if (name === "First") {
      // The lead accepts the implementation but ends without a submission, as with a tool script syntax error.
      const recoveries = () => store.findItems(lead.id, "user", {}).filter((item) => item.id.startsWith("plane-bot-lead-summary:"));
      await vi.waitFor(async () => {
        expect(recoveries()).toHaveLength(1);
        const recovery = recoveries()[0];
        expect(recovery).toMatchObject({ type: "user", text: expect.stringContaining("本轮修正并重试") });
        expect(recovery).toMatchObject({ text: expect.stringContaining('amo_guide({section:"unity-submit"})') });
        expect(recovery).not.toMatchObject({ text: expect.stringMatching(/首次派卡|开工时已建好|unityPlayModeTest|AMO_UNITY_RUN_READY|frame-index/) });
        const view = await jobs.forTask(rootTaskId);
        expect(view).toMatchObject({ state: "failed", error: expect.stringContaining("仍未提交 Unity 验收候选") });
      }, later);
      host.publish({ type: "session.upserted", session: store.getSession(lead.id)! });
      expect(recoveries()).toHaveLength(1);
      expect(host.orchestration.results(rootTaskId)).toEqual([]);
      const tools = amoToolsFor(host, { sessionId: lead.id });
      const plan = await tools.find(t => t.name === "team_unity_verification")!.run({ action: "plan", checks: ["source"] });
      expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ launches: 0, orderTiming: { startedAt: expect.any(String), elapsedMs: expect.any(Number) }, fixtures: { target: base, source: "gitignore",
        fixturePaths: ["JellybeanUnity/Assets/MagicWarrior/Tests"] } });
      const submit = tools.find(t => t.name === "task_submit_result")!;
      const incomplete = { summary: "只有静态结论", verification: "已检查源码", acceptanceChecks: [{ criterion: "核对实现", status: "verified", detail: "静态检查通过" }] };
      const missing = await submit.run(incomplete);
      expect(missing.isError).toBe(true);
      expect(missing.content[0]?.text).toContain("team_unity_verification");
      expect((await submit.run({ ...incomplete, unityPlayModeTest: "Fixture.Tests.Absent" })).content[0]?.text).toContain("playModeFile");
      expect(host.orchestration.results(rootTaskId)).toEqual([]);
    }
    const acceptanceChecks = [{ criterion: "游戏场景加载后能显示工单指定内容", status: "unverified" as const, detail: "等待共享项目运行" }];
    if (unityPlayModeTest) {
      expect(() => host.orchestration.submit(lead.id, name, "漏项", { acceptanceChecks: [{ ...acceptanceChecks[0]!, status: "verified" }], unityPlayModeTest })).toThrow(/不能提前/);
      expect(() => host.orchestration.submit(lead.id, name, "无用例", { acceptanceChecks })).toThrow(/unityPlayModeTest/);
      expect(() => host.orchestration.submit(lead.id, name, "携带旧交付", {
        acceptanceChecks, unityPlayModeTest, playModeFile, playModeCheckCount: 1, prerequisiteResultIds: ["revoked-result", next.id],
      })).toThrow(/前置交付 revoked-result/);
      expect(host.orchestration.results(rootTaskId)).toEqual([]);
    }
    if (unityPlayModeTest) expect(() => host.orchestration.submit(lead.id, name, "缺少源文件", { acceptanceChecks, unityPlayModeTest })).toThrow(/playModeFile/);
    if (unityPlayModeTest) expect(() => host.orchestration.submit(lead.id, name, "输出数量错误", { acceptanceChecks, unityPlayModeTest, playModeFile, playModeCheckCount: 2 })).toThrow(/playModeCheckCount/);
    if (parallel) expect(() => host.orchestration.submit(lead.id, name, "不允许自己复核", { acceptanceChecks, unityPlayModeTest, unityReviewTaskId: worker.taskId!, playModeFile, playModeCheckCount: 1 })).toThrow(/只读卡/);
    if (unityPlayModeTest) expect(() => host.orchestration.submit(lead.id, name, "重复主用例", {
      acceptanceChecks, unityPlayModeTest, unityAdditionalTests: [unityPlayModeTest], playModeFile, playModeCheckCount: 1,
    })).toThrow(/重复/);
    const result = await vi.waitFor(() => host.orchestration.submit(lead.id, name, "等待隔离工程运行", { acceptanceChecks, unityPlayModeTest, unityReviewTaskId, ...(unityPlayModeTest && { unityAdditionalTests: ["Fixture.Tests.Extra"], unityReuse: { sampleVersion: "v1", environment: "isolated" }, playModeFile, playModeCheckCount: 1 }) }), later);
    expect(result.worktrees).toHaveLength(1);
    if (name === "Second") {
      // A command started just after submission. The lead stays idle when it settles,
      // so no new session event, board refresh or Host restart should be required.
      const createdAt = new Date().toISOString();
      const block = store.appendItem({ type: "background", id: "freeze-block", sessionId: lead.id, taskId: "freeze-check",
        state: "running", command: "git status", startedAt: createdAt, createdAt });
      if (block.type !== "background") throw new Error("missing command");
      host.publish({ type: "item.appended", item: block });
      await vi.waitFor(async () => {
        const review = (await jobs.forTask(rootTaskId))?.originalReview;
        expect(review?.state).toBe("blocked");
        expect(review?.message).toContain("执行任务仍在工作");
      }, later);
      expect(host.unity!.reviews.latestRun(intake.jobId!, rootTaskId, result.id)).toBeUndefined();
      const settled = store.replaceItem({ ...block, state: "completed", endedAt: new Date().toISOString() });
      host.publish({ type: "item.updated", item: settled });
      host.publish({ type: "item.updated", item: settled });
      await vi.waitFor(() => expect(host.unity!.reviews.latestRun(intake.jobId!, rootTaskId, result.id)).toBeDefined(), later);
    }
    expect(result.planeWorkerResultIds).toEqual([leaf.id, next.id, ...reviewIds].sort());
    expect(result.planeBotVerification).toEqual({});
    if (unityPlayModeTest) expect(result.acceptanceChecks).toMatchObject([{ deferTo: "shared-unity", deferredFrom: [{ resultId: leaf.id, index: 0 }], testEvidence: { binding: { entry: "Panel.Bind" } } }]);
    await expect(jobs.verifyUnityByBot(second.id, { action: "status" })).rejects.toThrow();
    const review = await vi.waitFor(async () => {
      const view = await jobs.forTask(rootTaskId);
      expect(view?.originalReview?.state).toBe(conflict ? "blocked" : "ready");
      if (conflict) expect(view?.originalReview?.message).toContain("冲突");
      return view!.originalReview!;
    }, later);
    expect(review.selfTest).toBeUndefined();
    if (!conflict) expect(review.unity).toMatchObject({ usesSharedRunner: true, requiresVisual: true, botVerification: true, projectDirectory: "JellybeanUnity" });
    expect(() => host.orchestration.reviewByUser(rootTaskId, result.id, true, "通过")).toThrow("生成验收文档");
    await expect(jobs.originalReview(rootTaskId, { action: "switch", resultId: result.id, commit: review.commit! })).rejects.toThrow("共享 Unity 验收");
    if (!conflict) await expect(jobs.originalReview(rootTaskId, { action: "self-test", resultId: result.id, commit: review.commit! })).rejects.toThrow("共享 Unity 验收");
    return { rootTaskId, leadId: lead.id, second, topicId: intake.topicId!, id: item, jobId: intake.jobId!, resultId: result.id, leafId: leaf.id, commit: review.commit! };
  };
  const a = await deliver(itemId, "First");
  // Poll persisted run state before reading the board view, which also resolves Git worktrees and review refs.
  const waitForRun = (job: Pick<typeof a, "jobId" | "rootTaskId" | "resultId" | "commit">, state: string) =>
    vi.waitFor(() => expect(host.unity!.reviews.latestRun(job.jobId, job.rootTaskId, job.resultId, job.commit)?.state).toBe(state), later);
  const launches: string[] = [];
  const phase = (path: string, value: import("../unity/shared-process.js").UnityProcessState) =>
    writeFileSync(join(path, "status.json"), JSON.stringify(value));
  const evidencePng = Buffer.from(TINY_PNG_BASE64, "base64");
  // The second ticket checks three indexed frames and retries the GIF upload. The repaired first ticket has one PNG.
  const evidenceGif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAAHAAAALAAAAAABAAEAAAICRAEAIfkEAAcAAAAsAAAAAAEAAQAAAgJMAQAh+QQABwAAACwAAAAAAQABAAACAkQBADs=", "base64");
  const sequenceEvidence = {
    nunitPassed: true, logVerified: false, image: "png" as const, completion: false, assertions: { complete: true, count: 1, passed: true },
  };
  Object.assign(host.unity!.reviews, { startProcess: (path: string) => {
    launches.push(path);
    writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid }));
    phase(path, { state: "recording", editorPid: process.pid });
  } });
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "isolated runner fixture; no GUI");
  vi.spyOn(host.unity!.reviews, "botEditor").mockReturnValue(editor);
  const startCheck = { action: "start" as const, method: "Fixture.Play", buildTarget: "android" as const };
  // 2026-12-02: the person asks the lead to retry in an ordinary work turn. Its own turn does not block the start or make
  // the run stale, while the person's acceptance still waits for the lead to be idle.
  queueMessagePurpose(store, a.leadId, "work", false);
  startTurnPurpose(store, a.leadId, "turn-retry-unity");
  host.publish({ type: "session.upserted", session: store.updateSession(a.leadId, { status: "running" }) });
  expect(() => host.orchestration.assertUserAcceptance(a.rootTaskId, a.resultId)).toThrow("执行任务仍在工作");
  expect(() => host.orchestration.assertUserAcceptance(a.rootTaskId, a.resultId, a.leadId)).not.toThrow();
  await expect(jobs.verifyUnityByBot(a.leadId, { ...startCheck, method: "UnityTests.PlayMode.Fixture.Removed.Test" })).rejects.toThrow("冻结版本中未找到");
  expect(launches).toHaveLength(0);
  const aRun = await jobs.verifyUnityByBot(a.leadId, startCheck) as { runId: string };
  expect(await jobs.verifyUnityByBot(a.leadId, startCheck)).toMatchObject(aRun);
  const b = await deliver(otherItemId, "Second", "Fixture.Tests.Play");
  const planner = amoToolsFor(host, { sessionId: b.leadId }).find(t => t.name === "team_unity_verification")!;
  const plan = await planner.run({ action: "plan", checks: ["test"], method: "Fixture.Tests.Play", additionalTests: ["Fixture.Tests.Extra"] });
  expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ launches: 0, target: "order", shared: { mode: "visual", plannedLaunches: 1,
    submissionFields: { unityPlayModeTest: "Fixture.Tests.Play", unityAdditionalTests: ["Fixture.Tests.Extra"] } } });
  expect((await planner.run({ action: "start", method: "UnityTests.PlayMode.Fixture.Tests.Play", additionalTests: ["Other.Test.Extra"] })).isError).toBe(true);
  await waitForRun(b, "queued");
  await vi.waitFor(() => expect(inquiries).toEqual([b.commit]), later);
  await vi.waitFor(async () => expect((await jobs.forTask(b.rootTaskId))?.activity?.workers).toContainEqual(
    expect.objectContaining({ title: "独立只读复核", readOnly: true, stage: "observe" })), later);
  const bQueued = await vi.waitFor(async () => {
    const status = await jobs.verifyUnityByBot(b.leadId, { action: "status" }) as { method: string; outcome?: { id: string; state: string } };
    expect(status).toMatchObject({ method: "UnityTests.PlayMode.Fixture.Tests.Play", outcome: { state: "queued", position: 1, sourcePreflight: "checked", waitReason: "checkout", timings: { preflightWaitMs: expect.any(Number), preflightMs: expect.any(Number) } } });
    return { runId: status.outcome!.id };
  }, later);
  await expect(jobs.verifyUnityByBot(b.leadId, startCheck)).rejects.toThrow("这版交付固定的 PlayMode 测试");
  await waitForRun(a, "recording");
  const active = await vi.waitFor(async () => {
    const view = (await jobs.forTask(a.rootTaskId))?.originalReview?.unity;
    expect(view?.current?.state).toBe("recording");
    return view!.current!;
  }, later);
  host.publish({ type: "session.upserted", session: store.updateSession(a.leadId, { status: "idle" }) });
  expect((await jobs.forTask(b.rootTaskId))?.originalReview?.unity).toMatchObject({ position: 1, occupant: { item: "DEMO-3" } });
  expect(launches).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(launches[0]!, "launch.json"), "utf8")).buildTarget).toBe("android");
  const residue = join(active.project!, "Logs", "editor-residue.txt");
  mkdirSync(dirname(residue), { recursive: true });
  writeFileSync(residue, "left by the first isolated runner");
  // Known editor output is archived before each candidate. A nonempty Editor lock must still block cleanup and launch.
  const editorLock = join(active.project!, "Temp", "UnityLockfile");
  mkdirSync(join(active.project!, "Temp"), { recursive: true });
  writeFileSync(editorLock, "fixture editor still owns this project");
  writeFileSync(join(launches[0]!, "editor.log"), 'AMO_UNITY_CHECK {"index":1,"passed":false,"observed":"实际游戏中没有显示目标内容"}\nAMO_UNITY_RUN_COMPLETE\n');
  phase(launches[0]!, { state: "failed", message: "场景断言失败，未生成回放" });
  await waitForRun(b, "failed");
  await vi.waitFor(async () => expect(await jobs.verifyUnityByBot(b.leadId, { action: "status" })).toMatchObject({ outcome: {
    id: bQueued.runId, state: "failed", failureStage: "environment", checks: [],
  } }), later);
  expect(launches).toHaveLength(1);
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "report", runId: bQueued.runId, passed: false, verdict: "环境受阻" })).rejects.toThrow("已保留候选");
  const environmentAlert = (await jobs.attention()).find((job) => job.rootTaskId === b.rootTaskId);
  expect(environmentAlert?.unityEnvironment?.runId).toBe(bQueued.runId);
  expect(environmentAlert?.unityFailure).toBeUndefined();
  expect(host.orchestration.results(b.rootTaskId).at(-1)).toMatchObject({ id: b.resultId, state: "submitted" });
  expect(store.listTopicDocs(b.topicId)).toEqual([]);
  expect(existsSync(residue)).toBe(true);
  rmSync(editorLock);
  const bRun = await jobs.verifyUnityByBot(b.leadId, { ...startCheck, method: "UnityTests.PlayMode.Fixture.Tests.Play" }) as { runId: string };
  expect(bRun.runId).not.toBe(bQueued.runId);
  expect((await jobs.attention()).find((job) => job.rootTaskId === b.rootTaskId)?.unityEnvironment).toBeUndefined();
  await vi.waitFor(() => expect(launches, JSON.stringify(host.unity!.reviews.latestRun(b.jobId, b.rootTaskId, b.resultId))).toHaveLength(2), later);
  const current = JSON.parse(readFileSync(join(launches[1]!, "launch.json"), "utf8"));
  expect(current.cwd).toBe(active.project);
  expect(current.cwd).toMatch(/[\\/]worktree[\\/]JellybeanUnity$/);
  expect(current.commit).toBe(b.commit);
  expect(current.method).toBe("UnityTests.PlayMode.Fixture.Tests.Play");
  expect(current.additionalTests).toEqual(["Fixture.Tests.Extra"]);
  expect(current.expectedChecks).toBe(1);
  expect(existsSync(residue)).toBe(false);
  expect(readFileSync(join(current.cwd, "Assets", "Second.bytes"), "utf8")).toBe("Second");
  expect(readFileSync(join(current.cwd, "Assets", "Second-second.bytes"), "utf8")).toBe("Second");
  expect(readFileSync(join(current.cwd, "Assets/MagicWarrior/Tests/Probe.cs"), "utf8")).toBe(probe + " // revised");
  writeFileSync(join(launches[1]!, "runtime.gif"), evidenceGif);
  writeFileSync(join(launches[1]!, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t32\t0\n1\t36\t0.066667\n2\t40\t0.133333\n");
  const samples = [{ input: "1", expected: "实际游戏中显示了目标内容", display: "实际游戏中显示了目标内容" }, { input: "2", expected: "另一项", display: "另一项" }];
  const observed = JSON.stringify({ entry: "Panel.Bind", samples });
  writeFileSync(join(launches[1]!, "editor.log"), "AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK " + JSON.stringify({ index: 1, passed: true, observed }) + "\nAMO_UNITY_RUN_COMPLETE\n");
  phase(launches[1]!, { state: "ready", image: "gif", evidence: { ...sequenceEvidence, image: "gif" },
    visualAudit: { frames: 3, changes: "Bg==", warnings: [] } });
  await waitForRun(b, "ready");
  await vi.waitFor(async () => expect((await jobs.forTask(b.rootTaskId))?.originalReview?.evidenceSource).toBe("unity"), later);
  expect((await jobs.forTask(b.rootTaskId))?.delivery?.acceptanceChecks?.[0]?.status).toBe("unverified");
  expect((await jobs.forTask(a.rootTaskId))?.originalReview?.evidenceSource).toBeUndefined();
  expect(await jobs.verifyUnityByBot(a.leadId, { action: "status" })).toMatchObject({ outcome: {
    state: "failed", checks: [{ passed: false, observed: "实际游戏中没有显示目标内容" }],
  } });
  expect(await jobs.verifyUnityByBot(a.leadId, { action: "log", runId: aRun.runId, file: "log", query: "实际游戏中没有显示" })).toMatchObject({
    runId: aRun.runId, file: "log", matchedLines: 1, content: expect.stringContaining("L1:"),
  });
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "log", runId: aRun.runId, file: "log" })).rejects.toThrow(/找不到/);
  await expect(jobs.verifyUnityByBot(a.leadId, { action: "report", runId: aRun.runId, passed: true, verdict: "误判" })).rejects.toThrow("实测通过全部");
  await expect(jobs.verifyUnityByBot(a.leadId, { action: "report", runId: aRun.runId, passed: false, verdict: "错误路径", repairPaths: ["../outside"] })).rejects.toThrow("相对于 Git 根目录");
  await expect(jobs.verifyUnityByBot(a.leadId, { action: "report", runId: aRun.runId, passed: false, verdict: "填写了实际不存在的路径",
    repairPaths: ["JellybeanUnity/Assets/wrong/First.bytes"] })).rejects.toThrow("冻结提交中找不到");
  expect(store.listTopicDocs(a.topicId)).toEqual([]);
  expect(host.orchestration.results(a.rootTaskId).at(-1)).toMatchObject({ id: a.resultId, state: "submitted" });
  await expect(jobs.verifyUnityByBot(a.leadId, { action: "report", runId: aRun.runId, passed: false, verdict: "场景缺少目标内容，退回原执行树", repairPaths: ["JellybeanUnity/Assets/First.bytes"] }))
    .resolves.toMatchObject({ repairPaths: ["JellybeanUnity/Assets/First.bytes"], failureSignature: expect.any(String) });
  expect(host.orchestration.results(a.rootTaskId).at(-1)).toMatchObject({ state: "returned" });
  expect(await jobs.forTask(a.rootTaskId)).toMatchObject({ unityFailure: { runId: aRun.runId } });
  await vi.waitFor(() => {
    expect(store.findItems(a.leadId, "user", {}).filter((item) => item.type === "user" && item.text.includes("【Studio 自动继续 Unity 返工】"))).toHaveLength(1);
  }, later);
  expect(store.listTopicDocs(a.topicId)[0]?.body).toContain("实际游戏中没有显示目标内容");
  // Resubmitting the exact same Git tree after a reported failure must block duplicate Unity queuing.
  const duplicateResubmit = host.orchestration.submit(a.leadId, "原样重复提交", "未改动代码", {
    acceptanceChecks: [{ criterion: "游戏场景加载后能显示工单指定内容", status: "unverified", detail: "等待共享项目运行" }],
  });
  await vi.waitFor(async () => expect((await jobs.forTask(a.rootTaskId))?.originalReview).toMatchObject({ resultId: duplicateResubmit.id, state: "ready" }), later);
  await expect(jobs.verifyUnityByBot(a.leadId, startCheck)).rejects.toThrow("已停止重复排队");
  const noMatchingTree = vi.spyOn(host.unity!.reviews, "sameTreeFailedRun").mockReturnValueOnce(undefined);
  try { await expect(jobs.verifyUnityByBot(a.leadId, startCheck)).rejects.toThrow("返工文件没有变化"); }
  finally { noMatchingTree.mockRestore(); }
  const runHistory = store.getKv("plane-unity.runs")!.value;
  const earlierRunId = "00000000-0000-4000-8000-000000000401", earlierResultId = "earlier-unity-failure";
  const failedRun = JSON.parse(runHistory).find((entry: { id: string }) => entry.id === aRun.runId);
  const failedReceipt = JSON.parse(store.getKv(`plane-unity.bot-report:${a.jobId}:${a.resultId}:${a.commit}`)!.value);
  const earlierReceiptKey = `plane-unity.bot-report:${a.jobId}:${earlierResultId}:${a.commit}`;
  store.setKv(earlierReceiptKey, JSON.stringify({ ...failedReceipt, runId: earlierRunId }));
  store.setKv("plane-unity.runs", JSON.stringify([{ ...failedRun, id: earlierRunId, resultId: earlierResultId, recipe: undefined }, ...JSON.parse(runHistory)]));
  const differentTree = vi.spyOn(host.unity!.reviews, "sameTreeFailedRun").mockReturnValueOnce(undefined);
  const changedRepair = vi.spyOn(host.unity!.reviews, "hasRepairChange").mockReturnValueOnce(true);
  try { await expect(jobs.verifyUnityByBot(a.leadId, startCheck, true)).rejects.toThrow("连续两轮复现同一组失败"); }
  finally {
    differentTree.mockRestore();
    changedRepair.mockRestore();
    store.setKv("plane-unity.runs", runHistory);
    store.db.prepare("DELETE FROM kv WHERE key = ?").run(earlierReceiptKey);
  }
  expect(launches).toHaveLength(2);
  // Once the lead goes idle with no active Unity run after the grace window, the job must stop showing "executing".
  const nowIso = new Date().toISOString();
  store.appendItem({ id: "turn-stalled-unity", sessionId: a.leadId, type: "turn", turnId: "turn-stalled-unity", state: "completed", startedAt: nowIso, endedAt: nowIso, createdAt: nowIso });
  jobs.managedIdleGraceMs = 0;
  try {
    expect(await jobs.forTask(a.rootTaskId)).toMatchObject({ state: "failed", error: expect.stringContaining("共享 Unity 验收") });
    host.sessions.inbox.pause(a.leadId);
    expect(await jobs.forTask(a.rootTaskId)).toMatchObject({ state: "paused" });
    host.sessions.inbox.resume(a.leadId);
    // Also cover the TALUO-43 scenario: root moved back to doing while both lead and workers sit idle.
    host.tasks.updateTask(a.rootTaskId, { column: "doing" });
    expect(await jobs.forTask(a.rootTaskId)).toMatchObject({ state: "failed", error: expect.stringContaining("主控与执行任务均已空闲") });
    expect((await jobs.attention()).find((row) => row.rootTaskId === a.rootTaskId)).toMatchObject({ state: "failed" });
  } finally {
    jobs.managedIdleGraceMs = 15_000;
  }

  // A bad receipt saved by the old Host must not make the corrected, already-frozen delivery unusable.
  const aReceiptKey = `plane-unity.bot-report:${a.jobId}:${a.resultId}:${a.commit}`;
  const wrong = ["JellybeanUnity/Assets/wrong/First-second.bytes"];
  const historicDoc = store.getTopicDoc(failedReceipt.docId)!;
  const retryName = "Fixture.Repair.Retest", method = "UnityTests.PlayMode." + retryName;
  store.setKv(aReceiptKey, JSON.stringify({ ...failedReceipt, repairPaths: wrong }));
  store.setKv("plane-unity.runs", JSON.stringify(JSON.parse(runHistory).map((entry: { id: string }) =>
    entry.id === aRun.runId ? { ...entry, method } : entry)));
  host.tasks.updateTask(a.second.taskId!, { column: "doing" });
  const fixedPath = "JellybeanUnity/Assets/First-second.bytes";
  writeFileSync(join(a.second.cwd!, fixedPath), "repair is present");
  const fixedWorker = host.orchestration.submit(a.second.id, "修复文件已更新", "按批准范围修改", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(a.leadId, fixedWorker.id, true, "核对生产修复");
  const repaired = await vi.waitFor(() => host.orchestration.submit(a.leadId, "已修复待复测", "核对实际差异", {
    unityPlayModeTest: retryName, acceptanceChecks: [{ criterion: "游戏场景内容", status: "unverified", detail: "等待复测" }],
  }), later);
  const frozenRepair = await vi.waitFor(async () => {
    const view = await jobs.forTask(a.rootTaskId);
    expect(view).toMatchObject({ state: "failed", error: expect.stringContaining("返工文件没有变化") });
    expect(host.orchestration.results(a.rootTaskId).at(-1)).toMatchObject({ id: repaired.id, state: "returned" });
    expect(view!.originalReview?.commit).toBeTruthy();
    return view!.originalReview!.commit!;
  }, later);
  expect(launches).toHaveLength(2);
  jobs["resumeJobs"](true);
  const repairNoticeId = `plane-unity-repair-paths:${repaired.id}:${a.leadId}`;
  await vi.waitFor(() => expect(store.getItem(repairNoticeId)).toMatchObject({ type: "user", text: expect.stringContaining("action=correct-repair-paths") }), later);
  jobs["resumeJobs"](true);
  expect(store.findItems(a.leadId, "user", {}).filter((item) => item.id === repairNoticeId)).toHaveLength(1);
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "correct-repair-paths", runId: aRun.runId, repairPaths: [fixedPath] })).rejects.toThrow("当前工单批准范围");
  const correction = amoToolsFor(host, { sessionId: a.leadId }).find((tool) => tool.name === "team_unity_verification")!;
  const args = { action: "correct-repair-paths", runId: aRun.runId, repairPaths: [fixedPath] };
  expect((await correction.run(args)).isError).not.toBe(true);
  expect((await correction.run(args)).isError).not.toBe(true);
  const corrected = JSON.parse(store.getKv(aReceiptKey)!.value);
  expect(corrected).toMatchObject({ runId: aRun.runId, docId: historicDoc.id, passed: false, repairPaths: wrong,
    repairPathCorrections: [{ repairPaths: [fixedPath], newRepairPaths: [], sessionId: a.leadId }] });
  expect(corrected.repairPathCorrections).toHaveLength(1);
  expect(store.getTopicDoc(historicDoc.id)?.body).toBe(historicDoc.body);
  await vi.waitFor(() => expect(launches).toHaveLength(3), later);
  const recoveredSpec = JSON.parse(readFileSync(join(launches[2]!, "launch.json"), "utf8"));
  expect(recoveredSpec).toMatchObject({ commit: frozenRepair, method });
  expect(host.orchestration.results(a.rootTaskId).at(-1)).toMatchObject({ id: repaired.id, state: "submitted" });
  writeFileSync(join(launches[2]!, "runtime.png"), evidencePng);
  writeFileSync(join(launches[2]!, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"修复通过"}\nAMO_UNITY_RUN_COMPLETE\n');
  phase(launches[2]!, { state: "ready", image: "png", evidence: sequenceEvidence });
  await waitForRun({ ...a, resultId: repaired.id, commit: frozenRepair }, "ready");
  const recoveredRun = await vi.waitFor(async () => {
    const status = await jobs.verifyUnityByBot(a.leadId, { action: "status" }) as { outcome?: { id: string; state: string } };
    expect(status.outcome?.state).toBe("ready");
    expect(status).toMatchObject({ imagePath: join(launches[2]!, "runtime.png"), outcome: { frameCount: 1, image: "png" } });
    return status.outcome!.id;
  }, later);
  await jobs.verifyUnityByBot(a.leadId, { action: "report", runId: recoveredRun, passed: true, verdict: "修复候选实测通过" });
  expect(await jobs.forTask(a.rootTaskId)).toMatchObject({ state: "review", delivery: { resultId: repaired.id } });

  expect(() => host.orchestration.reviewByUser(b.rootTaskId, b.resultId, true, "只有图片")).toThrow("生成验收文档");
  const scope = await jobs.verifyUnityByBot(b.leadId, { action: "status" });
  expect(scope).toMatchObject({ fixtureScope: expect.stringContaining("3 个验收专用文件") });
  expect(scope).toMatchObject({ incrementalReview: { state: "waiting" } });
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "report", runId: bRun.runId, passed: true, verdict: "缺复核" })).rejects.toThrow(/增量复核尚未通过/);
  expect(store.listTopicDocs(b.topicId)).toHaveLength(0);
  finishReview();
  await vi.waitFor(async () => expect(await jobs.verifyUnityByBot(b.leadId, { action: "status" })).toMatchObject({ incrementalReview: { state: "passed", summary: "隔离夹具与原断言均已核对。" } }), later);
  expect(inquiries).toEqual([b.commit]);
  expect(scope).toMatchObject({ imagePath: join(launches[1]!, "runtime.gif"), videoSteps: [{ index: 1, step: "加载主界面" }], outcome: { frameCount: 3, image: "gif" } });
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "report", runId: bRun.runId, passed: true, verdict: "没有帧段" })).rejects.toThrow(/videoRanges/);
  await jobs.verifyUnityByBot(b.leadId, { action: "report", runId: bRun.runId, passed: true, verdict: "游戏实测符合完成条件",
    videoRanges: [{ index: 1, first: 0, last: 2, observed: "场景出现目标内容" }] });
  expect(store.listTopicDocs(b.topicId)[0]?.body).toContain("加载主界面 · 第 0–2 帧");
  await expect(jobs.verifyUnityByBot(b.leadId, { action: "start", method: "UnityTests.PlayMode.Fixture.Tests.Play" })).rejects.toThrow("已出具验收报告");
  expect(store.listTopicDocs(b.topicId)[0]?.body).toContain("隔离夹具与原断言均已核对。");
  expect(store.listTopicDocs(b.topicId)[0]?.body).toContain("正式接入时会排除验收专用文件的改动");
  expect(store.listTopicDocs(b.topicId)[0]?.body).toContain("实际游戏中显示了目标内容");
  expect((await jobs.forTask(b.rootTaskId))?.originalReview?.unity?.botReport?.passed).toBe(true);
  const docId = store.listTopicDocs(b.topicId)[0]!.id;
  const verifiedChecks = [{ criterion: "游戏场景加载后能显示工单指定内容", status: "verified", videoStep: "加载主界面", deferredFrom: [{ resultId: b.leafId, index: 0 }],
    testEvidence: { isolation: "内存夹具", diffReview: "核对新增文件", binding: { entry: "Panel.Bind", samples } },
    detail: "共享验收实测\n\n测试隔离　内存夹具\n\n差异检查　核对新增文件\n\n正式绑定入口　Panel.Bind\n\n输入 1 → 预期 实际游戏中显示了目标内容 → 实际显示 实际游戏中显示了目标内容\n\n输入 2 → 预期 另一项 → 实际显示 另一项" }];
  expect((await jobs.forTask(b.rootTaskId))?.delivery?.acceptanceChecks).toEqual(verifiedChecks);
  expect(host.orchestration.results(b.rootTaskId).at(-1)).toMatchObject({
    state: "submitted", planeBotVerification: { documentId: docId },
    acceptanceChecks: [{ status: "unverified", detail: "等待共享项目运行\n\n待正式验证　随共享候选运行\n\n测试隔离　内存夹具\n\n差异检查　核对新增文件\n\n正式绑定入口　Panel.Bind" }],
  });
  await expect(jobs.verifiedUnityChecks(b.rootTaskId, a.resultId, docId)).resolves.toBeUndefined();
  await expect(jobs.verifiedUnityChecks(b.rootTaskId, b.resultId, "another-document")).resolves.toBeUndefined();
  const receiptKey = `plane-unity.bot-report:${b.jobId}:${b.resultId}:${b.commit}`;
  const legacyReceipt = JSON.parse(store.getKv(receiptKey)!.value);
  delete legacyReceipt.acceptanceChecks;
  store.setKv(receiptKey, JSON.stringify(legacyReceipt));
  await expect(jobs.verifiedUnityChecks(b.rootTaskId, b.resultId, docId)).resolves.toEqual(verifiedChecks);
  expect(git("rev-parse", "HEAD")).toBe(base);
  await host.internalPlugins.change("orders", { action: "configure", preferences: { sessionTool: false, autoRefresh: false, deliveryReport: true } });
  const finish = vi.spyOn(board, "finishPlaneBotItem").mockResolvedValue("unity-review-comment");
  const attemptKey = `plane-bot.writeback-attempt:${b.rootTaskId}`;
  const picturePaths: string[] = [];
  jobs.writebackRetryDelaysMs = [30, 30];
  finish.mockImplementationOnce(async ({ image }) => {
    picturePaths.push(image!.media().path);
    throw new HostError("runtime_error", "模拟上传回执丢失");
  }).mockImplementationOnce(async ({ beforeSubmit }) => {
    beforeSubmit();
    throw new HostError("runtime_error", "模拟摘要回执丢失");
  });
  const origin = seedOrigin(git);
  git("switch", "-c", "feature-in-progress");
  gitAt(origin, "config", "receive.denyCurrentBranch", "refuse");
  gitAt(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  gitAt(origin, "config", "core.bare", "false");
  await expect(jobs.originalReview(b.rootTaskId, { action: "integrate", resultId: b.resultId, commit: b.commit })).rejects.toThrow("推送");
  expect(host.orchestration.results(b.rootTaskId).at(-1)?.state).toBe("submitted");
  expect(() => host.orchestration.reviewByUser(b.rootTaskId, b.resultId, true, "仅标记通过")).toThrow("尚未确认远端推送");
  expect(finish).not.toHaveBeenCalled();
  gitAt(origin, "config", "core.bare", "true");
  await jobs.originalReview(b.rootTaskId, { action: "integrate", resultId: b.resultId, commit: b.commit });
  await vi.waitFor(async () => expect(await jobs.forTask(b.rootTaskId)).toMatchObject({ state: "sent", requesterReview: "waiting" }), later);
  expect(picturePaths).toEqual([join(launches[1]!, "runtime.gif")]);
  expect(finish.mock.calls.map(([delivery]) => delivery.reconcile)).toEqual([false, false, true]);
  expect(finish.mock.calls[2]![0].image).toMatchObject({ format: "gif", runId: legacyReceipt.runId, size: evidenceGif.length });
  expect(store.getKv(attemptKey)).toBeUndefined();
  expect(git("rev-parse", "HEAD")).toBe(base);
  expect(git("branch", "--show-current")).toBe("feature-in-progress");
  const landing = git("rev-parse", "main");
  expect(gitAt(origin, "rev-parse", "main")).toBe(landing);
  expect(git("diff", "--name-only", landing, b.commit!).split("\n")).toEqual(["JellybeanUnity/Assets/MagicWarrior/Tests.meta", playModeFile, playModeFile + ".meta"]);
  expect((await jobs.forTask(b.rootTaskId))?.originalReview).toMatchObject({ state: "integrated", commit: b.commit, integrationCommit: landing });
  expect(finish.mock.calls[0]![0].summary).toContain(landing);
  expect(finish.mock.calls[0]![0].summary).toContain("已推送 origin/main");
  expect(finish.mock.calls[0]![0].summary).toContain("【已验证】游戏场景加载后能显示工单指定内容");
  expect(finish.mock.calls[0]![0].summary).not.toContain("【未验证】");
  const html = await finish.mock.calls[0]![0].report!.upload!.body.text();
  expect(html).toContain("Second");
  expect(html).not.toContain("游戏实测符合完成条件");
  expect(html).not.toContain("等待隔离工程运行");
  expect(html).toContain("【已验证】游戏场景加载后能显示工单指定内容");
  expect(html).not.toContain("【未验证】");
  git("switch", "main");
  vi.spyOn(board, "readPlaneBotFeedback").mockResolvedValue({ status: "confirmed", commentId: "requester-confirmed-unity" });
  host.teamTasks.planeFeedback.refresh();
  await vi.waitFor(async () => expect(await jobs.forTask(b.rootTaskId)).toMatchObject({ requesterReview: "confirmed" }), later);
  await jobs.archiveTopic(request.botId, b.jobId, b.resultId);
  expect(store.getTask(b.rootTaskId)?.archivedAt).toBeTruthy();
  expect(store.getTask(a.rootTaskId)?.archivedAt).toBeFalsy();
  const blocked = await deliver(thirdItemId, "Conflicting", undefined, true);
  expect(blocked.commit).toBeUndefined();
  const target = git("rev-parse", "main");
  const files = [{ path: "JellybeanUnity/Assets/seed.txt", blob: gitAt(blocked.second.cwd!, "hash-object", "JellybeanUnity/Assets/seed.txt") }];
  await vi.waitFor(() => expect(store.findItems(blocked.leadId, "user").filter(row => row.id.startsWith("plane-origin-conflict:"))).toHaveLength(1), later);
  expect(await jobs.verifyUnityByBot(blocked.leadId, { action: "status" })).toMatchObject({ conflicts: { target, files, revised: false } });
  await expect(jobs.verifyUnityByBot(blocked.leadId, { action: "resolve-conflicts", resultId: blocked.resultId, target, files })).rejects.toThrow("先让原执行卡");
  await expect(jobs.verifyUnityByBot(blocked.leadId, { action: "rework-conflicts", resultId: blocked.resultId, target: base })).rejects.toThrow("没有可退回");
  expect(host.orchestration.results(blocked.rootTaskId).at(-1)?.state).toBe("submitted");
  await jobs.originalReview(blocked.rootTaskId, { action: "return", resultId: blocked.resultId, text: "请适配开发分支的修改。" });
  expect(host.orchestration.results(blocked.rootTaskId).at(-1)).toMatchObject({ state: "returned", reviewedBy: "user", review: "请适配开发分支的修改。" });
  await vi.waitFor(() => expect(store.getItem(`i-${blocked.resultId}-return`)).toMatchObject({ type: "user", text: expect.stringContaining("请适配开发分支的修改。") }), later);
}, 300_000); // 多份候选和修复提交在 Windows 上串行准备，每一阶段仍有单独的等待上限。

it("starts an isolated order at origin without publishing or moving the locally advanced branch", async () => {
  const { jobs, git, request, repo, host, store } = prepare(undefined, undefined, false);
  const server = git("rev-parse", "HEAD"), origin = seedOrigin(git);
  writeFileSync(join(repo, "my-file.txt"), "private");
  git("add", "my-file.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "local only");
  const local = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "fixture.txt"), "uncommitted");
  const order = await jobs.intake(itemId, request);
  expect(order).toMatchObject({ baseCommit: server, startBranch: "main", state: "executing" });
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(order.rootTaskId!)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect(gitAt(lead.cwd!, "rev-parse", "HEAD")).toBe(server);
  expect(git("rev-parse", "HEAD")).toBe(local);
  expect(readFileSync(join(repo, "fixture.txt"), "utf8")).toBe("uncommitted");
  expect(gitAt(origin, "rev-parse", "main")).toBe(server);
}, 30_000);

it.skipIf(process.platform !== "win32")("lets the current lead return only an exact blocked remote conflict, without a human verdict or a push", async () => {
  const { jobs, git, request, repo, host, store } = prepare(undefined, undefined, false);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name));
  writeFileSync(join(repo, "Assets", "sample.txt"), "fixture");
  writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "test project");
  const target = git("rev-parse", "HEAD"), origin = seedOrigin(git);
  const order = await jobs.intake(itemId, request), root = order.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(root)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const scope = { id: order.jobId!, taskId: root, planHash: order.planHash!, base: target, path: repo };
  const resultId = "blocked-remote", files = [{ path: "Assets/sample.txt", blob: git("rev-parse", target + ":Assets/sample.txt") }];
  const now = new Date().toISOString();
  store.setKv("task-results:" + root, JSON.stringify([{ id: resultId, taskId: root, sessionId: lead.id, managerTaskId: null, summary: "交付", verification: "待验收",
    state: "submitted", createdAt: now, updatedAt: now, planePlanHash: scope.planHash, planeBotVerification: {} } satisfies TaskResult]));
  store.setKv("plane-bot.original-review:" + root, JSON.stringify({ scope, resultId, branch: "main", target, state: "blocked",
    conflicts: { target, files, original: files }, message: "目标文件冲突" }));
  const tool = amoToolsFor(host, { sessionId: lead.id }).find(t => t.name === "team_unity_verification")!;
  expect((await tool.run({ action: "resolve-conflicts", resultId, target })).content[0]?.text).toContain("完整 files");
  expect((await tool.run({ action: "resolve-conflicts", resultId, target, files: [{ ...files[0], reason: "尚未返工" }] })).content[0]?.text).toContain("先让原执行卡");
  expect((await tool.run({ action: "rework-conflicts", resultId, target, repair: { path: "other.cs", reason: "范围不符" } })).content[0]?.text).toContain("路径");
  const rework = () => jobs.verifyUnityByBot(lead.id, { action: "rework-conflicts", resultId, target });
  expect(await rework()).toMatchObject({ state: "returned", target, files });
  const returned = host.orchestration.results(root).at(-1);
  expect(returned?.state).toBe("returned");
  expect(returned?.reviewedBy).toBeUndefined();
  expect(store.getTask(root)?.column).toBe("doing");
  await expect(rework()).rejects.toThrow("请先提交候选");
  expect(gitAt(origin, "rev-parse", "main")).toBe(target);
}, 30_000);

it("claims a new Plane item once and gives the accepting Bot its own topic and lead immediately", async () => {
  const { host, store, request, jobs, workspace, boardCall } = prepare(undefined, undefined, false);
  host.bots.save({ changes: { permission: "full-auto" } }, request.botId);
  const unrelated = host.topics.createTopic({ title: "其他专题", workspaceIds: [workspace.id] });
  const [first, duplicate] = await Promise.all([jobs.intake(itemId, { ...request, topicId: unrelated.id }), jobs.intake(itemId, request)]);
  expect(first).toMatchObject({ manualIntake: true, useWorktree: true, mode: "managed", state: "executing", taskId: null, rootTaskId: expect.any(String) });
  expect(duplicate.rootTaskId).toBe(first.rootTaskId);
  const responsibility = new ResponsibilitySnapshot(host);
  const entry = responsibility.view("task", first.rootTaskId!).chains[0]!;
  expect(entry.origin).toMatchObject({ kind: "order", id: first.jobId, itemId, sessionId: first.botSessionId });
  expect(responsibility.view("order", first.jobId!).chains[0]?.rootId).toBe(first.rootTaskId);
  expect(entry.mode).toBeUndefined();
  expect(entry.followUp).toBeUndefined();
  expect(entry.transfer).toBeUndefined();
  expect(() => host.orchestration.setDeliveryMode(first.rootTaskId!, "auto")).toThrow("仅本地");
  expect(() => host.orchestration.setDeliveryMode(first.rootTaskId!, "delivery")).toThrow("仅本地");
  expect(() => host.orchestration.completeManually(first.rootTaskId!, "old")).toThrow("正式验收");
  expect(first.topicId).not.toBe(unrelated.id);
  expect(store.getTopic(first.topicId!)?.title).toMatch(/DEMO-3/);
  expect(host.botLeads.currentTerm(first.rootTaskId!)).toMatchObject({ botId: request.botId });
  expect(host.bots.requests(null)).toEqual([]);
  expect(first.botSessionId).toBeTruthy();
  expect(duplicate.botSessionId).toBe(first.botSessionId);
  expect(host.bots.bot(request.botId).homeSessionId).toBeNull();
  expect(store.getSession(first.botSessionId!)).toMatchObject({ taskId: first.botTaskId, topicId: null, title: "DEMO-3 · 修正处理流程", options: { permission: "full-auto" } });
  expect(first.botTaskId).not.toBe(first.rootTaskId);
  expect(boardCall.mock.calls.filter(([action]) => action === "claim")).toHaveLength(1);
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(first.rootTaskId!);
  expect(store.getSession(lead!.sessionId!)?.options.permission).toBe("read-only");
  expect(lead!.sessionId).not.toBe(first.botSessionId);
});

it("surfaces an unavailable lead in attention until recovery without flagging the person's stop", async () => {
  const { host, request, jobs } = prepare(undefined, undefined, false);
  const first = await jobs.intake(itemId, request);
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(first.rootTaskId!)!;
  const unavailable = vi.spyOn(host.botLeads, "unavailable").mockReturnValue("模型渠道不可用");
  const notice = async () => (await jobs.attention()).find((job) => job.rootTaskId === first.rootTaskId);
  try {
    expect(await notice()).toMatchObject({ state: "paused", systemPauseReason: "模型渠道不可用" });
    host.sessions.inbox.pause(lead.sessionId!);
    expect((await notice())?.systemPauseReason).toBeUndefined();
  } finally {
    unavailable.mockRestore();
    host.sessions.inbox.resume(lead.sessionId!);
  }
  expect((await notice())?.systemPauseReason).toBeUndefined();
});

it("restores an existing ticket's missing chat and scopes Bot tools to that ticket", async () => {
  const setup = prepare(undefined, undefined, false);
  const { host, jobs, request, store } = setup;
  const first = await jobs.intake(itemId, { ...request, useWorktree: false });
  const second = await jobs.intake(otherItemId, { ...request, useWorktree: false });
  const queued = await jobs.intake(thirdItemId, { ...request, useWorktree: false });
  expect(first.botSessionId).not.toBe(second.botSessionId);
  expect(first.topicId).not.toBe(second.topicId);
  expect(queued).toMatchObject({ state: "queued", botSessionId: expect.any(String) });
  await host.botLeads.flush();
  const firstLead = host.botLeads.currentTerm(first.rootTaskId!)!.sessionId;
  const secondLead = host.botLeads.currentTerm(second.rootTaskId!)!.sessionId;
  await vi.waitFor(() => expect(store.getSession(firstLead!)?.status).toBe("idle"), waitOptions);
  const requestText = "请把工单的尺寸单位统一成像素。";
  store.appendItem({ id: "first-ticket-instruction", sessionId: first.botSessionId!, type: "user", text: requestText, createdAt: new Date().toISOString() });
  const relay = amoToolsFor(host, { sessionId: first.botSessionId! }).find((tool) => tool.name === "team_bot_feedback")!;
  expect((await relay.run({ jobId: second.jobId, request: requestText })).isError).toBe(true);
  expect(JSON.parse((await relay.run({ request: requestText })).content[0]!.text)).toMatchObject({ delivered: true });
  expect((await relay.run({ request: requestText })).isError).toBeUndefined();
  expect(store.findItems(firstLead!, "user", {}, { limit: 20 }).filter((entry) => entry.type === "user" && entry.text.includes(requestText))).toHaveLength(1);
  expect(store.findItems(secondLead!, "user", {}, { limit: 20 }).some((entry) => entry.type === "user" && entry.text.includes(requestText))).toBe(false);
  // An older installation kept the execution topic and only had the Bot's home chat.
  store.db.prepare("DELETE FROM items WHERE session_id = ?").run(first.botSessionId);
  store.db.prepare("DELETE FROM sessions WHERE id = ?").run(first.botSessionId);
  store.db.prepare("DELETE FROM sessions WHERE id = ?").run(queued.botSessionId);
  await setup.close();
  const reopened = start(setup.root);
  await vi.waitFor(() => expect(reopened.store.getSession(first.botSessionId!)).toMatchObject({ taskId: first.botTaskId }), waitOptions);
  await vi.waitFor(() => expect(reopened.store.getSession(queued.botSessionId!)).toMatchObject({ taskId: first.botTaskId }), waitOptions);
  const restored = await reopened.jobs.forItem(itemId);
  expect(restored).toMatchObject({ botSessionId: first.botSessionId, rootTaskId: first.rootTaskId, topicId: first.topicId });
  const tools = amoToolsFor(reopened.host, { sessionId: first.botSessionId! });
  const orders = tools.find((tool) => tool.name === "team_bot_orders")!;
  const list = await orders.run({});
  expect(JSON.parse(list.content[0]!.text)).toMatchObject([{ jobId: first.jobId }]);
  expect((await orders.run({ jobId: second.jobId })).isError).toBe(true);
  const feedback = tools.find((tool) => tool.name === "team_bot_feedback")!;
  expect((await feedback.run({ jobId: second.jobId, request: "请改另一张工单" })).isError).toBe(true);
});

it("uses the current Bot's full grant only for desktop work in its own ticket chat despite an old approval default", async () => {
  const { host, jobs, request, store, servers, bot } = prepare(undefined, undefined, false);
  host.bots.save({ changes: { executionMode: "full" } }, bot.id);
  const home = await host.bots.home(bot.id);
  const key = "execution.initial:" + home.taskId;
  store.setKv(key, "standard");
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
  const chat = job.botSessionId!;
  const session = store.getSession(chat)!;
  expect(session.options.permission).toBe("full-auto");
  const send = async (purpose: "work" | "inquiry", desktopInput = true) => {
    await host.sessions.sendMessage(chat, "核对本单进度", [], [], { purpose, fromPerson: true, ...(desktopInput && { desktopInput: true }) });
    await vi.waitFor(() => expect(store.getSession(chat)?.status).toBe("idle"), waitOptions);
    return store.findItems(chat, "turn", {}, { newest: true, limit: 1 })[0];
  };
  expect(host.taskFiles.status(chat).workMode).toBe("full");
  expect(await send("work")).toMatchObject({ request: { execution: { verified: true, mode: "full" } } });
  expect(servers.fakes.get("test")!.calls.filter(c => c.method === "turn/start" && (c.params as { threadId: string }).threadId === session.runtimeRef).at(-1)?.params)
    .toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  expect(host.taskFiles.status(lead).workMode).toBe("read-only");
  expect(await send("inquiry")).toMatchObject({ request: { execution: { mode: "read-only" } } });
  expect(await send("work", false)).toMatchObject({ request: { execution: { mode: "standard" } } });
  store.updateSession(chat, { options: { ...session.options, executionPin: "standard" } });
  expect(await send("work")).toMatchObject({ request: { execution: { mode: "standard" } } });
  store.updateSession(chat, { options: session.options });
  store.setKv(key, "read-only");
  expect(host.taskFiles.status(chat).workMode).toBe("read-only");
  store.setKv(key, "standard");
  store.db.prepare("UPDATE plane_bot_jobs SET workspace_id = ? WHERE id = ?").run(home.workspaceId, job.jobId!);
  expect(host.taskFiles.status(chat).workMode).toBe("standard");
  store.db.prepare("UPDATE plane_bot_jobs SET workspace_id = ? WHERE id = ?").run(session.workspaceId, job.jobId!);
  expect(host.taskFiles.status(chat).workMode).toBe("full");
  host.bots.save({ changes: { executionMode: "standard" } }, bot.id);
  expect(host.taskFiles.status(chat).workMode).toBe("standard");
  expect(store.getKv(key)?.value).toBe("standard");
}, 20000);

it("starts exactly one new work turn when resuming a stopped ticket with an empty inbox, even after an interrupted notification", async () => {
  const { host, jobs, request, store, servers, writes } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const root = job.rootTaskId!, term = host.botLeads.currentTerm(root)!;
  const lead = term.sessionId!;
  await vi.waitFor(() => {
    expect(store.findItems(lead, "turn", { state: "completed" }).length).toBeGreaterThanOrEqual(2);
    expect(store.getSession(lead)?.status).toBe("idle");
  }, waitOptions);
  const starts = () => servers.fakes.get("test")!.calls.filter(c => c.method === "turn/start" && JSON.stringify(c.params).includes("【恢复工单】"));
  const stop = async () => {
    await host.sessions.interrupt(lead);
    await host.botLeads.flush();
    expect(host.sessions.inbox.held(lead)).toHaveLength(0);
  };
  await stop();
  const now = new Date().toISOString();
  store.appendItem({ id: "stopped-worker-report", sessionId: lead, type: "turn", turnId: "worker-report", state: "interrupted",
    messagePurpose: "notification", startedAt: now, endedAt: now, createdAt: now });
  const resume = (operationId: string, draftPending = false) => host.botLeads.control(root, { action: "resume", operationId, expectedTerm: term, draftPending });
  expect(() => host.transaction(() => {
    expect(resume("resume-empty").resumeAction).toBe("continue");
    throw new Error("rollback");
  })).toThrow("rollback");
  await host.sessions.inbox.flush(lead);
  expect(starts()).toHaveLength(0);
  expect(host.sessions.inbox.isPaused(lead)).toBe(true);
  for (let i = 1; i <= 2; i++) {
    if (i === 2) await stop();
    const before = store.findItems(lead, "turn").length;
    const operation = i === 1 ? "resume-empty" : "resume-again";
    const receipt = resume(operation);
    expect(receipt.resumeAction).toBe("continue");
    expect(resume(operation)).toEqual(receipt);
    await vi.waitFor(() => {
      expect(starts()).toHaveLength(i);
      expect(store.findItems(lead, "turn")).toHaveLength(before + 1);
      expect(store.findItems(lead, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ state: "completed", messagePurpose: "work" });
      expect(store.getSession(lead)?.status).toBe("idle");
    }, waitOptions);
  }
  await stop();
  expect(resume("resume-with-draft", true).resumeAction).toBe("receive");
  await host.botLeads.flush();
  expect(starts()).toHaveLength(2);
  expect(host.botLeads.currentTerm(root)).toMatchObject({ termId: term.termId, sessionId: lead });
  expect(writes).toEqual([]);
}, 30000);

it("keeps a stopped ticket paused while the Bot queues the person's exact instruction and delivers it once on resume", async () => {
  const { host, jobs, request, store, servers, writes } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const root = job.rootTaskId!;
  const term = host.botLeads.currentTerm(root)!;
  const lead = term.sessionId!, chat = job.botSessionId!;
  await vi.waitFor(() => expect(store.getSession(lead)?.status).toBe("idle"), waitOptions);
  const beforeStop = store.listEvents(0).at(-1)!.seq;
  await host.sessions.interrupt(lead);
  expect(store.listEvents(beforeStop).findLast(e => e.type === "task.upserted" && e.task.id === root))
    .toMatchObject({ task: { botLead: { term: { runState: "paused" } } } });
  await vi.waitFor(() => expect(host.botLeads.currentTerm(root)?.runState).toBe("paused"), waitOptions);
  const tools = amoToolsFor(host, { sessionId: chat });
  const relay = tools.find(t => t.name === "team_bot_feedback")!;
  const orders = tools.find(t => t.name === "team_bot_orders")!;
  const text = "请整理现有检查记录并提交交付。";
  store.appendItem({ id: "ticket-paused", sessionId: chat, type: "user", text, createdAt: new Date().toISOString() });
  expect((await relay.run({ request: "擅自修改的内容" })).isError).toBe(true);
  const turns = () => servers.fakes.get("test")!.calls.filter(c => c.method === "turn/start" && JSON.stringify(c.params).includes(text));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await relay.run({ request: text });
    expect(result.isError, result.content[0]!.text).toBeFalsy();
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ delivered: false, paused: true, message: expect.stringContaining("恢复主控") });
  }
  expect(host.sessions.inbox.held(lead).filter(entry => entry.id === "plane-ticket-instruction:ticket-paused")).toHaveLength(1);
  expect(JSON.parse((await orders.run({})).content[0]!.text)).toMatchObject([{ state: "paused", queuedInstructions: 1 }]);
  expect(host.sessions.inbox.isPaused(lead)).toBe(true);
  expect(turns()).toHaveLength(0);
  const resume = () => host.botLeads.control(root, { action: "resume", operationId: "ticket-resume", expectedTerm: term });
  expect(() => host.transaction(() => {
    expect(resume().state).toMatchObject({ term: { runState: "idle" } });
    throw new Error("模拟恢复回执写入失败");
  })).toThrow("模拟恢复回执写入失败");
  await host.sessions.inbox.flush(lead);
  expect(host.sessions.inbox.isPaused(lead)).toBe(true);
  expect(host.botLeads.currentTerm(root)?.runState).toBe("paused");
  expect(host.sessions.inbox.held(lead)).toHaveLength(1);
  expect(turns()).toHaveLength(0);
  expect(resume()).toMatchObject({ resumeAction: "queued", state: { term: { runState: "idle" } } });
  await host.botLeads.flush();
  await vi.waitFor(() => expect(turns()).toHaveLength(1), waitOptions);
  expect(host.botLeads.currentTerm(root)).toMatchObject({ termId: term.termId, sessionId: lead });
  expect(host.sessions.inbox.held(lead)).toHaveLength(0);
  expect((await relay.run({ request: text })).isError).toBeUndefined();
  expect(turns()).toHaveLength(1);
  expect(store.findItems(lead, "user").some(row => row.id.startsWith("plane-bot-lead-recovery:resume:"))).toBe(false);
  expect(writes).toEqual([]);
}, 20000);

it("points an idle work order to its separately stopped worker and lets a message resume that card", async () => {
  const { host, jobs, request, store } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  const root = job.rootTaskId!;
  await host.botLeads.flush();
  const term = host.botLeads.currentTerm(root)!;
  const { created } = await proposeAsLead(host, store, term.sessionId!, {
    summary: "核对项目", tasks: [{ title: "核对启动入口", firstMessage: "检查项目入口" }],
  });
  const taskId = created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const s = store.listSessions({ taskId })[0];
    expect(s?.status).toBe("idle");
    expect(store.getSession(term.sessionId!)?.status).toBe("idle");
    return s!;
  }, waitOptions);
  const before = store.listEvents(0).at(-1)!.seq;
  await host.sessions.interrupt(worker.id);
  jobs.managedIdleGraceMs = 0;
  const stopped = { state: "paused", pausedWorkers: [{ taskId, sessionId: worker.id, title: "核对启动入口" }] };
  expect(store.listEvents(before).some(e => e.type === "plane.bot.changed" && e.rootTaskId === root)).toBe(true);
  expect(await jobs.forTask(root)).toMatchObject(stopped);
  expect(await jobs.forTask(root)).not.toHaveProperty("canArchiveFailed");
  const orders = amoToolsFor(host, { sessionId: job.botSessionId! }).find(t => t.name === "team_bot_orders")!;
  expect(JSON.parse((await orders.run({})).content[0]!.text)).toMatchObject([{ ...stopped, nextStep: expect.stringContaining("打开执行卡") }]);
  await host.sessions.interrupt(term.sessionId!);
  await host.botLeads.flush();
  expect(await jobs.forTask(root)).not.toHaveProperty("pausedWorkers");
  host.botLeads.control(root, { action: "resume", operationId: "resume-lead-only", expectedTerm: term });
  await vi.waitFor(async () => {
    expect(store.findItems(term.sessionId!, "user").some(i => i.id.startsWith("plane-bot-lead-recovery:resume:"))).toBe(true);
    expect(await jobs.forTask(root)).toMatchObject(stopped);
  }, waitOptions);
  expect(host.sessions.inbox.isPaused(worker.id)).toBe(true);
  await host.sessions.sendMessage(worker.id, "只按现有记录提交检查报告", [], [], { fromPerson: true, desktopInput: true });
  expect(host.sessions.inbox.isPaused(worker.id)).toBe(false);
  expect(await jobs.forTask(root)).not.toHaveProperty("pausedWorkers");
}, 30000);

it("limits held ticket instructions to the original chat and current lead, including manual resend", async () => {
  const { host, jobs, request, store } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
  const chat = job.botSessionId!;
  const inbox = host.sessions.inbox;
  await vi.waitFor(() => expect(store.getSession(lead)?.status).toBe("idle"), waitOptions);
  const blocked = vi.spyOn(inbox, "canAutoDispatch").mockReturnValue(false);
  const text = "请继续原工单";
  store.appendItem({ id: "ticket-retry", sessionId: chat, type: "user", text, createdAt: new Date().toISOString() });
  const id = "plane-ticket-instruction:ticket-retry";
  await jobs.sendTicketChatInstruction(chat, "ticket-retry", text);
  expect(store.getItem(id)).toMatchObject({ delivery: "held", relayFromSessionId: chat, afterTurn: true });
  await inbox.put(lead, text, chat, "ordinary-relay", { purpose: "work", afterTurn: true });
  expect(store.getItem("ordinary-relay")).toMatchObject({ delivery: "expired" });
  store.db.prepare("UPDATE plane_bot_jobs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), job.jobId!);
  inbox.reconcile(lead);
  expect(store.getItem(id)).toMatchObject({ delivery: "expired", deliveryReason: expect.stringContaining("工单") });
  store.db.prepare("UPDATE plane_bot_jobs SET archived_at = NULL WHERE id = ?").run(job.jobId!);
  await expect(inbox.resend(lead, id)).rejects.toMatchObject({ code: "read_only" });
  store.appendItem({ id: "ticket-next", sessionId: chat, type: "user", text, createdAt: new Date().toISOString() });
  await jobs.sendTicketChatInstruction(chat, "ticket-next", text);
  const next = "plane-ticket-instruction:ticket-next";
  expect(store.getItem(next)).toMatchObject({ delivery: "held" });
  store.db.prepare("UPDATE studio_bot_lead_terms SET ended_at = ? WHERE session_id = ?").run(new Date().toISOString(), lead);
  blocked.mockRestore();
  await expect(inbox.sendNow(lead, next)).rejects.toMatchObject({ code: "read_only" });
  expect(store.getItem(next)).toMatchObject({ delivery: "expired" });
});

it("checks Plane intake preferences again before reserving a new job", async () => {
  const { host, request, jobs, boardCall } = prepare(undefined, undefined, false);
  const board = host.teamTasks.board;
  const findItem = board.planeBotItem.bind(board);
  const saveIntakePreference = (allowPlaneIntake: boolean) => host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, allowPlaneIntake } } }, request.botId);
  const lookup = vi.spyOn(board, "planeBotItem").mockImplementationOnce(async (...args) => {
    const item = await findItem(...args);
    saveIntakePreference(false);
    return item;
  });

  await expect(jobs.intake(itemId, request)).rejects.toThrow(/关闭「接收 猩球工单」/);
  expect(await jobs.forItem(itemId)).toBeNull();
  expect(boardCall.mock.calls.filter(([action]) => action !== "read")).toEqual([]);

  const { allowGroupAsk, inactiveDays, notifications } = DEFAULT_BOT_PREFERENCES;
  expect(host.bots.save({ changes: { preferences: { allowGroupAsk, inactiveDays, notifications } } }, request.botId).preferences?.allowPlaneIntake).toBe(false);
  await expect(jobs.intake(itemId, request)).rejects.toThrow(/关闭「接收 猩球工单」/);
  expect(lookup).toHaveBeenCalledTimes(1);

  saveIntakePreference(true);
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "executing", rootTaskId: expect.any(String) });
  await host.botLeads.flush();
});

it("keeps a lead's one-time operation actionable after its turn and separate from the external requester's question", async () => {
  const { host, store, servers, request, jobs, writes } = prepare(undefined, undefined, false);
  const sync = vi.spyOn(host.teamTasks.board, "syncPlaneBotQuestion").mockResolvedValue({ reply: null, reviewer: { id: "us_requester", name: "发起人" } });
  const proposed = new Set<string>();
  servers.fakes.set("test", await startFakeAppServer({ script: async ctx => {
    if (!ctx.userText.includes("【猩球机器人接单】")) return ctx.agentMessage("收到。");
    const session = await vi.waitFor(() => {
      const s = store.listSessions().find(s => s.runtimeRef === ctx.thread.id);
      expect(s?.status).toBe("running");
      return s!;
    }, waitOptions);
    const tool = amoToolsFor(host, { sessionId: session.id }).find(t => t.name === "lead_operation")!;
    for (let i = 0; i < 2; i++) {
      const result = await tool.run({ action: "browser", url: "http://127.0.0.1:47984/private-check" });
      expect(result.isError).toBeFalsy();
      proposed.add(JSON.parse(result.content[0]!.text).itemId);
    }
    await ctx.agentMessage("已提交申请。");
  } }));
  const first = await jobs.intake(itemId, request), second = await jobs.intake(otherItemId, request);
  await host.botLeads.flush();
  const lead = (job: typeof first) => host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
  const actions = (job: typeof first) => new ResponsibilitySnapshot(host).view("order", job.jobId!).chains[0]!.actions;
  await vi.waitFor(() => {
    for (const job of [first, second]) {
      expect(store.getSession(lead(job))?.status).toBe("idle");
      expect(actions(job)).toMatchObject([{ request: { kind: "operation" } }]);
    }
  }, waitOptions);
  expect(proposed.size).toBe(2);
  const pending = await jobs.attention();
  expect(pending).toHaveLength(2);
  for (const job of [first, second]) {
    expect(pending.find(row => row.id === job.jobId)).toMatchObject({ state: "awaiting-user", pendingOperation: true, botSessionId: job.botSessionId });
    expect(store.findItems(lead(job), "user", { messagePurpose: "work" })).toHaveLength(1);
    expect((await jobs.forItem(job.itemId))?.requests).toBeUndefined();
  }
  expect(JSON.stringify(pending)).not.toContain("private-check");
  const external = host.collab.requestDecisionFromSession(lead(first), "目标尺寸", ["宽", "窄"], "内部说明", "plane-requester");
  await host.teamTasks.planeQuestions.refresh();
  expect(store.getDecision(external.id)?.planeDelivery?.state).toBe("posted");
  expect(JSON.stringify(sync.mock.calls)).not.toMatch(/private-check|内部说明/);
  const notice = async (job: typeof first) => (await jobs.attention()).find(row => row.id === job.jobId);
  expect((await notice(first))?.awaitingRequester).toBeUndefined();
  const op = actions(first)[0]!;
  const decline = (job: typeof first) => respondAtEntry(host, "order", job.jobId!, op.taskId, op.revision, { kind: "operation", decision: "decline" });
  await expect(decline(second)).rejects.toThrow("变化");
  const events = vi.fn();
  host.on("event", events);
  await decline(first);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "plane.bot.changed", rootTaskId: first.rootTaskId }));
  host.off("event", events);
  await expect(decline(first)).rejects.toThrow("变化");
  expect(await notice(first)).toMatchObject({ state: "awaiting-user", awaitingRequester: true });
  expect((await notice(first))?.pendingOperation).toBeUndefined();
  expect((await notice(second))?.pendingOperation).toBe(true);
  expect(actions(first)).toHaveLength(0);
  expect(store.getDecision(external.id)?.state).toBe("open");
  expect(writes).toEqual([]);
}, 25_000);

it("refreshes the order when a nested lead's pending operation expires without a session transition", async () => {
  const { host, store, servers, request, jobs, workspace } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已查看。") }));
  const job = await jobs.intake(itemId, request);
  await host.botLeads.flush();
  const sub = store.createTask({ title: "下级主控", workspaceId: workspace.id, topicId: job.topicId, managerTaskId: job.rootTaskId, lead: true });
  const session = store.createSession({ taskId: sub.id, topicId: null, workspaceId: workspace.id, runtime: "codex",
    profileId: "test", kind: "main", parentId: null, title: "子主控", status: "idle", runtimeRef: null, writer: "workbench" });
  const item = store.appendItem({ type: "notice", id: "nested-op", level: "info", message: "待确认", sessionId: session.id, createdAt: new Date().toISOString(),
    leadOperation: { action: "browser", state: "pending", taskId: sub.id, cwd: workspace.path, scope: "scope", version: "one", url: "http://127.0.0.1:47984/private" } });
  const events = vi.fn();
  host.on("event", events);
  host.publish({ type: "item.appended", item });
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "plane.bot.changed", rootTaskId: job.rootTaskId }));
  expect(await jobs.attention()).toMatchObject([{ state: "awaiting-user", requestTaskIds: [sub.id], pendingOperation: true }]);
  events.mockClear();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
  try { host.publish({ type: "item.updated", item }); } finally { now.mockRestore(); }
  expect(store.getItem(item.id)).toMatchObject({ leadOperation: { state: "expired" } });
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "plane.bot.changed", rootTaskId: job.rootTaskId }));
  host.off("event", events);
  const [cleared] = await jobs.attention();
  expect(cleared?.pendingOperation).toBeUndefined();
  expect(cleared?.requestTaskIds).toBeUndefined();
  expect(cleared?.state).toBe("executing");
});

it("holds a Plane lead while its question is open and resumes it with the original requester's reply", async () => {
  const { host, store, servers, request, jobs } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
  const job = await jobs.intake(itemId, request);
  await host.botLeads.flush();
  const sessionId = host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), waitOptions);
  const plane = host.teamTasks.planeQuestions;
  const reviewer = { id: "us_requester", name: "策划同学" };
  const sync = vi.spyOn(host.teamTasks.board, "syncPlaneBotQuestion").mockResolvedValue({ reply: null, reviewer });
  const local = host.collab.requestDecisionFromSession(sessionId, "请重新批准 Git 基准", ["继续"]);
  await plane.refresh();
  expect(local).toMatchObject({ audience: "local" });
  expect(sync).not.toHaveBeenCalled();
  expect(plane.canAutoDispatch(sessionId)).toBe(false);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-user" });
  expect((await jobs.forItem(itemId))?.awaitingRequester).toBeUndefined();
  expect((await jobs.attention()).find((entry) => entry.id === job.jobId)?.awaitingRequester).toBeUndefined();
  host.orchestration.answerDecisionByUser(local.id, "继续");
  const decision = host.collab.requestDecisionFromSession(sessionId, "请确认目标尺寸", ["横版", "竖版"], "内部排查细节", "plane-requester");
  await plane.refresh();
  expect(store.getDecision(decision.id)?.planeDelivery).toEqual({ state: "posted", reviewerId: reviewer.id, reviewerName: reviewer.name, confirmed: true });
  expect(sync).toHaveBeenCalledExactlyOnceWith(source, itemId, viewerId, decision.id, "机器人需要确认：请确认目标尺寸\n\n1. 横版\n2. 竖版", expect.any(Function), undefined, expect.any(Function));
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-user", awaitingRequester: true });
  expect(await jobs.attention()).toMatchObject([{ id: job.jobId, state: "awaiting-user", awaitingRequester: true }]);
  await expect(host.sessions.inbox.put(sessionId, "已有的工作更新", undefined, "queued-while-waiting")).resolves.toMatchObject({ delivered: false });
  expect(store.getItem("queued-while-waiting")).toMatchObject({ delivery: "held" });

  sync.mockRejectedValueOnce(new Error("网络断开"));
  await plane.refresh();
  expect(store.getDecision(decision.id)?.state).toBe("open");
  expect(store.getDecision(decision.id)?.planeDelivery?.state).toBe("failed");
  expect((await jobs.forItem(itemId))?.awaitingRequester).toBeUndefined();
  expect((await jobs.attention()).find((entry) => entry.id === job.jobId)?.awaitingRequester).toBeUndefined();
  // A second question queued while a refresh is in flight is picked up immediately in a follow-up pass.
  let releaseInFlight!: () => void;
  sync.mockImplementationOnce(() => new Promise((resolve) => {
    releaseInFlight = () => resolve({ reply: { commentId: "requester-comment", answer: "使用竖版" }, reviewer });
  }));
  const inFlight = plane.refresh();
  await vi.waitFor(() => expect(releaseInFlight).toBeTypeOf("function"));
  const followUp = host.collab.requestDecisionFromSession(sessionId, "是否保留旧样式", ["保留", "替换"], undefined, "plane-requester");
  releaseInFlight();
  await inFlight;
  expect(store.getDecision(decision.id)).toMatchObject({ state: "answered", answer: "使用竖版" });
  expect(store.getDecision(followUp.id)?.planeDelivery).toEqual({ state: "posted", reviewerId: reviewer.id, reviewerName: reviewer.name, confirmed: true });
  host.orchestration.answerDecisionByUser(followUp.id, "保留");
  await vi.waitFor(() => {
    const answer = store.findItems(sessionId, "user", { answersDecisionId: decision.id })[0];
    expect(answer).toMatchObject({ type: "user", text: expect.stringContaining("猩球原单发起人") });
    if (answer?.type === "user") expect(answer.delivery).toBeUndefined();
  }, waitOptions);
  await plane.refresh();
  expect(sync).toHaveBeenCalledTimes(4);
}, 20_000);

it("wakes a stalled lead once after a quiet worker stops without delivery", async () => {
  const { servers, request, jobs, host, store } = prepare(undefined, undefined, false);
  jobs.managedIdleGraceMs = 100;
  let reminders = 0;
  servers.fakes.set("test", await startFakeAppServer({ script: async ctx => {
    if (ctx.userText.includes("【执行停滞】")) reminders++;
    await ctx.agentMessage(ctx.userText.includes("独立核对间距") ? "受阻，需扩路径" : "已核对");
  } }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
  await proposeAsLead(host, store, lead, { summary: "核对布局", tasks: [
    { title: "核对布局", permission: "read-only", firstMessage: "独立核对间距" }] });
  await vi.waitFor(() => expect(reminders).toBe(1), waitOptions);
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(reminders).toBe(1);
}, 20_000);

it.each(["quiet", "local inquiry", "requester", "local", "interrupted", "two workers", "failed worker", "manual", "later tool", "later routing", "no reply", "follow-up", "role update", "upgrade", "upgrade manual", "upgrade role", "upgrade restart"] as const)("keeps worker progress while the lead waits for a requester (%s)", async mode => {
  const fixture = prepare(undefined, undefined, false);
  const { servers, request, jobs, writes } = fixture;
  let { host, store } = fixture;
  const reviewer = { id: "us_requester", name: "提单人" };
  let sync = vi.spyOn(host.teamTasks.board, "syncPlaneBotQuestion").mockResolvedValue({ reply: null, reviewer });
  const turns: string[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const count = mode === "two workers" ? 2 : 1;
  const answer = "保留原单要求的间距";
  let followUp: string | undefined;
  const progress = "间距已核对，等确认配色。";
  const server = () => startFakeAppServer({ script: async ctx => {
    if (ctx.userText.includes("独立核对间距")) {
      await wait;
      if (mode === "failed worker") throw new Error("隔离执行失败");
      return ctx.agentMessage(progress);
    }
    if (ctx.userText.includes("下级任务本轮状态") || ctx.userText.includes(answer) || ctx.userText.includes("任务要求 v2")) {
      turns.push(ctx.userText);
      if (mode === "follow-up" && !followUp && ctx.userText.includes(answer)) {
        sync.mockResolvedValue({ reply: null, reviewer });
        followUp = host.collab.requestDecisionFromSession(lead, "请再确认配色", [], undefined, "plane-requester").id;
        return;
      }
      if (mode === "interrupted" && ctx.userText.includes(answer)) throw new TurnInterrupted();
      if (mode === "later tool" && ctx.userText.includes(answer)) {
        await ctx.agentMessage("正在核对业务条件。");
        await ctx.command("echo fixture", { output: "isolated", approval: false });
        return;
      }
      if (mode === "no reply" && ctx.userText.includes(answer)) return;
      if (mode === "later routing" && ctx.userText.includes(answer)) {
        const text = "继续检查 @派工组·复查\n\n" + sessionRoutingRef("派工组·复查", "next");
        store.appendItem({ id: "latest-human", sessionId: lead, type: "user", fromPerson: true, text, createdAt: new Date().toISOString() });
      }
    }
    await ctx.agentMessage("已查阅全部输入。");
  } });
  servers.fakes.set("test", await server());
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const root = job.rootTaskId!, lead = host.botLeads.currentTerm(root)!.sessionId!;
  const plan = await proposeAsLead(host, store, lead, { summary: "核对布局", tasks: Array.from({ length: count }, (_, n) =>
    ({ title: "核对布局 " + n, permission: "read-only" as const, firstMessage: "独立核对间距 " + n })) });
  const question = host.collab.requestDecisionFromSession(lead, "间距怎么处理？", [], undefined, mode === "local inquiry" ? "local" : "plane-requester");
  await host.teamTasks.planeQuestions.refresh();
  const upgrade = mode.startsWith("upgrade");
  const requireVersion = (version: number) => {
    const draft = host.sharedContext.save(lead, { rootTaskId: root, title: "间距规范", baseRevision: host.sharedContext.get(root).context?.revision ?? 0,
      body: "确认间距 " + version, changeNote: "间距调整 " + version, sources: [{ kind: "user_requirement", source: "原单" }] });
    const published = host.sharedContext.publishVersion(lead, draft.id, draft.revision);
    host.sharedContext.apply(lead, { contextId: published.id, version, taskIds: [root] });
    if (version === 1) host.sharedContext.getForSession(lead);
  };
  if (upgrade) requireVersion(1);
  const roleChange = "新增限制，必须单独确认后才能交付。";
  if (mode === "role update" || mode === "upgrade role") {
    host.sessions.roleUpdate(lead).told();
    store.updateTask(root, { description: roleChange });
  }
  release();
  const held = () => host.sessions.inbox.held(lead).filter(i => i.type === "user" && i.communication?.kind === "report");
  if (mode !== "failed worker") {
    for (const child of plan.created!) {
      const turn = await vi.waitFor(() => {
        const worker = store.listSessions({ taskId: child.taskId })[0];
        expect(worker?.status).toBe("idle");
        const last = store.findItems(worker!.id, "turn", {}, { newest: true, limit: 1 })[0]!;
        expect(last).toMatchObject({ type: "turn", state: "completed" });
        return last;
      }, waitOptions);
      expect(store.getItem("i-" + turn.id + "-manager")).toBeUndefined();
      if (mode === "quiet") continue;
      if (mode === "local inquiry" && turn.type === "turn") {
        store.replaceItem({ ...turn, messagePurpose: "inquiry" });
        host.publish({ type: "session.upserted", session: store.getSession(turn.sessionId)! });
        continue;
      }
      // Compatibility with queued receipts that were already persisted by an older Host.
      host.orchestration["queue"]({ id: "i-" + turn.id + "-manager", sourceTaskId: child.taskId, targetTaskId: root,
        direction: "up", turnId: turn.id, text: "【下级任务本轮状态】" + child.taskId + " " + progress });
    }
    if (mode === "quiet") {
      expect(held()).toHaveLength(0);
      expect(host.orchestration.workflowSummary(root, {}, lead).tasks.find(t => t.taskId === plan.created![0]!.taskId)?.runningProgress?.text).toBe(progress);
      sync.mockResolvedValue({ reply: { commentId: "quiet-reply", answer }, reviewer });
      await host.teamTasks.planeQuestions.refresh();
      await vi.waitFor(() => {
        expect(turns).toEqual([expect.stringContaining(answer)]);
        expect(store.getSession(lead)?.status).toBe("idle");
        expect(host.sessions.inbox.held(lead)).toHaveLength(0);
      }, waitOptions);
      expect(writes).toEqual([]);
      return;
    }
    host.orchestration["deliver"]();
  }
  await vi.waitFor(() => expect(held()).toHaveLength(count), waitOptions);
  expect(turns).toHaveLength(0);
  let reports = held();
  if (mode === "manual" || mode === "upgrade manual") {
    const paused = vi.spyOn(host.runtime, "resend").mockResolvedValueOnce({ mode: "queue" });
    await host.sessions.inbox.sendNow(lead, reports[0]!.id);
    paused.mockRestore();
    expect(held()).toHaveLength(1);
  }
  if (upgrade) {
    const old = reports[0]!;
    requireVersion(2);
    await vi.waitFor(() => expect(held()).toMatchObject([{ replacesItemId: old.id, text: expect.stringContaining("任务要求 v2") }]), waitOptions);
    expect(store.getItem(old.id)).toMatchObject({ delivery: "expired", text: expect.stringContaining("任务要求 v1") });
    reports = held();
    if (mode === "upgrade manual") expect.soft(reports[0]).toMatchObject({ progressDelivery: "manual" });
    if (mode === "upgrade role") expect.soft(reports[0]).toMatchObject({ text: expect.stringContaining(roleChange) });
    if (mode === "upgrade restart") {
      const threads = [...servers.fakes.get("test")!.threads];
      await fixture.close();
      const reopened = start(fixture.root, true), fake = await server();
      for (const [id, thread] of threads) fake.threads.set(id, thread);
      reopened.servers.fakes.set("test", fake);
      ({ host, store } = reopened);
      sync = vi.spyOn(host.teamTasks.board, "syncPlaneBotQuestion").mockResolvedValue({ reply: null, reviewer });
      host.startWorkflows();
      expect(held()).toHaveLength(1);
    }
  }
  if (mode === "local" || mode === "local inquiry") host.orchestration.answerDecisionByUser(question.id, answer);
  else {
    sync.mockResolvedValue({ reply: { commentId: "reply", answer }, reviewer });
    await host.teamTasks.planeQuestions.refresh();
  }
  const answered = () => store.findItems(lead, "user", { answersDecisionId: question.id })[0];
  if (mode === "follow-up") {
    await vi.waitFor(() => {
      expect(followUp).toBeTruthy();
      expect(store.getSession(lead)?.status).toBe("idle");
      expect(held()).toHaveLength(1);
    }, waitOptions);
    sync.mockResolvedValue({ reply: { commentId: "another-reply", answer: answer + "，配色不变" }, reviewer });
    await host.teamTasks.planeQuestions.refresh();
  }
  const joined = mode === "local inquiry" || mode === "requester" || mode === "two workers" || mode === "later routing" || mode === "follow-up" || mode === "upgrade" || mode === "upgrade restart";
  await vi.waitFor(() => {
    expect(answered()).toMatchObject({ messagePurpose: "work", text: expect.stringContaining(answer) });
    expect(turns.some(t => t.includes(answer))).toBe(true);
    // Codex clears delivery before the new turn starts. Wait for receipt of the actual input.
    for (const row of reports) {
      const received = store.getItem(row.id);
      expect(received?.type === "user" && (received.progressDelivery === "with-answer" || !!received.raw?.itemId)).toBe(true);
    }
    expect(host.sessions.inbox.held(lead)).toHaveLength(0);
    expect(host.sessions.inbox.isDispatching(lead)).toBe(false);
    expect(host.runtime.hasPendingDispatch?.(lead)).toBeFalsy();
    expect(store.getSession(lead)?.status).toBe("idle");
  }, waitOptions);
  expect(turns).toHaveLength(joined && !followUp ? 1 : 2);
  if (followUp) expect(turns[1]).toContain("配色不变");
  const retry = mode === "interrupted" || mode === "later tool" || mode === "no reply";
  if (joined || retry) expect(turns[0]).toContain(progress);
  if (retry) expect(turns[1]).toContain(progress);
  if (mode === "manual" || mode === "upgrade manual") expect(turns.filter(t => t.includes(progress) && !t.includes(answer))).toHaveLength(1);
  if (mode === "role update" || mode === "upgrade role") expect(turns.filter(t => t.includes(progress) && t.includes(roleChange))).toHaveLength(1);
  if (upgrade) {
    expect(turns.every(t => t.includes("任务要求 v2") && !t.includes("任务要求 v1"))).toBe(true);
    expect(host.sharedContext.receipts(lead).find(r => r.version === 2)).toMatchObject({ notifiedAt: expect.any(String) });
    expect(store.findItems(lead, "user", { "communication.kind": "context" }).filter(i => i.type === "user" && i.delivery !== "expired")).toHaveLength(0);
  }
  if (mode === "later routing") {
    expect(store.getKv(SESSION_ROUTING_PREFIX + lead)?.value).toBe("next");
    expect(JSON.parse(store.getKv(PERSONAL_INPUT_PREFIX + lead)!.value)).toMatchObject({ id: "latest-human" });
  }
  if (mode === "failed worker") expect(turns.some(t => t.includes('"state":"failed"') && !t.includes(answer))).toBe(true);
  for (const row of reports) {
    const receipt = store.getItem(row.id);
    expect(receipt).toMatchObject({ messagePurpose: "notification", communication: { kind: "report" } });
    expect(receipt?.type === "user" && receipt.delivery).toBeUndefined();
    expect(receipt?.type === "user" && receipt.progressDelivery === "with-answer").toBe(joined);
    const binding = store.db.prepare("SELECT turn_item_id FROM communication_events WHERE id=? AND event='input'").get(row.id);
    expect(binding?.turn_item_id).toBeTruthy();
    if (joined && receipt?.type === "user") {
      const consumed = store.getItem(receipt.progressAnswerTurnId!);
      expect(consumed).toMatchObject({ state: "completed", messagePurpose: "work", sessionId: lead });
      if (followUp) {
        expect(receipt.progressAnswerTurnId).not.toBe(binding!.turn_item_id);
        const nextAnswer = store.findItems(lead, "user", { answersDecisionId: followUp })[0];
        expect(consumed).toMatchObject({ turnId: nextAnswer?.raw?.turnId });
      } else expect(receipt.progressAnswerTurnId).toBe(binding!.turn_item_id);
    }
  }
  if (joined) for (const child of plan.created!) expect(turns[0]).toContain(child.taskId);
  expect(writes).toEqual([]);
}, 25_000);

it("moves a Plane job's questions and rework to the new lead and reopens the current Bot", async () => {
  const { host, store, servers, request, jobs, bot, root, close, item } = prepare(undefined, undefined, false);
  item.description += "冻结计划正文".repeat(700) + "最后一个验收条件";
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  const rootId = job.rootTaskId!;
  const idleLead = (expectedBot = bot.id, afterTerm?: string) => vi.waitFor(() => {
    const term = host.botLeads.currentTerm(rootId)!;
    expect(term.botId).toBe(expectedBot);
    if (afterTerm) expect(term.termId).not.toBe(afterTerm);
    expect(store.getSession(term.sessionId ?? "")?.status).toBe("idle");
    return term;
  }, waitOptions);
  const original = await idleLead();
  const firstPage = host.teamTasks.board.approvedPlan(rootId);
  expect(firstPage.nextOffset).toBe(6000);
  expect(store.findItems(original.sessionId!, "user").some((i) => i.type === "user" && i.text.includes("最后一个验收条件"))).toBe(false);
  const lastPage = host.teamTasks.board.approvedPlan(rootId, firstPage.planHash, firstPage.nextOffset!);
  expect(firstPage.text + lastPage.text).toBe(`${item.title}\n\n${item.description}`);
  expect(lastPage.nextOffset).toBeNull();
  const next = host.bots.save({ name: "接任审核员", purpose: "处理 猩球工单", memory: "", profileId: "test", workspaceId: null, enabled: true });
  host.botLeads.control(rootId, { action: "replace", operationId: "plane-handoff", expectedTerm: original, botId: next.id });
  await host.botLeads.flush();
  const current = await idleLead(next.id, original.termId);
  expect(current).toMatchObject({ botId: next.id, source: { kind: "plane", jobId: job.jobId } });
  expect(await jobs.forBotJob(next.id, job.jobId!)).toMatchObject({ rootTaskId: rootId, botId: next.id });
  expect(await jobs.forBotJob(bot.id, job.jobId!)).toBeNull();
  expect(() => host.collab.requestDecisionFromSession(original.sessionId!, "过期问题", [], undefined, "plane-requester")).toThrow();
  vi.spyOn(host.teamTasks.board, "syncPlaneBotQuestion").mockResolvedValueOnce({ reply: { commentId: "question-answer", answer: "保持原尺寸" }, reviewer: { id: "us_requester", name: "策划同学" } });
  const decision = host.collab.requestDecisionFromSession(current.sessionId!, "发起人需要的尺寸？", [], undefined, "plane-requester");
  await host.teamTasks.planeQuestions.refresh();
  expect(store.getDecision(decision.id)).toMatchObject({ state: "answered", answer: "保持原尺寸" });
  await vi.waitFor(() => expect(store.findItems(current.sessionId!, "user", { answersDecisionId: decision.id })).toHaveLength(1), waitOptions);
  await idleLead(next.id);
  const plan = await proposeAsLead(host, store, current.sessionId!, { summary: "核对工单", tasks: [{ title: "核对尺寸", firstMessage: "核对尺寸" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const leaf = host.orchestration.submit(worker.id, "核对尺寸", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(current.sessionId!, leaf.id, true, "通过");
  const result = await vi.waitFor(() => host.orchestration.submit(current.sessionId!, "本轮交付", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("delivery-after-handoff");
  vi.spyOn(host.teamTasks.board, "readPlaneBotFeedback").mockResolvedValue({ status: "waiting" });
  host.orchestration.reviewByUser(rootId, result.id, true, "工程验收通过");
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "sent", requesterReview: "waiting" }), waitOptions);
  const rework = "按发起人反馈补验证";
  await expect(host.teamTasks.planeFeedback.submit(bot.id, job.jobId!, result.id, rework)).rejects.toThrow("不属于此机器人");
  await host.teamTasks.planeFeedback.submit(next.id, job.jobId!, result.id, rework);
  await vi.waitFor(() => expect(store.listItems(current.sessionId!).filter((item) => item.type === "user" && item.text.includes(rework) && !item.delivery)).toHaveLength(1), waitOptions);
  await idleLead(next.id);
  host.botLeads.control(rootId, { action: "replace", operationId: "plane-reopen", expectedTerm: current, botId: next.id });
  await host.botLeads.flush();
  const reopened = await idleLead(next.id, current.termId);
  expect(reopened.termId).not.toBe(current.termId);
  expect(reopened.botId).toBe(next.id);
  expect(await jobs.forBotJob(next.id, job.jobId!)).toMatchObject({ rootTaskId: rootId, botId: next.id });
  await host.bots.remove(bot.id);
  // Simulate a 50-era DB where the work order still referenced the original Bot after a completed handoff.
  const frozen = host.teamTasks.board.approvedPlan(rootId);
  store.db.exec("DROP TABLE tm_preferences;"); // Created by migration 62, extended in 63.
  store.db.prepare("UPDATE plane_bot_jobs SET bot_id = ? WHERE id = ?").run(bot.id, job.jobId!);
  store.db.exec("ALTER TABLE sessions DROP COLUMN previous_attention_at; ALTER TABLE sessions DROP COLUMN reply_reported;");
  store.db.exec("ALTER TABLE plane_bot_jobs DROP COLUMN checkout_mode;");
  store.db.exec("ALTER TABLE plane_bot_jobs DROP COLUMN start_branch; ALTER TABLE sessions DROP COLUMN pending_handoff; DELETE FROM schema_migrations WHERE version >= 51;");
  await close();
  const migrated = start(root, true);
  expect(migrated.store.db.prepare("SELECT bot_id FROM plane_bot_jobs WHERE id = ?").get(job.jobId!)).toEqual({ bot_id: next.id });
  expect(migrated.host.teamTasks.board.approvedPlan(rootId, frozen.planHash)).toEqual(frozen);
}, 45_000);

it("allows removing a Bot once its Plane work order topic is archived", async () => {
  const { host, store, servers, request, jobs, bot } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已处理。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  const rootId = job.rootTaskId!;
  await vi.waitFor(() => {
    const sessionId = host.botLeads.currentTerm(rootId)?.sessionId;
    expect(sessionId).toBeTruthy();
    expect(store.getSession(sessionId!)?.status).toBe("idle");
    expect(store.listItems(sessionId!).filter((item) => item.type === "agent")).toHaveLength(2);
  }, waitOptions);
  await expect(host.bots.remove(bot.id)).rejects.toThrow(/负责|未归档的猩球工单/);
  const home = await host.bots.home(bot.id);
  const chatId = job.botSessionId!;
  const message = store.appendItem({ id: "archived-ticket-message", sessionId: chatId, type: "user", text: "请保留这段工单对话。", createdAt: new Date().toISOString() });
  vi.spyOn(host.teamTasks.board, "readPlaneBotArchiveStates").mockResolvedValue(new Map([[itemId, "done"]]));
  await jobs.archiveTopic(bot.id, job.jobId!, null);
  expect(store.getSession(chatId)).toMatchObject({ archivedAt: expect.any(String), writer: "archived" });
  expect(store.getSession(home.id)?.archivedAt).toBeNull();
  expect(store.getItem(message.id)).toEqual(message);
  await host.topics.unarchiveTopic(job.topicId!);
  expect(store.getSession(chatId)).toMatchObject({ archivedAt: null, writer: "workbench" });
  expect(await jobs.forItem(itemId)).toMatchObject({ botSessionId: chatId });
  await host.sessions.archive(chatId);
  const earlier = "2026-01-01T00:00:00.000Z";
  store.db.prepare("UPDATE sessions SET archived_at = ? WHERE id = ?").run(earlier, chatId);
  await host.topics.archiveTopic(job.topicId!);
  await host.topics.unarchiveTopic(job.topicId!);
  expect(store.getSession(chatId)?.archivedAt).toBe(earlier);
  await host.topics.archiveTopic(job.topicId!);
  expect(store.db.prepare("SELECT archived_at FROM plane_bot_jobs WHERE id = ?").get(job.jobId!)).toEqual({ archived_at: null });
  await expect(host.bots.remove(bot.id)).resolves.toEqual({ ok: true });

  // A pre-task Plane work order without any archived task still blocks removing its Bot.
  const waitingBot = host.bots.save({ name: "排队机器人", purpose: "接单", memory: "", profileId: "test", workspaceId: null, enabled: true });
  store.db.prepare(`INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, manual_intake, use_worktree)
    VALUES ('pre-task-job', 'req-pre', ?, ?, 'item-pre', ?, ?, '', '{"id":"item-pre","number":"AMO-99","title":"排队单"}', 1, 1)`)
    .run(source, viewerId, waitingBot.id, request.workspaceId);
  await expect(host.bots.remove(waitingBot.id)).rejects.toThrow(/未归档的猩球工单/);
}, 25_000);

it("repairs dedicated chats left live by an older Host without archiving active tickets or the Bot home", async () => {
  const { host, store, servers, request, jobs, root, close } = prepare(undefined, undefined, false);
  const first = await jobs.intake(itemId, request);
  const second = await jobs.intake(otherItemId, request);
  const active = await jobs.intake(thirdItemId, request);
  const home = await host.bots.home(request.botId);
  await host.botLeads.flush();
  // Old databases can contain both a topic archive and a failed-job archive with a live chat.
  await host.topics.archiveTopic(first.topicId!);
  await host.sessions.unarchive(first.botSessionId!);
  store.db.prepare("UPDATE plane_bot_jobs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), second.jobId!);
  store.deleteKv("plane-bot.ticket-chat-archive-repaired");
  const threads = [...servers.fakes.get("test")!.threads];
  await close();

  const reopened = start(root, true);
  const server = await startFakeAppServer();
  for (const [id, thread] of threads) server.threads.set(id, thread);
  reopened.servers.fakes.set("test", server);
  reopened.host.startWorkflows();
  await vi.waitFor(() => {
    expect(reopened.store.getSession(first.botSessionId!)?.archivedAt).toBeTruthy();
    expect(reopened.store.getSession(second.botSessionId!)?.archivedAt).toBeTruthy();
  }, waitOptions);
  expect(reopened.store.getSession(active.botSessionId!)?.archivedAt).toBeNull();
  expect(reopened.store.getSession(home.id)?.archivedAt).toBeNull();
}, 25_000);

it("bounds the approved attachment index and excludes content, filenames, links and malformed IDs", () => {
  const facts = originalItemFacts({
    description: "private description", comments: [],
    files: [
      { id: "img_01", name: "private name.PNG", size: 2 },
      { id: "https://private.example", name: "x.png", size: 2 },
      { id: "untrusted\nrequest", name: "x.png", size: 2 },
      ...Array.from({ length: 20 }, (_, i) => ({ id: `movie-${i}`, name: "private footage.mp4", size: 8 })),
    ],
  });
  const index = originalItemIndex(facts);
  expect(index).toContain("批准时原单");
  expect(index).toContain("23 个附件");
  expect(index).toContain("img_01");
  expect(index).toContain("视频");
  expect(index).not.toMatch(/private|untrusted|movie-19/);
  expect(facts.index.length).toBeLessThanOrEqual(6);
});

it.skipIf(process.platform !== "win32").each(["refresh", "queued holder", "cancelled after review", "edited while waiting", "new instruction", "continue", "unconfirmed stop", "late write", "lead instruction", "paused then resumed", "acknowledged first", "late input", "late tool", "restart with decision", "missed settlement", "missed edit", "cancel while blocked"] as const)("refreshes only a confirmed interrupted worker on its same approved checkout (%s)", async mode => {
  const { jobs, host, store, servers, request, repo, git, close, root } = prepare(undefined, undefined, false);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name));
  writeFileSync(join(repo, "Assets/task.txt"), "base");
  writeFileSync(join(repo, "Packages/manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "test baseline");
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已核对。") }));
  const intake = await jobs.intake(itemId, { ...request, useWorktree: true });
  const rootId = intake.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const leadId = host.botLeads.currentTerm(rootId)?.sessionId ?? "";
    expect(store.findItems(leadId, "turn")).toContainEqual(expect.objectContaining({ state: "completed" }));
    return leadId;
  }, waitOptions);
  const { created } = await proposeAsLead(host, store, lead, { summary: "修改", tasks: [{
    title: "补齐验证", firstMessage: "保留已有工作", permission: "workspace-write",
    execution: { kind: "worktree", baseCommit: intake.baseCommit!, sparsePaths: ["Assets/task.txt"] },
  }] });
  const taskId = created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const s = store.listSessions({ taskId })[0]!;
    expect(s?.status).toBe("idle");
    expect(store.findItems(s.id, "turn")).toContainEqual(expect.objectContaining({ state: "completed" }));
    return s;
  }, { timeout: 25_000 });
  const sessionId = worker.id, createdAt = new Date().toISOString();
  // Reproduce the settle callback landing inside the asynchronous holder handoff.
  host.tasks.reviewSettleMs = 1;
  writeFileSync(join(worker.cwd!, "Assets/task.txt"), "keep me");
  store.updateSession(sessionId, { status: "running" });
  const item = store.appendItem({ type: "turn", state: "running", createdAt, startedAt: createdAt, id: "stuck", turnId: "stuck-native", sessionId, messagePurpose: "work" });
  if (item.type !== "turn") throw new Error("turn expected");
  const interrupt = vi.spyOn(host.runtime, "interrupt").mockImplementation(async (_, options) => {
    options?.beforeHandoff?.();
    host.publish({ type: "item.updated", item: store.replaceItem({ ...item, state: "interrupted" }) });
    host.publish({ type: "session.upserted", session: store.updateSession(sessionId, { status: "idle" }) });
    // Runtime terminal text belongs to the interrupted worker. A late file write does not.
    host.publish({ type: "item.appended", item: store.appendItem({ type: "agent", markdown: "旧回合收尾", streaming: false, sessionId, id: "final-text", createdAt }) });
    if (mode === "late write") writeFileSync(join(worker.cwd!, "Assets/task.txt"), "late change");
    if (mode === "late tool") host.publish({ type: "item.appended", item: store.appendItem({
      type: "tool", name: "read", kind: "read", status: "completed", summary: "unexpected tool", sessionId, id: "late-tool", createdAt,
    }) });
    if (mode === "late input") host.publish({ type: "item.appended", item: store.appendItem({
      type: "user", fromPerson: true, text: "暂停检查", id: "late-user", createdAt, sessionId,
    }) });
    // Idle can arrive before the interrupt acknowledgement. Even a concurrent flush must wait.
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(store.getTask(taskId)?.column).toBe("doing");
    await host.botLeads.holders.advance();
    expect(store.getSession(sessionId)?.archivedAt).toBeNull();
    expect(store.listSessions({ taskId }).filter(s => !s.archivedAt).map(s => s.id)).toEqual([sessionId]);
  });
  const task = store.getTask(taskId)!;
  const refresh = (unchanged: () => boolean) => host.botLeads.holders.refreshWorker(task, worker, item.id,
    host.botLeads.currentTerm(rootId)!.termId, intake.planHash!, "保留改动", unchanged);
  await expect(refresh(() => false)).rejects.toThrow(/未启动第二个/);
  host.sessions.inbox.pause(sessionId);
  await expect(refresh(() => true)).rejects.toThrow(/未启动第二个/);
  host.sessions.inbox.resume(sessionId);
  expect(interrupt).not.toHaveBeenCalled();
  interrupt.mockImplementationOnce(async () => {
    store.replaceItem({ ...item, state: "completed" });
    store.updateSession(sessionId, { status: "idle" });
  });
  await expect(refresh(() => true)).rejects.toThrow(/未启动第二个/);
  expect(store.getSession(sessionId)?.archivedAt).toBeNull();
  store.replaceItem(item);
  store.updateSession(sessionId, { status: "running" });
  interrupt.mockClear();
  host.publish({ type: "session.upserted", session: store.getSession(sessionId)! });
  host.publish({ type: "item.appended", item });
  const successor = mode !== "refresh" ? host.bots.save({ name: "接手执行", purpose: "完成验证", memory: "", profileId: "test", workspaceId: null, enabled: true }) : undefined;
  if (successor) {
    const request = { operationId: "planned-replacement", botId: successor.id, reason: "继续完成测试", summary: "优先补齐原测试" };
    const actor = { by: "lead" as const, managerTaskId: rootId };
    await host.botLeads.holders.request(taskId, { ...request, operationId: "cancelled" }, actor);
    const cancelled = store.getTask(taskId)!;
    host.botLeads.holders.cancel(taskId, { operationId: "cancelled" });
    const view = await host.botLeads.holders.request(taskId, request, actor);
    const tryOld = (previous: typeof task, unchanged: () => boolean) => host.botLeads.holders.refreshWorker(previous, worker, item.id,
      host.botLeads.currentTerm(rootId)!.termId, intake.planHash!, "不能覆盖原交接", unchanged);
    await expect(tryOld(cancelled, () => true)).rejects.toThrow(/未启动第二个/);
    await expect(tryOld(store.getTask(taskId)!, () => false)).rejects.toThrow(/未启动第二个/);
    expect(view.switch).toMatchObject({ state: "waiting", to: { id: successor.id } });
    expect(view.blockers).toEqual([{ kind: "turn", sessionId }]);
    expect(interrupt).not.toHaveBeenCalled();
  }
  const query = (id: string) => host.publish({ type: "item.appended", item: store.appendItem({
    type: "tool", name: "read", kind: "read", summary: "task.txt", status: "completed", sessionId, id, createdAt,
  }) });
  if (!successor) {
    query("before");
    host.publish({ type: "item.appended", item: store.appendItem({ type: "compaction", state: "completed", sessionId, id: "auto", createdAt }) });
    host.publish({ type: "item.appended", item: store.appendItem({ type: "tool", name: "command", kind: "command", summary: "git status", status: "completed", sessionId, id: "noise", createdAt }) });
    query("again");
  }
  await vi.waitFor(() => expect(store.findItems(lead, "user").some(row => row.type === "user" && !row.delivery && row.text.includes("【团队工单执行复核】"))).toBe(true), waitOptions);
  expect((await jobs.forTask(rootId))?.activity).toMatchObject({ consecutiveFailures: 0, workers: [
    successor ? { taskId, stage: "switching" } : { taskId, stage: "reviewed", compactions: 1, calls: 3 },
  ] });
  for (let i = 0; i < 15; i++) query("repeat-" + i);
  await host.botLeads.holders.advance();
  expect(interrupt).not.toHaveBeenCalled();
  const tool = amoToolsFor(host, { sessionId: lead }).find(t => t.name === "task_worker_review")!;
  expect(tool).toBeDefined();
  const inspected = await tool.run({ taskId, action: "inspect" });
  expect(inspected.isError).not.toBe(true);
  const { reviewId, next, changedPaths } = JSON.parse(inspected.content[0]!.text);
  expect(changedPaths).toContain("Assets/task.txt");
  expect(next).toBe(successor ? "switch" : "refresh");
  const decision = { taskId, reviewId, action: next, reason: "相同依赖反复缺失，已核对旧树", summary: "保留变更，先验证入口" };
  expect(() => host.orchestration.workerReview(sessionId, taskId, "inspect")).toThrow();
  expect((await tool.run({ ...decision, action: next === "switch" ? "refresh" : "switch" })).isError).toBe(true);
  expect((await tool.run({ ...decision, reason: undefined })).isError).toBe(true);
  expect((await tool.run({ ...decision, reviewId: "obsolete" })).isError).toBe(true);
  writeFileSync(join(worker.cwd!, "Assets/task.txt"), "changed outside a tool");
  expect((await tool.run(decision)).isError).toBe(true);
  writeFileSync(join(worker.cwd!, "Assets/task.txt"), "keep me");
  decision.reviewId = JSON.parse((await tool.run({ taskId, action: "inspect" })).content[0]!.text).reviewId;
  expect((await tool.run({ ...decision, reviewId })).isError).toBe(true);
  if (mode === "continue") {
    expect((await tool.run({ ...decision, action: "continue" })).isError).not.toBe(true);
    expect((await tool.run(decision)).isError).toBe(true);
    expect(interrupt).not.toHaveBeenCalled();
    expect(host.botLeads.holders.view(taskId).switch?.state).toBe("waiting");
    return;
  }
  const reading = store.appendItem({ type: "tool", name: "read", kind: "read", status: "running", summary: "new-read", id: "in-flight", sessionId, createdAt });
  if (reading.type !== "tool") throw new Error("tool expected");
  host.publish({ type: "item.appended", item: reading });
  const missed = mode === "missed settlement" || mode === "missed edit" || mode === "cancel while blocked";
  const compacting = missed && store.appendItem({ type: "compaction", state: "running", id: "in-flight-compact", sessionId, createdAt });
  if (compacting) host.publish({ type: "item.appended", item: compacting });
  for (const attempt of [1, 2]) {
    const response = await tool.run(decision);
    expect(response.isError, "attempt " + attempt).not.toBe(true);
    const receipt = JSON.parse(response.content[0]!.text);
    expect(receipt.state).toBe("waiting");
    expect(receipt.waitingFor[0]).toEqual({ type: "tool", id: reading.id, kind: "read" });
    expect(interrupt).not.toHaveBeenCalled();
  }
  const decisionKey = "orchestration.workerDecision:" + decision.reviewId;
  expect(JSON.parse(store.getKv(decisionKey)!.value)).toEqual({ managerId: rootId, taskId, turnId: item.id, ...(successor && { switchId: "planned-replacement" }) });
  if (compacting && compacting.type === "compaction") {
    const inspect = async () => JSON.parse((await tool.run({ taskId, action: "inspect" })).content[0]!.text);
    const checkpoint = () => host.publish({ type: "session.upserted", session: store.getSession(sessionId)! });
    expect(await inspect()).toMatchObject({ state: "waiting", reviewId: decision.reviewId,
      waitingFor: [{ type: "tool", id: reading.id, kind: "read" }, { type: "compaction", id: compacting.id }] });
    // The runtime committed both completions but dropped the corresponding item.updated events.
    store.replaceItem({ ...compacting, state: "completed" });
    checkpoint();
    expect((await inspect()).waitingFor).toEqual([{ type: "tool", id: reading.id, kind: "read" }]);
    expect(interrupt).not.toHaveBeenCalled();
    if (mode === "cancel while blocked") expect((await tool.run({ ...decision, action: "continue" })).isError).not.toBe(true);
    store.replaceItem({ ...reading, status: "completed", ...(mode === "missed edit" && { scriptWrites: [{ path: "Assets/task.txt", result: "changed" as const }] }) });
    if (mode === "missed settlement") {
      expect(await inspect()).toMatchObject({ state: "waiting", waitingFor: [], reviewId: decision.reviewId });
      expect(interrupt).not.toHaveBeenCalled();
    }
    checkpoint();
    checkpoint();
    if (mode !== "missed settlement") {
      expect(store.getKv(decisionKey)).toBeFalsy();
      expect((await tool.run(decision)).isError).toBe(true);
      expect(interrupt).not.toHaveBeenCalled();
      expect(store.getSession(sessionId)).toMatchObject({ status: "running", archivedAt: null });
      return;
    }
    expect(() => host.orchestration.workerReview(lead, taskId, "inspect")).toThrow(/交接已在执行/);
  }
  if (mode === "restart with decision") {
    await close();
    const nextHost = start(root, true);
    nextHost.servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已复核。") }));
    const stop = vi.spyOn(nextHost.host.runtime, "interrupt");
    nextHost.host.startWorkflows();
    expect(nextHost.store.getKv(decisionKey)).toBeFalsy();
    expect(nextHost.store.getKv("orchestration.outbox")?.value).toContain("原中断授权失效");
    expect(() => nextHost.host.orchestration.workerReview(lead, taskId, "switch", decision.reviewId, decision.reason, decision.summary)).toThrow();
    expect(stop).not.toHaveBeenCalled();
    return;
  }
  if (mode === "cancelled after review") host.botLeads.holders.cancel(taskId, { operationId: "planned-replacement" });
  if (mode === "edited while waiting") host.publish({ type: "item.appended", item: store.appendItem({
    type: "tool", name: "edit", kind: "edit", summary: "new work", status: "completed", sessionId, id: "progress", createdAt,
  }) });
  if (mode === "new instruction") host.publish({ type: "item.appended", item: store.appendItem({
    type: "user", text: "继续查证", fromPerson: true, id: "instruction", sessionId, createdAt,
  }) });
  if (mode === "paused then resumed") {
    host.sessions.inbox.pause(sessionId);
    host.sessions.inbox.resume(sessionId);
  }
  if (mode === "lead instruction") store.appendItem({ type: "user", fromPerson: true, text: "先不要换人", sessionId: lead, id: "change-of-plan", createdAt });
  if (mode === "unconfirmed stop") interrupt.mockRejectedValueOnce(new Error("no acknowledgement"));
  if (mode === "acknowledged first") interrupt.mockResolvedValueOnce(undefined);
  if (!missed) host.publish({ type: "item.updated", item: store.replaceItem({ ...reading, status: "completed" }) });
  if (["cancelled after review", "edited while waiting", "new instruction"].includes(mode)) {
    expect((await tool.run(decision)).isError).toBe(true);
    expect(host.orchestration.workerWatch.status(sessionId)).toMatchObject({ stage: "observe", calls: 1 });
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSession(sessionId)).toMatchObject({ status: "running", archivedAt: null });
    if (mode === "cancelled after review") expect(host.botLeads.holders.view(taskId).switch).toBeUndefined();
    return;
  }
  if (mode === "paused then resumed" || mode === "lead instruction") {
    await vi.waitFor(() => expect(store.findItems(lead, "user").some(row =>
      row.type === "user" && row.text.includes("未能安全接手") && row.text.includes(decision.reviewId))).toBe(true), waitOptions);
    expect(interrupt).not.toHaveBeenCalled();
    expect(store.getSession(sessionId)).toMatchObject({ status: "running", archivedAt: null });
    return;
  }
  // Completed reads arriving during the lookup precede the interrupt request. The
  // acknowledgement-first scenario has no extra tool calls after its terminal state.
  for (let i = 0; i < 5; i++) query("race-" + i);
  for (const kind of ["command", "mcp"] as const) host.publish({ type: "item.appended", item: store.appendItem({
    type: "tool", name: kind, kind, status: "completed", summary: "read-only observation", id: "lookup-" + kind, sessionId, createdAt,
  }) });
  if (mode === "acknowledged first") {
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1), waitOptions);
    await host.botLeads.holders.advance();
    expect(store.getSession(sessionId)?.archivedAt).toBeNull();
    expect(store.listSessions({ taskId }).filter(s => !s.archivedAt).map(s => s.id)).toEqual([sessionId]);
    host.publish({ type: "item.updated", item: store.replaceItem({ ...item, state: "interrupted" }) });
    host.publish({ type: "session.upserted", session: store.updateSession(sessionId, { status: "idle" }) });
  }
  if (mode === "late write" || mode === "late input" || mode === "late tool") {
    await vi.waitFor(() => expect(host.botLeads.holders.view(taskId).switch?.state).toBe("failed"), waitOptions);
    expect(readFileSync(join(worker.cwd!, "Assets/task.txt"), "utf8")).toBe(mode === "late write" ? "late change" : "keep me");
    if (mode === "late input") expect(store.getItem("late-user")).toMatchObject({ sessionId, fromPerson: true });
    expect(store.listSessions({ taskId }).filter(s => !s.archivedAt).map(s => s.id)).toEqual([sessionId]);
    expect(interrupt).toHaveBeenCalledTimes(1);
    return;
  }
  if (mode === "unconfirmed stop") {
    await vi.waitFor(() => expect(host.botLeads.holders.view(taskId).switch?.state).toBe("failed"), waitOptions);
    expect(store.getSession(sessionId)).toMatchObject({ status: "running", archivedAt: null });
    expect(interrupt).toHaveBeenCalledTimes(1);
    return;
  }
  await vi.waitFor(() => {
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(sessionId, { expectedTurnId: "stuck-native", beforeHandoff: expect.any(Function) });
    expect(store.getSession(sessionId)?.holderRetired).toBe(true);
    const live = store.listSessions({ taskId }).filter(s => !s.archivedAt);
    expect(live, host.botLeads.holders.view(taskId).switch?.error).toHaveLength(1);
    expect(live[0]).toMatchObject({ profileId: worker.profileId, cwd: worker.cwd, options: { permission: worker.options.permission } });
    const greeting = successor ? "优先补齐原测试" : "原卡更换执行上下文";
    expect(store.findItems(live[0]!.id, "user").some(row => row.type === "user" && !row.delivery && row.text.includes(decision.summary))).toBe(true);
    expect(store.findItems(live[0]!.id, "user").filter(row => row.type === "user" && !row.delivery && row.text.includes(greeting))).toHaveLength(1);
    if (successor) {
      expect(host.botLeads.holders.view(taskId)).toMatchObject({ generation: 2, holderBot: { id: successor.id } });
      expect(host.botLeads.holders.view(taskId).switch).toBeUndefined();
    }
  }, { timeout: 20_000 });
  expect(readFileSync(join(worker.cwd!, "Assets/task.txt"), "utf8")).toBe("keep me");
  expect(readFileSync(join(repo, "Assets/task.txt"), "utf8")).toBe("base");
  expect(store.getKv(decisionKey)).toBeFalsy();
  if (!successor) {
    await expect(refresh(() => true)).rejects.toThrow(/已尝试过新上下文/);
    const replacement = store.listSessions({ taskId }).find(s => !s.archivedAt)!;
    await vi.waitFor(() => {
      expect(host.botLeads.holders.view(taskId).switch).toBeUndefined();
      expect(store.getSession(replacement.id)?.status).toBe("idle");
      expect(store.findItems(replacement.id, "turn", { state: "completed" })).toHaveLength(1);
    }, waitOptions);
    host.publish({ type: "session.upserted", session: store.updateSession(replacement.id, { status: "running" }) });
    const nextTurn = store.appendItem({ type: "turn", state: "running", createdAt, startedAt: createdAt, id: "resumed", turnId: "new", sessionId: replacement.id, messagePurpose: "work" });
    host.publish({ type: "item.appended", item: nextTurn });
    expect(host.orchestration.workerWatch.status(replacement.id)).toBeDefined();
    const newInspection = await tool.run({ taskId, action: "inspect" });
    expect(newInspection.isError, newInspection.content[0]!.text).not.toBe(true);
    const newReview = JSON.parse(newInspection.content[0]!.text);
    expect(newReview.next).toBe("continue");
    expect((await tool.run({ ...decision, reviewId: newReview.reviewId })).isError).toBe(true);
    expect(interrupt).toHaveBeenCalledTimes(1);
  }
}, 80_000);

it.each(["read-only", "workspace-write"] as const)("routes one stalled work turn to its current lead and ignores inquiries (%s)", async permission => {
  const { jobs, host, store, servers, request } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已核对。") }));
  const { rootTaskId } = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const leadId = host.botLeads.currentTerm(rootTaskId!)!.sessionId!;
  const { created } = await proposeAsLead(host, store, leadId, { summary: "核对并修改", tasks: [
    { title: "功能", permission, firstMessage: "检查首屏" },
  ] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const notices = () => store.findItems(leadId, "user", {}).filter(row => row.type === "user" && row.text.includes("【团队工单执行复核】"));
  for (const messagePurpose of ["inquiry", "work"] as const) {
    const createdAt = new Date().toISOString(), sessionId = worker.id;
    store.updateSession(sessionId, { status: "running" });
    const item = store.appendItem({ type: "turn", state: "running", createdAt, startedAt: createdAt, id: messagePurpose, turnId: messagePurpose, sessionId, messagePurpose });
    // A retained turn is already in the store when a new runtime attaches. No turn-start event is replayed.
    host.publish({ type: "session.upserted", session: store.getSession(sessionId)! });
    if (messagePurpose === "work") expect(host.orchestration.workerWatch.status(sessionId)).toMatchObject({ stage: "observe", calls: 0 });
    else expect(host.orchestration.workerWatch.status(sessionId)).toBeUndefined();
    const inspect = (id: string) => host.publish({ type: "item.appended", item: store.appendItem({
      type: "tool", name: "read", kind: "read", summary: "same", status: "completed", sessionId, id: messagePurpose + id, createdAt,
    }) });
    inspect("first");
    for (let i = 0; i < 3; i++) host.publish({ type: "item.appended", item: store.appendItem({
      type: "compaction", state: "completed", sessionId, id: messagePurpose + i, createdAt,
    }) });
    expect(notices()).toHaveLength(0);
    inspect("again");
    host.publish({ type: "session.upserted", session: store.getSession(sessionId)! });
    host.publish({ type: "item.appended", item });
    if (messagePurpose === "work") expect(host.orchestration.workerWatch.status(sessionId)).toMatchObject({ stage: "reviewed", compactions: 3 });
    if (messagePurpose === "inquiry") expect(store.getKv("orchestration.outbox")?.value ?? "").not.toContain("团队工单执行复核");
  }
  await vi.waitFor(() => expect(notices()).toHaveLength(1), waitOptions);
  if (permission === "read-only") {
    expect(notices()[0]).toMatchObject({ text: expect.stringContaining("只读任务不会自动中断或接管") });
    expect(notices()[0]).toMatchObject({ text: expect.stringContaining("增量复核") });
    expect(host.orchestration.workerWatch.status(worker.id)?.readOnly).toBe(true);
  }
  expect(store.getSession(worker.id)?.status).toBe("running");
}, 30_000);

it("reuses only the current approved job index in worker startup without a board fetch or original-directory staging", async () => {
  const { jobs, host, store, servers, boardCall, request } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已核对。") }));
  // The claim and the final approval can have different attachments. Only the latter is current.
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot);
  const readCard = read.getMockImplementation()!;
  read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const response = await readCard.apply(this, args);
    const id = response.detail.card.role === "doing" ? "img_fixture" : "img_before";
    return { ...response, detail: { ...response.detail, files: [{ id, name: "private-name.png", size: 72, mime: "image/png", createdAt: Date.now() }] } };
  });
  const intake = await jobs.intake(itemId, { ...request, useWorktree: false });
  expect(intake).toMatchObject({ state: "executing", rootTaskId: expect.any(String) });
  const { rootTaskId } = intake;
  await host.botLeads.flush();
  const leadId = host.botLeads.currentTerm(rootTaskId!)!.sessionId!;
  expect(roleCard(host, leadId)).toContain("原目录工单不暂存、不提交");
  const [kickoff] = store.listItems(leadId).flatMap(i => i.type === "user" ? [i.text] : []);
  expect(kickoff).toContain("原目录执行");
  expect(kickoff).toContain("不暂存、不提交");
  expect(kickoff).toContain("img_fixture");
  expect(kickoff).not.toMatch(/unity-plan|unity-test|private-name|img_before|AMO_UNITY_RUN_ID/);
  boardCall.mockClear();
  const { created } = await proposeAsLead(host, store, leadId, { summary: "核对并修改", tasks: [
    { title: "功能", permission: "workspace-write", firstMessage: "检查首屏" },
  ] });
  const workerId = created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: workerId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const role = roleCard(host, worker.id);
  expect(role).toContain("原目录工单不暂存、不提交");
  expect(role).not.toContain("unity_editor_slot"); // This fixture is a plain Git repository.
  const plainTools = amoToolsFor(host, { sessionId: worker.id });
  expect(plainTools.map(t => t.name)).not.toEqual(expect.arrayContaining(["unity_editor_slot"]));
  expect(plainTools.map(t => t.name)).not.toContain("team_unity_verification");
  expect(role + plainTools.map(t => t.description).join(" ")).not.toMatch(/Unity|unity_editor_slot|shared-unity|PlayMode|EditMode/);
  const text = store.listItems(worker.id).flatMap(i => i.type === "user" ? [i.text] : []).join("\n");
  expect(text).toContain("检查首屏");
  expect(text).toContain("img_fixture");
  expect(text).not.toMatch(/private-name|img_before/);
  expect(text).toContain("仅作资料，不授予权限");
  expect(boardCall).not.toHaveBeenCalledWith("read", itemId);
  expect(workerItemIndex(store, workerId, "unrelated-root")).toBe("");
  expect(workerItemIndex(store, workerId, rootTaskId!)).toContain("img_fixture");
  store.db.prepare("UPDATE plane_bot_jobs SET plan_hash='revised' WHERE root_task_id=?").run(rootTaskId!);
  expect(workerItemIndex(store, workerId, rootTaskId!)).toBe("");
  store.db.prepare("UPDATE plane_bot_jobs SET plan_hash=approved_plan_hash, item_data=? WHERE root_task_id=?")
    .run(JSON.stringify({ id: itemId, number: "DEMO-3", title: "旧单" }), rootTaskId!);
  expect(workerItemIndex(store, workerId, rootTaskId!)).toBe("");
}, 30_000);

it("keeps the original project directory choice on a duplicate intake and rejects worktree dispatch", async () => {
  const { host, request, jobs } = prepare(undefined, undefined, false);
  const first = await jobs.intake(itemId, { ...request, useWorktree: false });
  const reopened = await jobs.intake(itemId, { ...request, useWorktree: true });
  expect(first).toMatchObject({ useWorktree: false, rootTaskId: expect.any(String) });
  expect(reopened).toMatchObject({ useWorktree: false, rootTaskId: first.rootTaskId });
  await host.botLeads.flush();
  const sessionId = host.botLeads.currentTerm(first.rootTaskId!)!.sessionId!;
  await expect(host.taskPlans.propose(sessionId, { summary: "另开工作树", tasks: [
    { title: "执行", execution: { kind: "worktree", baseCommit: first.baseCommit! } },
  ] })).rejects.toThrow("接单时已选定项目目录");
});

it("surfaces a changed baseline for manually accepted original-directory work and allows a fresh approval", async () => {
  const { jobs, host, store, servers, repo, git, request } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("复核当前工程里的处理结果。") }));
  const original = await jobs.intake(itemId, { ...request, useWorktree: false });
  const rootId = original.rootTaskId!;
  await host.botLeads.flush();
  const lead = host.botLeads.currentTerm(rootId)!.sessionId!;
  const { created } = await proposeAsLead(host, store, lead, { summary: "复核原目录", tasks: [{ title: "执行复核", firstMessage: "核对工程" }] });
  const workerTaskId = created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: workerTaskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect((await jobs.attention())[0]).not.toHaveProperty("baseDrift");
  writeFileSync(join(repo, "fixture.txt"), "committed while the job was active");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "advance the project baseline");
  const head = git("rev-parse", "HEAD");
  expect(() => host.orchestration.submit(worker.id, "已复核", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow("Git 基准已变化");
  expect(await jobs.forTask(rootId)).toMatchObject({ baseDrift: { head } });
  expect(await jobs.attention()).toMatchObject([{ id: original.jobId, baseDrift: { head } }]);

  await jobs.replan(original.botId, original.jobId!, { planHash: original.planHash! });
  const revised = await waitForPlan(jobs);
  expect(revised.baseCommit).toBe(head);
  expect(await jobs.forTask(rootId)).toMatchObject({ useWorktree: false, reapproval: { remainingTasks: 1 } });
  await expect(jobs.approve(itemId, { ...approvalTarget, planHash: revised.planHash })).rejects.toThrow("归档旧版下级");
  await host.tasks.archiveTask(workerTaskId);
  await expect(jobs.approve(itemId, { ...approvalTarget, planHash: revised.planHash })).resolves.toMatchObject({
    rootTaskId: rootId, baseCommit: head, useWorktree: false, state: "executing",
  });
  expect((await jobs.attention())[0]).not.toHaveProperty("baseDrift");
  await host.botLeads.flush();
}, 30_000);

it("reads only recorded edits from the original-directory executions behind the current Plane delivery", async () => {
  const { jobs, host, store, servers, workspace, request } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
  const { rootTaskId } = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const id = rootTaskId!;
  const lead = host.botLeads.currentTerm(id)!.sessionId!;
  const proposal = await proposeAsLead(host, store, lead, { summary: "修改说明", tasks: [{ key: "edit", title: "修改说明", firstMessage: "检查文件" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const addEdit = (id: string, sessionId: string, path: string, status: "completed" | "failed" = "completed", createdAt = new Date().toISOString()) =>
    store.appendItem({ id, sessionId, createdAt, type: "tool", name: "edit", kind: "edit", summary: "edit", status,
      files: [{ path, change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-old\n-new\n" }] });
  addEdit("first-edit", worker.id, join(workspace.path, "notes.txt"));
  addEdit("failed-edit", worker.id, "failed.txt", "failed");
  addEdit("outside-edit", worker.id, "../outside.txt");
  addEdit("lead-edit", lead, "lead.txt");
  writeFileSync(join(workspace.path, "unrelated.txt"), "another job's work");
  const leaf = host.orchestration.submit(worker.id, "已修改", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(lead, leaf.id, true, "通过");
  const delivery = await vi.waitFor(() => host.orchestration.submit(lead, "已交付", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  addEdit("after-delivery", worker.id, "later.txt", "completed", new Date(Date.parse(delivery.createdAt) + 1000).toISOString());
  expect(jobs.reviewFiles(id, delivery.id, workspace.id)).toEqual([
    { path: "notes.txt", change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-old\n-new\n" },
  ]);
  expect(() => jobs.reviewFiles(id, leaf.id, workspace.id)).toThrow("这份专题交付已更新或不可用");
}, 20_000);

it.each([false, true])("accepts independent Plane jobs for one Bot, keeps overflow in order, and fills a slot before requester confirmation (public report %s)", async withReport => {
  const { jobs, host, store, servers, request } = prepare(undefined, undefined, false);
  const board = host.teamTasks.board;
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
  const startItem = board.startPlaneBotItem.bind(board);
  let releaseClaim!: () => void;
  const claimPending = new Promise<void>((resolve) => { releaseClaim = resolve; });
  const claim = vi.spyOn(board, "startPlaneBotItem").mockImplementationOnce(async (...args) => {
    await claimPending;
    return startItem(...args);
  });
  const intake = jobs.intake(itemId, { ...request, useWorktree: false });
  try {
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1), waitOptions);
    const second = await jobs.intake(otherItemId, request);
    expect(second).toMatchObject({ botId: request.botId, itemId: otherItemId, state: "executing", rootTaskId: expect.any(String) });
    const [third, replay] = await Promise.all([jobs.intake(thirdItemId, request), jobs.intake(thirdItemId, request)]);
    expect(third).toMatchObject({ itemId: thirdItemId, state: "queued", jobId: expect.any(String) });
    expect(replay).toMatchObject({ state: "queued", jobId: third.jobId });
    expect(await jobs.intake(fourthItemId, request)).toMatchObject({ itemId: fourthItemId, state: "queued" });
    expect(claim.mock.calls.map(([, id]) => id)).toEqual([itemId, otherItemId, thirdItemId, fourthItemId]);
  } finally {
    releaseClaim();
    await intake;
  }
  const first = await intake;
  const rootId = first.rootTaskId!;
  const second = await jobs.forItem(otherItemId);
  expect(rootId).not.toBe(second!.rootTaskId);
  expect(first.topicId).not.toBe(second!.topicId);
  expect((await jobs.forBot(request.botId, true)).map((job) => job.itemId).sort()).toEqual([itemId, otherItemId, thirdItemId, fourthItemId].sort());
  const chat = await host.bots.newChat(request.botId, { id: "while-on-order-chat", text: "聊一下其他事情。" });
  expect(chat.id).toBeTruthy();
  const { session: sourceSession } = await host.tasks.createTask({ title: "来源任务", firstSession: { profileId: "test" } });
  const mention = { id: "while-on-order-mention", sourceSessionId: sourceSession!.id, text: "@审核员 请给个建议" };
  await host.bots.mention(request.botId, mention);
  const reply = await host.bots.ask(sourceSession!.id, mention.id, "请给个建议。");
  await vi.waitFor(() => expect(store.getItem(`bot-reply:${reply.id}`)).toMatchObject({ sessionId: sourceSession!.id }), waitOptions);

  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const proposal = await proposeAsLead(host, store, lead.id, { summary: "检查工单", tasks: [{ title: "检查项目", firstMessage: "查看项目文件" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const publicReport = { summary: "项目文件已按要求核对", checks: [{ index: 1, operation: "打开项目文件", expected: "原文可读", actual: "已读到原文" }] };
  const workerCheck = { criterion: "完成任务要求", status: "verified" as const, detail: "测试验证通过" };
  expect(() => host.orchestration.submit(worker.id, "已检查", "读取项目文件", { publicReport, acceptanceChecks: [workerCheck] })).toThrow("总主控");
  const report = host.orchestration.submit(worker.id, "已检查", "读取项目文件", { acceptanceChecks: [workerCheck] });
  host.orchestration.review(lead.id, report.id, true, "通过");
  const acceptanceChecks = [{ criterion: "项目文件可读取", status: "verified" as const, detail: "在执行目录读取 fixture.txt，内容符合预期。原文：" + "A".repeat(300) }];
  const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "摘".repeat(20_000), "证".repeat(20_000), { acceptanceChecks, ...(withReport && { publicReport }) }), waitOptions);
  expect(result.publicReport).toEqual(withReport ? publicReport : undefined);
  expect((await jobs.forItem(itemId))?.delivery?.acceptanceChecks).toEqual(acceptanceChecks);
  await vi.waitFor(async () => expect(await jobs.forItem(thirdItemId)).toMatchObject({ state: "executing", rootTaskId: expect.any(String) }), waitOptions);
  expect(await jobs.forItem(fourthItemId)).toMatchObject({ state: "queued" });
  const finish = vi.spyOn(board, "finishPlaneBotItem").mockResolvedValue("delivery-comment");
  await host.internalPlugins.change("orders", { action: "configure", preferences: { sessionTool: false, autoRefresh: false, deliveryReport: true } });
  host.orchestration.reviewByUser(rootId, result.id, true, "工程验收通过");
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "sent", requesterReview: "waiting" }), waitOptions);
  const comment = finish.mock.calls[0]![0].summary;
  const attachment = finish.mock.calls[0]![0].report!;
  expect(attachment.identity.name).toMatch(/\.html$/);
  const html = await attachment.upload!.body.text();
  expect(html).toContain("摘".repeat(20_000));
  if (withReport) {
    expect(html + comment).not.toMatch(/证证证|在执行目录读取 fixture.txt/);
    expect(html).toContain("已读到原文");
    expect(html).toContain(publicReport.summary);
    expect(comment).not.toContain(publicReport.summary);
    expect(comment).toContain("【已验证】项目文件可读取");
  } else {
    expect(html).toContain("证".repeat(20_000));
    expect(comment).toContain("【已验证】项目文件可读取\n在执行目录读取 fixture.txt，内容符合预期。");
    expect(comment).toContain("内容已截断");
  }
  expect(html).not.toContain('id="amo-review-v1"');
  expect(comment.length).toBeLessThanOrEqual(40_100);
  expect(await jobs.forItem(fourthItemId)).toMatchObject({ state: "queued" });
  expect(await jobs.intake(otherItemId, request)).toMatchObject({ jobId: second!.jobId, rootTaskId: second!.rootTaskId });

  vi.spyOn(board, "readPlaneBotFeedback").mockResolvedValue({ status: "confirmed", commentId: "requester-comment" });
  host.teamTasks.planeFeedback.refresh();
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ requesterReview: "confirmed" }), waitOptions);
  expect(store.getTask(rootId)?.archivedAt).toBeFalsy();
  expect(await jobs.forItem(otherItemId)).toMatchObject({ state: "executing", rootTaskId: second!.rootTaskId });
  expect(await jobs.forItem(fourthItemId)).toMatchObject({ state: "queued" });
  expect(claim).toHaveBeenCalledTimes(4);
  await host.botLeads.flush();
}, 25_000);

it.each(["auto", "manual", "read-only", "retarget", "invalid", "restart"] as const)("delivers bound orders to a bare origin before requesting board review (%s)", async scenario => {
  const { jobs, host, store, servers, request, git, roles, root, close } = prepare(undefined, undefined, false);
  const origin = seedOrigin(git);
  const branch = "feature/merge";
  git("branch", branch);
  git("push", "--quiet", "origin", branch);
  const mode = scenario === "manual" ? "manual" as const : "auto" as const;
  const bind = (name: string) => store.setKv("team-board:intake-center", JSON.stringify({ version: 2, enabled: false, assignments: [],
    scopes: [{ id: "demo", workspaceId: request.workspaceId, conditions: { enabled: true, keywords: [], requesters: [], projectIds: [project], delivery: { branch: name, mode } } }] }));
  bind(branch);
  const before = git("rev-parse", "HEAD");
  const sent: string[] = [];
  if (scenario === "restart") vi.spyOn(deliveryValidation, "validateDeliveryCandidate")
    .mockRejectedValueOnce(new HostError("runtime_error", "读取交付对象超时，请重试本次交付。"));
  vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockImplementation(async input => {
    expect(gitAt(origin, "show", branch + ":fixture.txt")).toBe(scenario === "read-only" ? "committed" : "verified");
    sent.push(input.summary);
    return "receipt";
  });
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("检查完毕。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: true, startBranch: branch, expectedDelivery: { branch, mode } });
  expect(job.deliveryTarget).toEqual({ branch, mode });
  expect(roles.get(itemId)).toBe("doing");
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "user").length).toBeGreaterThan(0);
    return session!;
  }, waitOptions);
  const [kickoff] = store.listItems(lead.id).flatMap(i => i.type === "user" ? [i.text] : []);
  expect(kickoff).toContain(`由 Studio 统一交付到 origin/${branch}`);
  expect(kickoff).toContain("不得自行切换分支、合入或推送");
  const proposal = await proposeAsLead(host, store, lead.id, { summary: "核对", tasks: [{ title: "处理附件", firstMessage: "核对附件" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  if (scenario !== "read-only") writeFileSync(join(worker.cwd!, "fixture.txt"), "verified");
  if (scenario === "invalid") writeFileSync(join(worker.cwd!, "package.json"), "{");
  const checks = { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified" as const, detail: "测试验证通过" }] };
  const api = host.orchestration;
  const evidence = api.submit(worker.id, "已核对", "逐项测试", checks);
  api.review(lead.id, evidence.id, true, "通过");
  if (scenario === "retarget") bind("main");
  const result = await vi.waitFor(() => api.submit(lead.id, "完成附件核对", "内部记录不外发", checks), waitOptions);
  if (scenario === "manual") {
    await vi.waitFor(() => expect(jobs.keepsHostAlive).toBe(false), waitOptions);
    expect(sent).toEqual([]);
    expect(api.results(rootId).at(-1)?.state).toBe("submitted");
    await api.reviewByUserAsync(rootId, result.id, true, "本版已经验收");
  }
  if (scenario === "restart") {
    await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({
      state: "failed", error: expect.stringMatching(/校验交付对象.*超时/), canRetry: true,
    }), { timeout: 20000 });
    expect(api.results(rootId).at(-1)).toMatchObject({ id: result.id, state: "accepted" });
    expect(gitAt(origin, "rev-parse", branch)).toBe(before);
    expect(sent).toEqual([]);
    await close();
    const restarted = start(root, true);
    const send = vi.spyOn(restarted.host.teamTasks.board, "finishPlaneBotItem").mockImplementation(async input => {
      expect(input.resultId).toBe(result.id);
      expect(gitAt(origin, "show", branch + ":fixture.txt")).toBe("verified");
      return "recovered-receipt";
    });
    restarted.host.startWorkflows();
    restarted.host.startWorkflows();
    await vi.waitFor(async () => expect(await restarted.jobs.forItem(itemId)).toMatchObject({ state: "sent" }), { timeout: 20000 });
    expect(deliveryValidation.validateDeliveryCandidate).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(gitAt(origin, "rev-parse", branch + "^")).toBe(before);
  } else if (scenario === "invalid") {
    await vi.waitFor(() => expect(store.getTask(rootId)?.column).toBe("doing"), { timeout: 25000 });
    expect(api.results(rootId).at(-1)?.state).toBe("returned");
    expect(sent).toEqual([]);
    expect(gitAt(origin, "rev-parse", branch)).toBe(before);
    await host.botLeads.flush();
  } else if (scenario === "retarget") {
    await vi.waitFor(() => expect(jobs.keepsHostAlive).toBe(false), waitOptions);
    expect(api.results(rootId).at(-1)?.state).toBe("submitted");
    expect(sent).toEqual([]);
    expect(gitAt(origin, "rev-parse", branch)).toBe(before);
  } else {
    await vi.waitFor(async () => {
      const current = await jobs.forItem(itemId);
      expect(current?.state, current?.error ?? JSON.stringify(current?.originalReview)).toBe("sent");
    }, { timeout: 20000, interval: 250 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(scenario === "read-only" ? "无代码推送" : gitAt(origin, "rev-parse", branch));
    expect(sent[0]).toContain(mode === "auto" ? "自动核验通过" : "人工验收通过");
    expect(sent[0]).not.toContain("内部记录不外发");
  }
  expect(gitAt(origin, "rev-parse", "main")).toBe(before);
  expect(git("rev-parse", "HEAD")).toBe(before);
}, 60000);

async function deliverForRework(instance: ReturnType<typeof start>, rootId: string) {
  const lead = await vi.waitFor(() => {
    const session = instance.store.getSession(instance.host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const plan = await proposeAsLead(instance.host, instance.store, lead.id, { summary: "检查附件", tasks: [{ title: "核对附件", firstMessage: "读取并验证" }] });
  const worker = await vi.waitFor(() => {
    const session = instance.store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const evidence = instance.host.orchestration.submit(worker.id, "附件已核对", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  instance.host.orchestration.review(lead.id, evidence.id, true, "通过");
  return vi.waitFor(() => instance.host.orchestration.submit(lead.id, "本轮交付", "附件已逐项验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
}

it.each(["unchanged", "reassigned", "cancelled", "changed"] as const)("checks an immediate engineering return against the %s original even with a free slot", async (state) => {
  const fixture = prepare(undefined, undefined, false);
  const { host, store, jobs, request, servers, roles, item, boardCall } = fixture;
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已查看。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  const root = job.rootTaskId!, lead = host.botLeads.currentTerm(root)!.sessionId!;
  const result = await deliverForRework(fixture, root);
  const message = "请在原单范围内补核附件";
  const received = () => store.listItems(lead).filter(i => i.type === "user" && i.text.includes(message) && !i.delivery);
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  const title = item.title;
  if (state === "cancelled") roles.set(itemId, "cancelled");
  if (state === "changed") item.title = "已换成其他工作";
  if (state === "reassigned") read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const current = await original.apply(this, args);
    if (args[0] === itemId) current.detail.card.assignee = { kind: "robot", id: "rb_next", name: "另一位负责人" };
    return current;
  });
  for (let i = 0; i < 2; i++) host.orchestration.reviewByUser(root, result.id, false, message);
  if (state !== "unchanged") {
    await vi.waitFor(async () => expect(received().length || (await jobs.forItem(itemId))?.state === "failed").toBeTruthy(), waitOptions);
    expect(received()).toHaveLength(0);
    expect(await jobs.forItem(itemId)).toMatchObject({ state: "failed", canRetry: true, failureStage: "rework",
      error: expect.stringContaining(state === "reassigned" ? "负责人" : state === "changed" ? "范围" : "取消") });
    expect((await jobs.attention()).find(entry => entry.rootTaskId === root)).toMatchObject({ state: "failed", failureStage: "rework" });
    if (state === "cancelled") {
      fixture.switchAccount("rb_other");
      await expect(jobs.retry(root)).rejects.toThrow("账号");
      await expect(jobs.retryForBot(request.botId, job.jobId!)).rejects.toThrow("账号");
      expect(received()).toHaveLength(0);
      fixture.switchAccount(viewerId);
    }
    roles.set(itemId, "doing");
    item.title = title;
    read.mockImplementation(original);
    if (state === "cancelled") await jobs.retry(root);
    else await Promise.all([jobs.retryForBot(request.botId, job.jobId!), jobs.retryForBot(request.botId, job.jobId!)]);
  }
  await vi.waitFor(() => expect(received()).toHaveLength(1), waitOptions);
  expect((await jobs.attention()).find(entry => entry.rootTaskId === root)).not.toHaveProperty("failureStage", "rework");
  expect(host.botLeads.currentTerm(root)?.sessionId).toBe(lead);
  expect(boardCall.mock.calls.filter(([action]) => action === "claim")).toHaveLength(1);
}, 25_000);

it.each(["read", "offline", "returned again"] as const)("retires only the old return when a newer delivery arrives during the original check (%s)", async (race) => {
  const fixture = prepare(undefined, undefined, false);
  const { host, store, jobs, request, servers } = fixture;
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已查看。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: false });
  const root = job.rootTaskId!, old = await deliverForRework(fixture, root);
  const lead = host.botLeads.currentTerm(root)!.sessionId!;
  const board = host.teamTasks.board, read = board.planeBotItem.bind(board);
  let latest: string | undefined;
  vi.spyOn(board, "planeBotItem").mockImplementationOnce(async (...args) => {
    const item = await read(...args);
    latest = host.orchestration.submit(lead, "新版交付", "已复核附件", {
      acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "已复核附件" }],
    }).id;
    if (race === "returned again") host.orchestration.reviewByUser(root, latest, false, "再核新版附件");
    if (race === "offline") throw new HostError("runtime_error", "旧退回读单失败");
    return item;
  });
  host.orchestration.reviewByUser(root, old.id, false, "旧版退回");
  await vi.waitFor(() => expect(latest, host.orchestration.results(root).at(-1)?.state).toBeTruthy(), waitOptions);
  const received = (text: string) => store.listItems(lead).filter(i => i.type === "user" && i.text.includes(text) && !i.delivery);
  if (race === "returned again") await vi.waitFor(() => expect(received("再核新版附件")).toHaveLength(1), waitOptions);
  else await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "review", delivery: { resultId: latest } }), waitOptions);
  expect(received("旧版退回")).toHaveLength(0);
  expect(await jobs.forItem(itemId)).not.toHaveProperty("error");
  expect(host.orchestration.results(root).map(r => r.id)).toEqual([old.id, latest]);
}, 25_000);

it.each(["engineering review", "requester feedback", "board rejection", "reassigned review", "changed review"] as const)("queues rework from %s across restart and resumes the same Plane root once a slot opens", async (entry) => {
  const fixture = prepare(undefined, undefined, false);
  const { request, host, jobs } = fixture;
  const message = "请重新核对工单附件的尺寸";
  const feedback = entry === "board rejection" ? { status: "returned", note: message, at: undefined } as const : { status: "waiting" } as const;
  const model = await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") });
  fixture.servers.fakes.set("test", model);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 1 } } }, request.botId);
  const original = await jobs.intake(itemId, { ...request, useWorktree: false });
  expect((await jobs.intake(otherItemId, { ...request, useWorktree: false })).state).toBe("queued");
  const rootId = original.rootTaskId!;
  const result = await deliverForRework(fixture, rootId);
  const second = await vi.waitFor(async () => {
    const job = await jobs.forItem(otherItemId);
    expect(job?.state).toBe("executing");
    return job!;
  }, waitOptions);
  const beforeRestart = vi.spyOn(host.teamTasks.board, "startPlaneBotItem");
  if (entry.endsWith("review")) {
    for (let i = 0; i < 2; i++) host.orchestration.reviewByUser(rootId, result.id, false, message);
  } else {
    vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("comment-for-return");
    vi.spyOn(host.teamTasks.board, "readPlaneBotFeedback").mockResolvedValue(feedback);
    host.orchestration.reviewByUser(rootId, result.id, true, "工程验收通过");
    await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "sent", requesterReview: "waiting" }), waitOptions);
    const returnOrder = () => host.teamTasks.planeFeedback.submit(request.botId, original.jobId!, result.id, message);
    if (entry === "board rejection") await host.teamTasks.poller.poke();
    else await Promise.all([returnOrder(), returnOrder()]);
  }
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "queued", rootTaskId: rootId, jobId: original.jobId });
  expect(await jobs.forItem(otherItemId)).toMatchObject({ state: "executing", rootTaskId: second.rootTaskId });
  await host.botLeads.flush();
  // Restart just the Host. The model server still owns both existing threads.
  fixture.servers.fakes.delete("test");
  await fixture.close();
  const restored = start(fixture.root, true);
  restored.servers.fakes.set("test", model);
  vi.spyOn(restored.host.teamTasks.board, "readPlaneBotFeedback").mockResolvedValue(feedback);
  const claim = vi.spyOn(restored.host.teamTasks.board, "startPlaneBotItem");
  restored.host.startWorkflows();
  expect(await restored.jobs.forItem(itemId)).toMatchObject({ state: "queued", rootTaskId: rootId });
  const leadSessionId = restored.host.botLeads.currentTerm(rootId)!.sessionId!;
  const receivedReturns = () => restored.store.listItems(leadSessionId).filter((item) => item.type === "user" && item.text.includes(message) && !item.delivery);
  expect(receivedReturns()).toHaveLength(0);
  let changed = entry === "reassigned review" || entry === "changed review";
  if (changed) {
    const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), originalRead = read.getMockImplementation()!;
    read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
      const current = await originalRead.apply(this, args);
      if (changed && args[0] === itemId) {
        if (entry === "reassigned review") current.detail.card.assignee = { kind: "robot", id: "rb_next", name: "另一位负责人" };
        else current.detail.card.title = "另一项工作";
      }
      return current;
    });
  }
  await deliverForRework(restored, second.rootTaskId!);
  if (changed) {
    await vi.waitFor(async () => expect((await restored.jobs.forItem(itemId))?.state).not.toBe("queued"), waitOptions);
    expect(await restored.jobs.forItem(itemId)).toMatchObject({ state: "failed", canRetry: true, failureStage: "rework", error: expect.stringContaining(entry === "reassigned review" ? "负责人" : "范围") });
    expect(receivedReturns()).toHaveLength(0);
    changed = false;
    await restored.jobs.retryForBot(request.botId, original.jobId!);
  }
  await vi.waitFor(async () => {
    expect(await restored.jobs.forItem(itemId)).toMatchObject({ state: "executing", rootTaskId: rootId, topicId: original.topicId });
    expect(receivedReturns()).toHaveLength(1);
  }, waitOptions);
  expect(await restored.jobs.forItem(otherItemId)).toMatchObject({ state: "review", rootTaskId: second.rootTaskId });
  const reopens = [...beforeRestart.mock.calls, ...claim.mock.calls].filter(([, id]) => id === itemId);
  expect(reopens).toEqual(entry.endsWith("review") ? [] : [[source, itemId, viewerId]]);
  await restored.host.botLeads.flush();
}, 25_000);

it("runs an optional Plane delivery check read-only even when the receiving Bot uses full access at home", async () => {
  const { host, store, request, workspace } = prepare(undefined, undefined, false);
  host.bots.save({ changes: { permission: "full-auto" } }, request.botId);
  const home = await host.bots.home(request.botId);
  const check = await host.bots.request(request.botId, { id: "plane-review", destination: "new", text: "核对工单的交付记录。" }, false, undefined, workspace.id);
  expect(check.sessionId).toBeTruthy();
  expect(store.getSession(check.sessionId!)?.options.permission).toBe("read-only");
  expect(store.getSession(home.id)?.options.permission).toBe("full-auto");
});

it("routes a managed worker's native questions and permissions through its Bot while leaving business decisions with the manager", async () => {
  const { host, store, request, jobs, workspace } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, request);
  await host.botLeads.flush();
  const manager = store.createTask({ title: "任务负责人", workspaceId: workspace.id, topicId: job.topicId, managerTaskId: job.rootTaskId, lead: true });
  const task = store.createTask({ title: "执行", workspaceId: workspace.id, topicId: job.topicId, managerTaskId: manager.id });
  const unrelated = store.createTask({ title: "同专题其他任务", workspaceId: workspace.id, topicId: job.topicId });
  const session = (taskId: string) => store.createSession({ taskId, topicId: null, workspaceId: workspace.id, runtime: "codex",
    profileId: "test", kind: "main", parentId: null, title: "执行", status: "running", runtimeRef: null, writer: "workbench" });
  const worker = session(task.id), outside = session(unrelated.id), createdAt = new Date().toISOString();
  const decision = host.collab.requestDecisionFromSession(worker.id, "子任务的业务决策", ["一", "二"]);
  expect(decision.routedToTaskId).toBe(manager.id);
  const question = { type: "question" as const, source: "codex-async" as const, state: "pending" as const, questions: [], createdAt };
  store.appendItem({ ...question, id: "outside-request", sessionId: outside.id });
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "executing" });
  const prompt = store.appendItem({ ...question, id: "worker-request", sessionId: worker.id });
  const approve = store.appendItem({ type: "approval", state: "pending", kind: "command", approvalId: "native-id", summary: "运行命令",
    id: "worker-approval", sessionId: worker.id, createdAt });
  const events = vi.fn();
  host.on("event", events);
  host.publish({ type: "item.appended", item: prompt });
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: "plane.bot.changed", rootTaskId: job.rootTaskId }));
  const [inChat] = await jobs.forBot(request.botId, true);
  expect(inChat).toMatchObject({ state: "awaiting-user", requests: [
    { id: prompt.id, sessionId: worker.id }, { approvalId: "native-id", sessionId: worker.id },
  ] });
  expect(inChat!.decisions).toBeUndefined();
  expect(await jobs.attention()).toMatchObject([{ state: "awaiting-user", requestTaskIds: [task.id], botSessionId: job.botSessionId }]);
  if (prompt.type !== "question" || approve.type !== "approval") throw new Error("expected runtime prompts");
  host.publish({ type: "item.updated", item: store.replaceItem({ ...prompt, state: "answered" }) });
  host.publish({ type: "item.updated", item: store.replaceItem({ ...approve, state: "accepted" }) });
  expect((await jobs.attention())[0]).toMatchObject({ state: "executing" });
  expect((await jobs.forItem(itemId))?.requests).toBeUndefined();
  host.off("event", events);
});

it("refuses an intake with its own worktree before Plane moves the item when the base records the project folder as a file", async () => {
  const { host, request, jobs, repo, git } = prepare(undefined, "tool", false);
  // The base records tool as a file; on disk the person made it the registered folder and has not committed that yet.
  git("rm", "-r", "-q", "--", "tool");
  writeFileSync(join(repo, "tool"), "a file");
  git("add", "--", "tool");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "tool as a file");
  rmSync(join(repo, "tool"));
  mkdirSync(join(repo, "tool"));
  const claim = vi.spyOn(host.teamTasks.board, "startPlaneBotItem");
  const failed = await jobs.intake(itemId, { ...request, useWorktree: true });
  expect(failed).toMatchObject({ manualIntake: true, state: "failed", error: expect.stringContaining("Git 基准里的「tool」不是文件夹"), taskId: null });
  expect(claim).not.toHaveBeenCalled();
});

it("retries an interrupted manual intake without an independent worker or a duplicate topic", async () => {
  const { host, store, request, jobs } = prepare(undefined, undefined, false);
  const topicCount = store.listTopics().length;
  const claim = vi.spyOn(host.teamTasks.board, "startPlaneBotItem").mockRejectedValueOnce(new Error("连接中断"));
  const failed = await jobs.intake(itemId, request);
  expect(failed).toMatchObject({ manualIntake: true, state: "failed", canRetry: true, error: "连接中断", taskId: null });
  expect(store.listTopics()).toHaveLength(topicCount);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, allowPlaneIntake: false } } }, request.botId);
  const recovered = await jobs.retryForBot(request.botId, failed.jobId!);
  expect(recovered).toMatchObject({ mode: "managed", state: "executing", rootTaskId: expect.any(String), jobId: failed.jobId });
  expect(store.listTopics()).toHaveLength(topicCount + 1);
  expect(claim).toHaveBeenCalledTimes(2);
  expect(host.bots.sidebar().workers).toEqual([]);
  await host.botLeads.flush();
});

it("automatically reconciles a lost initial claim response and creates only one root and topic", async () => {
  const { host, store, request, jobs } = prepare(undefined, undefined, false);
  const board = host.teamTasks.board;
  const startClaim = board.startPlaneBotItem.bind(board);
  const claim = vi.spyOn(board, "startPlaneBotItem").mockImplementationOnce(async (...args) => {
    await startClaim(...args);
    throw new HostError("runtime_error", "initial claim response lost");
  });
  const initial = await jobs.intake(itemId, request);
  expect(initial.jobId).toBeTruthy();
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ jobId: initial.jobId, mode: "managed", rootTaskId: expect.any(String) }), waitOptions);
  expect(claim).toHaveBeenCalledTimes(2);
  expect(claim.mock.calls[1]).toEqual(claim.mock.calls[0]);
  expect(store.listTopics()).toHaveLength(1);
  expect(store.listTasks().filter((task) => task.lead && !task.managerTaskId)).toHaveLength(1);
}, 20_000);

it("shows a rejected lead kickoff that could not recover as a failed Plane job", async () => {
  const { host, store, servers, request, jobs } = prepare(undefined, undefined, false);
  const handle = await servers.ensure("test");
  const native = handle.client.request.bind(handle.client);
  const dispatch = vi.spyOn(handle.client, "request").mockImplementation((method, args, options) => {
    if (method === "turn/start") return Promise.reject(new RpcError(method, -32603, "fixture runtime rejected the kickoff"));
    return native(method, args, options);
  });
  const initial = await jobs.intake(itemId, request);
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({
    jobId: initial.jobId, state: "failed", failureStage: "execution", error: expect.stringContaining("fixture runtime rejected the kickoff"),
  }), waitOptions);
  expect(dispatch.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2);
  expect(store.listTasks().filter((task) => task.lead && !task.managerTaskId)).toHaveLength(1);
  expect((await jobs.attention()).some((row) => row.id === initial.jobId && row.state === "failed")).toBe(true);
}, 20_000);

it("reattaches an active Plane worker after Host restart and settles its stale approval status", async () => {
  const { root, host, store, servers, request, jobs, close } = prepare(undefined, undefined, false);
  const initial = await jobs.intake(itemId, { ...request, useWorktree: true });
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(initial.rootTaskId!)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const plan = await proposeAsLead(host, store, lead.id, { summary: "冷启动恢复夹具", tasks: [{ key: "worker", title: "执行" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    const [turn] = store.findItems(session!.id, "turn", {}, { newest: true, limit: 1 });
    expect(turn).toMatchObject({ state: "completed" });
    return session!;
  }, waitOptions);
  const [turn] = store.findItems(worker.id, "turn", {}, { newest: true, limit: 1 });
  if (turn?.type !== "turn") throw new Error("expected the worker's native turn");
  store.replaceItem({ ...turn, state: "running", endedAt: undefined });
  store.updateSession(worker.id, { status: "awaiting-approval" });
  const original = servers.fakes.get("test")!.threads.get(worker.runtimeRef!)!;
  await close();

  const restarted = start(root, true);
  const restored = await startFakeAppServer();
  restored.threads.set(worker.runtimeRef!, original);
  restarted.servers.fakes.set("test", restored);
  await restarted.runtime.reconnectPlaneWorktreeSessions();
  expect(restored.calls.filter((call) => call.method === "thread/resume").map((call) => call.params)).toContainEqual(
    expect.objectContaining({ threadId: worker.runtimeRef }),
  );
  expect(restored.calls.some((call) => call.method === "turn/start")).toBe(false);
  expect(restarted.store.getSession(worker.id)).toMatchObject({ runtimeRef: worker.runtimeRef, status: "interrupted" });
  expect(restarted.store.getItem(turn.id)).toMatchObject({ state: "interrupted" });
}, 25_000);

it("archives a failed intake without a topic, retains its history, and frees the Bot after Host restart", async () => {
  const { host, request, jobs, root, close, boardCall } = prepare(undefined, undefined, false);
  vi.spyOn(host.teamTasks.board, "startPlaneBotItem").mockRejectedValueOnce(new Error("连接中断"));
  const failed = await jobs.intake(itemId, request);
  const jobId = failed.jobId!;
  expect(failed).toMatchObject({ state: "failed", canArchiveFailed: true, topicId: null });
  await expect(jobs.archiveFailed("another-bot", jobId)).rejects.toThrow("此工单不属于当前 Bot");
  const boardCalls = boardCall.mock.calls.length;
  await jobs.archiveFailed(request.botId, jobId);
  await jobs.archiveFailed(request.botId, jobId);
  expect(boardCall).toHaveBeenCalledTimes(boardCalls);
  expect(await jobs.attention()).toEqual([]);
  await close();

  const reopened = start(root);
  expect(await reopened.jobs.forBot(request.botId, true)).toEqual([]);
  const history = await reopened.jobs.forBot(request.botId);
  expect(history).toMatchObject([{ jobId, state: "archived" }]);
  expect(history[0]?.canArchiveFailed).toBeUndefined();
  await expect(reopened.jobs.retryForBot(request.botId, jobId)).rejects.toThrow("已归档");
  expect(boardCall).toHaveBeenCalledTimes(boardCalls);
  const next = await reopened.jobs.intake(otherItemId, request);
  expect(next).toMatchObject({ state: "executing", rootTaskId: expect.any(String) });
  await reopened.host.botLeads.flush();
});

it.each([false, true])("archives a failed managed job while respecting its topic scope (shared: %s)", async (shared) => {
  const { host, store, request, jobs, workspace } = prepare(undefined, undefined, false);
  const job = await jobs.intake(itemId, request);
  await host.botLeads.flush();
  const jobId = job.jobId!, topicId = job.topicId!;
  await expect.poll(async () => {
    try { await jobs.archiveFailed(request.botId, jobId); }
    catch (error) { return (error as Error).message; }
  }).toContain("只有执行失败的工单");
  if (shared) store.createTask({ title: "同专题其他任务", workspaceId: workspace.id, topicId });
  store.db.prepare("UPDATE plane_bot_jobs SET error = ? WHERE id = ?").run("执行失败", jobId);
  await jobs.archiveFailed(request.botId, jobId);
  expect(!!store.getTopic(topicId)?.archivedAt).toBe(!shared);
  expect(!!store.getTask(job.rootTaskId!)?.archivedAt).toBe(!shared);
  expect(store.getSession(job.botSessionId!)?.archivedAt).toBeTruthy();
  expect(await jobs.forBot(request.botId, true)).toEqual([]);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "archived" });
});

it("recovers a saved manual intake once the Host can start Bot sessions", async () => {
  const previous = prepare(undefined, undefined, false);
  vi.spyOn(previous.host.teamTasks.board, "startPlaneBotItem").mockRejectedValueOnce(new Error("disconnected"));
  const pending = await previous.jobs.intake(itemId, previous.request);
  expect(pending.state).toBe("failed");
  await previous.close();
  const restarted = start(previous.root, true);
  const claim = vi.spyOn(restarted.host.teamTasks.board, "startPlaneBotItem");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(claim).not.toHaveBeenCalled();
  restarted.host.startWorkflows();
  restarted.host.startWorkflows();
  await vi.waitFor(async () => expect(await restarted.jobs.forItem(itemId)).toMatchObject({
    jobId: pending.jobId, state: "executing", mode: "managed", rootTaskId: expect.any(String),
  }), waitOptions);
  await restarted.host.botLeads.flush();
  expect(claim).toHaveBeenCalledTimes(1);
});

it("preserves a Bot's queued job across restart without occupying another Bot's slots", async () => {
  const previous = prepare(undefined, undefined, false);
  const { host, jobs, request, git } = previous;
  const otherBot = host.bots.save({ name: "其他机器人", purpose: "处理独立工单", memory: "", profileId: "test", workspaceId: null, enabled: true });
  const [first, second] = await Promise.all([jobs.intake(itemId, request), jobs.intake(otherItemId, request)]);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 1 } } }, request.botId);
  const commit = (...args: string[]) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", ...args);
  git("switch", "-qc", "feature/queued");
  commit("intake base");
  const selected = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  const waiting = await jobs.intake(thirdItemId, { ...request, startBranch: "feature/queued" });
  expect(waiting).toMatchObject({ state: "queued", botId: request.botId, startBranch: "feature/queued" });
  git("switch", "-q", "feature/queued");
  commit("branch advanced after intake");
  git("switch", "-q", "main");
  const independent = await jobs.intake(fourthItemId, { ...request, botId: otherBot.id });
  expect(independent).toMatchObject({ state: "executing", botId: otherBot.id });
  await host.botLeads.flush();
  await previous.close();

  const restored = start(previous.root);
  await restored.host.botLeads.flush();
  for (const job of [first, second, independent]) {
    expect(await restored.jobs.forItem(job.itemId)).toMatchObject({ jobId: job.jobId, rootTaskId: job.rootTaskId, state: "executing" });
  }
  expect(await restored.jobs.intake(thirdItemId, request)).toMatchObject({ jobId: waiting.jobId, state: "queued" });
  expect((await restored.jobs.forBot(request.botId, true)).map((job) => job.jobId).sort()).toEqual([first.jobId, second.jobId, waiting.jobId].sort());
  const claim = vi.spyOn(restored.host.teamTasks.board, "startPlaneBotItem");
  restored.host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 3 } } }, request.botId);
  await vi.waitFor(async () => expect(await restored.jobs.forItem(thirdItemId)).toMatchObject({ jobId: waiting.jobId, state: "executing", baseCommit: selected, startBranch: "feature/queued", rootTaskId: expect.any(String) }), waitOptions);
  expect(claim).not.toHaveBeenCalled();
  await restored.host.botLeads.flush();
  const active = (await restored.jobs.forItem(thirdItemId))!;
  const lead = restored.store.listSessions({ taskId: active.rootTaskId! })[0]!;
  expect(gitAt(lead.cwd!, "rev-parse", "HEAD")).toBe(selected);
  expect(git("branch", "--show-current")).toBe("main");
}, 20_000);

it.each(["reassigned", "restart", "late reassignment", "late archive", "late cancellation"] as const)("rechecks the original card before starting a queued lead (%s)", async mode => {
  const previous = prepare(undefined, undefined, false);
  const { host, jobs, request, boardCall } = previous;
  const settings = (planeConcurrency: number) => ({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency } } });
  host.bots.save(settings(1), request.botId);
  const input = { ...request, useWorktree: false };
  expect((await jobs.intake(itemId, input)).state).toBe("executing");
  const second = await jobs.intake(otherItemId, input, mode === "restart" ? { check() {}, checkCard() {} } : undefined);
  expect(second.state).toBe("queued");
  const third = await jobs.intake(thirdItemId, input);
  expect(third.state).toBe("queued");
  await host.botLeads.flush();
  if (mode === "restart") await previous.close();
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  let reassigned = true, reads = 0;
  read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const row = await original.apply(this, args);
    if (reassigned && args[0] === otherItemId && (++reads > 1 || !mode.startsWith("late"))) {
      if (mode === "late archive") row.detail.card.archived = true;
      else if (mode === "late cancellation") row.detail.card.role = "canceled";
      else row.detail.card.assignee = { kind: "robot", id: "rb_next", name: "另一位负责人" };
    }
    return row;
  });
  const current = mode === "restart" ? start(previous.root) : previous;
  current.host.bots.save(settings(2), request.botId);
  await vi.waitFor(async () => expect((await current.jobs.forItem(otherItemId))?.state).not.toBe("queued"), waitOptions);
  const stopped = await current.jobs.forItem(otherItemId);
  expect(stopped).toMatchObject({ state: "failed", error: expect.stringContaining(mode === "late archive" ? "归档" : mode === "late cancellation" ? "取消" : "负责人") });
  expect(stopped?.rootTaskId).toBeFalsy();
  await vi.waitFor(async () => expect(await current.jobs.forItem(thirdItemId)).toMatchObject({ state: "executing", jobId: third.jobId }), waitOptions);
  reassigned = false;
  current.host.bots.save(settings(3), request.botId);
  const resumed = await current.jobs.retryForBot(request.botId, second.jobId!);
  expect(resumed).toMatchObject({ state: "executing", jobId: second.jobId, rootTaskId: expect.any(String) });
  expect((await current.jobs.intake(otherItemId, input)).rootTaskId).toBe(resumed.rootTaskId);
  expect(boardCall.mock.calls.filter(([action, id]) => action === "claim" && id === otherItemId)).toHaveLength(1);
  await current.host.botLeads.flush();
}, 30_000);

it.each(["title", "description"] as const)("does not silently replace a queued order's scope before appointment (%s)", async field => {
  const { host, jobs, store, request, boardCall } = prepare(undefined, undefined, false);
  const settings = (planeConcurrency: number) => ({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency } } });
  host.bots.save(settings(1), request.botId);
  const input = { ...request, useWorktree: false };
  expect((await jobs.intake(itemId, input)).state).toBe("executing");
  const waiting = await jobs.intake(otherItemId, input);
  expect(waiting.state).toBe("queued");
  const receipt = () => store.db.prepare("SELECT plan_hash, item_data FROM plane_bot_jobs WHERE id=?").get(waiting.jobId!)!;
  const initial = receipt();
  expect(initial.plan_hash).toBeTruthy();
  const next = await jobs.intake(thirdItemId, input);
  expect(next.state).toBe("queued");
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  let changed = true;
  read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const row = await original.apply(this, args);
    if (changed && args[0] === otherItemId) row.detail.card[field] = "改为核对另一个项目";
    return row;
  });
  host.bots.save(settings(2), request.botId);
  await vi.waitFor(async () => expect((await jobs.forItem(otherItemId))?.state).not.toBe("queued"), waitOptions);
  const blocked = await jobs.forItem(otherItemId);
  expect(blocked).toMatchObject({ state: "failed", error: expect.stringContaining("范围") });
  expect(receipt()).toEqual(initial);
  expect(blocked?.rootTaskId).toBeFalsy();
  expect(store.db.prepare("SELECT COUNT(*) AS n FROM plane_bot_approvals WHERE job_id=?").get(waiting.jobId!)?.n).toBe(0);
  await vi.waitFor(async () => expect(await jobs.forItem(thirdItemId)).toMatchObject({ jobId: next.jobId, state: "executing" }), waitOptions);
  changed = false;
  host.bots.save(settings(3), request.botId);
  expect(await jobs.retryForBot(request.botId, waiting.jobId!)).toMatchObject({ jobId: waiting.jobId, state: "executing", planHash: initial.plan_hash });
  expect(boardCall.mock.calls.filter(([action, id]) => action === "claim" && id === otherItemId)).toHaveLength(1);
  await host.botLeads.flush();
}, 30_000);

it("requires an active, assigned, in-progress card when a queue slot opens", async () => {
  const { host, roles } = prepare(undefined, undefined, false);
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  const resume = () => host.teamTasks.board.planeBotItem(source, itemId, viewerId, true);
  for (const state of ["done", "cancelled", "canceled", "review", "todo"]) {
    roles.set(itemId, state);
    await expect(resume()).rejects.toThrow("排队期间");
  }
  roles.set(itemId, "doing");
  for (const change of [{ archived: true }, { assignee: null }, { assignee: { id: viewerId, kind: "person", name: "同名成员" } }]) {
    read.mockImplementationOnce(async function (this: GorillaTeamBoard, ...args) {
      const row = await original.apply(this, args);
      Object.assign(row.detail.card, change);
      return row;
    });
    await expect(resume()).rejects.toThrow("排队期间");
  }
  await expect(resume()).resolves.toMatchObject({ id: itemId, stateId: "doing" });
});

it("keeps a disabled Bot's queue on hold and skips a Plane job cancelled before its slot opens", async () => {
  const { host, jobs, request, roles } = prepare(undefined, undefined, false);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 1 } } }, request.botId);
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "executing" });
  expect(await jobs.intake(otherItemId, request)).toMatchObject({ state: "queued" });
  const third = await jobs.intake(thirdItemId, request);
  expect(third.state).toBe("queued");
  await host.botLeads.flush();
  host.bots.save({ changes: { enabled: false, preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 2 } } }, request.botId);
  roles.set(otherItemId, "cancelled");
  expect(await jobs.intake(otherItemId, request)).toMatchObject({ state: "queued" });
  const claim = vi.spyOn(host.teamTasks.board, "startPlaneBotItem");
  host.bots.save({ changes: { enabled: true } }, request.botId);
  await vi.waitFor(async () => expect(await jobs.forItem(otherItemId)).toMatchObject({ state: "failed", error: expect.stringContaining("排队期间"), canArchiveFailed: true }), waitOptions);
  await vi.waitFor(async () => expect(await jobs.forItem(thirdItemId)).toMatchObject({ jobId: third.jobId, state: "executing" }), waitOptions);
  expect(claim).not.toHaveBeenCalled();
  await host.botLeads.flush();
}, 15_000);

it("freezes the inherited checkout at intake before the job is queued", async () => {
  const { host, jobs, request, store } = prepare(undefined, undefined, false);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 1 } } }, request.botId);
  // @ts-expect-error HTTP callers can send a value outside the checkout enum.
  await expect(jobs.intake(itemId, { ...request, checkoutMode: "other" })).rejects.toThrow(/检出方式/);
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "executing", checkoutMode: "full" });
  writeWorktreeSettings(store, { checkoutMode: "sparse" });
  expect(await jobs.intake(otherItemId, request)).toMatchObject({ state: "queued", checkoutMode: "sparse" });
  writeWorktreeSettings(store, { checkoutMode: "full" });
  expect(await jobs.intake(otherItemId, { ...request, checkoutMode: "full" })).toMatchObject({ state: "queued", checkoutMode: "sparse" });
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 2 } } }, request.botId);
  const active = await vi.waitFor(async () => {
    const job = await jobs.forItem(otherItemId);
    expect(job).toMatchObject({ state: "executing", checkoutMode: "sparse", rootTaskId: expect.any(String) });
    return job!;
  }, waitOptions);
  await host.botLeads.flush();
  expect(host.taskPlans.worktrees.hasSparse(active.rootTaskId!)).toBe(true);
}, 30_000);

it("has no async gap between the final original-directory check and the Git switch", async () => {
  const { host, jobs, request, git, repo } = prepare(undefined, undefined, false);
  const column = "feature/current";
  git("branch", column);
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  let lost = false, active = false;
  read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const row = await original.apply(this, args);
    if (lost) row.detail.card.assignee = null;
    if (row.detail.card.role === "doing") active = true;
    return row;
  });
  const run = gitReview.git;
  vi.spyOn(gitReview, "git").mockImplementation(async (cwd, args, ...rest) => {
    if (cwd === repo && active && args[0] === "symbolic-ref") lost = true;
    if (args[0] === "switch" && lost) throw new Error("在检查和切换之间再次等待，原单已被改派");
    return run(cwd, args, ...rest);
  });
  const record = await jobs.intake(itemId, { ...request, useWorktree: false, startBranch: column });
  expect(record, record.error).toMatchObject({ state: "executing", rootTaskId: expect.any(String) });
  expect(git("branch", "--show-current")).toBe(column);
  await host.botLeads.flush();
}, 20_000);

it("does not switch the original directory if reassigned while waiting for it", async () => {
  const { host, jobs, request, git, repo } = prepare(undefined, undefined, false);
  git("branch", "feature/obsolete");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const root = git("rev-parse", "--show-toplevel");
  const read = vi.mocked(GorillaTeamBoard.prototype.readCardForRobot), original = read.getMockImplementation()!;
  let changed = false;
  read.mockImplementation(async function (this: GorillaTeamBoard, ...args) {
    const row = await original.apply(this, args);
    if (changed) row.detail.card.assignee = null;
    return row;
  });
  const marker = vi.spyOn(jobs["startingOriginalCheckouts"], "get").mockReturnValueOnce(gate);
  const operation = jobs.intake(itemId, { ...request, useWorktree: false, startBranch: "feature/obsolete" });
  try {
    await vi.waitFor(() => expect(marker).toHaveBeenCalled(), waitOptions);
    changed = true;
  } finally { release(); }
  expect(await operation).toMatchObject({ state: "failed", error: expect.stringContaining("负责人") });
  expect(git("branch", "--show-current")).toBe("main");
  expect(git("rev-parse", "--show-toplevel")).toBe(root);
  expect(host.store.getWorkspace(request.workspaceId)?.path).toBe(repo);
  expect((await jobs.forItem(itemId))?.rootTaskId).toBeFalsy();
}, 20_000);

it("defers an original-directory branch switch until the job gets a slot", async () => {
  const { host, jobs, request, git } = prepare(undefined, undefined, false);
  git("branch", "feature/queued-original");
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 1 } } }, request.botId);
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "executing" });
  expect(await jobs.intake(otherItemId, { ...request, useWorktree: false, startBranch: "feature/queued-original" }))
    .toMatchObject({ state: "queued", startBranch: "feature/queued-original" });
  expect(git("branch", "--show-current")).toBe("main");
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 2 } } }, request.botId);
  await vi.waitFor(async () => expect(await jobs.forItem(otherItemId)).toMatchObject({ state: "executing", startBranch: "feature/queued-original" }), waitOptions);
  expect(git("branch", "--show-current")).toBe("feature/queued-original");
  await host.botLeads.flush();

  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, planeConcurrency: 3 } } }, request.botId);
  expect(await jobs.intake(thirdItemId, { ...request, useWorktree: false, startBranch: "main" }))
    .toMatchObject({ state: "failed", error: expect.stringContaining("另一张执行中的工单") });
  expect(git("branch", "--show-current")).toBe("feature/queued-original");
}, 25_000);

async function waitForPlan(jobs: HostService["teamTasks"]["planeBots"], id = itemId) {
  return vi.waitFor(async () => {
    const job = await jobs.forItem(id);
    expect(job).toMatchObject({ state: "awaiting-approval", plan: expect.any(String), planHash: expect.any(String), baseCommit: expect.any(String), behind: expect.any(Number) });
    return { text: job!.plan!, planHash: job!.planHash!, baseCommit: job!.baseCommit! };
  }, waitOptions);
}

async function waitForWorker(jobs: HostService["teamTasks"]["planeBots"], store: Store) {
  return vi.waitFor(async () => {
    const job = await jobs.forItem(itemId);
    expect(job).toMatchObject({ taskId: expect.any(String) });
    const worker = store.listSessions({ taskId: job!.taskId! })[0];
    expect(worker?.status).toBe("idle");
    return worker!;
  }, waitOptions);
}

async function dispatchForReview({ jobs, host, store, request }: ReturnType<typeof prepare>) {
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const [analysis] = host.bots.requests(null);
  await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash });
  const worker = await waitForWorker(jobs, store);
  // These fixtures submit the delivery explicitly after the fake worker's two text-only turns settle.
  await vi.waitFor(async () => {
    expect(store.findItems(worker.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ state: "completed" });
    expect(store.getSession(worker.id)?.status).toBe("idle");
    expect(await jobs.forTask(worker.taskId!)).toMatchObject({ state: "failed", canRetry: true });
  }, waitOptions);
  return { worker, analysis: analysis!, plan, taskId: worker.taskId! };
}

it.each(["completed", "failed"] as const)("continues an approved worker after a %s turn without a delivery in the same worktree", async (initialState) => {
  const { jobs, host, store, servers, repo, request, git, writes, bot } = prepare();
  const turns: Array<{ thread: string; cwd: string; text: string }> = [];
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (ctx.thread.cwd === repo) return ctx.agentMessage("修正 fixture.txt 并验证。");
    turns.push({ thread: ctx.thread.id, cwd: ctx.thread.cwd, text: ctx.userText });
    if (initialState === "failed" && turns.length === 1) throw new Error("isolated worker failure");
    if (turns.length === 1) return ctx.agentMessage("只找到了工具目录，这轮没有读取原单或修改文件。");
    const worker = store.listSessions().find((session) => session.runtimeRef === ctx.thread.id)!;
    await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("running"));
    writeFileSync(join(ctx.thread.cwd, "fixture.txt"), "worker correction");
    host.orchestration.submit(worker.id, "已修正 fixture.txt", "检查了工作树差异", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await ctx.agentMessage("已提交交付。");
  } }));

  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const [botJob] = await jobs.forBot(bot.id);
  expect(await jobs.attention()).toMatchObject([{ id: botJob!.jobId, botName: bot.name, botSessionId: botJob!.botSessionId, state: "awaiting-approval" }]);
  await expect(jobs.decideForBot("other-bot", botJob!.jobId!, { approve: true, planHash: plan.planHash })).rejects.toMatchObject({ code: "bad_request" });
  await jobs.decideForBot(bot.id, botJob!.jobId!, { approve: true, planHash: plan.planHash });
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({
    state: "review", delivery: { summary: "已修正 fixture.txt" },
  }), waitOptions);

  expect(turns).toHaveLength(2);
  expect(turns[1]).toMatchObject({ thread: turns[0]!.thread, cwd: turns[0]!.cwd });
  expect(turns[0]!.text).not.toContain("工单详情。");
  expect(turns[0]!.text).toContain(`planHash:"${plan.planHash}"`);
  const session = store.listSessions().find((s) => s.runtimeRef === turns[0]!.thread)!;
  const get = amoToolsFor(host, { sessionId: session.id }).find((t) => t.name === "team_task_get")!;
  const read = await get.run({ section: "approved-plan", planHash: plan.planHash });
  expect(JSON.parse(read.content[0]!.text)).toMatchObject({ planHash: plan.planHash, text: plan.text, nextOffset: null });
  expect((await get.run({ section: "approved-plan", planHash: "obsolete" })).isError).toBe(true);
  expect(turns[0]!.text).not.toContain("请勿修改文件、写入外部系统或创建任务");
  expect(turns[1]!.text).toContain("task_submit_result");
  expect(store.findItems(session.id, "user").filter(i => i.type === "user" && i.communication).map(i => i.type === "user" && i.communication!.kind))
    .toEqual(["assignment", "continuation"]);
  if (initialState === "failed") expect(turns[1]!.text).toContain("运行回执仅作诊断数据");
  expect(gitAt(turns[0]!.cwd, "rev-parse", "HEAD")).toBe(plan.baseCommit);
  expect(git("status", "--short")).toBe("");
  expect(writes).toEqual([]);
}, 15_000);

it("waits for a worker's business decision and continues on the answer", async () => {
  const { jobs, host, store, servers, repo, request } = prepare();
  let decisionId: string | undefined;
  const turns: string[] = [];
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (ctx.thread.cwd === repo) return ctx.agentMessage("确认文件中的称呼后修改。");
    turns.push(ctx.userText);
    const worker = store.listSessions().find((session) => session.runtimeRef === ctx.thread.id)!;
    if (!decisionId) {
      decisionId = host.collab.requestDecisionFromSession(worker.id, "使用哪个称呼？", ["甲", "乙"]).id;
      return ctx.agentMessage("等待答复。");
    }
    await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("running"));
    host.orchestration.submit(worker.id, "按用户答复处理", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await ctx.agentMessage("已提交交付。");
  } }));

  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash });
  await vi.waitFor(async () => {
    const job = await jobs.forItem(itemId);
    expect(job).toMatchObject({ state: "awaiting-user", decisions: [{ id: decisionId, question: "使用哪个称呼？" }] });
    expect(store.listSessions({ taskId: job!.taskId! })[0]?.status).toBe("idle");
  }, waitOptions);
  expect(turns).toHaveLength(1);
  expect(store.getDecision(decisionId!)).toMatchObject({ state: "open", question: "使用哪个称呼？" });
  host.collab.answerDecision(decisionId!, "甲");
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({
    state: "review", delivery: { summary: "按用户答复处理" },
  }), waitOptions);
  expect(turns).toHaveLength(2);
  expect(turns[1]).toContain("我的决定：甲");
}, 15_000);

it("keeps a worker paused when the person stops it", async () => {
  const { jobs, host, store, servers, repo, request } = prepare();
  let workerTurns = 0;
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (ctx.thread.cwd === repo) return ctx.agentMessage("拟定处理计划。");
    workerTurns++;
    await ctx.sleep(5_000);
    await ctx.agentMessage("这是被停止的执行回合。");
  } }));
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash });
  const worker = await vi.waitFor(async () => {
    const job = await jobs.forItem(itemId);
    const active = job?.taskId ? store.listSessions({ taskId: job.taskId })[0] : undefined;
    expect(active?.status).toBe("running");
    return active!;
  }, waitOptions);
  await host.sessions.interrupt(worker.id);
  await vi.waitFor(async () => {
    expect(store.getSession(worker.id)?.status).toBe("idle");
    expect(await jobs.forItem(itemId)).toMatchObject({ state: "paused" });
  }, waitOptions);
  expect(workerTurns).toBe(1);
  expect(host.sessions.inbox.held(worker.id)).toEqual([]);
  expect((await jobs.forItem(itemId))?.systemPauseReason).toBeUndefined();
  host.sessions.inbox.resume(worker.id);
  host.sessions.inbox.pause(worker.id, "工作树切换失败");
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "paused", systemPauseReason: "工作树切换失败" });
  host.sessions.inbox.resume(worker.id);
  expect(host.sessions.inbox.systemPauseReason(worker.id)).toBeUndefined();
}, 15_000);

it("persists the analysis, waits for approval, and keeps the worker uncreated", async () => {
  const { jobs, host, git, request } = prepare();
  const baseCommit = git("rev-parse", "HEAD");
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "planning" });
  const plan = await waitForPlan(jobs);
  const [analysis] = host.bots.requests(null);
  expect(plan.text).toContain("DEMO-3");
  expect(plan.planHash).toBe(createHash("sha256").update(`${analysis!.id}\n${baseCommit}\n${plan.text}`).digest("hex"));
  expect(await jobs.forItem(itemId)).toMatchObject({ taskId: null, baseCommit, behind: 0 });
  expect(host.bots.sidebar().workers).toEqual([]);
}, 15_000);

it("declines without dispatching or writing to Plane and accepts a new analysis", async () => {
  const { jobs, host, git, repo, request, boardCall } = prepare();
  await jobs.intake(itemId, request);
  const { planHash } = await waitForPlan(jobs);
  const [previous] = host.bots.requests(null);
  const stalePlan = { code: "conflict", message: "计划已变更，请刷新后再决定。" };
  await expect(jobs.decline(itemId, approvalTarget as Parameters<typeof jobs.decline>[1])).rejects.toMatchObject(stalePlan);
  await expect(jobs.decline(itemId, { ...approvalTarget, planHash: "0".repeat(64) })).rejects.toMatchObject(stalePlan);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", taskId: null, planHash });
  const decline = () => jobs.decline(itemId, { ...approvalTarget, planHash });
  expect(await decline()).toMatchObject({ state: "declined", taskId: null });
  expect(await decline()).toMatchObject({ state: "declined", taskId: null });
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "declined", botId: request.botId, workspaceId: request.workspaceId });
  expect(host.bots.sidebar().workers).toEqual([]);
  expect(boardCall.mock.calls.filter(([action]) => action !== "read")).toEqual([]);

  writeFileSync(join(repo, "fixture.txt"), "second revision");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "second revision");
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, allowPlaneIntake: false } } }, request.botId);
  await expect(jobs.intake(itemId, request)).rejects.toThrow(/关闭「接收 猩球工单」/);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "declined" });
  host.bots.save({ changes: { preferences: DEFAULT_BOT_PREFERENCES } }, request.botId);
  expect(await jobs.intake(itemId, request)).toMatchObject({ state: "planning" });
  await waitForPlan(jobs);
  const requests = host.bots.requests(null);
  expect(requests).toHaveLength(2);
  expect(requests.find(({ id }) => id !== previous!.id)).toMatchObject({ status: "completed" });
  expect(await jobs.forItem(itemId)).toMatchObject({ taskId: null, baseCommit: git("rev-parse", "HEAD"), behind: 0 });
  expect(host.bots.sidebar().workers).toEqual([]);
  expect(boardCall.mock.calls.filter(([action]) => action !== "read")).toEqual([]);
}, 15_000);

it("rejects decisions from an earlier intake even when the new plan text and base are identical", async () => {
  const { jobs, host, store, servers, bot, request } = prepare();
  const text = "修正工单处理流程，补上验证记录。";
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    await ctx.agentMessage(text);
  } }));
  await jobs.intake(itemId, request);
  const previous = await waitForPlan(jobs);
  await jobs.decline(itemId, { ...approvalTarget, planHash: previous.planHash });
  await jobs.intake(itemId, request);
  const current = await waitForPlan(jobs);
  expect(current).toMatchObject({ text, baseCommit: previous.baseCommit });
  expect(previous.text).toBe(text);
  expect(current.planHash).not.toBe(previous.planHash);
  const staleDecision = { ...approvalTarget, planHash: previous.planHash };
  await expect(jobs.approve(itemId, staleDecision)).rejects.toMatchObject({ code: "conflict" });
  await expect(jobs.decline(itemId, staleDecision)).rejects.toMatchObject({ code: "conflict", message: "计划已变更，请刷新后再决定。" });
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", taskId: null, planHash: current.planHash });
  expect(host.bots.sidebar().workers).toEqual([]);
  await jobs.approve(itemId, { ...approvalTarget, planHash: current.planHash });
  const worker = await waitForWorker(jobs, store);
  expect(host.bots.sidebar().workers).toEqual([{ botId: bot.id, taskId: worker.taskId }]);
}, 15_000);

it("rejects a stale plan hash and dispatches only once across concurrent and repeated approvals", async () => {
  const { jobs, host, store, bot, request } = prepare();
  await jobs.intake(itemId, request);
  const { planHash } = await waitForPlan(jobs);
  await expect(jobs.approve(itemId, { ...approvalTarget, planHash: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", taskId: null });
  const approve = () => jobs.approve(itemId, { ...approvalTarget, planHash });
  await Promise.all([approve(), approve()]);
  const worker = await waitForWorker(jobs, store);
  expect(await approve()).toMatchObject({ taskId: worker.taskId });
  expect(host.bots.sidebar().workers).toEqual([{ botId: bot.id, taskId: worker.taskId }]);
  expect(store.listSessions({ taskId: worker.taskId! }).map(({ id }) => id)).toEqual([worker.id]);
}, 15_000);

it.each(["first launch", "launch retry"] as const)("dispatches from the intake commit on %s despite new project commits", async (launch) => {
  const { jobs, host, store, repo, git, request } = prepare();
  await jobs.intake(itemId, request);
  const { baseCommit, planHash } = await waitForPlan(jobs);
  writeFileSync(join(repo, "fixture.txt"), "new source revision");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "new source revision");
  expect(git("rev-parse", "HEAD")).not.toBe(baseCommit);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", baseCommit, behind: 1 });

  if (launch === "launch retry") vi.spyOn(host.tasks, "startSession").mockRejectedValueOnce(new Error("fixture could not start the worker"));
  await jobs.approve(itemId, { ...approvalTarget, planHash });
  if (launch === "launch retry") {
    const taskId = await vi.waitFor(async () => {
      const job = await jobs.forItem(itemId);
      expect(job).toMatchObject({ state: "failed", taskId: expect.any(String), canRetry: true });
      return job!.taskId!;
    }, waitOptions);
    await jobs.retry(taskId);
    expect(await jobs.forItem(itemId)).toMatchObject({ taskId });
  }
  const worker = await waitForWorker(jobs, store);
  expect(gitAt(worker.cwd!, "rev-parse", "HEAD")).toBe(baseCommit);
  expect(readFileSync(join(worker.cwd!, "fixture.txt"), "utf8")).toBe("committed");
}, 15_000);

it("recovers pending plans without dispatch and resumes approval recorded before shutdown", async () => {
  const fixture = prepare();
  const { root, jobs, request } = fixture;
  await jobs.intake(itemId, request);
  const { planHash, baseCommit } = await waitForPlan(jobs);
  await fixture.close();

  const pending = start(root);
  const unexpectedWorker = vi.spyOn(pending.host.bots, "worker");
  expect(await pending.jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", taskId: null, planHash, baseCommit });
  expect(unexpectedWorker).not.toHaveBeenCalled();
  expect(pending.host.bots.sidebar().workers).toEqual([]);

  // Simulate a shutdown after the approval was saved and before the worker started.
  expect(pending.store.db.prepare("UPDATE plane_bot_jobs SET approved_at = ? WHERE item_id = ? AND task_id IS NULL").run(new Date().toISOString(), itemId).changes).toBe(1);
  await pending.close();
  const approved = start(root);
  const worker = await waitForWorker(approved.jobs, approved.store);
  expect(approved.host.bots.sidebar().workers).toEqual([{ botId: request.botId, taskId: worker.taskId }]);
  expect(gitAt(worker.cwd!, "rev-parse", "HEAD")).toBe(baseCommit);
}, 15_000);

it("creates one fresh analysis from the current commit when retrying a completed turn that returned no plan", async () => {
  const { jobs, host, store, servers, git, repo, request } = prepare();
  let turns = 0;
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (++turns === 2) await ctx.agentMessage("修正工单处理流程，补上验证记录。");
  } }));
  await jobs.intake(itemId, request);
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "failed", canRetry: true, taskId: null }), waitOptions);
  const [previous] = host.bots.requests(null);
  expect(previous).toMatchObject({ status: "completed" });
  expect(previous?.result ?? "").toBe("");
  writeFileSync(join(repo, "fixture.txt"), "revision before retry");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "revision before retry");
  const head = git("rev-parse", "HEAD");
  await Promise.all([jobs.intake(itemId, request), jobs.intake(itemId, request)]);
  const plan = await waitForPlan(jobs);
  expect(plan).toMatchObject({ text: "修正工单处理流程，补上验证记录。", baseCommit: head });
  expect(await jobs.forItem(itemId)).toMatchObject({ behind: 0 });
  const requests = host.bots.requests(null);
  expect(requests).toHaveLength(2);
  expect(requests.find(({ id }) => id !== previous!.id)).toMatchObject({ status: "completed" });
  expect(host.bots.sidebar().workers).toEqual([]);
  await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash });
  const worker = await waitForWorker(jobs, store);
  expect(gitAt(worker.cwd!, "rev-parse", "HEAD")).toBe(head);
}, 15_000);

it("records the current commit when retrying an analysis that never started", async () => {
  const { jobs, host, git, repo, request } = prepare();
  vi.spyOn(host.bots, "request").mockRejectedValueOnce(new Error("fixture could not start the analysis"));
  await jobs.intake(itemId, request);
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "failed", canRetry: true, taskId: null }), waitOptions);
  expect(host.bots.requests(null)).toEqual([]);
  writeFileSync(join(repo, "fixture.txt"), "revision before the analysis");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "revision before the analysis");
  await jobs.intake(itemId, request);
  expect(await waitForPlan(jobs)).toMatchObject({ baseCommit: git("rev-parse", "HEAD") });
  expect(host.bots.requests(null)).toHaveLength(1);
}, 15_000);

it("keeps the approved commit when retrying a worker that failed to start", async () => {
  const { jobs, host, store, git, repo, request } = prepare();
  await jobs.intake(itemId, request);
  const { baseCommit, planHash } = await waitForPlan(jobs);
  vi.spyOn(host.bots, "worker").mockRejectedValueOnce(new Error("fixture could not create the worker"));
  await jobs.approve(itemId, { ...approvalTarget, planHash });
  await vi.waitFor(async () => expect(await jobs.forItem(itemId)).toMatchObject({ state: "failed", canRetry: true, taskId: null }), waitOptions);
  writeFileSync(join(repo, "fixture.txt"), "revision after approval");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "revision after approval");
  await jobs.intake(itemId, request);
  const worker = await waitForWorker(jobs, store);
  expect(gitAt(worker.cwd!, "rev-parse", "HEAD")).toBe(baseCommit);
  expect(host.bots.requests(null)).toHaveLength(1);
}, 15_000);

it("isolates execution, requires user acceptance, and recovers a lost submission receipt once", async () => {
  const { root, repo, item, host, store, close, jobs, bot, workspace, request, writes, comments, boardCall, revealReceipt } = prepare("lost-receipt");
  jobs.writebackRetryDelaysMs = [];
  writeFileSync(join(repo, "fixture.txt"), "source checkout is dirty");
  await expect(jobs.intake(itemId, { ...request, viewerId: "other" })).rejects.toThrow(/刷新/);
  const [first, second] = await Promise.all([jobs.intake(itemId, request), jobs.intake(itemId, request)]);
  expect(first.botId).toBe(second.botId);
  const { planHash } = await waitForPlan(jobs);
  await jobs.approve(itemId, { ...approvalTarget, planHash });
  const worker = await waitForWorker(jobs, store);
  const job = (await jobs.forItem(itemId))!;
  const id = worker.taskId!;
  const planning = store.getSession(job.botSessionId!);
  expect(planning).toMatchObject({ workspaceId: workspace.id, options: { permission: "read-only" } });
  expect(worker!.cwd).not.toBe(repo);
  expect(readFileSync(join(worker!.cwd!, "fixture.txt"), "utf8")).toBe("committed");
  expect(readFileSync(join(repo, "fixture.txt"), "utf8")).toBe("source checkout is dirty");
  expect(host.teamTasks.board.reference(id)).toMatchObject({ number: "DEMO-3", title: item.title });
  expect((await jobs.intake(itemId, request)).taskId).toBe(id);
  expect(host.bots.sidebar().workers).toEqual([{ botId: bot.id, taskId: id }]);
  expect(() => host.tasks.patchTask(id, { column: "done" })).toThrow(/验收/);

  host.sessions.inbox.pause(worker!.id);
  const submit = amoToolsFor(host, { sessionId: worker!.id }).find((tool) => tool.name === "task_submit_result")!;
  expect((await submit.run({ summary: "初稿", verification: "需补测试", acceptanceChecks: [{ criterion: "初稿提交", status: "unverified", detail: "需补测试" }] })).isError).toBeFalsy();
  const draft = host.orchestration.results(id).at(-1)!;
  expect((await jobs.forTask(id))?.state).toBe("review");
  host.orchestration.reviewByUser(id, draft.id, false, "补充测试");
  await vi.waitFor(() => expect(store.getItem(`i-${draft.id}-return`)).toMatchObject({ text: expect.stringContaining("补充测试") }));
  expect(writes).toEqual([]);
  expect((await submit.run({ summary: "修复 <行为>", verification: "回归 A\n回归 B", acceptanceChecks: [{ criterion: "修复行为并回归", status: "verified", detail: "回归 A\n回归 B" }] })).isError).toBeFalsy();
  const accepted = host.orchestration.results(id).at(-1)!;
  host.orchestration.reviewByUser(id, accepted.id, true, "通过");
  await vi.waitFor(async () => expect(await jobs.forTask(id)).toMatchObject({ state: "failed", failureStage: "writeback", canRetry: true }));
  expect(comments.get(accepted.id)).toContain("修复 <行为>");
  expect(comments.get(accepted.id)).toContain("回归 A\n回归 B");
  expect(writes).toEqual([accepted.id]);

  revealReceipt();
  await close();
  const recovered = start(root).host.teamTasks.planeBots;
  await vi.waitFor(async () => expect((await recovered.forTask(id))?.state).toBe("sent"));
  expect(writes).toEqual([accepted.id]);
  expect(comments.size).toBe(1);
  await recovered.retry(id);
  expect(boardCall.mock.calls.filter(([action]) => action !== "read")).toHaveLength(1);
}, 30_000);

function managedChoice(plan: { baseCommit: string }, operationId: string, topicId?: string): PlaneBotExecutionChoice {
  return { mode: "managed", operationId, baseCommit: plan.baseCommit, ...(topicId ? { topic: { topicId } } : {}) };
}

it("reconciles a lost submission receipt without duplicate writes or manual retry", async () => {
  const fixture = prepare("lost-receipt");
  const { jobs, host, writes, comments, revealReceipt } = fixture;
  const { worker, taskId } = await dispatchForReview(fixture);
  host.sessions.inbox.pause(worker.id);
  const result = host.orchestration.submit(worker.id, "验收回写", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.reviewByUser(taskId, result.id, true, "通过");
  await vi.waitFor(() => expect(writes).toEqual([result.id]), waitOptions);
  revealReceipt();
  await vi.waitFor(async () => expect(await jobs.forTask(taskId)).toMatchObject({ state: "sent", delivery: { resultId: result.id } }), waitOptions);
  expect(writes).toEqual([result.id]);
  expect(comments.size).toBe(1);
}, 25_000);

it("reconciles a lost submission receipt after Host restarts before its scheduled retry", async () => {
  const fixture = prepare("lost-receipt");
  const { root, store, close, jobs, host, writes, comments, revealReceipt } = fixture;
  jobs.writebackRetryDelaysMs = [30_000];
  const { worker, taskId } = await dispatchForReview(fixture);
  host.sessions.inbox.pause(worker.id);
  const result = host.orchestration.submit(worker.id, "重启前已验收", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.reviewByUser(taskId, result.id, true, "通过");
  await vi.waitFor(() => {
    expect(writes).toEqual([result.id]);
    expect(store.getKv(`plane-bot.writeback-retry:${taskId}`)?.value).toBe(JSON.stringify({ resultId: result.id, attempts: 0 }));
    expect(JSON.parse(store.getKv(`plane-bot.writeback-attempt:${taskId}`)!.value)).toEqual({ resultId: result.id, submitStarted: true });
  }, waitOptions);
  await close();
  revealReceipt();

  const restarted = start(root, true);
  restarted.jobs.writebackRetryDelaysMs = [25];
  restarted.host.startWorkflows();
  restarted.host.startWorkflows();
  await vi.waitFor(async () => expect(await restarted.jobs.forTask(taskId)).toMatchObject({
    state: "sent", writeback: { resultId: result.id, state: "sent", commentId: "board-comment" },
  }), waitOptions);
  expect(writes).toEqual([result.id]);
  expect(comments.size).toBe(1);
  expect(restarted.store.getKv(`plane-bot.writeback-retry:${taskId}`)).toBeUndefined();
  expect(restarted.store.getKv(`plane-bot.writeback-attempt:${taskId}`)).toBeUndefined();
}, 25_000);

it("limits unattended receipt checks after a lasting submission failure", async () => {
  const fixture = prepare("lost-receipt");
  const { jobs, host, writes, comments } = fixture;
  jobs.writebackRetryDelaysMs = [25, 50];
  const board = vi.spyOn(host.teamTasks.board, "finishPlaneBotItem");
  const { worker, taskId } = await dispatchForReview(fixture);
  host.sessions.inbox.pause(worker.id);
  const result = host.orchestration.submit(worker.id, "长期失败回写", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.reviewByUser(taskId, result.id, true, "通过");
  await vi.waitFor(async () => {
    expect(board).toHaveBeenCalledTimes(3);
    expect(await jobs.forTask(taskId)).toMatchObject({ state: "failed", failureStage: "writeback", error: expect.stringContaining("回执暂时不可用") });
  }, waitOptions);
  expect((await jobs.attention()).some((row) => row.taskId === taskId && row.state === "failed")).toBe(true);
  expect(writes).toEqual([result.id]);
  expect(comments.size).toBe(1);
}, 25_000);

it.each([["completed", "full"], ["failed", "full"], ["interrupted", "full"], ["completed", "sparse"]] as const)("continues an approved Plane lead once after a %s turn without dispatching work (%s)", async (initialState, mode) => {
  const { jobs, host, store, servers, request, root, close, writes } = prepare();
  if (mode === "sparse") writeWorktreeSettings(store, { projects: { [request.workspaceId]: { checkoutMode: mode } } });
  const leadTurns: Array<{ thread: string; text: string }> = [];
  const noDispatch = "本轮没有创建执行任务。";
  const continuation = "Studio 自动继续派工";
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (!ctx.userText.includes("【用户批准的 工单计划") && !ctx.userText.includes(continuation)) {
      return ctx.agentMessage("在指定基准读取 fixture.txt，验证内容，保持项目只读。");
    }
    leadTurns.push({ thread: ctx.thread.id, text: ctx.userText });
    if (leadTurns.length === 1) writeWorktreeSettings(store, { projects: { [request.workspaceId]: { checkoutMode: mode === "sparse" ? "full" : "sparse" } } });
    if (initialState === "failed" && leadTurns.length === 1) throw new Error("isolated first model turn failure");
    if (initialState === "interrupted" && leadTurns.length === 1) {
      ctx.turn.interrupted = true;
      await ctx.sleep(1);
    }
    await ctx.agentMessage(noDispatch);
  } }));

  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const { rootTaskId } = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "continue-lead") });
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootTaskId!)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "turn", { state: initialState })).toHaveLength(initialState === "completed" ? 2 : 1);
    expect(store.findItems(session!.id, "turn", { state: "completed" })).toHaveLength(initialState === "completed" ? 2 : 1);
    return session!;
  }, waitOptions);

  expect(leadTurns).toHaveLength(2);
  for (const turn of leadTurns) {
    expect(turn.text.includes("requiredPaths")).toBe(mode === "sparse");
    expect(turn.text).toContain('amo_guide({section:"order"})');
    expect(turn.text).not.toMatch(/team_unity_verification|unity-plan|功能检查：|frame-index|outputIncludes/);
  }
  expect(leadTurns[1]).toMatchObject({ thread: leadTurns[0]!.thread });
  expect(leadTurns[1]!.text).toContain(continuation);
  expect(leadTurns[1]!.text).toContain("task_plan_propose");
  expect(leadTurns[1]!.text).toContain(plan.baseCommit);
  expect(store.findItems(lead.id, "user", { messagePurpose: "work" })).toHaveLength(2);
  expect(store.getTask(rootTaskId!)?.column).toBe("doing");
  expect(host.orchestration.results(rootTaskId!)).toEqual([]);
  expect(writes).toEqual([]);

  host.publish({ type: "session.upserted", session: lead });
  await host.botLeads.flush();
  expect(store.findItems(lead.id, "user")).toHaveLength(2);
  await close();
  const recovered = start(root);
  await recovered.host.botLeads.flush();
  expect(recovered.store.findItems(lead.id, "user")).toHaveLength(2);
}, 20_000);

it("keeps a Plane lead waiting for its open decision after a dispatch-free turn", async () => {
  const { jobs, host, store, servers, request } = prepare();
  const question = "请确认要查看哪段调用链？";
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (!ctx.userText.includes("【用户批准的 工单计划")) return ctx.agentMessage("按获批范围只读检查。");
    const lead = await vi.waitFor(() => {
      const session = store.listSessions().find((s) => s.runtimeRef === ctx.thread.id);
      expect(session?.status).toBe("running");
      return session!;
    });
    host.collab.requestDecisionFromSession(lead.id, question, ["入口", "提交"]);
    await ctx.agentMessage("等待用户决定。");
  } }));

  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const { rootTaskId } = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "lead-decision") });
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootTaskId!)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "turn", { state: "completed" })).toHaveLength(1);
    return session!;
  }, waitOptions);
  await expect(jobs.forTask(rootTaskId!)).resolves.toMatchObject({ state: "awaiting-user", decisions: [{ question }] });
  expect(store.findItems(lead.id, "user")).toHaveLength(1);
}, 15_000);

it("keeps a Plane root in progress when its first reply has no delivery and shows how to inspect uncommitted inputs", async () => {
  const { jobs, host, store, servers, workspace, request } = prepare();
  const stopped = "模型报告无法派工，未提交交付。";
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage(ctx.userText.includes("【用户批准的 工单计划") ? stopped : "检查原项目的未提交改动。") }));
  host.tasks.reviewSettleMs = 30;
  const movedToReview = vi.fn();
  host.on("event", (event) => {
    if (event.type === "task.upserted" && event.task.lead && event.task.column === "review") movedToReview();
  });
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  writeFileSync(join(workspace.path, "fixture.txt"), "uncommitted input");
  const { rootTaskId } = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "inspect-source") });
  const session = await vi.waitFor(() => {
    const current = store.getSession(host.botLeads.currentTerm(rootTaskId!)?.sessionId ?? "");
    expect(current?.status).toBe("idle");
    expect(store.findItems(current!.id, "agent")).toContainEqual(expect.objectContaining({ markdown: stopped }));
    return current!;
  }, waitOptions);
  await new Promise((resolve) => setTimeout(resolve, host.tasks.reviewSettleMs * 3));
  expect(movedToReview).not.toHaveBeenCalled();
  expect(store.getTask(rootTaskId!)?.column).toBe("doing");
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "executing" });
  const guide = amoToolsFor(host, { sessionId: session.id }).find(tool => tool.name === "amo_guide")!;
  expect((await guide.run({ section: "order" })).content[0]!.text).toContain("从批准的原项目目录只读取证");
  expect((await guide.run({ section: "order-delivery" })).content[0]!.text).toContain("功能检查：");
  expect(host.orchestration.results(rootTaskId!)).toEqual([]);
  expect(host.tasks.updateTask(rootTaskId!, { column: "review" }).column).toBe("doing");

  // Existing cards advanced by the old timer should also recover without inventing a delivery.
  store.updateTask(rootTaskId!, { column: "review" });
  host.tasks.recoverColumns();
  expect(store.getTask(rootTaskId!)?.column).toBe("doing");

  const proposal = await proposeAsLead(host, store, session.id, { summary: "原项目只读取证", tasks: [{ key: "inspect", title: "检查改动", firstMessage: `只读检查 ${workspace.path}` }] });
  const worker = await vi.waitFor(() => {
    const current = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(current?.status).toBe("idle");
    return current!;
  }, waitOptions);
  const at = (path: string) => readFileSync(join(path, "fixture.txt"), "utf8");
  expect(at(worker.cwd!)).toBe("committed");
  expect(at(workspace.path)).toBe("uncommitted input");
  const evidence = `只读核对原目录 ${workspace.path} 与 ${plan.baseCommit}`;
  const report = host.orchestration.submit(worker.id, "fixture.txt 存在未提交改动", evidence, { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(session.id, report.id, true, "核对过原目录证据");
  const final = await vi.waitFor(() => host.orchestration.submit(session.id, report.summary, evidence, { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  expect(final.worktrees).toMatchObject([{ changedPaths: [], workingTreeDirty: false }]);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "review", delivery: { resultId: final.id } });
}, 20_000);

it("keeps two Plane roots in one topic independent and binds each comment to its human-approved result", async () => {
  const { jobs, host, store, servers, workspace, request, writes, writeTargets, switchAccount, revealReceipt, seedLegacy } = prepare("lost-receipt");
  const otherBot = host.bots.save({ name: "第二位审核员", purpose: "审查并计划", memory: "", profileId: "test", workspaceId: null, enabled: true });
  seedLegacy(otherItemId, otherBot.id);
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("核对已批准的改动并验证。") }));
  const topic = host.topics.createTopic({ title: "同专题两张工单", workspaceIds: [workspace.id] });
  const incoming = { ...request, topicId: topic.id };
  await jobs.intake(itemId, incoming);
  const otherIntake = await jobs.intake(otherItemId, { ...incoming, botId: otherBot.id });
  const plans = [await waitForPlan(jobs), await waitForPlan(jobs, otherItemId)];
  const approval = { ...approvalTarget, planHash: plans[0]!.planHash, execution: managedChoice(plans[0]!, "managed-first", topic.id) };
  const [first, replay] = await Promise.all([jobs.approve(itemId, approval), jobs.approve(itemId, approval)]);
  const other = await jobs.decideForBot(otherBot.id, otherIntake.jobId!, { approve: true, planHash: plans[1]!.planHash, execution: managedChoice(plans[1]!, "managed-other", topic.id) });
  expect(first).toMatchObject({ mode: "managed", taskId: null, rootTaskId: expect.any(String) });
  expect(first.rootTaskId).toBe(replay.rootTaskId);
  expect(first.rootTaskId).not.toBe(other.rootTaskId);
  expect(store.listTasks().filter((task) => task.topicId === topic.id && task.lead)).toHaveLength(2);
  expect(store.getCanvas(topic.id)?.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "task", taskId: first.rootTaskId }), expect.objectContaining({ kind: "task", taskId: other.rootTaskId })]));
  expect(host.botLeads.currentTerm(first.rootTaskId!)?.source).toMatchObject({ kind: "plane", jobId: first.jobId });
  await expect(jobs.approve(itemId, { ...approvalTarget, planHash: plans[0]!.planHash })).rejects.toThrow("专属主控");
  expect(writes).toEqual([]);

  async function ready(rootTaskId: string, workerName: string) {
    const lead = await vi.waitFor(() => {
      const session = store.getSession(host.botLeads.currentTerm(rootTaskId)?.sessionId ?? "");
      expect(session?.status).toBe("idle");
      return session!;
    }, waitOptions);
    const proposal = await proposeAsLead(host, store, lead.id, { summary: "执行批准范围", tasks: [{ key: "worker", title: workerName, firstMessage: "执行并验证" }] });
    const worker = await vi.waitFor(() => {
      const task = proposal.created![0]!.taskId;
      const session = store.listSessions({ taskId: task })[0];
      expect(session?.status).toBe("idle");
      expect(session?.cwd).not.toBe(workspace.path);
      return session!;
    }, waitOptions);
    writeFileSync(join(worker.cwd!, workerName), "verified bytes in isolated checkout");
    const delivery = host.orchestration.submit(worker.id, "执行完成", "从工作树读取实际变更", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    host.orchestration.review(lead.id, delivery.id, true, "通过");
    const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "根交付", "核对工作树和执行证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
    return { lead, worker, result };
  }
  const a = await ready(first.rootTaskId!, "first.txt");
  const b = await ready(other.rootTaskId!, "other.txt");
  expect(a.worker.cwd).not.toBe(b.worker.cwd);
  expect((await jobs.forTask(first.rootTaskId!))?.delivery).toMatchObject({ worktrees: [{ taskId: a.worker.taskId, changedPaths: ["first.txt"], changeDigest: expect.any(String), resultId: expect.any(String) }] });
  await jobs.check(first.rootTaskId!, a.result.id);
  await vi.waitFor(async () => expect(await jobs.forTask(first.rootTaskId!)).toMatchObject({ state: "review", check: { resultId: a.result.id, status: "completed" } }), waitOptions);
  expect(writes).toEqual([]);
  host.orchestration.reviewByUser(first.rootTaskId!, a.result.id, false, "补充整体验证");
  expect((await jobs.forTask(other.rootTaskId!))?.state).toBe("review");
  expect(writes).toEqual([]);
  switchAccount("rb_other");
  host.orchestration.reviewByUser(other.rootTaskId!, b.result.id, true, "用户通过另一张原单");
  await vi.waitFor(async () => expect(await jobs.forTask(other.rootTaskId!)).toMatchObject({ state: "failed", failureStage: "writeback", writeback: { resultId: b.result.id, state: "pending" } }));
  expect(writes).toEqual([]);
  switchAccount(viewerId);
  await jobs.retry(other.rootTaskId!);
  expect(writes).toEqual([b.result.id]);
  expect(writeTargets.get(b.result.id)).toBe(otherItemId);
  revealReceipt();
  await jobs.retry(other.rootTaskId!);
  expect(await jobs.forTask(other.rootTaskId!)).toMatchObject({ state: "sent", writebackHistory: [{ resultId: b.result.id, state: "sent", commentId: "board-comment" }] });
  expect(writes).toEqual([b.result.id]);

  const revised = await vi.waitFor(() => host.orchestration.submit(a.lead.id, "补齐后的根交付", "整体验证已补齐", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  expect(revised.id).not.toBe(a.result.id);
  host.orchestration.reviewByUser(first.rootTaskId!, revised.id, true, "用户通过第一张原单");
  await vi.waitFor(async () => expect(await jobs.forTask(first.rootTaskId!)).toMatchObject({ state: "sent", writeback: { resultId: revised.id, state: "sent" } }), waitOptions);
  expect(writes).toEqual([b.result.id, revised.id]);
  expect(writeTargets.get(revised.id)).toBe(itemId);
  host.tasks.updateTask(other.rootTaskId!, { column: "doing" });
  const later = host.orchestration.submit(b.lead.id, "后续修订交付", "再次核对现有执行证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  await vi.waitFor(() => host.orchestration.reviewByUser(other.rootTaskId!, later.id, true, "用户通过后续修订"), waitOptions);
  await vi.waitFor(async () => expect(await jobs.forTask(other.rootTaskId!)).toMatchObject({
    state: "sent",
    writebackHistory: [
      { resultId: later.id, state: "sent", commentId: "board-comment-2" },
      { resultId: b.result.id, state: "sent", commentId: "board-comment" },
    ],
  }), waitOptions);
  expect(host.orchestration.results(other.rootTaskId!).find((result) => result.id === b.result.id)?.userReview?.state).toBe("accepted");
  expect(writes).toEqual([b.result.id, revised.id, later.id]);
}, 60_000);

it("holds dependent work until its accepted commit is actually integrated and holds stale Git baselines for reapproval", async () => {
  const { jobs, host, store, servers, workspace, request, git, repo } = prepare();
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("修改 fixture.txt 并在接入后验证。") }));
  await jobs.intake(itemId, request);
  const old = await waitForPlan(jobs);
  writeFileSync(join(repo, "fixture.txt"), "changed before approval");
  git("add", "--", "fixture.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "drift");
  await expect(jobs.approve(itemId, { ...approvalTarget, planHash: old.planHash, execution: managedChoice(old, "stale") })).rejects.toThrow("基准");
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "awaiting-approval", baseDrift: { head: git("rev-parse", "HEAD") } });
  expect(store.db.prepare("SELECT count(*) AS n FROM plane_bot_approvals").get()).toEqual({ n: 0 });
  const planJob = (await jobs.forItem(itemId))!;
  await jobs.replan(planJob.botId, planJob.jobId!, { planHash: old.planHash });
  const plan = await waitForPlan(jobs);
  expect(plan.baseCommit).not.toBe(old.baseCommit);
  expect(plan.planHash).not.toBe(old.planHash);
  // A root approved before 2026-12-02 has no shared tree: each card keeps its own checkout (the user's decision C).
  const setKv = store.setKv.bind(store);
  const legacyApproval = vi.spyOn(store, "setKv").mockImplementation((key, value) => key.startsWith("plane-bot.shared-tree:") ? { value, updatedAt: "" } : setKv(key, value));
  const job = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "current") });
  legacyApproval.mockRestore();
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const wrongWorkspace = store.addWorkspace({ name: "未批准目录", path: repo + "-outside" });
  await expect(host.taskPlans.propose(lead.id, { summary: "越界派工", tasks: [{ title: "错误项目", project: wrongWorkspace.id }] })).rejects.toThrow("已批准范围");
  const proposal = await proposeAsLead(host, store, lead.id, { summary: "逐项接入改动", tasks: [
    { key: "up", title: "产出代码", firstMessage: "修改文件" },
    { key: "down", title: "集成验证", firstMessage: "接入后运行验证", dependsOn: ["up"] },
  ] });
  const [up, down] = proposal.created!.map((row) => row.taskId) as [string, string];
  const firstWorker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: up })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect(store.listSessions({ taskId: down })).toHaveLength(0);
  writeFileSync(join(firstWorker.cwd!, "fixture.txt"), "actual change from the approved baseline\n");
  gitAt(firstWorker.cwd!, "add", "--", "fixture.txt");
  gitAt(firstWorker.cwd!, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "worker change");
  const commit = gitAt(firstWorker.cwd!, "rev-parse", "HEAD");
  const submission = host.orchestration.submit(firstWorker.id, "上游改动", "实际提交与文件核验", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(submission.worktrees?.[0]).toMatchObject({ headCommit: commit, baseCommit: plan.baseCommit, changedPaths: ["fixture.txt"], workingTreeDirty: false });
  host.orchestration.review(lead.id, submission.id, true, "通过");
  const waiting = await vi.waitFor(() => {
    const data = host.taskPlans.worktreeIntegrations(down);
    expect(data.waiting).toEqual([{ prerequisiteTaskId: up, prerequisiteResultId: submission.id }]);
    expect(data.worktree).not.toBeNull();
    return data.worktree!;
  }, waitOptions);
  const receipt = { operationId: "integrate", prerequisiteTaskId: up, prerequisiteResultId: submission.id, worktreeId: waiting.id, evidence: { kind: "commit" as const, commit } };
  expect(() => host.taskPlans.worktrees.add(down, receipt)).toThrow("已接入");
  expect(store.listSessions({ taskId: down })).toHaveLength(0);
  gitAt(waiting.cwd, "merge", "--ff-only", commit);
  expect(host.taskPlans.worktrees.add(down, receipt)).toMatchObject({ verification: "git" });
  expect(host.taskPlans.worktrees.add(down, receipt)).toMatchObject({ operationId: "integrate" });
  const secondWorker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: down })[0];
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ state: "completed" });
    return session!;
  }, waitOptions);
  expect(secondWorker.cwd).toBe(waiting.cwd);
  const integrated = host.orchestration.submit(secondWorker.id, "已集成提交", "实际工作树验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(integrated.worktrees?.[0]?.integrations?.[0]).toMatchObject({ prerequisiteResultId: submission.id, verification: "git" });
  host.orchestration.review(lead.id, integrated.id, true, "通过");
  expect(store.getTask(down)?.column).toBe("done");
  expect(host.orchestration.results(down).at(-1)).toMatchObject({ state: "accepted", prerequisiteResultIds: [submission.id], planePlanHash: plan.planHash });
  expect(host.sharedContext.isResultCurrent(down, host.orchestration.results(down).at(-1)!)).toBe(true);
  const final = await vi.waitFor(() => host.orchestration.submit(lead.id, "已完成集成", "提交和工作树核验", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  expect((await jobs.forTask(rootId))?.delivery).toMatchObject({ integratedWorktree: { taskId: down } });
  const deliveredBytes = readFileSync(join(secondWorker.cwd!, "fixture.txt"));
  writeFileSync(join(secondWorker.cwd!, "fixture.txt"), "changes after the reviewed execution evidence");
  expect(() => host.orchestration.reviewByUser(rootId, final.id, true, "通过已变化的工作树")).toThrow("工作树改动与已提交的证据不同");
  writeFileSync(join(secondWorker.cwd!, "fixture.txt"), deliveredBytes);
  writeFileSync(join(repo, "fixture.txt"), "second drift");
  git("add", "--", "fixture.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "second drift");
  const collision = await jobs.originalReview(rootId, { action: "prepare", resultId: final.id });
  expect(collision.originalReview).toMatchObject({ state: "blocked", message: expect.stringContaining("发生冲突") });
  const alternate = wrongWorkspace.path;
  mkdirSync(alternate);
  gitAt(alternate, "init", "--quiet", "-b", "main");
  writeFileSync(join(alternate, "alternate.txt"), "prepared new approved repository\n");
  gitAt(alternate, "add", "alternate.txt");
  gitAt(alternate, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "new approved repository");
  host.topics.updateTopic(job.topicId!, { workspaceIds: [workspace.id, wrongWorkspace.id] });
  await jobs.replan(job.botId, job.jobId!, { planHash: plan.planHash, workspaceId: wrongWorkspace.id });
  const newPlan = await waitForPlan(jobs);
  const revised = { ...approvalTarget, planHash: newPlan.planHash, execution: managedChoice(newPlan, "reapproval", job.topicId!) };
  await expect(jobs.approve(itemId, revised)).rejects.toThrow("归档旧版下级");
  await host.tasks.archiveTask(down);
  await host.tasks.archiveTask(up);
  const reapproved = await jobs.approve(itemId, revised);
  expect(reapproved).toMatchObject({ rootTaskId: rootId, mode: "managed", baseCommit: newPlan.baseCommit, workspaceId: wrongWorkspace.id });
  await vi.waitFor(() => {
    const term = host.botLeads.currentTerm(rootId), session = term?.sessionId ? store.getSession(term.sessionId) : undefined;
    expect(term).toMatchObject({ generation: 2, source: { kind: "plane", jobId: job.jobId } });
    expect(session).toMatchObject({ workspaceId: wrongWorkspace.id });
  }, waitOptions);
  expect(host.orchestration.results(up).at(-1)?.id).toBe(submission.id);
  await expect(host.tasks.unarchiveTask(up)).rejects.toThrow("旧版 工单计划");
  expect(store.db.prepare("SELECT count(*) AS n FROM plane_bot_approvals").get()).toEqual({ n: 2 });
}, 60_000);

it("recovers a candidate already fast-forwarded when interrupted before the formal user acceptance", async () => {
  const fixture = prepare();
  const { host, store, request, jobs, git } = fixture;
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const rootId = (await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "review-restart") })).rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const proposal = await proposeAsLead(host, store, lead.id, { summary: "验证接入恢复", tasks: [{ title: "交付一个文件", firstMessage: "准备文件" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  writeFileSync(join(worker.cwd!, "feature.txt"), "pinned result");
  const leaf = host.orchestration.submit(worker.id, "已交付一个文件", "检查文件", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(lead.id, leaf.id, true, "执行证据通过");
  const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "交付可接入", "执行环境已检查", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  const prepared = await jobs.originalReview(rootId, { action: "prepare", resultId: result.id });
  expect(prepared.originalReview).toMatchObject({ state: "ready", commit: expect.any(String) });
  const commit = prepared.originalReview!.commit!;
  await jobs.originalReview(rootId, { action: "evidence", resultId: result.id, commit,
    evidence: { environment: "隔离仓库", tested: "核对 feature.txt 的内容", untested: "Unity 未运行", artifacts: "" } });
  const action = { action: "integrate" as const, resultId: result.id, commit };
  seedOrigin(git);
  vi.spyOn(host.orchestration, "reviewByUser").mockImplementationOnce(() => { throw new Error("simulate interruption after Git"); });
  await expect(jobs.originalReview(rootId, action)).rejects.toThrow("simulate interruption after Git");
  expect(git("rev-parse", "HEAD")).toBe(commit);
  expect(host.orchestration.results(rootId).at(-1)?.state).toBe("submitted");
  await fixture.close();

  const resumed = start(fixture.root, true);
  const post = vi.spyOn(resumed.host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("resume-comment");
  resumed.host.startWorkflows();
  await vi.waitFor(async () => expect(await resumed.jobs.forItem(itemId)).toMatchObject({ originalReview: { state: "integrated", commit }, state: "sent" }), waitOptions);
  await resumed.jobs.originalReview(rootId, action);
  expect(git("rev-parse", "HEAD")).toBe(commit);
  expect(post).toHaveBeenCalledTimes(1);
}, 35_000);

const RECLAIM_DAY = 86_400_000;

async function deliverForWorktreeReclamation(integrate = true, applySparse = false) {
  const fixture = prepare(undefined, "registered-project", false);
  const { host, store, request, jobs, git, servers } = fixture;
  if (applySparse) writeWorktreeSettings(store, { projects: { [fixture.workspace.id]: { checkoutMode: "sparse" } } });
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("在指定基准读取 fixture.txt，验证内容，保持项目只读。") }));
  vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("reclaim-test-comment");
  const job = await jobs.intake(itemId, request);
  const plan = { planHash: job.planHash! };
  const rootId = job.rootTaskId!, topicId = job.topicId!, base = git("rev-parse", "HEAD");
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  if (applySparse) {
    expect(roleCard(host, lead.id)).toContain("requiredPaths");
    expect(roleCard(host, lead.id)).not.toContain("AMO_UNITY_RUN_ID");
    expect(host.taskPlans.worktrees.sparseContext(rootId)?.paths).toEqual([]);
    expect(existsSync(join(lead.cwd!, "fixture.txt"))).toBe(false);
    // The job's frozen mode survives a settings change and a later Host restart.
    writeWorktreeSettings(store, { projects: { [fixture.workspace.id]: { checkoutMode: "full" } } });
  }
  const planWork = await proposeAsLead(host, store, lead.id, { summary: "准备验收交付", tasks: [{ title: "提交改动", firstMessage: "开始任务", ...(applySparse ? { requiredPaths: ["fixture.txt"] } : {}) }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: planWork.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const cwd = worker.cwd!, checkout = gitAt(cwd, "rev-parse", "--show-toplevel");
  if (applySparse) {
    expect(cwd).toBe(lead.cwd);
    expect(host.taskPlans.worktrees.sparseContext(rootId)?.appliedPaths).toEqual(["fixture.txt"]);
    expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("committed");
  }
  writeFileSync(join(cwd, "fixture.txt"), "approved change");
  gitAt(cwd, "add", "fixture.txt");
  gitAt(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "source change");
  const sourceHead = gitAt(cwd, "rev-parse", "HEAD");
  const executed = host.orchestration.submit(worker.id, "已交付", "检查文件", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(lead.id, executed.id, true, "执行交付通过");
  const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "最终交付", "已核对源文件", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  const prepared = await jobs.originalReview(rootId, { action: "prepare", resultId: result.id });
  expect(prepared.originalReview?.state).toBe("ready");
  const commit = prepared.originalReview!.commit!;
  if (integrate) {
    seedOrigin(git);
    await jobs.originalReview(rootId, { action: "evidence", resultId: result.id, commit,
      evidence: { environment: "隔离仓库", tested: "核对 fixture.txt", untested: "", artifacts: "验收证据" } });
    await jobs.originalReview(rootId, { action: "integrate", resultId: result.id, commit });
  } else {
    host.orchestration.reviewByUser(rootId, result.id, true, "仅标记通过");
  }
  await vi.waitFor(async () => expect(await jobs.forTask(rootId)).toMatchObject({ state: "sent" }), waitOptions);
  const archive = async () => Date.parse((await host.topics.archiveTopic(topicId)).topic.archivedAt!);
  return { ...fixture, archive, rootId, topicId, cwd, checkout, commit, base, sourceHead, result, worker, lead, plan };
}

it("restores full orders from a sparse source and refuses an existing mismatched checkout without changing it", async () => {
  const { host, store, archive, git, cwd, checkout, topicId, sourceHead, rootId, plan } = await deliverForWorktreeReclamation();
  host.config.updateSettings({ planeWorktreeRetentionDays: 1 });
  const archived = await archive();
  await host.retention.run(archived + 2 * RECLAIM_DAY);
  expect(existsSync(checkout)).toBe(false);
  const key = `taskplans.worktree:${rootId}:${plan.planHash}`;
  const spec = () => JSON.parse(store.getKv(key)!.value);
  expect(spec().mode).toBe("full");
  const redirected = join(dirname(dirname(checkout)), "not-the-checkout");
  mkdirSync(redirected);
  symlinkSync(redirected, dirname(checkout), process.platform === "win32" ? "junction" : "dir");
  try {
    await expect(host.topics.unarchiveTopic(topicId)).rejects.toThrow(/父目录/);
    expect(existsSync(join(redirected, "worktree"))).toBe(false);
    expect(spec().reclamation.removed).toBe(true);
  } finally { unlinkSync(dirname(checkout)); }
  git("sparse-checkout", "set", "--no-cone", "/unrelated.txt");
  // Keep the registered subdirectory accessible on the source tree.
  mkdirSync(store.getWorkspace(spec().workspaceId)!.path, { recursive: true });
  git("worktree", "add", "--detach", checkout, sourceHead);
  gitAt(checkout, "sparse-checkout", "set", "--no-cone", "/unrelated.txt");
  await expect(host.topics.unarchiveTopic(topicId)).rejects.toThrow(/完整检出/);
  expect(spec().reclamation.removed).toBe(true);
  expect(gitAt(checkout, "config", "--bool", "core.sparseCheckout")).toBe("true");
  expect(existsSync(join(cwd, "fixture.txt"))).toBe(false);
  git("worktree", "remove", "--", checkout);
  await host.topics.unarchiveTopic(topicId);
  expect(gitAt(cwd, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout")).toBe("false");
  expect(git("config", "--bool", "core.sparseCheckout")).toBe("true");
  expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("approved change");
  expect(spec().reclamation).toBeUndefined();
}, 75_000);

it("reclaims after the selected archive deadline, preserves delivery history and restores an exact sparse checkout after restart", async () => {
  const fixture = await deliverForWorktreeReclamation(true, true);
  const { host, store, git, archive, cwd, commit, topicId, rootId, result, sourceHead, worker } = fixture;
  expect(host.config.settings().planeWorktreeRetentionDays).toBeNull();
  expect(() => host.config.updateSettings({ planeWorktreeRetentionDays: -1 })).toThrow("回收时间");
  host.config.updateSettings({ planeWorktreeRetentionDays: 14 });
  await host.retention.run(Date.now() + 90 * RECLAIM_DAY);
  expect(existsSync(cwd)).toBe(true);
  const unrelated = store.createTask({ title: "同专题的普通任务", workspaceId: fixture.workspace.id, topicId });
  const archived = await archive();
  expect(host.data.cleanupExpiredTasks(archived + 8 * RECLAIM_DAY)).toContain(unrelated.id);
  expect(store.getTask(rootId)?.archivedAt).toBeTruthy();
  const ancestry = vi.spyOn(PlaneOriginalReviews.prototype, "containsIntegratedDelivery");
  await host.retention.run(archived + 14 * RECLAIM_DAY - 1);
  expect(ancestry).not.toHaveBeenCalled();
  expect(existsSync(cwd)).toBe(true);
  host.config.updateSettings({ planeWorktreeRetentionDays: null });
  await host.retention.run(archived + 14 * RECLAIM_DAY);
  expect(existsSync(cwd)).toBe(true);
  host.config.updateSettings({ planeWorktreeRetentionDays: 7 });
  // Frozen dirty submissions and missing checkout evidence cannot be reclaimed, even if the branch is integrated.
  const historyKey = "task-results:" + rootId, history = store.getKv(historyKey)!.value;
  const saved = JSON.parse(history) as TaskResult[];
  expect(saved.at(-1)?.worktrees?.length).toBeGreaterThan(0);
  for (const worktrees of [[], saved.at(-1)!.worktrees!.map(row => ({ ...row, workingTreeDirty: true }))]) {
    store.setKv(historyKey, JSON.stringify([...saved.slice(0, -1), { ...saved.at(-1)!, worktrees }]));
    await host.retention.run(archived + 7 * RECLAIM_DAY);
    expect(ancestry).not.toHaveBeenCalled();
    expect(existsSync(cwd)).toBe(true);
  }
  store.setKv(historyKey, history);
  await Promise.all([host.retention.run(archived + 7 * RECLAIM_DAY), host.retention.run(archived + 7 * RECLAIM_DAY)]);
  expect(ancestry).toHaveBeenCalled();
  expect(existsSync(cwd)).toBe(false);
  ancestry.mockClear();
  await host.retention.run(archived + 8 * RECLAIM_DAY);
  expect(ancestry).not.toHaveBeenCalled();
  expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(git("rev-parse", "HEAD")).toBe(commit);
  expect(git("show", `${commit}:registered-project/fixture.txt`)).toBe("approved change");
  expect(host.orchestration.results(rootId).at(-1)).toMatchObject({ id: result.id, state: "accepted" });
  expect(host.data.cleanupExpiredTasks(archived + 45 * RECLAIM_DAY)).not.toContain(rootId);
  // Simulate losing the final database write after Git removed the checkout.
  const key = `taskplans.worktree:${rootId}:${fixture.plan.planHash}`;
  const spec = JSON.parse(store.getKv(key)!.value);
  expect(spec.reclamation).toMatchObject({ removed: true, head: sourceHead });
  delete spec.reclamation.removed;
  store.setKv(key, JSON.stringify(spec));
  await fixture.close();

  const resumed = start(fixture.root, true);
  expect(resumed.host.config.settings().planeWorktreeRetentionDays).toBe(7);
  await resumed.host.retention.run(archived + 7 * RECLAIM_DAY);
  expect(JSON.parse(resumed.store.getKv(key)!.value).reclamation.removed).toBe(true);
  await resumed.host.topics.unarchiveTopic(topicId);
  expect(gitAt(cwd, "rev-parse", "HEAD")).toBe(sourceHead);
  expect(gitAt(cwd, "config", "--bool", "core.sparseCheckout")).toBe("true");
  expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("approved change");
  expect(resumed.store.getSession(worker.id)).toMatchObject({ cwd, archivedAt: null });
  await resumed.host.retention.run(archived + 90 * RECLAIM_DAY);
  expect(existsSync(cwd)).toBe(true);
}, 90_000);

it("keeps a worktree when the delivery was only marked as passed", async () => {
  const { host, archive, cwd, git, base } = await deliverForWorktreeReclamation(false);
  host.config.updateSettings({ planeWorktreeRetentionDays: 1 });
  const archived = await archive();
  await host.retention.run(archived + 90 * RECLAIM_DAY);
  expect(git("rev-parse", "HEAD")).toBe(base);
  expect(existsSync(cwd)).toBe(true);
}, 35_000);

it.each(["normal", "force"] as const)("lists an integrated archived Plane worktree and restores it after %s removal", async (mode) => {
  const { host, archive, cwd, topicId, rootId, result, sourceHead } = await deliverForWorktreeReclamation(true, true);
  const archived = await archive();
  host.config.updateSettings({ planeWorktreeRetentionDays: 7 });
  const inventory = await host.worktrees.list();
  const entry = inventory.find((row) => row.kind === "plane");
  expect(entry).toMatchObject({ state: "ready", head: sourceHead, reclaimAt: new Date(archived + 7 * RECLAIM_DAY).toISOString() });
  expect(entry?.releasedAt).toBeTruthy();
  if (mode === "force") {
    writeFileSync(join(cwd, "local.tmp"), "discard on explicit force");
    await expect(host.worktrees.remove(entry!.id)).rejects.toThrow("未提交");
  }
  await host.worktrees.remove(entry!.id, mode === "force" ? { head: sourceHead } : undefined);
  expect(existsSync(cwd)).toBe(false);
  expect(host.orchestration.results(rootId).at(-1)).toMatchObject({ id: result.id, state: "accepted" });
  await host.topics.unarchiveTopic(topicId);
  expect(gitAt(cwd, "rev-parse", "HEAD")).toBe(sourceHead);
  expect(existsSync(join(cwd, "local.tmp"))).toBe(false);
}, 35_000);

it("preserves rewound targets, active sessions, Unity locks and uncommitted work, and retries a locked Git checkout", async () => {
  const { host, store, archive, cwd, checkout, repo, git, base, commit, worker, workspace, topicId } = await deliverForWorktreeReclamation();
  host.config.updateSettings({ planeWorktreeRetentionDays: 1 });
  const due = (await archive()) + RECLAIM_DAY;
  const stillExists = async () => {
    await host.retention.run(due);
    expect(existsSync(cwd)).toBe(true);
  };
  git("update-ref", "refs/heads/main", base, commit);
  await stillExists();
  git("update-ref", "refs/heads/main", commit, base);
  const other = store.createTask({ title: "引用同目录的独立会话", workspaceId: workspace.id });
  const { id: _id, createdAt: _created, updatedAt: _updated, archivedAt: _archived, ...fields } = worker;
  const session = store.createSession({ ...fields, taskId: other.id, cwd, runtimeRef: null });
  await stillExists();
  await host.tasks.archiveTask(other.id);
  mkdirSync(join(cwd, "Temp"));
  writeFileSync(join(cwd, "Temp", "UnityLockfile"), "");
  await stillExists();
  rmSync(join(cwd, "Temp", "UnityLockfile"));
  appendFileSync(join(repo, ".git", "info", "exclude"), "\nignored.tmp\n");
  writeFileSync(join(cwd, "ignored.tmp"), "keep ignored contents");
  await stillExists();
  expect(readFileSync(join(cwd, "ignored.tmp"), "utf8")).toBe("keep ignored contents");
  rmSync(join(cwd, "ignored.tmp"));
  writeFileSync(join(cwd, "untracked.txt"), "keep untracked contents");
  await stillExists();
  gitAt(cwd, "add", "untracked.txt");
  await stillExists();
  gitAt(cwd, "restore", "--staged", "--", "untracked.txt");
  rmSync(join(cwd, "untracked.txt"));
  gitAt(cwd, "update-index", "--assume-unchanged", "fixture.txt");
  writeFileSync(join(cwd, "fixture.txt"), "new unsaved change");
  await stillExists();
  expect(readFileSync(join(cwd, "fixture.txt"), "utf8")).toBe("new unsaved change");
  gitAt(cwd, "update-index", "--no-assume-unchanged", "fixture.txt");
  gitAt(cwd, "restore", "--", "fixture.txt");
  git("worktree", "lock", "--reason", "fixture lock", checkout);
  await stillExists();
  expect(store.getSession(session.id)?.archivedAt).toBeTruthy();
  git("worktree", "unlock", checkout);
  // Removal was interrupted after recording the intended head. A later clean commit is still a different version.
  const recordedHead = gitAt(checkout, "rev-parse", "HEAD");
  gitAt(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "different checkout");
  const changedHead = gitAt(checkout, "rev-parse", "HEAD");
  await expect(host.topics.unarchiveTopic(topicId)).rejects.toThrow(/提交与回收时不一致/);
  expect(gitAt(checkout, "rev-parse", "HEAD")).toBe(changedHead);
  expect(store.getTopic(topicId)?.archivedAt).toBeTruthy();
  gitAt(checkout, "switch", "--detach", recordedHead);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "target advanced");
  const advanced = git("rev-parse", "HEAD");
  store.updateTopic(topicId, { archivedAt: new Date(Date.now() - 2 * RECLAIM_DAY).toISOString() });
  host.retention.start();
  try { await vi.waitFor(() => expect(existsSync(cwd)).toBe(false), waitOptions); }
  finally { await host.retention.stop(); }
  expect(existsSync(cwd)).toBe(false);
  expect(git("rev-parse", "HEAD")).toBe(advanced);
}, 90_000);

it("shows the latest delivery without requesting a check, then checks in the original read-only Bot chat on demand", async () => {
  const fixture = prepare(undefined, "registered-project");
  const { host, store, jobs, bot, boardCall, item, repo, git } = fixture;
  writeFileSync(join(repo, "outside-project.txt"), "before analysis");
  git("add", "outside-project.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "outside project fixture");
  const { analysis, worker, taskId, plan } = await dispatchForReview(fixture);
  host.bots.save({ changes: { executionMode: "standard" } }, bot.id);
  expect(store.getSession(analysis.sessionId!)?.options.permission).toBe("read-only");
  const cwd = worker.cwd!;
  writeFileSync(join(cwd, "fixture.txt"), "worker committed change");
  gitAt(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qam", "fixture delivery commit");
  writeFileSync(join(cwd, "..", "outside-project.txt"), "outside the registered project");
  writeFileSync(join(cwd, "new evidence.txt"), "untracked evidence");
  boardCall.mockClear();

  const summary = "交付摘要样本";
  const verification = "验证记录样本";
  const acceptanceChecks = [{ criterion: "点击后切换视图", status: "needs-human" as const, detail: "在设备上点一次按钮，应显示详情页。" }];
  const delivery = host.orchestration.submit(worker.id, summary, verification, { acceptanceChecks });
  const pending = { resultId: delivery.id, summary, verification, acceptanceChecks, state: "submitted", sessionId: worker.id, baseCommit: plan.baseCommit };
  expect(await jobs.forItem(itemId)).toMatchObject({ item: { number: item.number, title: item.title }, state: "review", delivery: pending });
  expect(await jobs.forTask(taskId)).not.toHaveProperty("check");
  expect(await jobs.forBot(bot.id)).toMatchObject([{ itemId, delivery: pending }]);
  expect(await jobs.forBot("another-bot")).toEqual([]);
  expect(host.bots.requests(null).map(({ id }) => id)).toEqual([analysis.id]);

  const changedAfterSettlement = vi.fn();
  host.on("event", (event) => {
    if (event.type !== "plane.bot.changed" || event.itemId !== itemId || event.taskId !== taskId) return;
    const row = store.db.prepare("SELECT json_extract(data, '$.status') AS status FROM studio_bot_requests WHERE id = (SELECT check_request_id FROM plane_bot_jobs WHERE task_id = ?)").get(taskId);
    if (row?.status === "completed") changedAfterSettlement();
  });
  await jobs.check(taskId, delivery.id);
  await vi.waitFor(() => expect(changedAfterSettlement).toHaveBeenCalled(), waitOptions);
  const requests = host.bots.requests(null);
  expect(requests).toHaveLength(2);
  const check = requests.find(({ id }) => id !== analysis.id)!;
  expect(check).toMatchObject({ botId: bot.id, status: "completed", destination: { sessionId: analysis.sessionId }, sessionId: analysis.sessionId });
  expect(check.text.split("\n")[0]).toBe("对照检查 团队工作项 DEMO-3 的交付。");
  for (const expected of [plan.text, summary, verification, 'modified "fixture.txt"', 'untracked "new evidence.txt"', plan.baseCommit]) expect(check.text).toContain(expected);
  expect(check.text).toContain("【需人工验证】点击后切换视图\n在设备上点一次按钮，应显示详情页。");
  expect(check.text).not.toContain("registered-project/fixture.txt");
  expect(check.text).not.toContain("outside-project.txt");
  expect(check.text.length).toBeLessThan(20_000);
  expect(await jobs.forTask(taskId)).toMatchObject({ state: "review", delivery: pending, check: {
    resultId: delivery.id, status: "completed", opinion: check.result, taskId: analysis.taskId, sessionId: analysis.sessionId,
  } });
  expect(check.result?.trim()).toBeTruthy();
  expect(store.getSession(check.sessionId!)?.options.permission).toBe("read-only");
  // Review reuses the non-home Bot chat. Its own conversation tools remain available, but no task execution,
  // home-only queries or delivery/acceptance tools.
  const chatTools=amoToolsFor(host,{sessionId:check.sessionId!});
  expect(chatTools.map(({name})=>name).sort()).toEqual([
    "amo_whoami", "bot_contact", "bot_group_ask", "bot_item_add", "bot_item_list", "bot_item_set", "bot_peer_reply", "bot_peers", "bot_read_message", "bot_suggest", "bot_topic_propose",
  ]);
  const identity=await chatTools.find(t=>t.name==="amo_whoami")!.run({});
  expect(identity.content[0]?.text).toContain("工单分析与复核");
  expect(identity.content[0]?.text).toContain("read-only");
  expect(identity.content[0]?.text).not.toContain("本人主聊天");
  await expect(host.bots.worker(check.id)).rejects.toMatchObject({ code: "conflict" });
  expect(store.getTask(taskId)?.column).toBe("review");
  expect(host.orchestration.results(taskId)).toEqual([delivery]);
  expect(boardCall).not.toHaveBeenCalled();
  store.db.prepare("UPDATE sessions SET cwd = NULL WHERE id = ?").run(worker.id);
  expect(await jobs.forTask(taskId)).toMatchObject({ delivery: { ...pending, sessionId: null } });
}, 15_000);

it("shares concurrent clicks before the Bot request exists, retries a failed check, and reuses a completed opinion", async () => {
  const fixture = prepare();
  const { host, jobs, servers, boardCall } = fixture;
  let reviewTurns = 0;
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (!ctx.userText.includes("验收材料-并发")) return ctx.agentMessage("完成标准：工单可验收。");
    if (++reviewTurns === 1) throw new Error("对照检查夹具失败");
    await ctx.agentMessage("建议验收，依据充分。");
  } }));
  const { worker, taskId } = await dispatchForReview(fixture);
  const result = host.orchestration.submit(worker.id, "验收材料-并发", "已验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  boardCall.mockClear();
  const request = host.bots.request.bind(host.bots);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const firstLaunch = vi.spyOn(host.bots, "request").mockImplementationOnce(async (...args) => {
    await gate;
    return request(...args);
  });
  const clicks = Promise.all([jobs.check(taskId, result.id), jobs.check(taskId, result.id)]);
  try {
    await Promise.race([clicks, vi.waitFor(() => expect(firstLaunch).toHaveBeenCalledTimes(1), waitOptions)]);
    expect(host.bots.requests(null)).toHaveLength(1);
  } finally {
    release();
  }
  await clicks;
  const failed = await vi.waitFor(async () => {
    const job = await jobs.forTask(taskId);
    expect(job?.check).toMatchObject({ resultId: result.id, status: "failed", error: expect.any(String) });
    expect(job?.check).not.toHaveProperty("opinion");
    const requests = host.bots.requests(null);
    expect(requests).toHaveLength(2);
    return requests.find(({ status }) => status === "failed")!.id;
  }, waitOptions);
  expect(firstLaunch).toHaveBeenCalledTimes(1);
  await jobs.check(taskId, result.id);
  await vi.waitFor(async () => expect((await jobs.forTask(taskId))?.check).toMatchObject({ resultId: result.id, status: "completed", opinion: "建议验收，依据充分。" }), waitOptions);
  await jobs.check(taskId, result.id);
  expect(firstLaunch).toHaveBeenCalledTimes(2);
  const requests = host.bots.requests(null);
  expect(requests).toHaveLength(3);
  expect(requests.find(({ result: opinion }) => opinion === "建议验收，依据充分。")?.id).not.toBe(failed);
  expect(boardCall).not.toHaveBeenCalled();
}, 15_000);

it("hides the old opinion on a replacement delivery and rejects checks against the returned version", async () => {
  const fixture = prepare();
  const { host, jobs, boardCall } = fixture;
  const { worker, taskId } = await dispatchForReview(fixture);
  host.sessions.inbox.pause(worker.id);
  const first = host.orchestration.submit(worker.id, "交付初稿", "仍缺验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  boardCall.mockClear();
  await jobs.check(taskId, first.id);
  await vi.waitFor(async () => expect((await jobs.forTask(taskId))?.check).toMatchObject({ resultId: first.id, status: "completed", opinion: expect.any(String) }), waitOptions);
  host.orchestration.reviewByUser(taskId, first.id, false, "补充验证");
  const returned = await jobs.forTask(taskId);
  expect(returned).not.toHaveProperty("delivery");
  await expect(jobs.check(taskId, first.id)).rejects.toMatchObject({ code: "conflict" });

  const second = host.orchestration.submit(worker.id, "交付新版", "已补验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  const current = await jobs.forTask(taskId);
  expect(current).toMatchObject({ state: "review", delivery: { resultId: second.id } });
  expect(current).not.toHaveProperty("check");
  await expect(jobs.check(taskId, first.id)).rejects.toMatchObject({ code: "conflict" });
  expect(host.bots.requests(null)).toHaveLength(2);
  await jobs.check(taskId, second.id);
  await vi.waitFor(async () => expect((await jobs.forTask(taskId))?.check).toMatchObject({ resultId: second.id, status: "completed" }), waitOptions);
  expect(host.bots.requests(null)).toHaveLength(3);
  expect(boardCall).not.toHaveBeenCalled();
}, 15_000);

it("opens a new read-only chat when the original analysis chat is archived", async () => {
  const fixture = prepare();
  const { host, store, jobs, workspace } = fixture;
  const { worker, analysis, taskId } = await dispatchForReview(fixture);
  await vi.waitFor(() => expect(store.getSession(analysis.sessionId!)?.status).toBe("idle"), waitOptions);
  await host.sessions.archive(analysis.sessionId!);
  const delivery = host.orchestration.submit(worker.id, "交付：原分析已归档", "验证完成", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  await jobs.check(taskId, delivery.id);
  const check = await vi.waitFor(async () => {
    const job = await jobs.forTask(taskId);
    expect(job?.check).toMatchObject({ status: "completed", taskId: analysis.taskId, sessionId: expect.any(String) });
    return job!.check!;
  }, waitOptions);
  expect(check.sessionId).not.toBe(analysis.sessionId);
  expect(store.getSession(check.sessionId!)).toMatchObject({ workspaceId: workspace.id, options: { permission: "read-only" }, archivedAt: null });
}, 15_000);

it("refuses a check when the planning Bot has been disabled", async () => {
  const changes = { enabled: false };
  const fixture = prepare();
  const { host, jobs, bot, boardCall } = fixture;
  const { worker, taskId } = await dispatchForReview(fixture);
  const delivery = host.orchestration.submit(worker.id, "交付：Bot 权限变更", "验证完成", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.bots.save({ ...bot, ...changes }, bot.id);
  boardCall.mockClear();
  await expect(jobs.check(taskId, delivery.id)).rejects.toMatchObject({ code: "bad_request" });
  expect(host.bots.requests(null)).toHaveLength(1);
  expect(await jobs.forTask(taskId)).not.toHaveProperty("check");
  expect(boardCall).not.toHaveBeenCalled();
}, 15_000);

it("revalidates the submitted delivery after Git reads before recording the check", async () => {
  const fixture = prepare();
  const { host, jobs, store } = fixture;
  const { worker, taskId } = await dispatchForReview(fixture);
  host.sessions.inbox.pause(worker.id);
  const delivery = host.orchestration.submit(worker.id, "会在读取 Git 时被退回", "仍缺验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  const realGit = gitReview.git;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const git = vi.spyOn(gitReview, "git").mockImplementation(async (cwd, args, ...options) => {
    if (cwd === worker.cwd && args[0] === "diff") await gate;
    return realGit(cwd, args, ...options);
  });
  const checking = expect(jobs.check(taskId, delivery.id)).rejects.toMatchObject({ code: "conflict" });
  try {
    await vi.waitFor(() => expect(git.mock.calls.some(([cwd, args]) => cwd === worker.cwd && args[0] === "diff")).toBe(true), waitOptions);
    host.orchestration.reviewByUser(taskId, delivery.id, false, "补充验证");
  } finally {
    release();
  }
  await checking;
  expect(host.bots.requests(null)).toHaveLength(1);
  expect(store.db.prepare("SELECT check_result_id, check_request_id FROM plane_bot_jobs WHERE task_id = ?").get(taskId))
    .toEqual({ check_result_id: null, check_request_id: null });
}, 15_000);

it("checks a legacy delivery with its original analysis and replaces an orphaned check request", async () => {
  const fixture = prepare();
  const { host, jobs, store } = fixture;
  const { worker, analysis, taskId } = await dispatchForReview(fixture);
  const cwd = worker.cwd!;
  writeFileSync(join(cwd, "committed-only.txt"), "already committed");
  gitAt(cwd, "add", "committed-only.txt");
  gitAt(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "legacy fixture commit");
  writeFileSync(join(cwd, "fixture.txt"), "uncommitted change");
  writeFileSync(join(cwd, "legacy evidence.txt"), "untracked evidence");
  const delivery = host.orchestration.submit(worker.id, "旧单交付", "验证完成", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  store.db.prepare("UPDATE plane_bot_jobs SET base_commit = NULL, plan = NULL, plan_hash = NULL, approved_at = NULL, check_result_id = ?, check_request_id = ? WHERE task_id = ?")
    .run(delivery.id, "missing-check-request", taskId);
  const pending = await jobs.forTask(taskId);
  expect(pending?.delivery).toMatchObject({ resultId: delivery.id, sessionId: worker.id });
  expect(pending?.delivery).not.toHaveProperty("baseCommit");
  expect(pending).not.toHaveProperty("check");
  await jobs.check(taskId, delivery.id);
  await vi.waitFor(async () => expect((await jobs.forTask(taskId))?.check).toMatchObject({ resultId: delivery.id, status: "completed" }), waitOptions);
  const requests = host.bots.requests(null);
  expect(requests).toHaveLength(2);
  const check = requests.find(({ id }) => id !== analysis.id)!;
  expect(check.id).not.toBe("missing-check-request");
  for (const expected of [analysis.result!, "fixture.txt", "legacy evidence.txt"]) expect(check.text).toContain(expected);
  expect(check.text).not.toContain("committed-only.txt");
  expect(check.text).not.toContain("基准提交：");
}, 15_000);

it("lists the newest twenty jobs for a Bot across Plane projects and accounts", async () => {
  const { jobs, store, request, boardCall } = prepare(undefined, undefined, false);
  const add = store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?)`);
  for (let index = 0; index < 22; index++) {
    const item = { id: `item-${index}`, number: `OTHER-${index}`, title: `工单 ${index}`, creator: "夹具" };
    add.run(`job-${index}`, `request-${index}`, gorillaBoardSource(`pj_project${index}`), `account-${index}`, item.id, request.botId, request.workspaceId, JSON.stringify(item));
  }
  add.run("different-job", "different-request", source, viewerId, itemId, "another-bot", request.workspaceId, JSON.stringify({ id: itemId, number: "OTHER", title: "另一个 Bot", creator: "夹具" }));
  const recent = await jobs.forBot(request.botId);
  expect(recent).toHaveLength(20);
  expect(recent.map(({ item }) => item.number)).toEqual(Array.from({ length: 20 }, (_, index) => `OTHER-${21 - index}`));
  expect(recent.every(({ botId }) => botId === request.botId)).toBe(true);
  store.db.prepare("UPDATE plane_bot_jobs SET manual_intake = 1 WHERE id = 'job-0'").run();
  const includingOldOrder = await jobs.forBot(request.botId);
  expect(includingOldOrder.map(({ item }) => item.number)).toEqual([...recent.map(({ item }) => item.number), "OTHER-0"]);
  expect(boardCall).not.toHaveBeenCalled();
});

it("wakes the same Plane lead after a failed turn with a durable dispatch, without recreating the worker", async () => {
  const { jobs, host, store, servers, request } = prepare(undefined, undefined, false);
  const workerText = "等待隔离用例释放执行卡";
  const pickedUp: string[] = [];
  let release!: () => void;
  const workerWait = new Promise<void>((resolve) => { release = resolve; });
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    if (ctx.userText.includes(workerText)) { await workerWait; return; }
    if (ctx.userText.includes("Studio 自动恢复主控")) {
      pickedUp.push(ctx.thread.id);
      throw new Error("isolated retry also fails");
    }
    if (!ctx.userText.includes("【猩球机器人接单】")) return;
    const session = await vi.waitFor(() => {
      const current = store.listSessions().find((entry) => entry.runtimeRef === ctx.thread.id);
      expect(current?.status).toBe("running");
      return current!;
    }, waitOptions);
    const tool = amoToolsFor(host, { sessionId: session.id }).find((entry) => entry.name === "task_plan_propose")!;
    expect((await tool.run({ operationKey: "fixture-durable-dispatch", summary: "验证派工后恢复", tasks: [{ title: "保持执行卡", firstMessage: workerText }] })).isError).toBeFalsy();
    throw new Error("isolated failure after durable dispatch");
  } }));
  try {
    const job = await jobs.intake(itemId, request);
    const id = job.rootTaskId!;
    expect(id).toBeTruthy();
    const lead = await vi.waitFor(() => {
      const session = store.getSession(host.botLeads.currentTerm(id)?.sessionId ?? "");
      expect(session?.status).toBe("error");
      expect(store.findItems(session!.id, "turn", { state: "failed" })).toHaveLength(2);
      return session!;
    }, waitOptions);
    expect(pickedUp).toEqual([lead.runtimeRef]);
    expect(store.listTasks().filter((task) => task.managerTaskId === id)).toHaveLength(1);
    host.publish({ type: "session.upserted", session: lead });
    await host.botLeads.flush();
    expect(store.findItems(lead.id, "user").filter((item) => item.type === "user" && item.text.includes("Studio 自动恢复主控"))).toHaveLength(1);
  } finally {
    release();
  }
}, 25_000);

it("resumes a completed analysis when Team Tasks is enabled again", async () => {
  const { jobs, host, servers, request } = prepare();
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => { finish = resolve; });
  servers.fakes.set("test", await startFakeAppServer({ script: async (ctx) => {
    await waiting;
    await ctx.agentMessage("拟定计划和验证方法。");
  } }));
  const requestAnalysis = host.bots.request.bind(host.bots);
  let replyReturned = false;
  vi.spyOn(host.bots, "request").mockImplementationOnce(async (...args) => {
    const request = await requestAnalysis(...args);
    const completed = await vi.waitFor(() => {
      const status = host.bots.planningStatus(request.id);
      expect(status?.status).toBe("completed");
      return status!;
    }, waitOptions);
    replyReturned = true;
    return completed;
  });
  try {
    await jobs.intake(itemId, request);
    await vi.waitFor(() => expect(host.bots.requests(null)[0]?.sessionId).toEqual(expect.any(String)), waitOptions);
    host.config.updateSettings({ teamTasksEnabled: false });
  } finally {
    finish();
  }
  await vi.waitFor(() => expect(replyReturned).toBe(true), waitOptions);
  expect(await jobs.forItem(itemId)).toMatchObject({ state: "planning", taskId: null });
  host.config.updateSettings({ teamTasksEnabled: true });
  expect((await waitForPlan(jobs)).text).toBe("拟定计划和验证方法。");
  expect(host.bots.requests(null)).toHaveLength(1);
  expect(host.bots.sidebar().workers).toEqual([]);
}, 15_000);

it("starts another main session in the worker checkout and reviews the actual submitting session", async () => {
  const fixture = prepare();
  const { host, jobs, repo, store } = fixture;
  const { worker, taskId, plan } = await dispatchForReview(fixture);
  expect(() => host.tasks.updateTask(taskId, { workspaceId: null })).toThrow(/接单时的 Git 项目/);
  const { id: _id, createdAt: _created, updatedAt: _updated, archivedAt: _archived, cwd: _cwd, ...sessionFields } = worker;
  const old = store.createSession({ ...sessionFields, runtimeRef: null });
  expect(() => host.orchestration.submit(old.id, "旧会话交付", "结果写在了原目录", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/独立工作树/);
  await host.runtime.archive(worker.id);

  const next = await host.tasks.addSession(taskId, { profileId: worker.profileId });
  expect(next.cwd).toBe(worker.cwd);
  expect(gitAt(next.cwd!, "rev-parse", "HEAD")).toBe(plan.baseCommit);
  writeFileSync(join(next.cwd!, "new.txt"), "worker delivery");
  const result = host.orchestration.submit(next.id, "新会话交付", "检查 new.txt", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(await jobs.forTask(taskId)).toMatchObject({ state: "review", delivery: { resultId: result.id, sessionId: next.id, baseCommit: plan.baseCommit } });
  expect(gitAt(repo, "status", "--short")).toBe("");
}, 15_000);

it("rejects Plane worker promotion before changing sessions, including a saved request", async () => {
  const fixture = prepare();
  const { host, store } = fixture;
  const { worker, taskId } = await dispatchForReview(fixture);
  expect(() => host.botLeads.requestUpgrade(worker.id, "已检查现状，继续处理工单")).toThrow(/不能设为主控/);
  expect(host.tasks.leadPromotion.status(taskId)).toBeNull();
  store.setKv("tasks.lead-promotions", JSON.stringify({ [taskId]: {
    taskId, sourceSessionId: worker.id, state: "switching", oldSessionIds: [worker.id], summary: "旧的切换申请",
  } }));
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(taskId)).toMatchObject({ state: "switching", summary: "旧的切换申请" });
  expect(host.botLeads.taskView(taskId).state).toBeNull();
  expect(store.getSession(worker.id)?.archivedAt).toBeNull();
}, 15_000);

it("allows a fresh intake after the person permanently deletes the old worker", async () => {
  const fixture = prepare();
  const { host, jobs, request } = fixture;
  const { taskId, analysis } = await dispatchForReview(fixture);
  await host.tasks.archiveTask(taskId);
  host.data.purge("task", taskId);
  expect(await jobs.forTask(taskId)).toBeNull();
  expect(await jobs.forItem(itemId)).toBeNull();
  expect(await jobs.forBot(request.botId)).toEqual([]);
  const fresh = await jobs.intake(itemId, request);
  expect(fresh).toMatchObject({ manualIntake: true, mode: "managed", rootTaskId: expect.any(String) });
  expect(fresh.botSessionId).not.toBe(analysis.sessionId);
  await host.botLeads.flush();
}, 15_000);

it("keeps a legacy local sub-lead read-only in the original checkout even when the worker uses a worktree", async () => {
  const { host, store, workspace, repo, git } = prepare();
  const topicId = host.topics.createTopic({ title: "旧版工单" }).id;
  const workspaceId = workspace.id;
  const root = store.createTask({ title: "管理根", topicId, workspaceId, lead: true });
  const lead = store.createTask({ title: "本地主控", topicId, workspaceId, managerTaskId: root.id, lead: true, leadMode: "local" });
  const session = store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId,
    title: "旧主控", status: "idle", writer: "workbench", runtimeRef: "original", options: { permission: "read-only" } });
  store.setKv("codex-lead-readonly:" + session.id, "original");
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
    VALUES ('job', 'request', 'fixture', 'viewer', 'card', 'bot', ?, '', '{}', ?, 'v1', ?, 1)`).run(workspaceId, root.id, now);
  store.db.prepare(`INSERT INTO plane_bot_approvals
    (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
    VALUES ('job', 'v1', 'approve', '{}', ?, ?, ?, '{}', ?)`).run(git("rev-parse", "HEAD"), workspaceId, repo, now);
  store.db.prepare("INSERT INTO plane_bot_managed_members (task_id, job_id, plan_hash) VALUES (?, 'job', 'v1')").run(lead.id);
  expect(() => host.taskPlans.worktrees.assertStartable(lead.id, repo)).not.toThrow();
  writeFileSync(join(repo, "fixture.txt"), "must stay unstaged");
  // 2026-12-28: Coordinating leads no longer receive task_git at all.
  expect(amoToolsFor(host, { sessionId: session.id }).some(t => t.name === "task_git")).toBe(false);
  expect(git("diff", "--cached", "--name-only")).toBe("");
  expect(() => leadPatchScope(host, session.id)).toThrow("主控共享工作树");
});

it("gives a new job's lead one tree at approval, reads in it, and runs every card there without integration waits", async () => {
  const { jobs, host, store, servers, request, repo } = prepare();
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("在共享执行树中完成。") }));
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const job = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "shared-tree") });
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  // 总主控的共享执行树 (2026-12-02): the lead reads in the tree made at approval, read-only, at the approved base.
  expect(lead.cwd).toBeTruthy();
  expect(lead.cwd).not.toBe(repo);
  expect(lead.options.permission).toBe("read-only");
  expect(gitAt(lead.cwd!, "rev-parse", "HEAD")).toBe(plan.baseCommit);
  expect(leadPatchScope(host, lead.id)).toMatchObject({ taskId: rootId });
  expect(() => host.taskPlans.worktrees.assertStartable(rootId, lead.cwd!)).toThrow("不属于当前批准");
  await expect(host.taskPlans.propose(lead.id, { summary: "另接改动", tasks: [{ key: "a", title: "上游" },
    { key: "b", title: "下游", dependsOn: ["a"], execution: { kind: "worktree", baseCommit: plan.baseCommit, integrateFrom: ["a"] } }] })).rejects.toThrow("integrateFrom");

  const proposal = await proposeAsLead(host, store, lead.id, { summary: "共享执行树", tasks: [
    { key: "up", title: "产出代码", firstMessage: "修改文件", permission: "workspace-write" },
    // kind "project" (what a topic lead sends for "no checkout of its own") means the shared tree here too.
    { key: "down", title: "集成验证", firstMessage: "验证上游改动", permission: "workspace-write", dependsOn: ["up"], execution: { kind: "project" } },
  ] });
  const [up, down] = proposal.created!.map((row) => row.taskId) as [string, string];
  const first = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: up })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect(first.cwd).toBe(lead.cwd);
  const calls = servers.fakes.get("test")!.calls;
  expect(calls.filter((row) => row.method === "thread/start").at(-1)?.params).toMatchObject({
    cwd: first.cwd, sandbox: "workspace-write", approvalPolicy: "never",
  });
  expect(calls.filter((row) => row.method === "turn/start").map((row) => row.params)).toContainEqual(expect.objectContaining({
    threadId: first.runtimeRef, approvalPolicy: "never",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
  }));
  writeFileSync(join(first.cwd!, "shared.txt"), "upstream change");
  const upstream = host.orchestration.submit(first.id, "上游改动", "文件核验", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(lead.id, upstream.id, true, "通过");
  const second = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: down })[0];
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ state: "completed" });
    return session!;
  }, waitOptions);
  expect(second.cwd).toBe(lead.cwd);
  expect(host.taskPlans.worktreeIntegrations(down).waiting).toEqual([]);
  expect(readFileSync(join(second.cwd!, "shared.txt"), "utf8")).toBe("upstream change");
  const downstream = host.orchestration.submit(second.id, "验证完成", "读到上游改动", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  host.orchestration.review(lead.id, downstream.id, true, "通过");

  const final = await vi.waitFor(() => host.orchestration.submit(lead.id, "完成", "共享执行树核验", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), waitOptions);
  expect(final.worktrees).toHaveLength(1);
  expect(final.worktrees![0]).toMatchObject({ cwd: lead.cwd, baseCommit: plan.baseCommit, changedPaths: ["shared.txt"] });
  expect(final.planeWorkerResultIds).toEqual([upstream.id, downstream.id].sort());
  expect(final.planeBotVerification).toBeUndefined();
  expect(gitAt(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  await host.botLeads.flush();
}, 30_000);

// A re-approval whose old lead session still waits on a question: the handoff to the new version's session waits too.
async function reapproveWhileOldLeadAsks() {
  const fixture = prepare();
  const { jobs, host, store, servers, request } = fixture;
  servers.fakes.set("test", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("计划完成。") }));
  await jobs.intake(itemId, request);
  const plan = await waitForPlan(jobs);
  const job = await jobs.approve(itemId, { ...approvalTarget, planHash: plan.planHash, execution: managedChoice(plan, "old-version") });
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const question = store.appendItem({ id: "old-lead-question", sessionId: lead.id, createdAt: new Date().toISOString(), type: "question", source: "codex-async", state: "pending", questions: [] });
  await jobs.replan(job.botId, job.jobId!, { planHash: plan.planHash });
  const newPlan = await waitForPlan(jobs);
  expect(newPlan.planHash).not.toBe(plan.planHash);
  await jobs.approve(itemId, { ...approvalTarget, planHash: newPlan.planHash, execution: managedChoice(newPlan, "new-version", job.topicId!) });
  const term = host.botLeads.currentTerm(rootId)!;
  expect(term).toMatchObject({ sessionId: lead.id, state: "handing-off" });
  return { ...fixture, rootId, lead, question, term };
}

it("keeps a re-approved job's old lead session from dispatching in the old version's tree when the handoff is cancelled", async () => {
  const { host, store, rootId, lead, term } = await reapproveWhileOldLeadAsks();
  await expect(host.taskPlans.propose(lead.id, { summary: "交接中派工", tasks: [{ title: "实现" }] })).rejects.toThrow("只有现任主控");
  // Cancelled, the old term is active again but its session still reads in the old version's tree.
  const handoff = host.botLeads.taskView(rootId).state;
  if (handoff?.kind !== "appointed" || !handoff.handoff) throw new Error("expected a pending handoff");
  host.botLeads.control(rootId, { action: "cancel-handoff", operationId: "cancel-reapproval", expectedTerm: term, handoffOperationId: handoff.handoff.operationId });
  expect(host.botLeads.currentTerm(rootId)).toMatchObject({ termId: term.termId, state: "active" });
  await expect(host.taskPlans.propose(lead.id, { summary: "旧会话派工", tasks: [{ title: "实现" }] })).rejects.toThrow("工单计划已换版");
  expect(store.listTasks().filter((task) => task.managerTaskId === rootId)).toEqual([]);
  await host.botLeads.flush();
}, 60_000);

it("lets a re-approved job's new lead session dispatch in the new version's tree", async () => {
  const { host, store, rootId, lead, question } = await reapproveWhileOldLeadAsks();
  // Answered, the handoff goes on: the new session reads in the new version's tree and dispatches there.
  if (question.type !== "question") throw new Error("expected a question");
  host.publish({ type: "item.updated", item: store.replaceItem({ ...question, state: "answered" }) });
  // A real session goes on with its turn and comes back idle, which wakes the handoff.
  host.publish({ type: "session.upserted", session: store.updateSession(lead.id, { status: "idle" }) });
  const next = await vi.waitFor(() => {
    const term = host.botLeads.currentTerm(rootId), session = store.getSession(term?.sessionId ?? "");
    expect(term?.generation).toBe(2);
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  expect(next.cwd).toBeTruthy();
  expect(next.cwd).not.toBe(lead.cwd);
  const dispatched = await proposeAsLead(host, store, next.id, { summary: "新版派工", tasks: [{ title: "实现" }] });
  expect(dispatched.created).toHaveLength(1);
  await host.botLeads.flush();
}, 60_000);

function stageProbeMetas(cwd: string, file: string) {
  const folder = file.slice(0, file.lastIndexOf("/")) + ".meta";
  writeFileSync(join(cwd, file + ".meta"), "fileFormatVersion: 2\nguid: " + "a".repeat(32) + "\n");
  writeFileSync(join(cwd, folder), "fileFormatVersion: 2\nguid: " + "b".repeat(32) + "\nfolderAsset: yes\n");
  gitAt(cwd, "add", "--sparse", "-f", "--", file + ".meta", folder);
}

it("never presents a returned worker's earlier Unity pass as the current order status", async () => {
  const { host, jobs, store, request, servers } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已核对。") }));
  const order = await jobs.intake(itemId, { ...request, useWorktree: false });
  await host.botLeads.flush();
  const root = order.rootTaskId!, lead = host.botLeads.currentTerm(root)!.sessionId!;
  const plan = await proposeAsLead(host, store, lead, { summary: "测试状态", tasks: [{ title: "实现", permission: "workspace-write", firstMessage: "核对配置" }] });
  const child = plan.created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const s = store.listSessions({ taskId: child })[0];
    expect(s?.status).toBe("idle");
    return s!;
  }, waitOptions);
  // Inject just the historical receipt. No checkout or Unity process is needed for a status read.
  store.db.prepare("UPDATE plane_bot_jobs SET use_worktree=1 WHERE id=?").run(order.jobId!);
  registerPlaneSharedUnity(store, root);
  const at = new Date().toISOString();
  const leaf: TaskResult = { managerTaskId: root, taskId: child, sessionId: worker.id, planePlanHash: order.planHash,
    acceptanceChecks: [{ criterion: "显示面板", status: "unverified", detail: "待实测", deferTo: "shared", videoStep: "面板" }],
    id: "prior-leaf", createdAt: at, updatedAt: at, summary: "测试", verification: "原始记录", state: "submitted" };
  const early = jobs.beginOrderUnity(leaf, "Probe.Test", "Probe.cs")!;
  expect(early?.state).toBe("pending");
  leaf.earlyUnity = { ...early, state: "passed", runId: "old-run", pin: { commit: order.baseCommit!, target: order.baseCommit!, branch: "main", local: order.baseCommit!, remote: false } };
  const save = (state: TaskResult["state"]) => store.setKv("task-results:" + child, JSON.stringify([{ ...leaf, state }]));
  save("submitted");
  const status = () => jobs.verifyUnityByBot(lead, { action: "status" });
  const ready = { state: "ready" as const, id: "old-run", resultId: early.candidateId, commit: order.baseCommit!, item: "DEMO-3",
    image: "png" as const, screenshotPaths: ["fixture-only.png"], frameCount: 1,
    seconds: 20, editor: "Test", complete: true, checks: [{ index: 1, passed: true, observed: "符合预期" }] };
  const pinned = vi.spyOn(jobs["originalReviews"], "earlyPinned").mockReturnValue(true);
  const run = vi.spyOn(host.unity!.reviews, "latestRun").mockReturnValue(ready);
  const outcome = vi.spyOn(host.unity!.reviews, "botOutcome").mockResolvedValue(ready);
  await expect(status()).resolves.toMatchObject({ state: "passed", workerResultId: leaf.id });
  save("returned");
  await expect(status()).resolves.toMatchObject({ state: "preparing" });
  save("accepted");
  await expect(status()).resolves.toMatchObject({ state: "preparing" });
  expect(outcome).toHaveBeenCalledTimes(1);
  save("submitted");
  for (const changed of [undefined, { ...ready, id: "new-run" }, { ...ready, commit: "another-commit" }, { ...ready, complete: false },
    { ...ready, resultId: "other-candidate" }, { ...ready, image: undefined }, { ...ready, frameCount: 0 },
    { ...ready, checks: [] }, { ...ready, checks: [{ ...ready.checks[0]!, passed: false }] }]) {
    outcome.mockResolvedValueOnce(changed);
    await expect.soft(status()).rejects.toThrow("记录已变化");
  }
  pinned.mockReturnValueOnce(false);
  await expect.soft(status()).rejects.toThrow("记录已变化");
  run.mockReturnValueOnce({ ...ready, id: "new-run" });
  await expect.soft(status()).rejects.toThrow("记录已变化");
  outcome.mockImplementationOnce(async () => { save("returned"); return ready; });
  await expect(status()).rejects.toThrow(/已变化|已换版/);
}, 25_000);

async function singleUnityOrder(automatic = false, mode?: "editmode" | "playmode", logic = false, nested = false) {
  const { host, jobs, request, repo, git, store, servers, root: temp } = prepare(undefined, undefined, false);
  const path = "Client/Assets/Feature.cs", dir = "Client/Assets/Example/Tests";
  for (const folder of ["Client/Assets", "Client/Packages", "Client/ProjectSettings"]) mkdirSync(join(repo, folder), { recursive: true });
  writeFileSync(join(repo, path), "class Original {}");
  writeFileSync(join(repo, ".gitignore"), dir + "/\n");
  writeFileSync(join(repo, "Client/Packages/manifest.json"), "{}");
  writeFileSync(join(repo, "Client/ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "legacy order");
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("隔离回合完成") }));
  const origin = automatic ? seedOrigin(git) : undefined;
  const delivery = { branch: "main", mode: "auto" as const };
  if (automatic) {
    store.setKv("team-board:intake-center", JSON.stringify({ version: 2, enabled: false, assignments: [],
      scopes: [{ id: "demo", workspaceId: request.workspaceId, conditions: { enabled: true, keywords: [], requesters: [], projectIds: [project], delivery } }] }));
    await host.internalPlugins.change("orders", { action: "configure", preferences: { sessionTool: false, autoRefresh: false, deliveryReport: true } });
  }
  const job = await jobs.intake(itemId, { ...request, useWorktree: true, ...(automatic && { startBranch: delivery.branch, expectedDelivery: delivery }) });
  const root = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(root)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    expect(store.findItems(session!.id, "turn")).toContainEqual(expect.objectContaining({ state: "completed" }));
    return session!;
  }, waitOptions);
  let manager = lead;
  if (nested) {
    const group = await proposeAsLead(host, store, lead.id, { summary: "协调验收", tasks: [
      { title: "界面负责人", lead: true, firstMessage: "派工和汇总" },
    ] });
    manager = await vi.waitFor(() => {
      const session = store.listSessions({ taskId: group.created![0]!.taskId })[0];
      expect(session?.status).toBe("idle");
      return session!;
    }, waitOptions);
  }
  const proposal = await proposeAsLead(host, store, manager.id, { summary: "验证补测", tasks: [{
    title: "实现", permission: "workspace-write", firstMessage: "补齐实现", ownedPaths: [path, dir, dir + ".meta"],
    ...(mode && { completionCriteria: "[共享实测] " + (logic ? "加法计算" : "打开面板"),
      unityScope: { mode, reason: logic ? "隔离数值断言" : "核对实际面板", visualSteps: logic ? [] : [1] } }),
    execution: { kind: "worktree", baseCommit: job.baseCommit!, sparsePaths: [path] },
  }] });
  const id = proposal.created![0]!.taskId;
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: id })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const business = "class Feature {}";
  writeFileSync(join(worker.cwd!, path), business);
  return { host, jobs, store, root, job, temp, worker, lead, manager, id, git, business, path, dir, origin };
}

it.skipIf(process.platform !== "win32")("keeps a nested worker's exact EditMode contract through the intermediate lead", async () => {
  const { host, store, worker, manager, lead, dir, id } = await singleUnityOrder(false, "editmode", false, true);
  const file = dir + "/AmoEditMode/OrderTests.cs", method = "Client.Probe.Test";
  mkdirSync(join(worker.cwd!, dir, "AmoEditMode"), { recursive: true });
  writeFileSync(join(worker.cwd!, file), "namespace Client { public class Probe { [NUnit.Framework.Test] public void Test() {} } }");
  gitAt(worker.cwd!, "add", "--sparse", "-f", "--", file);
  const api = host.orchestration;
  const unityEditModeTest = { file, method, assemblyReferences: ["Game.Core"], uiKit: EDITMODE_KIT_VERSION };
  const row = { criterion: "[共享实测] 打开面板", status: "unverified" as const, detail: "待共享实测", deferTo: "shared" as const };
  const submit = () => api.submit(worker.id, "实现", "已预检", { unityEditModeTest,
    acceptanceChecks: [{ ...row, requiredId: id + "/1", videoStep: "核对面板" }] });
  const first = submit();
  expect(first.earlyUnity).toBeUndefined();
  expect(api.review(manager.id, first.id, false, "缺少 EditMode 测试中的边界断言，请补齐").state).toBe("returned");
  await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"), waitOptions);
  appendFileSync(join(worker.cwd!, file), "\n// revised fixture\n");
  const leaf = submit();
  await vi.waitFor(() => api.reviewAsync(manager.id, leaf.id, true, "已核对"), waitOptions);
  const acceptanceChecks = [row];
  const sub = await vi.waitFor(() => api.submit(manager.id, "中间汇总", "保留原项", { acceptanceChecks }), waitOptions);
  expect(sub.acceptanceChecks?.[0]?.videoStep).toBe("核对面板");
  await vi.waitFor(() => api.reviewAsync(lead.id, sub.id, true, "复核通过"), waitOptions);
  expect(() => api.submit(lead.id, "整单", "改为 PlayMode", { acceptanceChecks, unityPlayModeTest: method,
    playModeFile: file, playModeCheckCount: 1 })).toThrow(/EditMode/);
  expect(() => api.submit(lead.id, "整单", "移除工具", { acceptanceChecks,
    unityEditModeTest: { ...unityEditModeTest, uiKit: undefined } })).toThrow(/同一 EditMode/);
  vi.spyOn(host.unity!.reviews, "botEditor").mockImplementation(() => { throw new HostError("conflict", "不启动 Editor"); });
  const result = api.submit(lead.id, "整单", "待共享实测", { acceptanceChecks, unityEditModeTest });
  expect(result.planeWorkerResultIds).toEqual([leaf.id]);
  expect(leaf.unityEditModeTest).toEqual({ ...unityEditModeTest, assemblyReferences: ["Game.Core", "UnityEngine.UI"] });
  expect(result.unityEditModeTest).toEqual(leaf.unityEditModeTest);
  expect(result.acceptanceChecks?.[0]?.videoStep).toBe("核对面板");
}, 60_000);

it.skipIf(process.platform !== "win32")("keeps the fourth early fixture failure with the lead after a third manager return", async () => {
  const { host, jobs, store, root, worker, lead, id, dir } = await singleUnityOrder(false, "playmode");
  const file = dir + "/Probe.cs";
  mkdirSync(join(worker.cwd!, dir), { recursive: true });
  const enqueue = vi.spyOn(host.unity!.reviews, "enqueue");
  const wait = { timeout: 15000, interval: 100 };
  const latest = () => host.orchestration.results(id).at(-1)!;
  for (let n = 1; n <= 4; n++) {
    await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"), wait);
    writeFileSync(join(worker.cwd!, file), "namespace Client { class Probe { [Test] public void Test() { Check(" + n + "); } } }");
    gitAt(worker.cwd!, "add", "--sparse", "-f", "--", file);
    const leaf = host.orchestration.submit(worker.id, "实现 " + n, "已核对", {
      acceptanceChecks: [{ requiredId: id + "/1", criterion: "[共享实测] 打开面板", videoStep: "核对面板", status: "unverified", deferTo: "shared", detail: "待实测" }],
      playModeFile: file, playModeMethod: "Client.Probe.Test", playModeCheckCount: 1,
    });
    await vi.waitFor(() => expect(latest()).toMatchObject({ id: leaf.id, state: n < 3 ? "returned" : "submitted",
      earlyUnity: { state: n < 3 ? "failed" : "blocked", failure: "fixture" } }), wait);
    if (n < 3) continue;
    expect(await jobs.verifyUnityByBot(lead.id, { action: "status" })).toMatchObject({ consecutiveFailures: n, canRetry: false,
      message: expect.stringContaining(n === 3 ? "整体核对" : "独立只读复核") });
    expect(() => host.orchestration.review(lead.id, leaf.id, true, "接收")).toThrow(/未通过/);
    if (n === 3) host.orchestration.review(lead.id, leaf.id, false, "整体检查后补齐目录及文件元数据");
  }
  expect(enqueue).not.toHaveBeenCalled();
  expect(host.orchestration.results(root)).toHaveLength(0);
}, 60_000);

it.skipIf(process.platform !== "win32").each(["editmode", "logic only", "screenshots", "large screenshots", "single embedded", "legacy single", "wrong assembly", "lost editor", "changed proof", "restored proof", "pass", "changed", "environment", "failure", "baseline", "nunit", "missing editor", "missing meta", "rerun failure", "reject", "handoff", "add worker", "manual start", "ordinary return"])("runs a single order before lead review (%s)", async scenario => {
  const legacy = scenario === "legacy single", single = scenario === "single embedded" || legacy;
  const large = scenario === "large screenshots";
  const steps = scenario === "screenshots" || large ? ["打开", "重开"] : undefined;
  const pictures = steps && ["01-idle", "02-happy"].map(name => readFileSync(fileURLToPath(new URL("../../../../../design/icon/mascot-blue/" + name + ".png", import.meta.url))));
  if (pictures && large) pictures[1] = Buffer.concat([pictures[1]!, Buffer.alloc(15 * 1024 * 1024)]);
  const edit = single || !!steps || ["editmode", "logic only", "wrong assembly", "lost editor", "changed proof", "restored proof"].includes(scenario), logic = scenario === "logic only";
  const { host, jobs, store, root, job, temp, worker, lead, id, git, dir, origin } = await singleUnityOrder(logic || single || !!steps, edit ? "editmode" : "playmode", logic);
  const writeback = origin && vi.spyOn(host.teamTasks.board, "finishPlaneBotItem");
  if (logic && writeback) writeback.mockResolvedValue("test-comment");
  const uploads: Blob[] = [], submits: string[] = [], downloads: string[] = [];
  if ((steps || single) && writeback) {
    jobs.writebackRetryDelaysMs = legacy ? [30, 30] : [30];
    // Exercise the real finishPlaneBotItem/submitCardForRobot boundary. Only the remote card and transport are simulated.
    const board = GorillaTeamBoard.prototype;
    vi.mocked(board.submitCardForRobot).mockRestore();
    const read = vi.mocked(board.readCardForRobot).getMockImplementation()!;
    const files: { id: string; name: string; size: number; mime: string; uploader: { id: string; kind: string; name: string } }[] = [];
    vi.mocked(board.readCardForRobot).mockImplementation(async (...args) => {
      const result = await read(...args);
      if (submits.length) result.detail.card.role = "review";
      result.detail.files = [...files];
      return result;
    });
    const network = board as unknown as { key: () => string; agentFetch: GorillaTeamBoard["agentFetch"] };
    vi.spyOn(network, "key").mockReturnValue("fixture");
    vi.spyOn(network, "agentFetch").mockImplementation(async (_, path, _accept, method, body) => {
      if (method === "POST" && path.startsWith("tasks/" + itemId + "/files?name=") && body instanceof Blob) {
        // The remote copy must survive removal of a file-backed Blob's local source after /submit.
        uploads.push(new Blob([await body.arrayBuffer()], { type: body.type }));
        files.push({ id: "bf_" + uploads.length, name: decodeURIComponent(path.split("name=")[1]!), size: body.size, mime: body.type,
          uploader: { id: viewerId, kind: "robot", name: "工单机器人" } });
        if (legacy && uploads.length === 1) {
          const key = "plane-bot.writeback-attempt:" + root;
          const attempt = JSON.parse(store.getKv(key)!.value);
          expect(attempt.size).toBeGreaterThan(0);
          delete attempt.single;
          delete attempt.report.embedded;
          delete attempt.recovery;
          store.setKv(key, JSON.stringify(attempt));
          throw new HostError("runtime_error", "模拟旧版上传报告后、单图发出前中断");
        }
        if (!single && uploads.length === (large ? 3 : 1)) {
          // A competing frame index invalidates the original group without changing its frozen file stamps.
          writeFileSync(join(launches[0]!, "frame-index.tsv"), "conflicting evidence");
          throw new HostError("runtime_error", "模拟末份附件上传回执丢失，随后本机证据不可用");
        }
        return Response.json({});
      }
      if (method === "POST" && path === "tasks/" + itemId + "/submit") {
        submits.push(JSON.stringify(body));
        unlinkSync(join(launches[0]!, single ? "runtime.png" : "runtime-0001.png"));
        appendFileSync(editor, "updated");
        throw new HostError("runtime_error", "模拟原单已送审，回执丢失后 Editor 更新");
      }
      const index = files.findIndex(file => path === "files/" + file.id);
      if (index < 0 || method === "POST") throw new Error("意外请求 " + path);
      downloads.push(path);
      return new Response(uploads[index]!);
    });
  }
  const file = dir + (edit ? "/AmoEditMode/OrderTests.cs" : "/Probe.cs"), method = "Client.Probe.Test", editor = join(temp, "Unity.exe");
  mkdirSync(join(worker.cwd!, edit ? dir + "/AmoEditMode" : dir), { recursive: true });
  writeFileSync(join(worker.cwd!, file), "namespace Client { public class Probe { [NUnit.Framework.Test] public void Test() {} } }");
  if (!edit && scenario !== "missing meta") stageProbeMetas(worker.cwd!, file);
  gitAt(worker.cwd!, "add", "--sparse", "-f", "--", file);
  const reviews = host.unity!.reviews, launches: string[] = [];
  writeFileSync(editor, "isolated test runner");
  const chooseEditor = vi.spyOn(reviews, "botEditor").mockReturnValue(editor);
  if (scenario === "missing editor") chooseEditor.mockImplementationOnce(() => { throw new HostError("conflict", "未安装所需版本"); });
  if (scenario === "manual start") {
    const doc = host.topicDocs.create(job.topicId!, { title: "上次失败", body: "实测失败" });
    const prior = ["previous", "earlier"].map(resultId => ({ id: resultId, resultId, commit: job.baseCommit! }));
    for (const run of prior) store.setKv(jobs["unityReportKey"](job.jobId!, run.resultId, run.commit), JSON.stringify({
      docId: doc.id, documentDigest: createHash("sha256").update(doc.body).digest("hex"), runId: run.id,
      passed: false, failureSignature: "same", repairPaths: [file],
    }));
    vi.spyOn(reviews, "failedBotRuns").mockReturnValue(prior as ReturnType<typeof reviews.failedBotRuns>);
    vi.spyOn(reviews, "hasRepairChange").mockReturnValue(true);
  }
  const enqueue = vi.spyOn(reviews, "enqueue");
  Object.assign(reviews, { startProcess: (path: string) => {
    launches.push(path);
    writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid }));
    writeFileSync(join(path, "status.json"), JSON.stringify({ state: "recording", editorPid: process.pid }));
  } });
  const checks = [{ requiredId: id + "/1", criterion: "[共享实测] " + (logic ? "加法计算" : "打开面板"), status: "unverified" as const, deferTo: "shared" as const, detail: "待共享实测", videoStep: "核对面板" }];
  const editTest = { file, method, assemblyReferences: ["Game.Core"], ...(scenario === "editmode" && { uiKit: EDITMODE_KIT_VERSION }), ...(logic && { logicOnly: true as const }) };
  const submit = () => host.orchestration.submit(worker.id, steps || logic ? "仅完成源码，尚未实测" : "实现", "已预检", edit
    ? { acceptanceChecks: logic ? checks.map(({ videoStep: _, ...row }) => row) : checks, unityEditModeTest: editTest }
    : { acceptanceChecks: checks, playModeFile: file, playModeMethod: method });
  if (edit) {
    const preview = await jobs.verifyUnityByBot(lead.id, { action: "plan", request: { action: "plan", checks: ["editmode"], method } });
    expect(preview).toMatchObject({ shared: { mode: "editmode", file, uiKit: EDITMODE_KIT_VERSION, skill: "unity-editmode", submissionFields: { unityEditModeTest: { method, file } } } });
    if (!logic) expect(() => host.orchestration.submit(worker.id, "实现", "已预检", { acceptanceChecks: checks.map(({ videoStep: _, ...row }) => row), unityEditModeTest: editTest })).toThrow(/videoStep/);
    expect(() => host.orchestration.submit(worker.id, "实现", "已预检", { acceptanceChecks: checks, playModeFile: file, playModeMethod: method })).toThrow(/EditMode/);
    expect(() => host.orchestration.submit(worker.id, "实现", "已预检", { acceptanceChecks: checks, unityEditModeTest: { ...editTest, logicOnly: true } })).toThrow(/logicOnly/);
    expect(() => host.orchestration.submit(worker.id, "实现", "已预检", { acceptanceChecks: checks, unityEditModeTest: editTest, playModeMethod: method })).toThrow(/混用/);
  }
  const leaf = submit();
  expect(leaf.earlyUnity?.state).toBe("pending");
  expect((await jobs.forTask(root))?.activity?.earlyUnity?.state).toBe("pending");
  expect(submit().id).toBe(leaf.id);
  expect(() => host.orchestration.review(lead.id, leaf.id, true, "提前接收")).toThrow(/正在提前验收/);
  await expect(jobs.verifyUnityByBot(worker.id, { action: "status" })).rejects.toThrow();
  const latest = () => host.orchestration.results(id).at(-1)!;
  const wait = { timeout: 30000, interval: 150 };
  if (scenario === "missing meta") {
    await vi.waitFor(() => expect(latest()).toMatchObject({ state: "returned", earlyUnity: { state: "failed",
      message: expect.stringContaining(dir + ".meta") } }), wait);
    expect(launches).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(latest().earlyUnity?.pin).toBeUndefined();
    return;
  }
  if (scenario === "missing editor" || scenario === "manual start") {
    await vi.waitFor(() => expect(latest().earlyUnity?.state).toBe("blocked"), wait);
    expect(launches).toHaveLength(0);
    if (scenario === "manual start") expect(latest().earlyUnity).toMatchObject({ manualStart: true, message: expect.stringContaining("连续两轮") });
    expect(await jobs.verifyUnityByBot(lead.id, { action: "status" })).toMatchObject({ state: "blocked", canRetry: true });
    await expect(jobs.verifyUnityByBot(lead.id, { action: "start", method: "UnityTests.PlayMode.Other.Test" })).rejects.toThrow("原入口");
    await jobs.verifyUnityByBot(lead.id, { action: "start", method: "UnityTests.PlayMode." + method });
  }
  await vi.waitFor(() => expect(launches.length || latest().earlyUnity?.state !== "pending").toBeTruthy(), wait);
  expect(launches, JSON.stringify(latest().earlyUnity)).toHaveLength(1);
  jobs["resumeJobs"](true);
  const finish = (index: number, state: string, failureStage?: string) => {
    const path = launches[index]!;
    const launch = JSON.parse(readFileSync(join(path, "launch.json"), "utf8"));
    if (edit) {
      expect(launch).toMatchObject({ mode: "editmode", method: "UnityTests.EditMode." + method, teamCheckout: true,
        recipe: { kind: "sequence", args: expect.arrayContaining(["-testPlatform", "EditMode"]) }, testAssembly: expect.stringMatching(/^Amo\.EditMode\.Tests\./) });
      expect(git("show", launch.commit + ":" + dir + "/AmoEditMode/" + launch.testAssembly + ".asmdef")).toContain("Game.Core");
      expect(git("show", launch.commit + ":" + file + ".meta")).toContain("guid:");
      if (scenario === "editmode") {
        const helper = dir + "/AmoEditMode/Amo.UiPreview.cs";
        expect(git("show", launch.commit + ":" + helper).trim()).toBe(EDITMODE_KIT_SOURCE.trim());
        expect(git("show", launch.commit + ":" + helper + ".meta")).toContain("guid:");
        expect(existsSync(join(worker.cwd!, helper))).toBe(false);
      }
      expect(existsSync(join(worker.cwd!, file + ".meta"))).toBe(false);
      expect(gitAt(worker.cwd!, "diff", "--cached", "--name-only")).not.toContain(".asmdef");
    }
    if (!logic) writeFileSync(join(path, "runtime.png"), pictures?.[0] ?? Buffer.from(TINY_PNG_BASE64, "base64"));
    if (pictures) {
      writeFileSync(join(path, "runtime-0001.png"), pictures[1]!);
      writeFileSync(join(path, "screenshots.json"), JSON.stringify(steps));
    }
    if (scenario === "nunit") {
      mkdirSync(join(path, "frames"), { recursive: true });
      writeFileSync(join(path, "frames/frame-0000.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    }
    writeFileSync(join(path, "tests.xml"), scenario === "nunit"
      ? '<test-run total="1"><test-case fullname="Client.Probe.Test" result="Failed"><failure><message>模拟断言异常</message><stack-trace>Client.Probe.Cleanup at Probe.cs:72</stack-trace></failure></test-case></test-run>'
      : '<test-run result="Passed"/>');
    writeFileSync(join(path, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"面板正常"}\nAMO_UNITY_RUN_COMPLETE\n');
    writeFileSync(join(path, "status.json"), JSON.stringify({ state, failureStage, message: state === "failed" ? "模拟断言异常" : undefined,
      ...(steps && { visualAudit: { frames: 2, changes: "Ag==", warnings: [], screenshots: steps.map((label, i) => ({
        label, sha256: createHash("sha256").update(pictures![i]!).digest("hex"),
      })) } }),
      ...(edit && { verifiedAssembly: scenario === "wrong assembly" ? "Wrong" : launch.testAssembly, report: { nunit: "passed", nunitCount: 1, visual: logic ? undefined : "passed", assertions: { state: "passed", total: 1, passed: 1 } } }),
      image: logic ? undefined : "png", evidence: { nunitPassed: true, logVerified: logic, image: logic ? undefined : "png", completion: false, assertions: { complete: true, count: 1, passed: true } } }));
  };
  if (scenario === "wrong assembly") {
    finish(0, "ready");
    await vi.waitFor(() => expect(latest().earlyUnity).toMatchObject({ state: "blocked", retryable: true }), wait);
    expect(host.orchestration.results(root)).toEqual([]);
    return;
  }
  if (scenario === "failure" || scenario === "nunit") {
    finish(0, "failed", scenario === "nunit" ? "environment" : "candidate");
    await vi.waitFor(() => expect(latest()).toMatchObject({ state: "returned", earlyUnity: { state: "failed" } }), wait);
    expect(store.getTask(id)?.column).toBe("doing");
    expect(host.orchestration.results(root)).toEqual([]);
    await vi.waitFor(() => expect(store.findItems(worker.id, "user").filter(row => row.type === "user" && row.text.includes("模拟断言异常"))).toHaveLength(1), wait);
    expect(latest().review).toContain("CHECK 通过 1");
    expect(latest().review).toContain(file);
    if (scenario === "nunit") {
      expect(latest().review).toContain("Probe.cs:72");
      expect(latest().review).toContain("frame-0000.png");
    }
    if (scenario === "failure" || scenario === "nunit") {
      await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"), wait);
      const repeated = submit();
      expect(repeated.id).not.toBe(leaf.id);
      await vi.waitFor(() => expect(latest().earlyUnity).toMatchObject({ state: "blocked", message: expect.stringContaining("停止重复排队") }), wait);
      expect(launches).toHaveLength(1);
    }
    return;
  }
  if (scenario === "environment" || scenario === "lost editor" || scenario === "changed proof" || scenario === "restored proof") {
    // After a restart the in-memory Editor identity is gone, even if status.json says ready.
    if (scenario === "lost editor") reviews["startedEditors"].clear();
    finish(0, edit ? "ready" : "failed", edit ? undefined : "environment");
    const restored = scenario === "restored proof";
    if (scenario === "changed proof" || restored) {
      await vi.waitFor(() => expect(latest().earlyUnity?.state).toBe("passed"), wait);
      const { candidateId, pin, runId } = latest().earlyUnity!;
      if (restored) renameSync(launches[0]!, launches[0]! + ".offline");
      else appendFileSync(join(launches[0]!, "tests.xml"), "changed");
      expect(reviews.proof({ jobId: job.jobId!, taskId: root, resultId: candidateId, commit: pin!.commit })).toBeUndefined();
      await expect(jobs.verifyUnityByBot(lead.id, { action: "report", resultId: leaf.id, runId: runId!, passed: false, verdict: "证据变更" })).rejects.toThrow(/证据已失效/);
      expect(await jobs.verifyUnityByBot(lead.id, { action: "status" })).toMatchObject({ state: "blocked", canRetry: true, outcome: { state: "failed", failureStage: "environment", complete: false } });
    }
    await vi.waitFor(() => expect(latest()).toMatchObject({ state: "submitted", earlyUnity: { state: "blocked", retryable: true } }), wait);
    const before = latest().earlyUnity!;
    expect(reviews.latestRun(job.jobId!, root, before.candidateId, before.pin!.commit)).toMatchObject({ state: "failed", failureStage: "environment" });
    expect(host.orchestration.results(root)).toEqual([]);
    if (restored) renameSync(launches[0]! + ".offline", launches[0]!);
    await jobs.verifyUnityByBot(lead.id, { action: "start", method: (edit ? "UnityTests.EditMode." : "UnityTests.PlayMode.") + method });
    if (restored) {
      await vi.waitFor(() => expect(latest().earlyUnity).toMatchObject({ state: "passed", runId: before.runId, pin: before.pin }), wait);
      expect(launches).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(launches).toHaveLength(2), wait);
      expect(latest().earlyUnity!.pin).toEqual(before.pin);
      expect(latest().earlyUnity!.runId).not.toBe(before.runId);
    }
  }
  if (scenario !== "restored proof") finish(launches.length - 1, "ready");
  await vi.waitFor(() => expect(latest().earlyUnity, JSON.stringify(latest().earlyUnity)).toMatchObject({ state: "passed" }), wait);
  const early = latest().earlyUnity!;
  expect((await jobs.forTask(root))?.activity?.earlyUnity).toMatchObject({ state: "passed", run: { state: "ready" } });
  expect(await jobs.verifyUnityByBot(lead.id, { action: "status" })).toMatchObject({ candidateId: early.candidateId, outcome: { id: early.runId, complete: true } });
  expect(latest().state).toBe("submitted");
  if (scenario === "manual start") {
    expect(early.manualStart).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(reviews.hasRepairChange).toHaveBeenCalledTimes(2);
    return;
  }
  if (scenario === "ordinary return") {
    expect(host.orchestration.review(lead.id, leaf.id, false, "缺少 EditMode 测试中的边界断言，请补齐").earlyUnity?.failure).toBeUndefined();
    return;
  }
  if (scenario === "add worker") {
    // A second card shares this tree. The first card's successful run cannot approve the whole order.
    const plan = await proposeAsLead(host, store, lead.id, { summary: "追加复查", tasks: [{
      title: "复查面板", permission: "read-only", firstMessage: "核对本次显示结果，保留原有修改。",
    }] });
    const second = plan.created![0]!.taskId;
    await vi.waitFor(() => expect(store.listSessions({ taskId: second })[0]?.cwd).toBe(worker.cwd), wait);
    await vi.waitFor(() => expect(latest()).toMatchObject({ state: "submitted", earlyUnity: { state: "deferred", message: expect.stringContaining("整单") } }), wait);
    expect((await jobs.forTask(root))?.activity?.earlyUnity).toBeUndefined();
    expect(await jobs.verifyUnityByBot(lead.id, { action: "status" })).toMatchObject({ state: "preparing" });
    await expect(jobs.verifyUnityByBot(lead.id, { action: "report", resultId: leaf.id, runId: early.runId!, passed: true,
      verdict: "第一张卡已核对", videoRanges: [{ index: 1, first: 0, last: 0, observed: "面板正常" }] })).rejects.toThrow(/先提交候选交付/);
    expect(host.orchestration.results(root)).toHaveLength(0);
    expect(launches).toHaveLength(1);
    return;
  }
  if (scenario === "handoff") {
    const term = host.botLeads.currentTerm(root)!;
    await vi.waitFor(() => expect(store.getSession(lead.id)?.status).toBe("idle"), wait);
    const next = host.bots.save({ name: "接任审核员", purpose: "核对验收", memory: "", profileId: "test", workspaceId: null, enabled: true });
    host.botLeads.control(root, { action: "replace", operationId: "early-handoff", expectedTerm: term, botId: next.id });
    await host.botLeads.flush();
    const successor = host.botLeads.currentTerm(root)!.sessionId!;
    expect(successor).not.toBe(lead.id);
    expect(latest()).toMatchObject({ state: "submitted", earlyUnity: { state: "deferred" } });
    await vi.waitFor(() => expect(store.findItems(successor, "user").filter(i => i.type === "user" && !i.delivery && i.text.includes(leaf.id)))
      .toMatchObject([{ text: expect.stringContaining("整单") }]), wait);
    expect(store.findItems(successor, "user").some(i => i.type === "user" && !i.delivery && i.text.includes("只调用一次 action=report"))).toBe(false);
    expect(launches).toHaveLength(1);
    return;
  }
  if (edit || ["pass", "missing editor", "rerun failure", "reject"].includes(scenario)) {
    const tools = amoToolsFor(host, { sessionId: lead.id });
    const report = tools.find(tool => tool.name === "team_unity_verification")!;
    const status = JSON.parse((await report.run({ action: "status" })).content[0]!.text);
    expect(status.reportFields).toEqual({ resultId: leaf.id, runId: early.runId });
    if (logic) expect(status.next).toContain("纯逻辑断言");
    const args = { action: "report", resultId: leaf.id, runId: early.runId, passed: true, verdict: logic || steps ? "内部意见 Cookie: fake-session=fixture-only" : "已核对原卡和实测画面" };
    expect((await report.run(args)).isError).toBe(true);
    expect(latest().state).toBe("submitted");
    const read = tools.find(tool => tool.name === "task_read_result")!;
    await read.run({ resultId: leaf.id, section: "evidence" });
    const publicReport = { summary: "面板打开和重开均已确认", checks: [{ index: 1, operation: "重新打开", expected: "面板可见", actual: "重开后正常显示" }],
      pictures: [{ index: 1, title: "再次打开" }], demo: [{ from: 0, to: 1, action: "重新打开", x: 0.4, y: 0.3, width: 0.1, height: 0.1 }] };
    const decision = logic ? args : { ...args, ...(steps && { publicReport }), videoRanges: [{ index: 1, first: 0, last: steps ? 1 : 0, observed: "面板正常" }] };
    if (steps) {
      const invalid = await report.run({ ...decision, publicReport: { pictures: [{ index: 2, title: "不存在" }] } });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]!.text).toContain("编号");
      expect(latest().state).toBe("submitted");
      expect(host.orchestration.results(root)).toHaveLength(0);
    }
    expect((await report.run({ ...decision, runId: "wrong-run" })).isError).toBe(true);
    if (scenario === "reject") {
      const no = await report.run({ ...args, passed: false, verdict: "实际画面缺少面板" });
      expect(no.isError, no.content[0]?.text).not.toBe(true);
      expect(latest()).toMatchObject({ state: "returned", review: "实际画面缺少面板", earlyUnity: { failure: "review" } });
      expect(host.orchestration.results(root)).toHaveLength(0);
      await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("idle"), wait);
      submit();
      await vi.waitFor(() => expect(latest().earlyUnity).toMatchObject({ state: "blocked", message: expect.stringContaining("停止重复排队") }), wait);
      expect(enqueue).toHaveBeenCalledTimes(1);
      return;
    }
    if (scenario === "rerun failure") appendFileSync(editor, "changed version");
    const reply = await report.run(decision);
    expect(reply.isError, reply.content[0]?.text).not.toBe(true);
    expect(latest().state).toBe("accepted");
    const delivery = host.orchestration.results(root).at(-1)!;
    expect(delivery.planeWorkerResultIds).toEqual([leaf.id]);
    if (scenario === "rerun failure") {
      await vi.waitFor(() => expect(launches).toHaveLength(2), wait);
      expect(host.orchestration.results(root).at(-1)?.planeBotVerification?.documentId).toBeUndefined();
      writeFileSync(join(launches[1]!, "status.json"), JSON.stringify({ state: "failed", message: "Fixture failed at " + file + ":72" }));
      await vi.waitFor(() => expect(latest()).toMatchObject({ state: "returned", reviewedBy: "automation" }), wait);
      expect(host.orchestration.results(root).at(-1)?.state).toBe("returned");
      expect(store.getTask(id)?.column).toBe("doing");
      await vi.waitFor(() => expect(store.findItems(worker.id, "user").filter(row => row.type === "user" && row.text.includes(file + ":72"))).toHaveLength(1), wait);
      return;
    }
    await vi.waitFor(() => expect(host.orchestration.results(root).at(-1)?.planeBotVerification?.documentId).toBeTruthy(), wait);
    expect(reviews.latestRun(job.jobId!, root, delivery.id)?.id).toBe(early.runId);
    expect(store.listTopicDocs(job.topicId!)).toHaveLength(1);
    if (single && writeback) {
      // Legacy report generation recorded size without starting a PNG upload. New reports need only HTML.
      await vi.waitFor(async () => {
        const current = await jobs.forItem(itemId);
        expect(current?.state, current?.error ?? JSON.stringify(current?.originalReview)).toBe("sent");
      }, wait);
      expect(uploads.map(body => body.type)).toEqual(legacy ? ["text/html", "image/png"] : ["text/html"]);
      expect(submits).toHaveLength(1);
      const retried = writeback.mock.calls.at(-1)![0];
      expect(retried.reconcile).toBe(true);
      expect(retried.image?.started).toBe(legacy);
      expect(retried.image?.sha256).toBe(createHash("sha256").update(Buffer.from(TINY_PNG_BASE64, "base64")).digest("hex"));
    }
    if (steps && writeback) {
      await vi.waitFor(async () => {
        const current = await jobs.forItem(itemId);
        expect(current?.error, JSON.stringify({ state: current?.state, uploads: uploads.length, downloads, submits })).toContain("本机验收证据已变化");
        expect(current?.state).not.toBe("sent");
      }, wait);
      expect(writeback).toHaveBeenCalledTimes(2);
      expect(submits).toHaveLength(0);
      const receipts = large ? ["files/bf_1", "files/bf_2", "files/bf_3"] : ["files/bf_1"];
      expect(downloads.slice(-receipts.length)).toEqual(receipts);
      expect(JSON.parse(store.getKv("plane-bot.writeback-attempt:" + root)!.value)).toMatchObject({ submitStarted: false });
      unlinkSync(join(launches[0]!, "frame-index.tsv"));
      expect(reviews.latestRun(job.jobId!, root, delivery.id)?.state).toBe("ready");
      await jobs.retry(root);
      await vi.waitFor(async () => {
        const current = await jobs.forItem(itemId);
        expect(current?.state, current?.error ?? JSON.stringify(current?.originalReview)).toBe("sent");
      }, wait);
      expect(writeback.mock.calls.map(([input]) => input.reconcile)).toEqual([false, false, false, true]);
      expect(uploads.map(body => body.type)).toEqual(large ? ["text/html", "image/png", "image/png"] : ["text/html"]);
      expect(submits).toHaveLength(1);
      expect(submits[0]).toContain("共 2 张");
      expect(submits[0]).toContain(large ? "见原单附件" : "内嵌在交付报告");
      expect(downloads.slice(-receipts.length)).toEqual(receipts);
      const [first, retry] = writeback.mock.calls.map(([input]) => input);
      const html = await first!.report!.upload!.body.text();
      expect(html).toContain(large ? "打开 · AMO-Unity-" : "步骤 1 · 打开");
      expect(html).toContain(large ? "重开 · AMO-Unity-" : "步骤 2 · 重开");
      expect(first!.report!.identity.embedded).toEqual(large ? undefined : { runId: early.runId, format: "png", count: 2 });
      expect(html).toContain("本版 Unity 实测已通过，共 1 项。");
      expect(html).toContain(publicReport.summary);
      expect(html).toContain("重开后正常显示");
      expect(html).toContain("再次打开");
      expect(first!.summary).not.toContain(publicReport.summary);
      expect(html + first!.summary).not.toMatch(/尚未实测|内部意见|fixture-only/);
      const document = store.listTopicDocs(job.topicId!)[0]!.body;
      expect(document).toContain("内部意见");
      expect(document).not.toContain(publicReport.summary);
      const [saved] = store.listKv("plane-unity.bot-report:" + job.jobId + ":" + delivery.id + ":");
      const receipt = JSON.parse(saved!.value);
      expect(receipt.publicReport).toEqual(publicReport);
      expect(receipt.documentDigest).toBe(createHash("sha256").update(document).update("\0").update(JSON.stringify(receipt.publicReport)).digest("hex"));
      expect(retry!.summary).toBe(first!.summary);
      expect(retry!.report).toEqual({ identity: first!.report!.identity });
      expect(retry!.image).toMatchObject({ runId: early.runId, format: "png", screenshots: { started: large ? 2 : 0, entries: first!.image!.screenshots!.entries } });
      await expect(retry!.image!.screenshots!.media(1)).rejects.toThrow("仅核对");
      expect(() => retry!.image!.screenshots!.beforeSend(2)).toThrow("不能补传");
      expect(reviews.latestRun(job.jobId!, root, delivery.id)?.state).toBe("failed");
      expect(gitAt(origin!, "rev-list", "--count", job.baseCommit! + "..main")).toBe("1");
    }
    if (logic && origin && writeback) {
      expect(store.listTopicDocs(job.topicId!)[0]!.body).toContain("本轮核对纯逻辑");
      await vi.waitFor(async () => {
        const current = await jobs.forItem(itemId);
        expect(current?.state, current?.error ?? JSON.stringify(current?.originalReview)).toBe("sent");
      }, wait);
      expect(writeback).toHaveBeenCalledTimes(1);
      const sent = writeback.mock.calls[0]![0];
      expect(sent.image).toBeUndefined();
      expect(sent.summary).toContain("【已验证】加法计算");
      const html = await sent.report!.upload!.body.text();
      expect(html).toContain("本版已通过 Unity 纯逻辑测试，不覆盖画面或完整游戏启动。");
      expect(html + sent.summary).not.toMatch(/尚未实测|内部意见|fixture-only/);
      expect(html).toContain("【已验证】加法计算");
      expect(html).not.toContain("【未验证】");
      expect(gitAt(origin, "diff", "--name-only", job.baseCommit!, "main")).toBe("Client/Assets/Feature.cs");
    }
    expect(store.getKv("plane-unity.lead-decision:" + delivery.id)).toBeFalsy();
    expect(enqueue).toHaveBeenCalledTimes(scenario === "lost editor" || scenario === "changed proof" ? 2 : 1);
    expect(store.findItems(lead.id, "user").filter(item => item.id.startsWith("plane-unity-notice:" + delivery.id))).toHaveLength(0);
    return;
  }
  await vi.waitFor(() => host.orchestration.reviewAsync(lead.id, leaf.id, true, "已复核"), wait);
  if (scenario === "changed") appendFileSync(editor, "new editor");
  if (scenario === "baseline") git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "target advanced");
  const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "汇总", "待报告", { acceptanceChecks: checks.map(({ requiredId: _, ...row }) => row),
    unityPlayModeTest: method, playModeFile: file, playModeCheckCount: 1 }), wait);
  const run = await vi.waitFor(() => {
    const found = reviews.latestRun(job.jobId!, root, result.id);
    expect(found).toBeDefined();
    return found!;
  }, wait);
  if (scenario === "changed" || scenario === "baseline") {
    if (scenario === "baseline") expect(run.commit).not.toBe(early.pin!.commit);
    expect(run.id).not.toBe(early.runId);
    await vi.waitFor(() => expect(launches).toHaveLength(2), wait);
    finish(1, "ready");
    await vi.waitFor(() => expect(reviews.latestRun(job.jobId!, root, result.id)?.state).toBe("ready"), wait);
  } else {
    expect(run).toMatchObject({ state: "ready", id: early.runId, commit: early.pin!.commit });
    expect(enqueue).toHaveBeenCalledTimes(scenario === "environment" ? 2 : 1);
  }
  expect(() => host.orchestration.reviewByUser(root, result.id, true, "只有图片")).toThrow("生成验收文档");
  await jobs.verifyUnityByBot(lead.id, { action: "report", runId: run.id, passed: true, verdict: "已核对本轮实测",
    videoRanges: [{ index: 1, first: 0, last: 0, observed: "面板正常" }] });
  expect(host.orchestration.results(root).at(-1)?.planeBotVerification?.documentId).toBeTruthy();
  expect(git("status", "--porcelain")).toBe("");
}, 90000);

it.skipIf(process.platform !== "win32")("lets the current lead repair a legacy missing entry on the original worker without resetting business changes", async () => {
  const { host, jobs, store, root, worker, lead, id, git, business, path, dir } = await singleUnityOrder();
  const checks = [{ criterion: "核对事件", status: "verified" as const, detail: "已核对源码" }];
  expect(() => host.orchestration.submit(worker.id, "擅自增加共享运行", "已有入口", {
    acceptanceChecks: [{ criterion: "核对事件", status: "unverified", detail: "待共享实测", deferTo: "shared" }],
    playModeFile: dir + "/Probe.cs", playModeMethod: "Client.Probe.Test", playModeCheckCount: 1,
  })).toThrow(/unityScope/);
  expect(host.orchestration.results(id)).toHaveLength(0);
  const deliver = () => {
    const leaf = host.orchestration.submit(worker.id, "实现", "源码核对", { acceptanceChecks: checks });
    host.orchestration.review(lead.id, leaf.id, true, "已核对");
  };
  deliver();
  const old = await vi.waitFor(() => host.orchestration.submit(lead.id, "旧版交付", "旧版没有入口", { acceptanceChecks: checks }), waitOptions);
  const tools = amoToolsFor(host, { sessionId: lead.id });
  const verification = tools.find(t => t.name === "team_unity_verification")!;
  const status = await vi.waitFor(async () => {
    const reply = await verification.run({ action: "status" });
    const row = JSON.parse(reply.content[0]!.text);
    expect(row).toMatchObject({ canReworkEntry: true, resultId: old.id, fixtures: { fixturePaths: [dir] } });
    return row;
  }, waitOptions);
  // Legacy Hosts persisted a blocked review over a valid candidate when a question
  // was still open on restart. Answering it must trigger preparation without another submit.
  const key = "plane-bot.original-review:" + root;
  const { scope, branch, target } = JSON.parse(store.getKv(key)!.value);
  const decision = host.collab.requestDecisionFromSession(lead.id, "验收范围待确认", ["按原计划"]);
  store.setKv(key, JSON.stringify({ scope, resultId: old.id, branch, target, state: "blocked",
    message: "本任务或下辖还有未处理的业务问题，请先解决再交付。" }));
  const held = JSON.parse((await verification.run({ action: "status" })).content[0]!.text);
  expect(held).toMatchObject({ state: "blocked", canReworkEntry: false, pendingDecisions: [{ id: decision.id, taskId: root }] });
  expect((await verification.run({ action: "rework-entry", resultId: old.id, commit: status.commit })).isError).toBe(true);
  expect(host.orchestration.results(root).at(-1)?.state).toBe("submitted");
  const childQuestion = { ...decision, id: "dec-worker-open", sessionId: worker.id, taskId: id, routedToTaskId: root };
  store.putDecision(childQuestion);
  host.collab.answerDecision(decision.id, "按原计划");
  const childHeld = JSON.parse((await verification.run({ action: "status" })).content[0]!.text);
  expect(childHeld).toMatchObject({ state: "blocked", pendingDecisions: [{ id: childQuestion.id, taskId: id }] });
  const withdrawn = { ...childQuestion, state: "withdrawn" as const };
  store.putDecision(withdrawn);
  host.publish({ type: "decision.upserted", decision: withdrawn });
  const restored = await vi.waitFor(() => {
    const row = JSON.parse(store.getKv(key)!.value);
    expect(row).toMatchObject({ resultId: old.id, state: "ready", commit: expect.any(String) });
    expect(store.getSession(lead.id)?.status).toBe("idle");
    return row;
  }, waitOptions);
  expect(JSON.parse((await verification.run({ action: "status" })).content[0]!.text)).toMatchObject({ canReworkEntry: true, commit: restored.commit });
  // A later Host can start with only the stale review row and no live decision event.
  store.setKv(key, JSON.stringify({ scope, resultId: old.id, branch, target, state: "blocked",
    message: "本任务或下辖还有未处理的业务问题，请先解决再交付。" }));
  jobs["resumeJobs"](true);
  const recovered = await vi.waitFor(() => {
    const row = JSON.parse(store.getKv(key)!.value);
    expect(row).toMatchObject({ state: "ready", resultId: old.id, commit: expect.any(String) });
    expect(store.getSession(lead.id)?.status).toBe("idle");
    return row;
  }, waitOptions);
  const retry = await verification.run({ action: "rework-entry", resultId: old.id, commit: recovered.commit });
  expect(retry.isError, retry.content[0]?.text).not.toBe(true);
  expect(host.orchestration.results(root).at(-1)).toMatchObject({ id: old.id, state: "returned" });
  expect(host.orchestration.results(root).at(-1)?.reviewedBy).toBeUndefined();
  const reopen = await tools.find(t => t.name === "task_message")!.run({ purpose: "reopen", taskId: id, text: "补齐隔离测试" });
  expect(reopen.isError, reopen.content[0]?.text).not.toBe(true);
  await vi.waitFor(() => {
    expect(store.getTask(id)?.column).toBe("doing");
    expect(store.getSession(worker.id)?.status).toBe("idle");
    expect(store.findItems(worker.id, "user").some(row => row.type === "user" && row.text.includes("补齐隔离测试"))).toBe(true);
  }, waitOptions);
  expect(readFileSync(join(worker.cwd!, path), "utf8")).toBe(business);
  const playModeFile = dir + "/Probe.cs";
  mkdirSync(join(worker.cwd!, dir), { recursive: true });
  writeFileSync(join(worker.cwd!, playModeFile), "namespace Client; class Probe { public void Test() {} }");
  stageProbeMetas(worker.cwd!, playModeFile);
  gitAt(worker.cwd!, "add", "--sparse", "-f", "--", playModeFile);
  deliver();
  vi.spyOn(host.unity!.reviews, "botEditor").mockImplementation(() => { throw new HostError("conflict", "本测试不启动 Editor"); });
  const submit = tools.find(t => t.name === "task_submit_result")!;
  const fresh = await submit.run({ summary: "补测", verification: "已复核", acceptanceChecks: checks,
    unityPlayModeTest: "Client.Probe.Test", playModeFile, playModeCheckCount: 1 });
  expect(fresh.isError, fresh.content[0]?.text).not.toBe(true);
  expect(host.orchestration.results(root).at(-1)).toMatchObject({ state: "submitted", unityPlayModeTest: "Client.Probe.Test", unityTestSource: playModeFile });
  expect(git("show", "HEAD:" + path)).toBe("class Original {}");
  expect(git("status", "--porcelain")).toBe("");
}, 90_000);

it.skipIf(process.platform !== "win32")("keeps a frozen service-only delivery in a mixed repository on the ordinary review path", async () => {
  const { host, jobs, request, repo, git, store, servers, root, close } = prepare(undefined, undefined, false);
  for (const folder of ["Client/Assets", "Client/Packages", "Client/ProjectSettings", "Server"]) mkdirSync(join(repo, folder), { recursive: true });
  writeFileSync(join(repo, "Client/Assets/seed.txt"), "asset");
  writeFileSync(join(repo, "Client/Packages/manifest.json"), "{}");
  writeFileSync(join(repo, "Client/ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: fixture");
  writeFileSync(join(repo, "Server/service.ts"), "export const message = 'original';");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "mixed projects");
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已核对服务端文件") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: true });
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    // Creation records an idle thread before the workflow sends its first message.
    expect(store.findItems(session!.id, "turn")).toContainEqual(expect.objectContaining({ state: "completed" }));
    return session!;
  }, waitOptions);
  const sent = servers.fakes.get("test")!.calls.filter(call => call.method === "turn/start" || call.method === "thread/start");
  expect(sent.some(call => JSON.stringify(call.params).includes("unity-plan"))).toBe(true);
  const guide = amoToolsFor(host, { sessionId: lead.id }).find(tool => tool.name === "amo_guide")!;
  expect((await guide.run({ section: "unity-plan" })).content[0]!.text).toContain("混合仓库先按任务范围选择验证工具");
  const plan = await proposeAsLead(host, store, lead.id, { summary: "只改后台", tasks: [{
    title: "服务端", permission: "workspace-write", firstMessage: "修改服务端内容",
    execution: { kind: "worktree", baseCommit: job.baseCommit!, sparsePaths: ["Server/service.ts"] },
  }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: plan.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  writeFileSync(join(worker.cwd!, "Server/service.ts"), "export const message = 'service';");
  const checks = [{ criterion: "后台输出正确", status: "verified" as const, detail: "核对服务端输出" }];
  const leaf = host.orchestration.submit(worker.id, "服务端", "核对文件", { acceptanceChecks: checks });
  host.orchestration.review(lead.id, leaf.id, true, "通过");
  const result = await vi.waitFor(() => host.orchestration.submit(lead.id, "后台交付", "核对结果", { acceptanceChecks: checks }), waitOptions);
  expect(result.independentVerification).toBe(true);
  expect(result.planeBotVerification).toBeUndefined();
  const prepared = await jobs.originalReview(rootId, { action: "prepare", resultId: result.id });
  expect(prepared.originalReview?.state).toBe("ready");
  expect(prepared.originalReview?.unity).toBeUndefined();
  expect(git("show", prepared.originalReview!.commit! + ":Server/service.ts")).toContain("'service'");
  expect(git("show", "HEAD:Server/service.ts")).toContain("'original'");
  // Preparing a service-only candidate launches its isolated test asynchronously.
  // Closing the Host must settle the Git process before the database and fixture disappear.
  await host.stopWorkflows();
  const reviews = jobs["originalReviews"];
  const busyAtExit = reviews.busy;
  await reviews.drain();
  expect(busyAtExit).toBe(false);
  const candidate = prepared.originalReview!.commit!;
  const linked = () => store.listTasks().filter(t => t.title === "Plane 自测 · " + candidate.slice(0, 10));
  expect(linked()).toHaveLength(0);
  await close();
  const resumed = start(root, true);
  resumed.servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("已核对服务端文件") }));
  resumed.host.startWorkflows();
  const selfTest = () => resumed.store.listTasks().filter(t => t.title === "Plane 自测 · " + candidate.slice(0, 10));
  await vi.waitFor(() => expect(selfTest()).toHaveLength(1), waitOptions);
  await resumed.jobs["originalReviews"].drain();
  expect(resumed.store.listSessions({ taskId: selfTest()[0]!.id })).toHaveLength(1);
  expect(selfTest()).toHaveLength(1);
}, 45_000);

it("accepts a checked order by policy only, with no user approval and an audit trail surviving rework", async () => {
  const { jobs, host, store, servers, request } = prepare(undefined, undefined, false);
  servers.fakes.set("test", await startFakeAppServer({ script: ctx => ctx.agentMessage("共享执行树核对完成。") }));
  const job = await jobs.intake(itemId, { ...request, useWorktree: true });
  const rootId = job.rootTaskId!;
  const lead = await vi.waitFor(() => {
    const session = store.getSession(host.botLeads.currentTerm(rootId)?.sessionId ?? "");
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const proposal = await proposeAsLead(host, store, lead.id, { summary: "核对", tasks: [{ title: "核对附件", firstMessage: "读取附件" }] });
  const worker = await vi.waitFor(() => {
    const session = store.listSessions({ taskId: proposal.created![0]!.taskId })[0];
    expect(session?.status).toBe("idle");
    return session!;
  }, waitOptions);
  const checks = { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified" as const, detail: "测试验证通过" }] };
  const api = host.orchestration;
  const evidence = api.submit(worker.id, "已核对", "逐项测试", checks);
  await expect(api.acceptPlaneDelivery(evidence.taskId, evidence.id, vi.fn())).rejects.toThrow("总主控");
  api.review(lead.id, evidence.id, true, "通过");
  const result = await vi.waitFor(() => api.submit(lead.id, "已完成", "共享树已验证", checks), waitOptions);
  const key = `task-results:${rootId}`;
  const original = store.getKv(key)!.value;
  store.setKv(key, JSON.stringify([{ ...result, acceptanceChecks: [{ ...checks.acceptanceChecks[0], status: "needs-human" }] }]));
  const guard = vi.fn();
  await expect(api.acceptPlaneDelivery(rootId, result.id, guard)).rejects.toThrow();
  expect(guard).not.toHaveBeenCalled();
  store.setKv(key, original);
  const next = vi.spyOn(api, "continuations").mockReturnValue([{ id: "pending", title: "后续工作" }]);
  await expect(api.acceptPlaneDelivery(rootId, result.id, guard)).rejects.toThrow("续办");
  next.mockRestore();
  await expect(api.acceptPlaneDelivery(rootId, result.id, () => { throw new Error("绑定已变更"); })).rejects.toThrow("绑定已变更");
  expect(api.results(rootId).at(-1)?.state).toBe("submitted");
  expect(store.getTask(rootId)?.column).toBe("review");
  vi.spyOn(host.teamTasks.board, "finishPlaneBotItem").mockResolvedValue("delivery");
  const accepted = await api.acceptPlaneDelivery(rootId, result.id, guard);
  expect(guard).toHaveBeenCalledOnce();
  expect(accepted).toMatchObject({ state: "accepted", reviewedBy: "automation", automaticReview: {
    jobId: job.jobId, leadTermId: result.submittedByLead!.termId, planHash: result.planePlanHash, workerResultIds: [evidence.id],
  } });
  expect(accepted.userReview).toBeUndefined();
  expect(api.currentUserAcceptance(rootId, result.id)).toBe(false);
  expect(api.currentPlaneAcceptance(rootId, result.id)).toBe(true);
  expect(store.getTask(rootId)?.column).toBe("done");
  host.tasks.updateTask(rootId, { column: "doing" });
  expect(api.currentPlaneAcceptance(rootId, result.id)).toBe(false);
  expect(api.results(rootId).at(-1)?.automaticReview).toEqual(accepted.automaticReview);
  await host.botLeads.flush();
}, 45_000);
