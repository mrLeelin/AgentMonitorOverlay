import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { BotLeadOperationReceipt, BotLeadTerm, CanvasDoc, Session, Task, Topic } from "@amo-studio/protocol";
import { appointment, capture, createBot, evidence, firstSession, holdRequest, items, leadState, otherWindow, project, requestById, snapshot, workbench } from "../support/bot-lead-local.js";
import { launchStudio, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

const requestId = "stage-one-completed-request";
const requestText = "核对临时仓库的示例清单";
const leadTitle = "带队核对示例清单";
const requestRow = (page: Page) => page.getByTestId("bot-request").filter({ hasText: requestText });
const canvasCard = (page: Page, title: string) => page.getByTestId("canvas-card").filter({ hasText: title });
const originalLink = (page: Page) => requestRow(page).getByRole("button", { name: "打开专题画布", exact: true });

for (const warm of [false, true]) test(`a paused local Codex lead can relay after restart with ${warm ? "a reattached profile" : "a cold profile"}`, async () => {
  test.setTimeout(90_000);
  studio = await launchStudio();
  const before = studio, root = before.root;
  const workspace = await project(before, "resume-lead");
  const topic = await before.api<Topic>("POST", "/api/topics", { title: "恢复原卡", workspaceIds: [workspace.id] });
  const plan = { summary: "核对示例文件", operationKey: "pause-check", tasks: [{ key: "check", title: "只读校验", firstMessage: "检查清单，先等待下一轮" }] };
  const { task, session } = await before.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "本地复核主控", workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
    firstSession: { profileId: "codex-mock", text: `[[mcp: task_plan_propose ${JSON.stringify(plan)}]]` },
  });
  const children = async (app: Studio) => (await snapshot(app)).tasks.filter(row => row.managerTaskId === task.id);
  await expect.poll(async () => (await children(before)).length, { timeout: 20_000 }).toBe(1);
  const child = (await children(before))[0]!;
  const worker = await firstSession(before, child.id);
  const done = async (app: Studio, id: string) => (await items(app, id)).filter(row => row.type === "turn").at(-1)?.state;
  await expect.poll(() => done(before, worker.id), { timeout: 20_000 }).toBe("completed");
  await expect.poll(() => done(before, session.id), { timeout: 20_000 }).toBe("completed");
  await before.api("POST", `/api/sessions/${session.id}/interrupt`, {});
  await before.close({ keepData: true });
  studio = undefined;
  studio = await launchStudio({ root });
  const resumed = studio;
  if (warm) {
    // A different session on this profile can reconnect all its threads before
    // the person explicitly resumes the paused lead.
    const other = await resumed.api<{ session: Session }>("POST", "/api/tasks", {
      title: "同一渠道的另一任务", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text: "核对其他任务 [[slow]]" },
    });
    await expect.poll(() => done(resumed, other.session.id), { timeout: 20_000 }).toBe("completed");
  }
  const proof = "原执行卡复验回执-481";
  const text = `[[mcp: task_message ${JSON.stringify({ purpose: "work", taskId: child.id, text: proof })}]]`;
  await resumed.api("POST", `/api/sessions/${session.id}/messages`, { text, purpose: "work" });
  await expect.poll(async () => (await items(resumed, session.id)).filter(i => i.type === "tool" && i.name?.endsWith("task_message")).map(i => i.type === "tool" && i.status),
    { timeout: 18_000 }).toEqual(["completed"]);
  await expect.poll(async () => (await items(resumed, worker.id)).filter(i => i.type === "user" && i.text.includes(proof)).length, { timeout: 12_000 }).toBe(1);
  expect((await children(resumed)).map(row => row.id)).toEqual([child.id]);
});

async function requestHistory(page: Page) {
  await workbench(page);
  await page.getByRole("region", { name: "机器人列表" }).getByRole("button", { name: "清单机器人", exact: true }).click();
  await page.getByTestId("team-station").getByRole("button", { name: /^请求记录/ }).click();
}

async function reopenOriginalRequest(own: Studio) {
  if (!await originalLink(own.page).isVisible()) await requestHistory(own.page);
  await expect(originalLink(own.page)).toBeVisible();
}

