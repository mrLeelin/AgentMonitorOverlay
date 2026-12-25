import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Session, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer, type FakeAppServer } from "@amo-studio/testkit";
import { pickDraftProject } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { applyDefaultSkin, applySkinOption, selectSettingsPage } from "../support/settings.js";

// Chat panel against the real Codex app-server and the mock model: approvals, steer, interrupt, subagents.

let studio: Studio | undefined;
let planServer: FakeAppServer | undefined;
let planRoot: string | undefined;

test.afterEach(async () => {
  try {
    await studio?.close({ keepData: !!planRoot });
  } finally {
    await planServer?.close();
    if (planRoot) removeTempDir(planRoot);
    studio = undefined;
    planServer = undefined;
    planRoot = undefined;
  }
});

async function openTask(s: Studio, text: string) {
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace("alpha") });
  const created = await s.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "对话面板",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text },
  });
  await s.page.getByTestId("task-card").first().click();
  await expect(s.page.getByTestId("task-title")).toHaveText("对话面板");
  return created;
}

const composer = (page: Page) => page.getByLabel("输入消息");
const lastAgent = (page: Page) => page.getByTestId("msg-agent").last();

async function launchWithAppServer(server: FakeAppServer) {
  planRoot = mkdtempSync(join(tmpdir(), "amo-studio-e2e-"));
  // Host replaces an idle server whose MCP endpoint predates this launch. Simulate a loaded thread on restart.
  server.threads.set("existing", {
    id: "existing", forkedFromId: null, parentThreadId: null, modelProvider: "amo-mock", model: "mock-model", cwd: planRoot,
    sandbox: "read-only", config: {}, approvalPolicy: "on-request", approvalsReviewer: "user", archived: false, turns: [], activeTurn: null,
  });
  const codexData = join(planRoot, "data", "codex");
  mkdirSync(join(codexData, "codex-tokens"), { recursive: true });
  writeFileSync(join(codexData, "codex-servers.json"), JSON.stringify({ "codex-mock": { port: server.port, pid: null } }));
  writeFileSync(join(codexData, "codex-tokens", "codex-mock.token"), server.token);
  return launchStudio({ root: planRoot, transcriptView: "standard" });
}

