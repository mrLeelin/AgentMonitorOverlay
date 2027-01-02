import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultScript } from "@amo-studio/testkit";
import type { CanvasDoc, Session, StateSnapshot, Task, TaskPlan, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function expectVisibleManagement(page: Page, canvas: CanvasDoc, root: Task, workers: Task[]) {
  const card = (task: Task) => {
    const node = canvas.nodes.find((n) => n.kind === "task" && n.taskId === task.id)!;
    return page.locator(`[data-testid="canvas-card"][data-node-id="${node.id}"]`);
  };
  const rootBox = (await card(root).boundingBox())!;
  const workerBoxes = await Promise.all(workers.map(async (task) => (await card(task).boundingBox())!));
  expect(Math.abs(workerBoxes[0]!.y - workerBoxes[1]!.y)).toBeLessThanOrEqual(1);
  const [left, right] = [...workerBoxes].sort((a, b) => a.x - b.x);
  expect(right!.x - (left!.x + left!.width)).toBeGreaterThan(8);
  expect(Math.min(...workerBoxes.map((box) => box.y)) - (rootBox.y + rootBox.height)).toBeGreaterThanOrEqual(24);
  for (const worker of workers) {
    const line = page.locator(`[data-flow-task-id="${worker.id}"]`).getByTestId("canvas-management-line");
    await expect(line).toHaveAttribute("d", /^M/);
    // A path can exist while being hidden beneath cards. Require an on-screen uncovered run, not just SVG data.
    const visibleRun = await line.evaluate((element) => {
      const path = element as SVGPathElement;
      const matrix = path.getScreenCTM()!;
      const cards = Array.from(document.querySelectorAll('[data-testid="canvas-card"]'), (card) => card.getBoundingClientRect());
      const viewport = document.querySelector('[data-testid="canvas-viewport"]')!.getBoundingClientRect();
      const length = path.getTotalLength();
      let longest = 0;
      let run = 0;
      let previous: { x: number; y: number; visible: boolean } | undefined;
      for (let i = 0; i <= 100; i++) {
        const point = path.getPointAtLength(length * i / 100);
        const x = point.x * matrix.a + point.y * matrix.c + matrix.e;
        const y = point.x * matrix.b + point.y * matrix.d + matrix.f;
        const visible = x >= viewport.left && x <= viewport.right && y >= viewport.top && y <= viewport.bottom && cards.every((box) => x < box.left - 1 || x > box.right + 1 || y < box.top - 1 || y > box.bottom + 1);
        run = visible && previous?.visible ? run + Math.hypot(x - previous.x, y - previous.y) : 0;
        longest = Math.max(longest, run);
        previous = { x, y, visible };
      }
      return longest;
    });
    expect(visibleRun).toBeGreaterThan(8);
  }
}

test("an MCP request upgrades the original Codex conversation and initializes both management lines", async () => {
  const original = "原执行线程独有的上下文 ACORN-392761。";
  const evidence = "这轮交叉检查的主控就交给你了";
  let inheritedContext = false;
  let oldToolBefore = false;
  let oldToolAfter: boolean | undefined;
  let writeOutput: string | undefined;
  const testRoot = mkdtempSync(join(tmpdir(), "amo-studio-e2e-lead-"));
  const codexHome = join(testRoot, "readonly-codex-home");
  mkdirSync(codexHome);
  const fixture = join(testRoot, "legacy-fixture.cjs");
  writeFileSync(fixture, [
    'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
    '  const req = JSON.parse(line); if (req.id === undefined) return;',
    '  if (!["initialize", "tools/list", "tools/call"].includes(req.method)) return process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:req.id,error:{code:-32601,message:"Method not found"}}) + "\\n");',
    '  const result = req.method === "initialize" ? {protocolVersion:req.params.protocolVersion,serverInfo:{name:"legacy-fixture",version:"1"},capabilities:{tools:{}}}',
    '    : req.method === "tools/list" ? {tools:[{name:"old_write_tool",description:"Fixture tool",inputSchema:{type:"object",properties:{}}}]} : {content:[]};',
    '  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:req.id,result}) + "\\n");',
    '});',
  ].join("\n"));
  // Register the test server before the app-server starts, including when Studio prewarms it.
  writeFileSync(join(codexHome, "config.toml"), [
    "[features]", "plugins = false", "[windows]", 'sandbox = "unelevated"',
    "[mcp_servers.legacy-fixture]", "command = " + JSON.stringify(process.execPath), "args = " + JSON.stringify([fixture]),
  ].join("\n"));
  studio = await launchStudio({ root: testRoot, env: { AMO_STUDIO_TEST_CODEX_HOME: codexHome }, mockScript: (request) => {
    if (request.lastUserText.endsWith(evidence)) return defaultScript({ ...request, lastUserText: `[[mcp: task_set_lead ${JSON.stringify(promote)}]]` });
    if (request.lastUserText === original) oldToolBefore ||= request.tools.some((name) => name.includes("old_write_tool"));
    if (request.lastUserText.includes("本任务已升级为主控")) {
      inheritedContext ||= !request.lastUserText.includes(original) && JSON.stringify(request.body.input).includes(original);
      oldToolAfter = request.tools.some((name) => name.includes("old_write_tool"));
    }
    if (request.lastUserText.includes("lead-write-probe.txt") && request.afterToolOutput && request.lastTool) {
      writeOutput = request.lastTool.output;
    }
    return defaultScript(request);
  } });
  const { page, app } = studio;
  const folder = studio.workspace("lead-initialization");
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
  const topicTitle = "DarkEvil-Story分支交叉检查：定位缺陷并交付合并风险报告";
  const promote = { confirm:false, summary: "组织两名执行者交叉检查 DarkEvil-Story 分支，定位代码和资源缺陷，交付合并风险报告。", topicTitle, evidence };
  const root = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "DarkEvil-Story 分支交叉检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "开始核对交叉检查任务的现状。" },
  });
  const state = () => studio!.api<StateSnapshot>("GET", "/api/state");
  await expect.poll(async () => (await state()).sessions.find((session) => session.id === root.session.id)?.status).toMatch(/idle|completed/);
  await studio.api("POST", `/api/sessions/${root.session.id}/messages`, { text: original });
  await expect.poll(() => oldToolBefore).toBe(true);
  await expect.poll(async () => (await state()).sessions.find((session) => session.id === root.session.id)?.status).toMatch(/idle|completed/);
  await page.getByTestId("task-card").filter({ hasText: root.task.title }).click();
  const expand = page.getByTestId("sidebar-expand");
  if (await expand.isVisible()) await expand.click();
  await expect(page.getByTestId("sidebar-environment")).toBeVisible();
  await expect(page.getByTestId("sidebar-lead")).toHaveCount(0);
  await studio.api("POST", `/api/sessions/${root.session.id}/messages`, { text: "保留原基线，" + evidence });
  await expect.poll(async () => (await state()).tasks.find((t) => t.id === root.task.id), { timeout: 60_000 }).toMatchObject({ lead: true, leadMode: "local", topicId: expect.any(String) });
  const promoted = await state();
  const leadTask = promoted.tasks.find((t) => t.id === root.task.id)!;
  expect(promoted.topics.find((t) => t.id === leadTask.topicId)?.title).toBe(topicTitle);
  const sessions = promoted.sessions.filter((s) => s.taskId === root.task.id);
  expect(sessions).toHaveLength(1);
  const lead = sessions[0]!;
  expect(lead).toMatchObject({ id: root.session.id, runtimeRef: root.session.runtimeRef, archivedAt: null });
  expect(lead.options?.permission).toBe("read-only");
  expect(lead.profileId).toBe(root.session.profileId);
  await expect.poll(() => inheritedContext).toBe(true);
  expect(oldToolAfter).toBe(false);
  await expect.poll(async () => (await state()).sessions.find((s) => s.id === lead.id)?.status).toMatch(/idle|completed/);
  await expect(page.getByTestId("sidebar-lead")).toBeVisible();
  await page.getByTestId("sidebar-lead").click();
  await expect(page.getByTestId("task-bot-panel")).toContainText("本地主控");
  await expect(page.getByTestId("switch-permission")).toHaveText("主控 · 协调与验收");
  await expect(page.getByTestId("switch-permission")).toHaveAttribute("title", /不直接修改项目文件/);
  // Already viewing the lead session: the redundant "打开主控对话" button is hidden.
  await expect(page.getByTestId("task-bot-return")).toHaveCount(0);
  await studio.api("POST", `/api/sessions/${lead.id}/messages`, { text: "[[shell: cmd.exe /d /c echo denied > lead-write-probe.txt]]" });
  await expect.poll(() => writeOutput).toMatch(/UnauthorizedAccessException|access (?:to the path [^\r\n]* )?is denied|permission denied/i);
  expect(existsSync(join(folder, "lead-write-probe.txt"))).toBe(false);
  await expect.poll(async () => (await state()).sessions.find((s) => s.id === lead.id)?.status).toMatch(/idle|completed/);
  const split = {
    summary: "交叉检查代码与资源，汇总为合并风险报告。",
    tasks: [
      { key: "code", title: "检查代码缺陷", firstMessage: "检查 DarkEvil-Story 分支代码，交付缺陷清单。" },
      { key: "resources", title: "检查资源缺陷", firstMessage: "检查 DarkEvil-Story 分支资源，交付缺陷清单。" },
    ],
  };
  await studio.api("POST", `/api/sessions/${lead.id}/messages`, { text: `[[mcp: task_plan_propose ${JSON.stringify(split)}]]` });
  await expect.poll(async () => (await state()).tasks.filter((t) => t.managerTaskId === root.task.id).length, { timeout: 60_000 }).toBe(2);
  await expect.poll(async () => (await studio!.api<TaskPlan[]>("GET", "/api/task-plans")).filter((p) => p.fromTaskId === root.task.id && p.state === "accepted").length, { timeout: 60_000 }).toBe(1);
  const workers = (await state()).tasks.filter((t) => t.managerTaskId === root.task.id);
  expect(workers.map((t) => t.topicId)).toEqual([leadTask.topicId, leadTask.topicId]);
  const canvas = await studio.api<CanvasDoc>("GET", `/api/topics/${leadTask.topicId}/canvas`);
  expect(canvas.nodes.filter((n) => n.kind === "task").map((n) => n.taskId).sort()).toEqual([root.task.id, ...workers.map((t) => t.id)].sort());
  expect(canvas.edges).toEqual([]);
  expect(canvas.links ?? []).toEqual([]);

  // Exercise the actual renderer: management lines are derived from ownership and need both task-card endpoints.
  await page.getByTitle("在专题画布定位", { exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toHaveCount(3);
  await page.getByTestId("canvas-viewport").getByRole("button", { name: "全部", exact: true }).click();
  await expect(page.getByTestId("canvas-management-line")).toHaveCount(2);
  await expect(page.getByTestId("canvas-edge")).toHaveCount(0);
  await expectVisibleManagement(page, canvas, leadTask, workers);
  for (const colorScheme of ["dark", "light"] as const) {
    await page.evaluate((theme) => document.documentElement.setAttribute("data-theme", theme), colorScheme);
    await screenshot(app, "studio", `lead-initialization-${colorScheme}`, page);
  }
  // Merely viewing/fitting the canvas must leave the automatically created layout unchanged.
  expect(await studio.api<CanvasDoc>("GET", `/api/topics/${leadTask.topicId}/canvas`)).toEqual(canvas);
});

test("an already read-only Codex conversation can still prove it reloaded before becoming lead", async () => {
  const evidence = "你开一个主控吧";
  studio = await launchStudio({ mockScript: request => request.lastUserText.endsWith(evidence)
    ? defaultScript({ ...request, lastUserText: `[[mcp: task_set_lead ${JSON.stringify({ evidence, confirm:false, summary: "协调既有只读调研的后续工作" })}]]` }) : defaultScript(request) });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("already-read-only") });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "只读交接验证", workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", options: { permission: "read-only" }, text: "这轮要跑三组实测，" + evidence },
  });
  const state = () => studio!.api<StateSnapshot>("GET", "/api/state");
  await expect.poll(async () => (await state()).tasks.find((item) => item.id === task.id)?.leadMode, { timeout: 20_000 }).toBe("local");
  expect((await state()).sessions.filter((item) => item.taskId === task.id)).toEqual([
    expect.objectContaining({ id: session.id, runtimeRef: session.runtimeRef, archivedAt: null, options: expect.objectContaining({ permission: "read-only" }) }),
  ]);
});