async function completedRequest(own: Studio) {
  const ws = await project(own, "source-repository");
  const bot = await createBot(own, ws, "清单机器人");
  await own.api("POST", `/api/bots/${bot.id}/requests`, { id: requestId, text: requestText });
  await expect.poll(async () => (await requestById(own, requestId))?.status, { timeout: 25_000 }).toBe("completed");
  return { ws, bot };
}

function requestAppointment(own: Studio, workspaceId: string, botId: string) {
  return appointment(own, { operationId: "request-lead-fixture", source: { kind: "bot-request", requestId }, intent: "create",
    workspaceId, title: leadTitle, topic: { topicTitle: "清单验收专题" }, botId });
}

for (const winner of ["continue", "worker"] as const) {
  test(`two renderers contend for one completed Bot request, ${winner} wins`, async ({}, info) => {
    studio = await launchStudio();
    const own = studio;
    const { ws, bot } = await completedRequest(own);
    const { receipt: root } = await appointment(own, { operationId: "existing-request-lead", source: { kind: "manual" }, intent: "create",
      workspaceId: ws.id, title: leadTitle, topic: { topicTitle: "清单验收专题" }, botId: bot.id, start: false });
    const main = own.page;
    const second = await otherWindow(own);
    await Promise.all([requestHistory(main), requestHistory(second)]);
    await expect(requestRow(main).getByRole("button", { name: "让清单机器人带队", exact: true })).toHaveCount(0);
    await requestRow(main).getByRole("button", { name: "交给主控安排", exact: true }).click();
    const form = main.getByTestId("lead-appointment");
    await form.getByRole("combobox", { name: "收件目标", exact: true }).selectOption(root.taskId);
    const starting = form.getByRole("button", { name: "发送给主控", exact: true });
    const workerButton = requestRow(second).getByRole("button", { name: "在独立工作树开始执行", exact: true });
    const before = await snapshot(own);
    const leadPath = "/api/bot-leads/appointments";
    const workerPath = `/api/bot-requests/${requestId}/worker`;
    const leadGate = holdRequest(main, leadPath);
    const workerGate = holdRequest(second, workerPath);
    await Promise.all([leadGate.installed, workerGate.installed]);
    second.once("dialog", (dialog) => void dialog.accept());
    const leadResponse = main.waitForResponse((response) => new URL(response.url()).pathname === leadPath && response.request().method() === "POST");
    const workerResponse = second.waitForResponse((response) => new URL(response.url()).pathname === workerPath && response.request().method() === "POST");
    await Promise.all([starting.dblclick(), workerButton.click()]);
    const [lead, worker] = await Promise.all([leadGate.arrived, workerGate.arrived]);
    const leadInput = lead.request().postDataJSON();
    const workerInput = worker.request().postDataJSON();
    expect(leadInput.source).toEqual({ kind: "bot-request", requestId });
    expect(leadInput.operationId).not.toBe(workerInput.operationId);
    expect((await requestById(own, requestId))?.acceptance).toBeFalsy();
    // Both clicks occurred against stale, unclaimed UI state. Control arrival order, keeping each Host response real.
    if (winner === "continue") {
      await lead.continue();
      try { expect((await leadResponse).ok()).toBe(true); }
      finally { await worker.continue(); }
      expect((await workerResponse).status()).toBe(409);
    } else {
      await worker.continue();
      try { expect((await workerResponse).ok()).toBe(true); }
      finally { await lead.continue(); }
      expect((await leadResponse).ok()).toBe(true);
    }
    const accepted = (await requestById(own, requestId))!.acceptance!;
    expect(accepted.action).toBe(winner);
    const after = await snapshot(own);
    expect(after.tasks.filter((task) => !before.tasks.some((entry) => entry.id === task.id)).map((task) => task.id)).toEqual(winner === "worker" ? [accepted.taskId] : []);
    expect(after.topics).toEqual(before.topics);
    if (winner === "continue") {
      expect(accepted.taskId).toBe(root.taskId);
      const doc = await own.api<CanvasDoc>("GET", `/api/topics/${accepted.topicId}/canvas`);
      expect(doc.nodes.filter((node) => node.kind === "task").map((node) => node.taskId)).toEqual([accepted.taskId]);
      await expect(canvasCard(second, leadTitle)).toHaveClass(/selected/);
      await expect(requestRow(main).getByRole("button", { name: "作为新目标", exact: true })).toHaveCount(0);
      await originalLink(main).click();
      await expect(canvasCard(main, leadTitle)).toHaveClass(/selected/);
      expect(await own.api("GET", `/api/topics/${accepted.topicId}/canvas`)).toEqual(doc);
    } else {
      await expect(main.getByTestId("task-title")).toContainText(requestText);
      await expect(second.getByTestId("task-title")).toContainText(requestText);
      await expect.poll(async () => (await snapshot(own)).sessions.find((session) => session.taskId === accepted.taskId)?.cwd).toBeTruthy();
      const session = await firstSession(own, accepted.taskId);
      expect(session.cwd).not.toBe(ws.path);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: session.cwd, windowsHide: true, encoding: "utf8" }).trim();
      expect(git("show", "HEAD:sample.txt")).toBe("lark\ntern");
      expect(git("rev-parse", "--git-dir")).toContain("/worktrees/");
    }
    await evidence(info, "same-source-receipt", { winner, accepted, leadInput, workerInput, leadStatus: (await leadResponse).status(), workerStatus: (await workerResponse).status() });
  });
}