test("keeps the checklist, thoughts and file changes in order in the same Codex turn", async () => {
  test.setTimeout(120_000);
  const steps = ["确认会话步骤来源", "在对话里展示进度清单", "检查深浅主题和历史回看", "整理验证结果"];
  const firstThought = "先梳理当前会话收到的事件";
  const secondThought = "清单已更新，接下来接入文件改动";
  const changedFile = "work-log.css";
  const removedFile = "unused.css";
  planServer = await startFakeAppServer({
    defaultProvider: "amo-mock",
    defaultModel: "mock-model",
    async script(ctx) {
      const publishPlan = (current: number) => ctx.notify("turn/plan/updated", {
        explanation: null,
        plan: steps.map((step, i) => ({ step, status: i < current ? "completed" : i === current ? "inProgress" : "pending" })),
      });
      ctx.item({ type: "reasoning", id: `${ctx.turn.id}:first-thought`, summary: [firstThought] });
      await ctx.command("echo reading-plan", { approval: false });
      publishPlan(1);
      ctx.item({ type: "commandExecution", id: `${ctx.turn.id}:failure`, command: "echo first-check", cwd: ctx.thread.cwd, status: "inProgress" },
        { status: "failed", exitCode: 1, aggregatedOutput: "需要重新检查", durationMs: 1200 });
      const retry = { type: "commandExecution", id: `${ctx.turn.id}:retry`, command: "echo retry-check " + "src/components/".repeat(16) + "main.ts", cwd: ctx.thread.cwd, status: "inProgress" };
      ctx.notify("item/started", { item: retry });
      await ctx.command("echo plan-checkpoint", { approval: true });
      ctx.notify("item/completed", { item: { ...retry, status: "completed", exitCode: 0, durationMs: 800 } });
      publishPlan(2);
      ctx.item({ type: "reasoning", id: `${ctx.turn.id}:second-thought`, summary: [secondThought] });
      writeFileSync(join(ctx.thread.cwd, changedFile), ".turn { color: inherit; }\n");
      ctx.item({ type: "fileChange", id: `${ctx.turn.id}:edit`, status: "inProgress", changes: [
        { path: changedFile, kind: { type: "update" }, diff: "@@ -1 +1 @@\n-.turn { color: black; }\n+.turn { color: inherit; }" },
        { path: removedFile, kind: { type: "delete" }, diff: "@@ -1 +0,0 @@\n-.old { color: black; }" },
      ] }, { status: "completed" });
      await ctx.command("echo review-checkpoint", { approval: true });
      await ctx.agentMessage("这轮验证结束。");
    },
  });
  // The isolated Host adopts the fixture through the same connection it uses after a normal Host restart.
  studio = await launchWithAppServer(planServer);
  const { page } = studio;
  const { session } = await openTask(studio, "演示会话执行计划");
  await expect.poll(() => planServer?.calls.some(({ method }) => method === "turn/start")).toBe(true);
  const turn = page.getByTestId("turn").first();
  const work = turn.locator(".turn-work[data-planned-work]");
  const card = turn.getByTestId("execution-plan");
  const toggle = card.getByRole("button");
  const orderedRows = work.locator('[data-testid="reasoning"], [data-testid="execution-plan"], [data-kind="edit"]');
  const group = work.getByTestId("process-group");
  const processToggle = group.getByRole("button", { name: /^执行过程/ });
  await expect(toggle).toHaveText(`任务 1/4${steps[1]}`, { timeout: 30_000 });
  await expect(orderedRows).toHaveText([new RegExp(firstThought), /任务 1\/4/]);
  await expect(card.locator('[aria-current="step"]')).toHaveText(steps[1]!);
  await expect(card.getByRole("img", { name: "已完成" })).toHaveCount(1);
  await expect(card.getByRole("img", { name: "待开始" })).toHaveCount(2);
  await expect(processToggle).toHaveAttribute("aria-expanded", "false");
  await expect(processToggle).toContainText("2 次工具调用");
  await expect(processToggle).toContainText("1 次失败");
  await expect(processToggle).toContainText("正在运行命令");
  await expect(processToggle).toContainText("retry-check");
  expect(await processToggle.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await processToggle.locator(".pr-summary").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await expect(group.getByTestId("tool")).toHaveCount(0);
  await page.mouse.move(1, 1);
  await screenshot(studio.app, "studio", "chat-process-running", page);
  await processToggle.click();
  await group.locator('[data-status="failed"]').getByRole("button").click();
  await expect(group).toContainText("需要重新检查");
  await toggle.click();
  await expect(card.getByRole("list")).toBeHidden();
  await expect(processToggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(card.getByRole("list")).toBeVisible();

  await page.getByTestId("approval").getByRole("button", { name: "批准" }).click();
  await expect(toggle).toHaveText(`任务 2/4${steps[2]}`);
  await expect(processToggle).toHaveAttribute("aria-expanded", "true");
  await expect(processToggle).toContainText("1 次思考");
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("img", { name: "已完成" })).toHaveCount(2);
  await expect(orderedRows).toHaveText([new RegExp(firstThought), /任务 2\/4/, new RegExp(secondThought), /work-log\.css.*unused\.css/]);
  const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
  const plans = items.filter((item) => item.type === "tool" && item.kind === "plan");
  expect(plans).toMatchObject([{ name: "update_plan", summary: "2/4 已完成" }]);
  await expect(card.locator("time")).toHaveAttribute("datetime", plans[0]!.createdAt);

  const file = work.getByTestId("work-file").filter({ hasText: changedFile });
  const diff = file.getByRole("button", { name: "查看 Diff" });
  await diff.click();
  await expect(file.locator(".pr-diff-line.add")).toContainText("color: inherit");
  await file.getByRole("button", { name: "收起 Diff" }).click();
  const deleted = work.getByTestId("work-file").filter({ hasText: removedFile });
  await expect(deleted.getByRole("link")).toHaveCount(0);
  await deleted.getByRole("button", { name: "查看 Diff" }).click();
  await expect(deleted.locator(".pr-diff-line.del")).toContainText(".old");
  await deleted.getByRole("button", { name: "收起 Diff" }).click();

  const opened = studio.app.waitForEvent("window");
  await file.getByRole("link", { name: changedFile }).click();
  const viewer = await opened;
  await expect(viewer.getByTestId("viewer-name")).toHaveText(changedFile);
  await viewer.close();

  await page.getByTestId("approval").filter({ hasText: "review-checkpoint" }).getByRole("button", { name: "批准" }).click();
  await expect(lastAgent(page)).toHaveText("这轮验证结束。", { timeout: 20_000 });
  await page.reload();
  const fold = turn.getByTestId("turn-fold");
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(fold).toHaveText(/^已完成，用时 /);
  await expect(fold).toContainText("1 次失败");
  await expect(toggle).toHaveText("任务 2/4");
  await expect(card.getByRole("list")).toBeHidden();
  await fold.click();
  await expect(processToggle).toHaveAttribute("aria-expanded", "false");
  await expect(processToggle).toContainText("用时");
  await expect(processToggle.locator(".pg-latest")).toHaveCount(0);
  await screenshot(studio.app, "studio", "chat-process-finished", page);
  await processToggle.click();
  await expect(orderedRows).toHaveText([new RegExp(firstThought), /任务 2\/4/, new RegExp(secondThought), /work-log\.css.*unused\.css/]);
  await expect(card.getByRole("img", { name: "未完成" })).toBeVisible();
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await fold.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.mouse.move(1, 1);
    await screenshot(studio.app, "studio", `chat-work-timeline-${theme}`, page);
  }

  await composer(page).fill("继续这份清单");
  await composer(page).press("Enter");
  const stopped = page.getByTestId("turn").last();
  await expect(stopped.getByRole("button", { name: /任务 1\/4/ })).toBeVisible();
  await page.getByRole("button", { name: "打断" }).click();
  await expect(stopped.getByTestId("turn-fold")).toHaveText("已停止");
  await expect(stopped.getByTestId("execution-plan").getByRole("img", { name: "未完成" })).toBeVisible();

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "界面");
  await dialog.getByRole("radio", { name: "完全展开" }).click();
  await page.keyboard.press("Escape");
  await expect(group).toHaveCount(0);
  await expect(turn.getByTestId("process-fold")).toHaveCount(0);
  await expect(orderedRows).toHaveText([new RegExp(firstThought), /任务 2\/4/, new RegExp(secondThought), /work-log\.css.*unused\.css/]);
});