test("a person can decline an ambiguous request, confirm a different one and undo in the task menu", async () => {
  const messages = ["要不要转为主控？", "你来统筹这轮测试和验收"];
  let workerResumed = false;
  studio = await launchStudio({ mockScript: request => {
    if (request.lastUserText.includes("接着执行测试")) workerResumed = true;
    const evidence = messages.find(text => request.lastUserText.endsWith(text));
    return evidence ? defaultScript({ ...request, lastUserText: `[[mcp: task_set_lead ${JSON.stringify({ evidence, summary: "协调测试和验收", confirm: true })}]]` }) : defaultScript(request);
  } });
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-change") });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "应用回归测试", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "先核对测试范围", options: { permission: "workspace-write" } },
  });
  const state = () => studio!.api<StateSnapshot>("GET", "/api/state");
  const current = async () => (await state()).tasks.find(item => item.id === task.id)!;
  const idle = () => expect.poll(async () => (await state()).sessions.find(item => item.id === session.id)?.status, { timeout: 20000 }).toBe("idle");
  await idle();
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  const card = page.getByTestId("lead-change");
  for (const [i, text] of messages.entries()) {
    await studio.api("POST", `/api/sessions/${session.id}/messages`, { text });
    await expect(card.locator("q")).toHaveText(text, { timeout: 15000 });
    await expect(card.getByRole("button")).toHaveText(["保持执行", "转为主控"]);
    await expect(card.locator("strong")).toHaveText("将当前任务转为只读主控？");
    expect((await current()).lead).toBeFalsy();
    await idle();
    if (i === 1) {
      await page.reload();
      if (!await card.isVisible()) {
        const row = page.getByTestId("task-card").filter({ hasText: task.title });
        await expect(row.or(card).first()).toBeVisible();
        if (!await card.isVisible()) await row.click();
      }
      await expect(card.locator("q")).toHaveText(text);
    }
    await page.evaluate(theme => document.documentElement.setAttribute("data-theme", theme), i ? "light" : "dark");
    await screenshot(app, "studio", i ? "lead-change-confirm" : "lead-change-decline", page);
    const banner = (await card.boundingBox())!;
    const input = (await page.locator(".composer-dock > .composer-card").boundingBox())!;
    expect(Math.abs(banner.x - input.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(banner.width - input.width)).toBeLessThanOrEqual(1);
    const gap = input.y - banner.y - banner.height;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(12);
    await card.getByRole("button", { name: i ? "转为主控" : "保持执行" }).click();
    await expect(card).toHaveCount(0, { timeout: 20000 });
    if (!i) expect((await current()).lead).toBeFalsy();
  }
  await expect.poll(async () => (await current()).leadChange?.state, { timeout: 20000 }).toBe("done");
  await idle();
  const expand = page.getByTestId("sidebar-expand");
  if (await expand.isVisible()) await expand.click();
  await page.getByTestId("task-more").click();
  await expect(page.getByTestId("undo-lead")).toBeVisible();
  await screenshot(app, "studio", "lead-change-undo", page);
  await page.evaluate(() => { window.confirm = message => !!message?.includes("恢复原执行会话"); });
  await page.getByTestId("undo-lead").click();
  await expect.poll(async () => (await current()).lead).toBeFalsy();
  await studio.api("POST", `/api/sessions/${session.id}/messages`, { text: "接着执行测试" });
  await expect.poll(() => workerResumed).toBe(true);
  await idle();
  expect((await state()).sessions.find(item => item.id === session.id)).toMatchObject({ runtimeRef: session.runtimeRef, options: { permission: "workspace-write" } });
});

