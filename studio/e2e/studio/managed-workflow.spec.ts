import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { CanvasDoc, DecisionRequest, Session, SessionItem, StateSnapshot, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { acceptMockResult, capture, firstSession, items, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { expectDraftProject, fillDraftTitle } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=studio@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();

test("coordinator progress stays local while formal delivery still wakes the upstream lead", async () => {
  studio = await launchStudio();
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("coordinator-progress") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "进度通知", workspaceIds: [ws.id] });
  const create = (title: string, managerTaskId?: string) => studio!.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title, workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", managerTaskId, firstSession: { profileId: "codex-mock", text: "已派工，等待下级交付。" } });
  const items = (id: string) => studio!.api<SessionItem[]>("GET", `/api/sessions/${id}/items`);
  const settled = async (id: string, turns: number) => {
    await expect.poll(async () => (await items(id)).filter((i) => i.type === "turn" && i.state === "completed").length).toBe(turns);
    await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === id)?.status).toMatch(/idle|completed/);
  };
  const top = await create("总主控");
  await settled(top.session.id, 1);
  for (const title of ["开发主控", "测试主控"]) {
    const middle = await create(title, top.task.id);
    await settled(middle.session.id, 1);
    for (let turn = 2; turn <= 3; turn++) {
      await studio.api("POST", `/api/sessions/${middle.session.id}/messages`, { text: "普通进度：继续等下级交付。" });
      await settled(middle.session.id, turn);
    }
    expect((await items(middle.session.id)).filter((i) => i.type === "agent")).toHaveLength(3);
  }
  // Give an erroneous automatic dispatch time to start its extra turn before checking absence.
  await studio.page.waitForTimeout(1000);
  expect((await items(top.session.id)).filter((i) => i.type === "turn")).toHaveLength(1);
  expect((await items(top.session.id)).filter((i) => i.type === "user" && i.text.includes("【下级任务本轮状态】"))).toHaveLength(0);
  const middle = (await studio.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.title === "开发主控")!;
  const middleSession = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.taskId === middle.id)!;
  const result = await studio.api<TaskResult>("POST", `/api/tasks/${middle.id}/workflow/submit`, { sessionId: middleSession.id, summary: "开发交付", verification: "隔离验证通过",
    acceptanceChecks: [{ criterion: "已完成三轮工作", status: "verified", detail: "开发主控三轮均已结束，普通进度未唤醒总主控。" }] });
  await settled(top.session.id, 2);
  expect((await items(top.session.id)).some((i) => i.type === "user" && i.text.includes(result.id))).toBe(true);
});

test("a lead must inspect missing evidence before acceptance and can reopen one check without fetching the others", async () => {
  let phase = 0;
  const outputs: string[] = [];
  studio = await launchStudio({ mockScript: req => {
    if (!req.lastUserText.includes("【下级任务提交交付】")) return { kind: "text", text: "等待核对。" };
    const resultId = /"resultId":"([^"]+)"/.exec(req.lastUserText)?.[1];
    const call = (tool: string, args: object) => defaultScript({ ...req, afterToolOutput: false, lastUserText: `[[mcp: ${tool} ${JSON.stringify({ resultId, ...args })}]]` });
    if (req.afterToolOutput) outputs.push(req.lastTool?.output ?? "");
    switch (phase++) {
      case 0: return call("task_read_result", {});
      case 1: return call("task_review_result", { accept: true, review: "尝试只依据预览通过" });
      case 2: return call("task_read_result", { section: "check", checkIndex: 2 });
      case 3: return call("task_read_result", { section: "check", checkIndex: 2 });
      case 4: return call("task_review_result", { accept: true, review: "已核对第二项完整证据" });
      default: return { kind: "text", text: "核对完毕。" };
    }
  } });
  const own = studio;
  const ws = await own.api<Workspace>("POST", "/api/workspaces", { path: own.workspace("scoped-evidence") });
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "逐项验证", workspaceIds: [ws.id] });
  const create = (title: string, managerTaskId?: string) => own.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", managerTaskId, firstSession: { profileId: "codex-mock", text: "开始任务" },
  });
  const root = await create("验收主控");
  const child = await create("分组交付", root.task.id);
  for (const row of [root, child]) await expect.poll(async () => (await items(own, row.session.id)).filter(i => i.type === "turn").at(-1)?.state).toBe("completed");
  const result = await own.api<TaskResult>("POST", `/api/tasks/${child.task.id}/workflow/submit`, { sessionId: child.session.id, summary: "检查完成", verification: "两个入口都已检查",
    acceptanceChecks: [{ criterion: "首项", status: "verified", detail: "独立首项" }, { criterion: "末项", status: "verified", detail: "核对记录。".repeat(300) + "第二项完整结论" }] });
  await expect.poll(() => outputs.length, { timeout: 30_000 }).toBe(5);
  expect(outputs[0]).toContain("独立首项");
  expect(outputs[0]).toContain("check:2");
  expect(outputs[0]).not.toContain("第二项完整结论");
  expect(outputs[1]).toContain("尚未读齐");
  expect(outputs[1]).toContain("checkIndex");
  expect(outputs[2]).toContain("第二项完整结论");
  expect(outputs[2]).not.toContain("独立首项");
  expect(outputs[3]).toContain("alreadyProvided");
  expect(outputs[3]).not.toContain("第二项完整结论");
  expect(await resultIn(own, child.task.id, "accepted", 15_000)).toMatchObject({ id: result.id, review: "已核对第二项完整证据" });
});