test("carries the latest checklist across replies, reload, replacement and clear", async () => {
  test.setTimeout(90_000);
  let round = 0;
  const replies = ["已整理需要验证的项目。", "还剩一次回归测试。", "可以在测试环境验证。", "回归测试已通过。", "结果已记录。", "已清空清单。", "没有新的计划。"];
  planServer = await startFakeAppServer({
    defaultProvider: "amo-mock",
    defaultModel: "mock-model",
    async script(ctx) {
      round++;
      if (round === 1) ctx.notify("turn/plan/updated", { explanation: null, plan: [{ step: "确认影响范围", status: "completed" }, { step: "运行回归测试", status: "inProgress" }] });
      if (round === 4) {
        await ctx.command("echo before-update", { approval: true });
        ctx.notify("turn/plan/updated", { explanation: null, plan: [{ step: "验证修复", status: "completed" }] });
      }
      if (round === 6) ctx.notify("turn/plan/updated", { explanation: null, plan: [] });
      await ctx.agentMessage(replies[round - 1]!);
    },
  });
  studio = await launchWithAppServer(planServer);
  const { page } = studio;
  await openTask(studio, "整理验证清单");
  const send = async (text: string, index: number) => {
    await composer(page).fill(text);
    await composer(page).press("Enter");
    await expect(lastAgent(page)).toHaveText(replies[index]!, { timeout: 15_000 });
  };
  const card = page.getByTestId("execution-plan");
  await expect(lastAgent(page)).toHaveText(replies[0]!, { timeout: 15_000 });
  await send("还有哪些没完成？", 1);
  await send("在哪里验证？", 2);
  await page.reload();
  await expect(card.getByRole("button")).toHaveText(/历史清单 1\/2.*本轮未更新/);
  await expect(card.locator("time")).toBeVisible();
  expect(await card.evaluate(el => el.nextElementSibling?.matches('[data-testid="turn"]'))).toBe(true);
  await card.getByRole("button").click();
  await expect(card.getByRole("img", { name: "未完成" })).toBeVisible();
  await expect(card.locator('[aria-current="step"]')).toHaveCount(0);
  await screenshot(studio.app, "studio", "chat-recent-checklist", page);
  await composer(page).fill("验证修复");
  await composer(page).press("Enter");
  const approval = page.getByTestId("approval").filter({ hasText: "before-update" });
  await expect(approval).toBeVisible();
  await expect(card.getByRole("button")).toHaveText(/历史清单 1\/2.*本轮未更新/);
  await expect(card.locator('[aria-current="step"]')).toHaveCount(0);
  await screenshot(studio.app, "studio", "chat-history-before-update", page);
  await approval.getByRole("button", { name: "批准" }).click();
  await expect(lastAgent(page)).toHaveText(replies[3]!);
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("button")).toHaveText("任务 1/1");
  await send("记录结果", 4);
  // Once the checklist is 100% completed, it no longer carries over into subsequent turns.
  await expect(card).toHaveCount(0);
  await send("清空清单", 5);
  await expect(card).toHaveCount(0);
  await send("再确认一下", 6);
  await expect(card).toHaveCount(0);
});