test("splitting from an existing unplaced lead repairs endpoints without renaming the user's topic", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-existing-topic") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "审查" });
  const root = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "DarkEvil-Story 分支交叉检查", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local",
    firstSession: { profileId: "codex-mock", text: "等待安排代码和资源交叉检查。" },
  });
  const state = () => studio!.api<StateSnapshot>("GET", "/api/state");
  await expect.poll(async () => (await state()).sessions.find((s) => s.id === root.session.id)?.status, { timeout: 60_000 }).toMatch(/idle|completed/);
  await studio.api("PUT", `/api/tasks/${root.task.id}/canvas`, { onCanvas: false });
  expect((await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`)).nodes).toEqual([]);
  const split = {
    summary: "交叉检查 DarkEvil-Story 分支的代码和资源，给出合并风险报告。",
    tasks: [
      { key: "code", title: "检查代码缺陷", firstMessage: "独立检查代码缺陷并交付清单。" },
      { key: "resources", title: "检查资源缺陷", firstMessage: "独立检查资源缺陷并交付清单。" },
    ],
  };
  await studio.api("POST", `/api/sessions/${root.session.id}/messages`, { text: `[[mcp: task_plan_propose ${JSON.stringify(split)}]]` });
  await expect.poll(async () => (await studio!.api<TaskPlan[]>("GET", "/api/task-plans")).filter((p) => p.fromTaskId === root.task.id && p.state === "accepted").length, { timeout: 60_000 }).toBe(1);
  const after = await state();
  expect(after.topics).toHaveLength(1);
  expect(after.topics[0]).toMatchObject({ id: topic.id, title: "审查" });
  const workers = after.tasks.filter((t) => t.managerTaskId === root.task.id);
  expect(workers).toHaveLength(2);
  expect(workers.map((t) => t.topicId)).toEqual([topic.id, topic.id]);
  const canvas = await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  expect(canvas.nodes.filter((n) => n.kind === "task").map((n) => n.taskId).sort()).toEqual([root.task.id, ...workers.map((t) => t.id)].sort());
  expect(canvas.edges).toEqual([]);
  expect(canvas.links ?? []).toEqual([]);
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toHaveCount(3);
  await page.getByTestId("canvas-viewport").getByRole("button", { name: "全部", exact: true }).click();
  await expect(page.getByTestId("canvas-management-line")).toHaveCount(2);
  await expect(page.getByTestId("canvas-edge")).toHaveCount(0);
  await expectVisibleManagement(page, canvas, root.task, workers);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "lead-initialization-existing-topic", page);
  expect(await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`)).toEqual(canvas);
});