test("a local lead created from the new-task form dispatches work and delivers it for user review", async ({}, info) => {
  studio = await launchStudio();
  const own = studio;
  const { page, app } = own;
  const ws = await project(own, "managed-workflow");
  const original = git(ws.path, "branch", "--show-current");
  const originalHead = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", "-qc", "feature/lead-start");
  git(ws.path, "commit", "-qm", "Lead starting point", "--allow-empty");
  const selectedHead = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", "-q", original);
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "投币小游戏", workspaceIds: [ws.id] });
  const title = "投币小游戏音效验收";
  const soundTitle = "投币音效";
  const plan = { summary: "分配投币音效制作", tasks: [{ key: "sound", title: soundTitle, firstMessage: "准备一声投币提示音，完成验证后提交交付。" }] };
  const command = (tool: string, args: object) => `[[mcp: ${tool} ${JSON.stringify(args)}]]`;
  const settled = async (sessionId: string) => {
    await expect.poll(async () => (await snapshot(own)).sessions.find((session) => session.id === sessionId)?.status).toMatch(/idle|completed/);
  };

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
  await expectDraftProject(page, ws.name);
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  const name = await fillDraftTitle(page, title);
  // Opening the name drawer focuses it on the next animation frame. Switch editors with a real click.
  const message = page.getByLabel("第一句话");
  await message.click();
  await message.fill("组织制作投币提示音，验收后汇总交付。");
  await expect(name).toHaveValue(title);
  await expect(message).toContainText("组织制作投币提示音，验收后汇总交付。");
  await page.getByTestId("draft-lead").check();
  await expect(page.getByTestId("draft-lead-permission")).toContainText("协调与验收");
  await page.getByTestId("draft-personal-review").check();
  // 总主控的共享执行树 (2026-12-02): on by default for a Git project, shown as an active worktree pill with confirmation dialog.
  const worktreeBtn = page.getByTestId("draft-worktree-open");
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "true");
  await expect(worktreeBtn).toContainText("独立工作树");
  await worktreeBtn.click();
  await expect(page.getByTestId("draft-lead-worktree")).toBeChecked();
  const branches = page.getByTestId("draft-worktree-dialog");
  await expect(branches.getByRole("radio", { name: original, exact: true })).toBeChecked();
  await branches.getByText("feature/lead-start", { exact: true }).click();
  await expect(branches.getByRole("radio", { name: "feature/lead-start" })).toBeChecked();
  const checkout = branches.getByRole("radiogroup", { name: "检出方式" });
  await expect(checkout.getByRole("radio", { name: "跟随设置" })).toBeChecked();
  await checkout.getByRole("radio", { name: "按需检出" }).check();
  await branches.getByRole("button", { name: "应用" }).click();
  await worktreeBtn.click();
  await expect(checkout.getByRole("radio", { name: "按需检出" })).toBeChecked();
  await screenshot(app, "studio", "checkout-mode-lead", page);
  await capture(own, info, "newtask-lead-starting-branch");
  await branches.getByRole("button", { name: "应用" }).click();
  await expect(worktreeBtn).toContainText("feature/lead-start");
  await expect(page.getByText("机器人带队", { exact: true })).toHaveCount(0);
  await capture(own, info, "managed-workflow-new-local-lead");
  await page.getByTestId("draft-start").click();
  await expect(page.getByTestId("task-title")).toContainText(title);
  await expect(page.getByTestId("task-lead")).toBeVisible();
  const root = (await snapshot(own)).tasks.find((task) => task.title === title)!;
  expect(root).toMatchObject({ lead: true, leadMode: "local", topicId: topic.id, workspaceId: ws.id });
  expect(root.botLead).toBeUndefined();
  const rootSession = await firstSession(own, root.id);
  expect(rootSession).toMatchObject({ profileId: "codex-mock", options: { permission: "read-only" } });
  expect(rootSession.cwd).not.toBe(ws.path);
  expect(git(rootSession.cwd!, "rev-parse", "HEAD")).toBe(selectedHead);
  expect(git(rootSession.cwd!, "config", "--bool", "core.sparseCheckout")).toBe("true");
  expect(git(ws.path, "rev-parse", "HEAD")).toBe(originalHead);
  expect(rootSession.botLeadTerm).toBeUndefined();
  expect(rootSession.cwd).toMatch(/[\\/]worktree$/);
  await expect(page.getByTestId("env-facts")).toContainText("执行树");
  await screenshot(app, "studio", "managed-workflow-lead-tree", page);
  await settled(rootSession.id);
  await submitMessage(own, rootSession.id, command("task_plan_propose", plan));

  const findSound = async () => (await snapshot(own)).tasks.find((task) => task.managerTaskId === root.id && task.title === soundTitle);
  await expect.poll(findSound, { timeout: 30_000 }).toBeTruthy();
  const sound = (await findSound())!;
  const formalCards = (await own.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`)).nodes.flatMap((node) => node.kind === "task" ? [node.taskId] : []);
  expect(formalCards).toEqual(expect.arrayContaining([root.id, sound.id]));
  const soundSession = await firstSession(own, sound.id);
  expect(soundSession.cwd).toBe(rootSession.cwd);
  await settled(soundSession.id);
  const resultInput = { summary: "已准备投币提示音", verification: "教学验证：确认音效名称、触发时机及播放次数。", acceptanceChecks: [{ criterion: "投币提示音约定", status: "verified", detail: "教学验证：确认音效名称、触发时机及播放次数。" },
    { criterion: "耳机试听", status: "unverified", detail: "附加试听未安排，不属于本次命名验收。" }] };
  await submitMessage(own, soundSession.id, command("task_submit_result", resultInput));
  const result = await resultIn(own, sound.id, "submitted", 30_000);
  await expect.poll(async () => (await items(own, rootSession.id)).some((item) => item.type === "user" && item.text.includes(result.id))).toBe(true);
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
  await expect(page.getByTestId("task-workflow")).toBeVisible();
  await expect(page.getByRole("list", { name: "主控内部派工" })).toContainText(soundTitle);
  const delivery = page.getByTestId("workflow-result").filter({ hasText: soundTitle });
  await expect(delivery).toHaveAttribute("data-state", "submitted");
  await delivery.locator("summary").first().click();
  await expect(delivery).toContainText("教学验证");
  const originalRequest = delivery.getByTestId("assignment-history");
  await originalRequest.locator("summary").click();
  await expect(originalRequest).toContainText(plan.tasks[0]!.firstMessage);
  await delivery.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "managed-workflow-submitted", page);
  await settled(soundSession.id);
  await settled(rootSession.id);
  await acceptMockResult(own, rootSession.id, result.id, "投币音效命名与触发约定通过。");
  await expect(delivery).toHaveAttribute("data-state", "accepted");
  await expect(delivery).toContainText("投币音效命名与触发约定通过");
  await delivery.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "managed-workflow-accepted", page);

  await settled(rootSession.id);
  await submitMessage(own, rootSession.id, command("task_submit_result", { summary: "投币音效最终交付", verification: "直属执行任务已验收。", acceptanceChecks: [{ criterion: "投币音效汇总", status: "verified", detail: "直属执行任务已验收。" }] }));
  const final = await resultIn(own, root.id, "submitted", 30_000);
  await settled(rootSession.id);
  const rootDelivery = page.getByTestId("workflow-result").filter({ hasText: "投币音效最终交付" });
  await rootDelivery.locator("summary").first().click();
  await page.locator(".workflow-heading").getByText("验收交付").click();
  const source = page.getByTestId("delivery-check-source");
  await expect(source).toContainText("下级检查提醒");
  await expect(source).toContainText("未验证 · 耳机试听");
  await expect(source.getByText("查看检查来源")).toBeVisible();
  await screenshot(app, "studio", "review-check-source", page);
  await page.getByTestId("root-delivery-modal-accept").click();
  expect(await resultIn(own, root.id, "accepted", 30_000)).toMatchObject({ id: final.id, reviewedBy: "user" });
  expect((await snapshot(own)).sessions.filter((session) => session.taskId === root.id)).toHaveLength(1);
});

test("a local lead can start on a different branch in the project folder", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "lead-branch-in-place");
  const original = git(ws.path, "branch", "--show-current");
  const branch = "feature/in-place";
  git(ws.path, "branch", branch);
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "原目录切换分支", workspaceIds: [ws.id] });
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
  await expectDraftProject(page, ws.name);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  const title = "在项目原目录开始";
  await page.getByLabel("第一句话").fill(title);
  await page.getByTestId("draft-lead").check();

  const button = page.getByTestId("draft-worktree-open");
  const picker = page.getByTestId("draft-worktree-dialog");
  await button.click();
  await picker.getByText(branch, { exact: true }).click();
  await picker.getByTestId("draft-lead-worktree").uncheck();
  await expect(picker.getByRole("radiogroup", { name: "检出方式" })).toHaveCount(0);
  await expect(picker.getByRole("radio", { name: branch })).toBeChecked();
  await capture(studio, info, "newtask-lead-starting-branch-in-place");
  await picker.getByRole("button", { name: "应用" }).click();
  await expect(button).toContainText(branch);
  expect(git(ws.path, "branch", "--show-current")).toBe(original);

  await page.getByTestId("draft-start").click();
  await expect(page.getByTestId("task-title")).toContainText(title);
  const task = (await snapshot(studio)).tasks.find((row) => row.title === title)!;
  expect((await firstSession(studio, task.id)).cwd ?? ws.path).toBe(ws.path);
  expect(git(ws.path, "branch", "--show-current")).toBe(branch);
  expect(git(ws.path, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

test("routed business questions wait with the manager while unrelated person decisions stay visible", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("managed-decisions") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "音效决策", workspaceIds: [ws.id] });
  const root = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "游戏总主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: "整理音效任务的业务问题。" } });
  const worker = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "音效制作", workspaceId: ws.id, topicId: topic.id, managerTaskId: root.task.id, firstSession: { profileId: "codex-mock", text: '[[mcp: decision_request {"question":"投币音效用Q版还是写实？","options":["Q版","写实"]}]]' } });
  const decisions = () => studio!.api<DecisionRequest[]>("GET", "/api/decisions?state=open");
  await expect.poll(async () => (await decisions()).find((d) => d.taskId === worker.task.id)?.routedToTaskId, { timeout: 60_000 }).toBe(root.task.id);
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === worker.session.id)?.status).toMatch(/idle|completed/);
  const parentItems = await studio.api<SessionItem[]>("GET", `/api/sessions/${root.session.id}/items`);
  expect(parentItems.filter((i) => i.type === "user" && i.text.includes("【下级任务本轮状态】"))).toHaveLength(0);
  const child = page.getByTestId("task-card").filter({ hasText: "音效制作" });
  await expect(child.getByTestId("card-asks")).toHaveCount(0);
  await expect(page.getByTestId("needs-you")).toHaveCount(0);
  await page.getByTestId("task-card").filter({ hasText: "游戏总主控" }).click();
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
  await expect(page.getByTestId("workflow-decision")).toContainText("投币音效用Q版还是写实？");
  await expect(page.getByTestId("question-popup")).toHaveCount(0);
  await screenshot(app, "studio", "managed-workflow-business-question", page);
  await page.getByRole("button", { name: "关闭责任链" }).click();
  await page.getByRole("button", { name: "更多工具" }).click();
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-decision")).toHaveCount(0);
  await studio.api("POST", "/api/tasks", { title: "独立需求确认", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: '[[mcp: decision_request {"question":"独立任务需要用户决定是否导出？","options":["导出","保留"]}]]' } });
  await expect(focus.getByTestId("focus-decision")).toHaveCount(1);
  await expect(focus.getByTestId("focus-decision")).toContainText("独立任务需要用户决定是否导出？");
  await expect(focus.getByTestId("focus-decision")).not.toContainText("投币音效用Q版还是写实？");
  await screenshot(app, "studio", "managed-workflow-focus-routed", focus, "focus");
});