for (const planned of [true, false]) test(`controls all process groups without hiding approval, replies or failures (plan=${planned})`, async () => {
  planServer = await startFakeAppServer({
    defaultProvider: "amo-mock", defaultModel: "mock-model",
    async script(ctx) {
      if (planned) {
        ctx.item({ type: "reasoning", id: ctx.turn.id + "early", summary: ["清单之前的思考"] });
        ctx.notify("turn/plan/updated", { explanation: null, plan: [{ step: "检查", status: "inProgress" }, { step: "验证", status: "pending" }] });
      }
      const command = (id: string, command: string, aggregatedOutput: string) => ctx.item(
        { type: "commandExecution", id: ctx.turn.id + id, command, cwd: ctx.thread.cwd, status: "inProgress" },
        { status: "failed", exitCode: 1, aggregatedOutput, durationMs: 200 });
      command("search", "rg missing src", "");
      await ctx.agentMessage("搜索结束，开始验证。");
      command("validation", "npm test", "error TS2345");
      command("filter", "Get-Content log; rg pattern log", "日志片段");
      await ctx.command("echo confirm", { approval: true });
      await ctx.requestUserInput([{ id: "scope", header: "范围", question: "验证哪个范围？", isOther: false, isSecret: false, options: null }]);
      await ctx.agentMessage("验证结束。");
    },
  });
  studio = await launchWithAppServer(planServer);
  const { page } = studio;
  await openTask(studio, "检查执行过程");
  const turn = page.getByTestId("turn").first();
  const outer = turn.getByTestId("process-fold");
  const heads = turn.locator(".pg-plan-head, .pg-head");
  const shot = planned ? "chat-process-all" : "chat-process-no-plan";
  await expect(outer).toContainText(planned ? "3 段" : "2 段", { timeout: 20_000 });
  await expect(heads).toHaveCount(2);
  if (planned) {
    await expect(heads).toHaveText([/1 次工具调用.*1 次无匹配/, /1 次失败.*1 次查询退出码 1/]);
    await expect(turn.getByTestId("reasoning")).toBeVisible();
  }
  await heads.first().click();
  await heads.last().click();
  await screenshot(studio.app, "studio", shot + "-open", page);
  await expect(page.locator(".pr-tool .pr-note.failed")).toHaveCount(1);
  await expect(page.locator(".pr-tool .pr-note.no-match")).toHaveText("无匹配");
  await expect(page.locator(".pr-tool:has(.pr-note.no-match)")).not.toHaveAttribute("data-bot-surface");
  await expect(page.locator(".pr-tool:has(.pr-note.failed)")).toHaveAttribute("data-bot-surface", "");
  await expect(page.locator(".pr-tool .pr-note.query-exit")).toHaveText("查询退出码 1");
  await heads.first().click();
  await expect(heads.first()).toHaveAttribute("aria-expanded", "false");
  await expect(heads.last()).toHaveAttribute("aria-expanded", "true");
  await outer.click();
  await expect(outer).toHaveAttribute("aria-expanded", "false");
  await expect(outer).toContainText("1 次失败");
  await expect(outer).toContainText("1 次无匹配");
  await expect(outer).toContainText("1 次查询退出码 1");
  await expect(heads).toHaveCount(0);
  await expect(turn.getByTestId("tool")).toHaveCount(0);
  await expect(turn.getByTestId("reasoning")).toHaveCount(0);
  await expect(turn.getByTestId("msg-user")).toContainText("检查执行过程");
  await expect(page.getByText("搜索结束，开始验证。")).toBeVisible();
  if (planned) await expect(page.getByTestId("execution-plan").getByRole("list")).toBeVisible();
  await screenshot(studio.app, "studio", shot, page);
  await outer.click();
  await expect(heads.first()).toHaveAttribute("aria-expanded", "false");
  await expect(heads.last()).toHaveAttribute("aria-expanded", "true");
  if (planned) await expect(turn.getByTestId("reasoning")).toBeVisible();
  await outer.click();
  await page.getByTestId("approval").getByRole("button", { name: "批准" }).click();
  const question = page.getByTestId("question-card");
  const record = turn.getByTestId("question-record");
  await expect(record).toHaveAttribute("data-state", "pending");
  await expect(outer).toHaveAttribute("aria-expanded", "false");
  await expect(heads).toHaveCount(0);
  await question.getByRole("textbox").fill("本轮修改");
  await question.getByRole("button", { name: "提交" }).click();
  await expect(record).toHaveAttribute("data-state", "answered");
  await expect(record).toContainText("本轮修改");
  await expect(lastAgent(page)).toHaveText("验证结束。");
  const fold = turn.getByTestId("turn-fold");
  if (await fold.getAttribute("aria-expanded") === "false") await fold.click();
  await expect(outer).toHaveAttribute("aria-expanded", "false");
  await expect(turn.getByTestId("approval")).toContainText("confirm");
  await expect(record).toBeVisible();
  await expect(lastAgent(page)).toBeVisible();
  await screenshot(studio.app, "studio", shot + "-answered", page);
});