test("a missing Codex executable retains the first appointment and original Bot link across isolated restarts", async ({}, info) => {
  studio = await launchStudio();
  const { ws, bot } = await completedRequest(studio);
  const root = studio.root;
  await studio.close({ keepData: true });
  studio = undefined;
  studio = await launchStudio({ root, env: { AMO_STUDIO_CODEX: join(root, "absent-codex.exe") } });
  const { page } = studio;
  await requestHistory(page);
  const requestedAt = performance.now();
  const { receipt, term } = await requestAppointment(studio, ws.id, bot.id);
  expect(receipt).toMatchObject({ action: "create", state: { kind: "appointed", term: { runState: "pending" } } });
  const termId = term.termId;
  const view = () => leadState(studio!, receipt.taskId);
  const path = `/api/topics/${receipt.topicId}/canvas`;
  await originalLink(page).click();
  await expect(canvasCard(page, leadTitle)).toHaveClass(/selected/);
  const doc = await studio.api<CanvasDoc>("GET", path);
  expect(doc.nodes.filter((node) => node.kind === "task").map((node) => node.taskId)).toEqual([receipt.taskId]);
  await expect(page.getByTestId("canvas-detail")).toContainText("主控启动失败", { timeout: 12_000 });
  const failureVisibleMs = Math.round(performance.now() - requestedAt);
  const failed = (await view()).state;
  expect(failed).toMatchObject({ kind: "appointed", term: { termId, runState: "failed", reason: expect.stringMatching(/ENOENT.*找不到可执行文件/) } });
  const attempted = (await snapshot(studio)).sessions.filter((session) => session.taskId === receipt.taskId);
  for (const session of attempted) expect((await items(studio, session.id)).filter((item) => item.type === "turn")).toHaveLength(0);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await capture(studio, info, "bot-lead-e2e-start-failure-dark");
  const startupLog = readFileSync(join(studio.dataDir, "host.log"), "utf8").split(/\r?\n/).filter((line) => /ENOENT|during startup|became ready/.test(line));
  expect(startupLog.join("\n")).not.toMatch(/uncaught exception.*ENOENT/);
  await studio.close({ keepData: true });
  studio = undefined;

  studio = await launchStudio({ root });
  const reopened = studio.page;
  await reopenOriginalRequest(studio);
  expect((await requestById(studio, requestId))?.acceptance).toEqual(receipt);
  await originalLink(reopened).click();
  await expect(canvasCard(reopened, leadTitle)).toHaveClass(/selected/);
  await reopened.getByRole("button", { name: "重试启动", exact: true }).dblclick();
  const session = await firstSession(studio, receipt.taskId);
  const own = studio;
  await expect.poll(async () => (await items(own, session.id)).some((item) => item.type === "turn" && item.state === "completed"), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await view()).state).toMatchObject({ kind: "appointed", term: { termId, sessionId: session.id, runState: "idle" } });
  expect((await items(own, session.id)).filter((item) => item.type === "turn")).toHaveLength(1);
  expect(await own.api("GET", path)).toEqual(doc);
  await evidence(info, "startup-receipt", { receipt, failed, failureVisibleMs, attempted, resumed: (await view()).state, canvas: doc, startupLog });
});

