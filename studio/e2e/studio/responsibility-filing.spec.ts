import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { firstSession, items, resultIn, snapshot, submitMessage, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

const report = (summary: string) => "[[mcp: task_submit_result " + JSON.stringify({
  summary, verification: "逐项检查了交付清单。", acceptanceChecks: [{ criterion: "交付清单", status: "verified", detail: "核对通过。" }],
}) + "]]";
const latest = async (studio: Studio, id: string) => (await workflow(studio, id)).results.filter(r => r.taskId === id).at(-1);
const lastTurn = async (studio: Studio, sessionId: string) => (await items(studio, sessionId)).filter(i => i.type === "turn").at(-1);
const room = (studio: Studio) => studio.page.getByTestId("responsibility-dialog");
const strict = (studio: Studio) => room(studio).getByRole("checkbox", { name: /需要我最终验收/ });
const card = (studio: Studio, task: Task) => studio.page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`);

test("archives an interrupted personal task without a delivery or signature", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await expect(page.locator(".board")).toBeVisible();
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("personal-archive") });
    const { task, session } = await studio.api<{task: Task; session: Session}>("POST", "/api/tasks", {
      workspaceId: ws.id, title: "中断后直接归档", requireUserReview: true, firstSession: { profileId: "codex-mock", text: "[[slow]]" },
    });
    await card(studio, task).click();
    await expect.poll(async () => (await lastTurn(studio, session.id))?.state).toBe("running");
    await page.getByRole("button", { name: "打断" }).click();
    await expect.poll(async () => (await lastTurn(studio, session.id))?.state).toBe("interrupted");
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status).toBe("idle");
    expect(await latest(studio, task.id)).toBeUndefined();
    await expect(page.getByTestId("thread-head").getByRole("button", { name: /归档/ })).toHaveCount(0);
    await expect(page.getByTestId("task-archive")).toHaveText("归档任务");
    await screenshot(studio.app, "studio", "personal-archive-interrupted", page);
    await page.getByTestId("task-archive").click();
    await expect(page.getByTestId("task-archived-dialog")).toHaveCount(0);
    await expect(page.getByTestId("task-archived-banner")).toBeVisible();
    await expect(page.getByTestId("toast")).toContainText("任务已归档");
    await screenshot(studio.app, "studio", "personal-archive-confirmed", page);
    await page.getByRole("button", { name: "返回看板" }).click();
    await expect(page.locator(".board")).toBeVisible();
    await expect(card(studio, task)).toHaveCount(0);
    await studio.api("POST", "/api/tasks/" + task.id + "/unarchive", {});
    await expect(card(studio, task)).toBeVisible();
    expect((await snapshot(studio)).tasks.find(t => t.id === task.id)).toMatchObject({ personalReview: true, column: "doing" });
    expect(await latest(studio, task.id)).toBeUndefined();
  } finally { await studio.close(); }
});

for (const mode of ["absolute", "relative"]) test("delivery summary opens the submitted HTML through the chat file viewer · " + mode, async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const dir = studio.workspace("delivery-links");
    const path = mode === "absolute" ? join(dir, "calculator.html").replaceAll("\\", "/") : "./calculator.html";
    writeFileSync(join(dir, "calculator.html"), "<!doctype html><title>计算器</title><p>计算器预览</p>");
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      workspaceId: ws.id, title: "计算器交付", requireUserReview: true,
      firstSession: { profileId: "codex-mock", text: report("[离线 HTML 计算器](" + path + ") 已完成。") },
    });
    await resultIn(studio, task.id, "submitted", 30000);
    await card(studio, task).click();
    await page.getByTestId("responsibility-open").click();
    await room(studio).getByRole("button", { name: "查看交付与验收" }).click();
    const dialog = page.getByTestId("root-delivery-review-dialog");
    const link = dialog.locator("a.file-link.md-link").filter({ hasText: "离线 HTML 计算器" }).first();
    await expect(link).toHaveAttribute("data-path", /calculator\.html$/);
    await screenshot(app, "studio", "delivery-summary-link-" + mode, page);
    const [viewer] = await Promise.all([app.waitForEvent("window", { timeout: 12000 }), link.click()]);
    await expect(viewer.getByTestId("viewer-rendered")).toHaveAttribute("data-kind", "html");
    await screenshot(app, "studio", "delivery-summary-viewer-" + mode, viewer, "viewer");
    await expect(dialog).toBeVisible();
    expect((await latest(studio, task.id))?.state).toBe("submitted");
  } finally { await studio.close(); }
});

test("continued chat leaves the original delivery in place and the capsule opens its exact version", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  try {
    const path = studio.workspace("calculator");
    writeFileSync(join(path, "calculator.html"), "<!doctype html><title>计算器</title><p>计算器预览</p>");
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path });
    const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      workspaceId: workspace.id, title: "离线 HTML 计算器", requireUserReview: true,
      firstSession: { profileId: "codex-mock", text: "请检查平方根的计算结果。" },
    });
    await card(studio, task).click();
    await expect.poll(async () => (await lastTurn(studio, session.id))?.state).toBe("completed");
    const summary = "[离线 HTML 计算器](./calculator.html) 已支持平方根，负数会提示输入范围。";
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveText("尚未提交");
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveAttribute("data-tone", "empty");
    const result = await studio.api<TaskResult>("POST", "/api/tasks/" + task.id + "/workflow/submit", {
      sessionId: session.id, summary, verification: "计算结果和错误提示符合预期。",
      acceptanceChecks: ["正数开平方", "零值", "负数提示"].map(criterion => ({ criterion, status: "verified", detail: "已核对" })),
    });
    const entry = page.getByTestId("thread-head").getByTestId("delivery-inbox-trigger");
    const reportCard = page.getByTestId("thread").getByTestId("delivery-chat-card");
    await expect(reportCard).toHaveAttribute("data-result-id", result.id);
    await expect(reportCard.locator("a.file-link")).toHaveCount(0);
    await expect(reportCard.locator(".dc-open")).toBeVisible();
    await expect(entry).toContainText("待验收");
    await expect(page.getByTestId("responsibility-open")).not.toContainText("待处理");
    const follow = "这份文件离线也能用吗？";
    await submitMessage(studio, session.id, follow);
    await expect(page.getByTestId("msg-agent").last()).toContainText(follow, { timeout: 15000 });
    await expect.poll(() => lastTurn(studio, session.id)).toMatchObject({ state: "completed", messagePurpose: "inquiry" });
    expect(await latest(studio, task.id)).toMatchObject({ id: result.id, state: "submitted" });
    await expect(entry).toContainText("待验收");
    await expect(reportCard).toHaveCount(1);
    expect((await reportCard.boundingBox())!.y).toBeLessThan((await page.getByTestId("msg-agent").last().boundingBox())!.y);
    await expect(page.locator(".composer-dock .delivery-chat-card")).toHaveCount(0);
    await screenshot(app, "studio", "delivery-task-continued", page);
    await page.setViewportSize({width: 940, height: 560});
    await page.getByTestId("thread").evaluate(el => { el.scrollTop = 0; });
    await expect(entry).toBeInViewport();
    await entry.click();
    const dialog = page.getByTestId("root-delivery-review-dialog");
    await expect(dialog).toContainText("负数会提示输入范围");
    await expect(dialog.locator("a.file-link").first()).toHaveAttribute("data-path", /calculator\.html$/);
    await dialog.getByRole("button", { name: "确认完成" }).click();
    await expect(entry).toHaveText("交付记录（1）");
    await expect(entry).toHaveAttribute("data-tone", "seen");
    await expect(reportCard).toContainText("已验收");
    await expect(reportCard.getByText("退回修改")).toHaveCount(0);
    await entry.click();
    await expect(dialog).toContainText("只读");
    await expect(dialog.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  } finally { await studio.close(); }
});

async function localLeads(studio: Studio) {
  // The hidden Electron window can load before the board has received its first snapshot.
  await expect(studio.page.getByRole("region", { name: "看板", exact: true })).toBeVisible({ timeout: 15000 });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("local-filing") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "本地交付", workspaceIds: [ws.id] });
  return (title: string, text: string, requireUserReview = false) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    workspaceId: ws.id, topicId: topic.id, title, lead: true, leadMode: "local", leadWorktree: false,
    ...(requireUserReview ? { requireUserReview } : {}), firstSession: { profileId: "codex-mock", text },
  });
}

async function changeReview(studio: Studio, task: Task, enabled: boolean) {
  const toggle = strict(studio);
  await expect(toggle).toHaveCount(0);
  const current = (await snapshot(studio)).tasks.find(t => t.id === task.id)?.finalDelivery;
  expect(current?.mode).toBe(enabled ? "auto" : "strict");
  await studio.api("PATCH", "/api/tasks/" + task.id + "/workflow/delivery-mode", { mode: enabled ? "strict" : "auto", pendingResultId: current?.pendingId });
  await expect.poll(async () => (await snapshot(studio)).tasks.find(t => t.id === task.id)?.finalDelivery?.mode).toBe(enabled ? "strict" : "auto");
}

async function backToBoard(studio: Studio) {
  await room(studio).getByRole("button", { name: "关闭责任链" }).click();
  await studio.page.getByTestId("back").click();
  await expect(studio.page.getByRole("region", { name: "看板", exact: true })).toBeVisible();
}

test("a review switch cannot file an interrupted submission, whether or not it started in strict mode", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: req => {
    // Keep the submitting turn streaming until the person clicks 打断. Wait for the persisted result before interrupting.
    if (req.afterToolOutput && req.lastUserText.includes("中断测试")) return defaultScript({ ...req, afterToolOutput: false, lastUserText: "[[slow]]" });
    return defaultScript(req);
  } });
  try {
    const lead = await localLeads(studio);
    for (const initiallyStrict of [false, true]) {
      const title = initiallyStrict ? "初始本人验收" : "初始自动交付";
      const { task, session } = await lead(title, report("中断测试 " + title), initiallyStrict);
      await card(studio, task).click();
      const submitted = await resultIn(studio, task.id, "submitted", 30000);
      const turn = await lastTurn(studio, session.id);
      expect(turn?.state).toBe("running");
      expect(submitted).toMatchObject({ submissionBasis: { source: "agent", turnItemId: turn!.id } });
      await studio.page.getByRole("button", { name: "打断" }).click();
      await expect.poll(() => lastTurn(studio, session.id)).toMatchObject({ id: turn!.id, state: "interrupted" });
      await studio.page.getByTestId("responsibility-open").click();
      if (!initiallyStrict) {
        await expect.poll(async () => (await latest(studio, task.id))?.autoFinish?.issue).toContain("未正常结束");
        await changeReview(studio, task, true);
      }
      await changeReview(studio, task, false);
      await expect.poll(() => latest(studio, task.id)).toMatchObject({
        id: submitted.id, state: "submitted", autoFinish: { turnItemId: turn!.id, issue: expect.stringContaining("未正常结束") },
      });
      await expect(room(studio).getByRole("button", { name: "查看交付与验收" })).toBeVisible();
      expect((await latest(studio, task.id))?.userReview).toBeUndefined();
      expect((await snapshot(studio)).tasks.find(t => t.id === task.id)).toMatchObject({ column: "review", finalDelivery: { pendingId: submitted.id } });
      if (initiallyStrict) {
        await expect(studio.page.getByText(/^已(开启|关闭)本人验收$/)).toHaveCount(0, { timeout: 12000 });
        await screenshot(studio.app, "studio", "responsibility-fixed-filing-interrupted", studio.page);
      }
      await backToBoard(studio);
    }

    const normal = await lead("正常提交后切换", report("正常结束的交付"), true);
    const pending = await resultIn(studio, normal.task.id, "submitted", 30000);
    await expect.poll(async () => (await lastTurn(studio, normal.session.id))?.state).toBe("completed");
    await card(studio, normal.task).click();
    await studio.page.getByTestId("responsibility-open").click();
    await changeReview(studio, normal.task, false);
    const filed = await resultIn(studio, normal.task.id, "delivered", 10000);
    expect(filed).toMatchObject({ id: pending.id, autoFinish: { turnItemId: (await lastTurn(studio, normal.session.id))!.id } });
    expect(filed.userReview).toBeUndefined();
  } finally { await studio.close(); }
});

async function confirmReport(studio: Studio, result: TaskResult) {
  const dialog = studio.page.getByTestId("root-delivery-review-dialog");
  await expect(dialog).toContainText(result.summary);
  await dialog.getByTestId("root-delivery-modal-accept").click();
  await expect(dialog).toHaveCount(0);
  const signed = await resultIn(studio, result.taskId, "accepted", 10000);
  expect(signed).toMatchObject({ id: result.id, sessionId: result.sessionId, createdAt: result.createdAt, reviewedBy: "user", userReview: { state: "accepted" } });
  return signed;
}

test("completed submissions retain their original delivery and signature after review preferences change", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const lead = await localLeads(studio);
    const auto = await lead("自动完成的工作", report("自动交付的原始记录"));
    const delivered = await resultIn(studio, auto.task.id, "delivered", 30000);
    expect(delivered.autoFinish?.turnItemId).toBeTruthy();
    expect(await lastTurn(studio, auto.session.id)).toMatchObject({ id: delivered.autoFinish!.turnItemId, state: "completed" });
    expect(delivered.userReview).toBeUndefined();
    await card(studio, auto.task).click();
    await studio.page.getByTestId("responsibility-open").click();
    await changeReview(studio, auto.task, true);
    await expect(room(studio).getByTestId("responsibility-supplement")).toHaveCount(0);
    expect(await latest(studio, auto.task.id)).toEqual(delivered);
    await backToBoard(studio);

    const manual = await lead("人工验收的工作", report("本人验收的原始记录"), true);
    const submitted = await resultIn(studio, manual.task.id, "submitted", 30000);
    await expect.poll(async () => (await lastTurn(studio, manual.session.id))?.state).toBe("completed");
    await card(studio, manual.task).click();
    await studio.page.getByTestId("responsibility-open").click();
    await room(studio).getByRole("button", { name: "查看交付与验收" }).click();
    const signed = await confirmReport(studio, submitted);
    await expect(room(studio)).toContainText("已验收");
    await changeReview(studio, manual.task, false);
    expect(await latest(studio, manual.task.id)).toEqual(signed);
    expect(await latest(studio, auto.task.id)).toEqual(delivered);
  } finally { await studio.close(); }
});

test("a dependent waits for explicit acceptance of its exact prerequisite, even when the plan comes after filing", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { page } = studio;
  try {
    const lead = await localLeads(studio);
    const filed = await lead("美术总控", report("场景美术清单"));
    const delivered = await resultIn(studio, filed.task.id, "delivered", 30000);
    const preparing = await lead("音频总控", "正在整理音效。");
    await expect.poll(async () => (await lastTurn(studio, preparing.session.id))?.state, { timeout: 30000 }).toBe("completed");

    // Only a dispatched plan can establish these cross-tree dependencies. Hand-drawn edges stay within one tree.
    const tasks = [
      { key: "art", title: "集成美术", dependsOn: [filed.task.id], firstMessage: "核对美术前置版本。" },
      { key: "audio", title: "集成音效", dependsOn: [preparing.task.id], firstMessage: "核对音效前置版本。" },
    ];
    const manager = await lead("集成总控", "[[mcp: task_plan_propose " + JSON.stringify({ summary: "分项集成", tasks }) + "]]");
    const children = async () => (await snapshot(studio)).tasks.filter(t => t.managerTaskId === manager.task.id);
    await expect.poll(async () => (await children()).length, { timeout: 30000 }).toBe(2);
    const planned = await children();
    const art = planned.find(t => t.title === "集成美术")!, audio = planned.find(t => t.title === "集成音效")!;
    const waiting = () => studio.api<Record<string, string[]>>("GET", "/api/prerequisites");
    const sessions = async (task: Task) => (await snapshot(studio)).sessions.filter(s => s.taskId === task.id);
    const stillWaiting = async (task: Task, source: Task) => {
      expect((await waiting())[task.id]).toEqual([source.id]);
      expect(await sessions(task)).toHaveLength(0);
    };
    const startedWith = async (task: Task, result: TaskResult) => {
      const session = await firstSession(studio, task.id);
      await expect.poll(async () => (await lastTurn(studio, session.id))?.state, { timeout: 30000 }).toBe("completed");
      const message = (await items(studio, session.id)).find(i => i.type === "user" && i.text.includes("【启动时已验收的前置交付】"));
      expect(message?.type === "user" && message.text).toContain(result.id);
      expect((await waiting())[task.id]).toBeUndefined();
    };

    await submitMessage(studio, preparing.session.id, report("场景音效清单"));
    await expect.poll(async () => (await latest(studio, preparing.task.id))?.autoFinish?.issue, { timeout: 30000 }).toContain("依赖");
    const submitted = await resultIn(studio, preparing.task.id, "submitted", 10000);
    expect(submitted.userReview).toBeUndefined();
    expect((await snapshot(studio)).tasks.find(t => t.id === preparing.task.id)?.column).toBe("review");
    await stillWaiting(art, filed.task);
    await stillWaiting(audio, preparing.task);
    expect(await latest(studio, filed.task.id)).toEqual(delivered);
    await page.getByTestId("board-fold-leads").uncheck();
    await expect(card(studio, art).getByTestId("card-waiting")).toContainText(filed.task.title);
    await expect(card(studio, audio).getByTestId("card-waiting")).toContainText(preparing.task.title);

    await page.getByTestId("needs-you").click();
    const reminder = page.getByTestId("topbar-pending-" + filed.task.id);
    await expect(reminder).toContainText("补验");
    await reminder.click();
    const supplement = room(studio).getByTestId("responsibility-supplement");
    await expect(supplement).toHaveText("补验本版交付");
    await screenshot(studio.app, "studio", "responsibility-fixed-filing-supplement", page);
    await supplement.click();
    await expect(page.getByTestId("root-delivery-modal-accept")).toHaveText("确认补验");
    const dialog = page.getByTestId("root-delivery-review-dialog");
    await expect(dialog.getByText("已交付 · 等待补验", { exact: true })).toBeVisible();
    await expect(dialog).toContainText(art.title);
    await expect(dialog).not.toContainText(audio.title);
    await expect(dialog.getByRole("button", { name: "继续修改" })).toHaveCount(0);
    expect(await latest(studio, filed.task.id)).toEqual(delivered);
    await stillWaiting(art, filed.task);
    await screenshot(studio.app, "studio", "responsibility-fixed-filing-confirm", page);
    await confirmReport(studio, delivered);
    await startedWith(art, delivered);
    await stillWaiting(audio, preparing.task);
    await backToBoard(studio);

    await card(studio, preparing.task).click();
    await page.getByTestId("responsibility-open").click();
    await expect(room(studio)).toContainText("依赖");
    await room(studio).getByRole("button", { name: "查看交付与验收" }).click();
    await expect(dialog).toContainText(audio.title);
    await expect(dialog.getByTestId("root-delivery-modal-accept")).toHaveText("确认完成");
    await expect(page.getByText(/^已补验本版/)).toHaveCount(0, { timeout: 12000 });
    await screenshot(studio.app, "studio", "responsibility-fixed-filing-dependency", page);
    await stillWaiting(audio, preparing.task);
    await confirmReport(studio, submitted);
    await startedWith(audio, submitted);
    expect(await sessions(art)).toHaveLength(1);
    expect(await sessions(audio)).toHaveLength(1);
    await backToBoard(studio);
    for (const child of [art, audio]) {
      await expect(card(studio, child)).toBeVisible();
      await expect(card(studio, child).getByTestId("card-waiting")).toHaveCount(0);
    }
  } finally { await studio.close(); }
});