test("shows a plan sent as an ordinary assistant message", async () => {
  const markdown = "```amo-plan\n✓ 确认当前会话缺少原生计划工具\n✓ 接入会话消息里的步骤清单\n✓ 验证同一张卡片实时更新\n✓ 核对这条会话的记录\n```";
  studio = await launchStudio({ transcriptView: "standard", mockScript: () => ({ kind: "text", text: markdown }) });
  const { page } = studio;
  const { session } = await openTask(studio, "发送一张执行计划");
  const card = page.getByTestId("execution-plan");
  const toggle = card.getByRole("button", { name: "任务 4/4" });
  await expect(page.getByTestId("turn-fold")).toHaveAttribute("aria-expanded", "false", { timeout: 30_000 });
  await expect(toggle).toBeVisible();
  await expect(card.getByRole("list")).toBeHidden();
  await toggle.click();
  await expect(card.getByRole("img", { name: "已完成" })).toHaveCount(4);
  const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ type: "agent", markdown })]));
  await screenshot(studio.app, "studio", "chat-execution-plan-message", page);
});

test("approves and declines commands from the approval card", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, "[[shell: cmd /c echo e2e-approved]]");

  const card = page.getByTestId("approval").first();
  await expect(card).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
  await expect(card).toContainText("cmd /c echo e2e-approved");
  const status = page.getByTestId("run-status");
  await expect(status).toContainText("等待你的确认");
  await expect(status.locator(".run-bot")).toBeVisible();
  await expect(status.locator(".card-runner")).toHaveCount(0);
  await expect(page.getByTestId("needs-you")).toHaveText(/需要你 1/);
  await card.getByRole("button", { name: "批准" }).click();
  await expect(card).toHaveAttribute("data-state", "accepted");
  await expect(card).toContainText("已批准");
  await expect(lastAgent(page)).toContainText("MOCK-DONE", { timeout: 30_000 });
  const tool = page.getByTestId("tool").first();
  await expect(tool).toHaveAttribute("data-status", "completed");
  await tool.getByRole("button").click();
  await expect(tool).toContainText("e2e-approved");
  await expect(page.getByTestId("needs-you")).toHaveCount(0);

  await composer(page).fill("[[shell: cmd /c echo e2e-declined]]");
  await composer(page).press("Enter");
  const second = page.getByTestId("approval").nth(1);
  await expect(second).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
  await second.getByRole("button", { name: "拒绝" }).click();
  await expect(second).toContainText("已拒绝");
  await expect(page.getByTestId("tool").nth(1)).toHaveAttribute("data-status", "declined", { timeout: 30_000 });
  await screenshot(studio.app, "stage-1", "S1-11c-approval", page);
});