test("closing the isolated app before its first model turn preserves the Bot receipt and formal card", async ({}, info) => {
  studio = await launchStudio();
  const { ws, bot } = await completedRequest(studio);
  const root = studio.root;
  const startingProgram = join(root, "hold-codex-start.js");
  const marker = join(root, "codex-launch-attempted");
  // Stay alive without opening the app-server socket. Studio ends this isolated child with its Host.
  writeFileSync(startingProgram, `if (process.argv[2] === "app-server") { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "starting"); setInterval(() => {}, 60000); }\n`, "utf8");
  await studio.close({ keepData: true });
  studio = undefined;
  studio = await launchStudio({ root, env: { AMO_STUDIO_CODEX: startingProgram } });
  const { page } = studio;
  await requestHistory(page);
  const { receipt, term } = await requestAppointment(studio, ws.id, bot.id);
  await expect(originalLink(page)).toBeVisible();
  const termId = term.termId;
  await originalLink(page).click();
  await expect(canvasCard(page, leadTitle)).toHaveClass(/selected/);
  await expect.poll(() => existsSync(marker)).toBe(true);
  await expect(page.getByTestId("canvas-detail")).toContainText("等待主控启动");
  expect((await snapshot(studio)).sessions.filter((session) => session.taskId === receipt.taskId)).toHaveLength(0);
  const path = `/api/topics/${receipt.topicId}/canvas`;
  const initial = await studio.api<CanvasDoc>("GET", path);
  expect(initial.nodes.filter((node) => node.kind === "task").map((node) => node.taskId)).toEqual([receipt.taskId]);
  await capture(studio, info, "bot-lead-e2e-pending-start");
  const dataDir = studio.dataDir;
  await studio.close({ keepData: true });
  studio = undefined;
  // A forced shell timeout can leave a relay behind that takes a minute to retire.
  expect(existsSync(join(dataDir, "host.json"))).toBe(false);
  expect(existsSync(join(dataDir, "session-relay.json"))).toBe(false);

  studio = await launchStudio({ root });
  const own = studio;
  await reopenOriginalRequest(own);
  await originalLink(own.page).click();
  await expect(canvasCard(own.page, leadTitle)).toHaveClass(/selected/);
  const recovered = (await leadState(own, receipt.taskId)).state;
  const retry = own.page.getByRole("button", { name: "重试启动", exact: true });
  if (recovered?.kind === "appointed" && (recovered.term.runState === "failed" || recovered.term.runState === "needs-reconciliation")) await retry.click();
  const session = await firstSession(own, receipt.taskId);
  await expect.poll(async () => (await items(own, session.id)).filter((item) => item.type === "turn").map((item) => item.state), { timeout: 30_000 }).toEqual(["completed"]);
  expect((await requestById(own, requestId))?.acceptance).toEqual(receipt);
  await expect.poll(async () => (await leadState(own, receipt.taskId)).state).toMatchObject({ kind: "appointed", term: { termId, sessionId: session.id, runState: "idle" } });
  expect((await snapshot(own)).sessions.filter((item) => item.taskId === receipt.taskId).map((item) => item.id)).toEqual([session.id]);
  expect(await own.api("GET", path)).toEqual(initial);
  await evidence(info, "interrupted-startup", { receipt, beforeLaunch: { sessions: 0, canvas: initial }, reopenedState: recovered, sessionId: session.id, afterLaunch: (await leadState(own, receipt.taskId)).state });
});

