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
  await expect(toggle).toBeChecked({ checked: !enabled });
  await toggle.click();
  await expect(toggle).toBeChecked({ checked: enabled });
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