test("steers a running reply and interrupts another", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, "[[slow]]");

  // The default is to queue, with a per-message shortcut to insert into the running turn instead.
  await expect(page.getByRole("button", { name: "排队" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "打断" })).toBeVisible();
  await composer(page).fill("补充一句");
  const sent = page.waitForResponse((res) => res.url().endsWith("/messages") && res.request().method() === "POST");
  await composer(page).press("Control+Shift+Enter");
  expect(await (await sent).json()).toMatchObject({ mode: "steer" });
  // Codex delivers steered input at the next sampling boundary, i.e. after the current (slow) model response.
  await expect(page.getByTestId("msg-user").filter({ hasText: "补充一句" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 30_000 });
  await expect(lastAgent(page)).toContainText("MOCK: 补充一句");

  await composer(page).fill("[[slow]]");
  await composer(page).press("Enter");
  await expect(page.getByRole("button", { name: "打断" })).toBeVisible({ timeout: 30_000 });
  await expect(lastAgent(page)).toContainText("slow");
  // 问题 #16 (2026-11-03): until the turn has stopped (held here, as a real one can take seconds) the button greys and
  // the composer says it is stopping.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/interrupt", async (route) => (await held, route.continue()));
  await page.getByRole("button", { name: "打断" }).click();
  await expect(page.getByRole("button", { name: "正在停止" })).toBeDisabled();
  await expect(page.locator(".composer-hint")).toContainText("正在停止…");
  await screenshot(studio.app, "stage-1", "S1-12-stopping", page);
  release();
  await expect(page.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "打断" })).toHaveCount(0);
  // A reply had come back: the message stays sent.
  await expect(composer(page)).toHaveText("");

  // 停止 before anything came back (2026-10-28): the message goes back into the composer to be reworded.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await composer(page).fill("改一下掉落表 [[wait]]");
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveText("");
  await expect(page.getByRole("button", { name: "打断" })).toBeVisible({ timeout: 30_000 });
  const status = page.getByTestId("run-status");
  const runner = status.locator(".card-runner");
  await expect(status.locator(".run-text")).toHaveText(/^正在工作，用时/);
  await expect(runner).toBeVisible();
  await expect(runner).toHaveAttribute("data-skin", "default");
  await expect(runner).toHaveCSS("animation-name", "card-runner-frames");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(studio.app, "studio", "chat-runner-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(studio.app, "studio", "chat-runner-light", page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(runner).toHaveCSS("animation-name", "none");
  await expect(runner).toBeVisible();
  await page.getByRole("button", { name: "打断" }).click();
  await expect(composer(page)).toHaveText("改一下掉落表 [[wait]]");
  await expect(page.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 30_000 });
  await expect(status).toHaveCount(0);
});

test("the chat runner can animate while Windows has animations off", async () => {
  studio = await launchStudio({
    claudeMockScript: (req) => req.tools.length ? { kind: "text", text: "running ".repeat(200), chunks: 200, delayMs: 200 } : { kind: "text", text: "runner" },
  });
  const { app, page } = studio;
  await page.emulateMedia({ reducedMotion: "reduce" });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-runner-motion") });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "会话工作动画",
    workspaceId: ws.id,
    firstSession: { profileId: "claude-mock", text: "[[slow]]" },
  });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  const status = page.getByTestId("run-status");
  const runner = status.locator(".card-runner");
  await expect(status.locator(".run-text")).toContainText("正在工作");
  await expect(runner).toBeVisible();
  await expect(runner).toHaveAttribute("data-skin", "claude");
  await expect(runner).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(runner).toHaveCSS("animation-name", "card-runner-frames");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(runner).toHaveCSS("animation-name", "none");

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(dialog, "外观皮肤");
  await expect(dialog.getByLabel("HDR 显示（scRGB）")).toBeVisible();
  await expect(dialog.getByText(/工作状态小人|Focus 桌宠/)).toHaveCount(0);
  await screenshot(app, "studio", "interface-hdr", page);
  await applySkinOption(dialog, "小人：跟随系统", "小人：始终播放");
  await screenshot(app, "studio", "chat-runner-motion-settings", page);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(runner).toHaveCSS("animation-name", "card-runner-frames");
  await expect(status.locator(".run-text")).toHaveCSS("animation-name", "none");
  const firstPose = await runner.evaluate((el) => getComputedStyle(el).backgroundPositionX);
  await expect.poll(() => runner.evaluate((el) => getComputedStyle(el).backgroundPositionX)).not.toBe(firstPose);
  await screenshot(app, "studio", "chat-runner-motion-playing", page);

  await page.reload();
  await expect(runner).toHaveCSS("animation-name", "card-runner-frames");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await applySkinOption(dialog, "小人：始终播放", "小人：跟随系统");
  await page.keyboard.press("Escape");
  await expect(runner).toHaveCSS("animation-name", "none");
  await studio.api("POST", `/api/sessions/${session.id}/interrupt`, {});
  await expect(status).toHaveCount(0);
});