test("a running ordinary task waits for its turn before upgrading the same formal card", async ({}, info) => {
  studio = await launchStudio();
  const own = studio;
  const { page } = own;
  const ws = await project(own, "upgrade-project");
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "原清单专题", workspaceIds: [ws.id] });
  const bot = await createBot(own, ws, "验收机器人");
  const parentBot = await createBot(own, ws, "原直属主控机器人");
  const parent = await own.api<BotLeadOperationReceipt>("POST", "/api/bot-leads/appointments", { operationId: "upgrade-original-parent", source: { kind: "manual" }, intent: "create", workspaceId: ws.id, title: "原直属主控", topic: { topicId: topic.id }, botId: parentBot.id });
  const title = "原执行任务";
  // The card got its own worktree before it joined the parent's management (2026-12-02: a checkout assigned before
  // joining a top lead's shared tree stays the card's, decision C); under the parent it could not get one.
  const initial = await own.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title, description: "保留原清单与改动。", workspaceId: ws.id, topicId: topic.id, worktree: {},
    firstSession: { profileId: "codex-mock", text: "[[slow]] 保留执行上下文，完成后等待人工升级。" } });
  await own.api("PATCH", `/api/tasks/${initial.task.id}`, { managerTaskId: parent.taskId });
  const originalCwd = initial.session.cwd;
  if (!originalCwd) throw new Error("Expected an independent worktree in the original session");
  const withinFixture = relative(own.root, originalCwd);
  if (!withinFixture || withinFixture.startsWith("..") || isAbsolute(withinFixture) || originalCwd === ws.path) throw new Error("Expected an independent worktree inside the test directory");
  writeFileSync(join(originalCwd, "draft.txt"), "uncommitted fixture", "utf8");
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByTestId("board-fold-leads").uncheck();
  await page.getByTestId("task-card").filter({ hasText: title }).click();
  await page.getByTestId("task-more").click();
  await expect(page.getByRole("menu", { name: "任务", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "请机器人带队…", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const upgrade = await own.api<BotLeadOperationReceipt>("POST", "/api/bot-leads/appointments", {
    operationId: "upgrade-original-execution", source: { kind: "manual" }, intent: "upgrade", taskId: initial.task.id, expectedTerm: null,
    botId: bot.id, summary: "保留原清单与改动。\n未提交文件\n?? draft.txt",
  });
  if (upgrade.action !== "upgrade") throw new Error("Expected an existing upgrade operation");
  const trace = upgrade.state;
  expect(trace).toMatchObject({ kind: "pending-upgrade", botId: bot.id, blockers: [{ kind: "turn", sessionId: initial.session.id }] });
  const expand = page.getByTestId("sidebar-expand");
  if (await expand.isVisible()) await expand.click();
  await page.getByTestId("sidebar-lead").click();
  await expect(page.getByRole("button", { name: /等待当前回合结束/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "取消此次切换", exact: true })).toBeVisible();
  await expect.poll(async () => (await leadState(own, initial.task.id)).state, { timeout: 30_000 }).toMatchObject({ kind: "appointed", term: { botId: bot.id } });
  const after = await snapshot(own);
  const upgraded = after.tasks.find((task) => task.id === initial.task.id)!;
  expect(upgraded).toMatchObject({ id: initial.task.id, topicId: topic.id, workspaceId: ws.id, lead: true });
  expect(upgraded.managerTaskId).toBe(parent.taskId);
  const historical = after.sessions.find((session) => session.id === initial.session.id)!;
  expect(historical.archivedAt).toBeTruthy();
  expect(historical.cwd).toBe(originalCwd);
  const active = await firstSession(own, upgraded.id);
  expect(active.id).not.toBe(initial.session.id);
  expect(active.options.permission).toBe("read-only");
  const state = (await leadState(own, upgraded.id)).state;
  if (state?.kind !== "appointed") throw new Error("Expected upgrade to create a stable term");
  const term = await own.api<BotLeadTerm>("GET", `/api/tasks/${upgraded.id}/bot-lead/terms/${state.term.termId}`);
  expect(term.handoff).toContain(originalCwd);
  expect(term.handoff).toContain(initial.session.id);
  expect(readFileSync(join(originalCwd, "draft.txt"), "utf8")).toBe("uncommitted fixture");
  await page.getByRole("button", { name: "在专题画布定位", exact: true }).click();
  await expect(canvasCard(page, title)).toHaveClass(/selected/);
  const canvas = await own.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  expect(canvas.nodes.filter((node) => node.kind === "task").map((node) => node.taskId)).toEqual([parent.taskId, upgraded.id]);
  await evidence(info, "upgrade-handoff", { trace, original: initial.task, historical, upgraded, active, term, canvas });
});