test("input settings keep follow-ups in separate Codex turns and allow Enter to make a newline", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const { session } = await openTask(studio, "[[shell: cmd /c echo first-turn]]");
  const approvals = page.getByTestId("approval");
  await expect(approvals.first()).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(dialog, "界面");
  const enter = dialog.getByLabel("发送与开始快捷键");
  const followup = dialog.getByLabel("后续消息处理方式");
  await expect(followup).toHaveValue("queue");
  await enter.selectOption("newline-shift");
  await applyDefaultSkin(dialog, "dark");
  await selectSettingsPage(dialog, "对话与快捷键");
  await screenshot(app, "studio", "input-settings-dark", page);
  await applyDefaultSkin(dialog, "light");
  await selectSettingsPage(dialog, "对话与快捷键");
  await screenshot(app, "studio", "input-settings-light", page);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const input = composer(page);
  await input.fill("第一条跟进");
  await input.press("End");
  await input.press("Enter");
  await input.pressSequentially(" [[shell: cmd /c echo second-turn]]");
  await input.press("Control+Enter");
  await input.fill("第二条跟进");
  await page.getByRole("button", { name: "排队", exact: true }).click();
  const items = () => studio!.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
  const pending = page.getByTestId("queued-message");
  await expect(pending).toHaveCount(2);
  const before = await items();
  expect(before.filter((item) => item.type === "user" && item.delivery === "held").map((item) => item.type === "user" && item.text)).toEqual([
    "第一条跟进\n [[shell: cmd /c echo second-turn]]", "第二条跟进",
  ]);
  await screenshot(app, "studio", "queued-followups", page);
  await approvals.first().getByRole("button", { name: "批准" }).click();
  await expect(approvals.nth(1)).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
  await expect(approvals.nth(1)).toContainText("second-turn");
  await expect(pending).toHaveCount(1);
  expect((await items()).filter((item) => item.type === "user" && item.delivery === "held")).toMatchObject([{ type: "user", text: "第二条跟进" }]);
  await approvals.nth(1).getByRole("button", { name: "批准" }).click();
  await expect(lastAgent(page)).toContainText("MOCK: 第二条跟进", { timeout: 30_000 });
  const turns = (await items()).filter((item) => item.type === "turn");
  expect(turns).toHaveLength(3);

  await page.reload();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await selectSettingsPage(dialog, "界面");
  await expect(enter).toHaveValue("newline-shift");
});

test("numbered lists continue only on a composer line break", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await openTask(studio, "你好");
  await expect(lastAgent(page)).toContainText("MOCK: 你好", { timeout: 30_000 });
  const input = composer(page);
  const first = "1. First item";
  const second = `${first}\n2. Second item`;
  await input.fill(first);
  await input.press("End");
  await input.press("Shift+Enter");
  await expect(input).toHaveJSProperty("textContent", `${first}\n2. `);
  await input.pressSequentially("Second item");
  await input.press("Shift+Enter");
  await expect(input).toHaveJSProperty("textContent", `${second}\n3. `);
  await screenshot(app, "studio", "composer-numbered-list", page);
  await input.press("Control+Z");
  await expect(input).toHaveJSProperty("textContent", second);
  await input.press("Control+Shift+Z");
  await input.press("Shift+Enter");
  await expect(input).toHaveJSProperty("textContent", `${second}\n`);
  await input.pressSequentially("3.14 is a decimal");
  await input.press("Shift+Enter");
  await expect(input).toHaveJSProperty("textContent", `${second}\n3.14 is a decimal\n`);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "界面");
  await settings.getByLabel("发送与开始快捷键").selectOption("newline-shift");
  await page.keyboard.press("Escape");
  await input.fill("9. Ninth item");
  await input.press("End");
  await input.press("Enter");
  await expect(input).toHaveJSProperty("textContent", "9. Ninth item\n10. ");
  await input.pressSequentially("Tenth item");
  const sent = page.waitForRequest((req) => req.url().endsWith("/messages") && req.method() === "POST");
  await input.press("Control+Enter");
  expect((await sent).postDataJSON()).toMatchObject({ text: "9. Ninth item\n10. Tenth item" });
});

test("the newline shortcut swaps the chat send key and cannot collide with filing a task", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await openTask(studio, "你好");
  await expect(lastAgent(page)).toContainText("MOCK: 你好", { timeout: 30_000 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "界面");
  const todo = settings.getByLabel("放进待办快捷键");
  const enter = settings.getByLabel("发送与开始快捷键");
  await expect(settings.getByLabel("换行快捷键", { exact: true })).toHaveCount(0);
  await expect(enter).toHaveValue("send-shift");
  await expect(enter.locator("option")).toHaveCount(6);
  await todo.selectOption("ctrl");
  const available = enter.locator("option:not(:disabled)");
  await expect(available).toHaveCount(1);
  await expect(available).toHaveAttribute("value", "send-shift");
  await todo.selectOption("alt");
  await enter.selectOption("newline-ctrl");
  await expect(todo.locator('option[value="ctrl"]')).toHaveJSProperty("disabled", true);
  await expect(enter.locator("option:checked")).toHaveText("Shift+Enter 发送，Enter 或 Ctrl+Enter 换行");
  await todo.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "composer-shortcuts-combined", page);
  await page.keyboard.press("Escape");

  const input = composer(page);
  await expect(input).toHaveAttribute("data-placeholder", /Shift\+Enter 发送，Enter 或 Ctrl\+Enter 换行/);
  await input.fill("1. First");
  await input.press("End");
  await input.press("Control+Enter");
  await expect(input).toHaveJSProperty("textContent", "1. First\n2. ");
  await input.pressSequentially("Second");
  const sent = page.waitForRequest((req) => req.url().endsWith("/messages") && req.method() === "POST");
  await input.press("Shift+Enter");
  expect((await sent).postDataJSON()).toMatchObject({ text: "1. First\n2. Second" });

  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "alpha");
  const draft = page.getByLabel("第一句话");
  await draft.fill("1. New task");
  await draft.press("End");
  await expect(page.getByTestId("draft-start").locator("kbd")).toHaveText("Shift+Enter");
  await draft.press("Enter");
  await expect(draft).toHaveJSProperty("textContent", "1. New task\n2. ");
  await draft.pressSequentially("Follow-up");
  await draft.press("Control+Enter");
  await expect(draft).toHaveJSProperty("textContent", "1. New task\n2. Follow-up\n3. ");
  await draft.press("Enter"); // Finish the numbered list.
  await draft.pressSequentially("Done");
  await screenshot(app, "studio", "newtask-start-shortcut", page);
  await draft.press("Shift+Enter");
  await expect(draft).toHaveCount(0);
  await expect(page.getByTestId("msg-user").last()).toContainText("Done");
});

test("a message the Host does not answer: 正在发送… after a few seconds, its text back in the composer after 30", async () => {
  test.setTimeout(120_000);
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, "你好");
  await expect(lastAgent(page)).toContainText("MOCK: 你好", { timeout: 60_000 });
  // 2026-11-05: one sent right after 停止 never came back — no row, no error, the composer already empty.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions/*/messages", async (route) => (await held, route.continue()));
  await composer(page).fill("这条卡住了");
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveText("");
  await expect(page.locator(".composer-hint")).toHaveText("正在发送…", { timeout: 10_000 });
  await screenshot(studio.app, "studio", "send-slow", page);
  await expect(composer(page)).toHaveText("这条卡住了", { timeout: 40_000 });
  await expect(page.getByText(/Host 还没回应：文字放回了输入框/)).toBeVisible();
  await expect(page.locator(".composer-hint")).not.toContainText("正在发送");
  await screenshot(studio.app, "studio", "send-given-up", page);
  // It went in after all: the row shows, and the composer keeps the text (the person decides).
  release();
  await expect(page.getByTestId("msg-user").filter({ hasText: "这条卡住了" })).toBeVisible({ timeout: 30_000 });
  await expect(composer(page)).toHaveText("这条卡住了");
});

test("shows a subagent under its parent and jumps to it", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await openTask(studio, "[[spawn: explorer: list call sites]]");

  const sub = page.getByTestId("msg-subagent");
  await expect(sub).toContainText("/root/explorer", { timeout: 30_000 });
  const rows = page.getByTestId("session-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute("data-kind", "sub");
  await expect(rows.nth(1)).toHaveAttribute("data-depth", "1");
  await expect(rows.nth(1)).toContainText("explorer");
  await screenshot(studio.app, "stage-1", "S1-11c-subagent", page);

  await sub.getByRole("button", { name: "查看" }).click();
  await expect(page.getByTestId("thread-head")).toContainText("explorer");
  await expect(lastAgent(page)).toContainText("MOCK-SUB: /root/explorer");
});
