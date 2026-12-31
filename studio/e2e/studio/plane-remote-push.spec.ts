import { expect, test, type Locator } from "@playwright/test";
import type { PlaneBotJob, PlaneOriginalReview, Session, StudioBot, Task, TaskWorkflow, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Plane requires explicit remote-only approval in the review dialog and ticket detail, including retries", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    page.setDefaultTimeout(12_000);
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Delivery") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "核对远端版本", workspaceId: ws.id });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "远端审核员", purpose: "检查验收范围", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const target = "a".repeat(40), commit = "b".repeat(40), resultId = "delivery", branch = "Feature/Board";
    const review: PlaneOriginalReview = { resultId, branch, target, commit, state: "ready", preserveLocal: true,
      evidence: { environment: "隔离验收工程", tested: "界面已按远端基准复测", untested: "", artifacts: "" } };
    const baseJob: PlaneBotJob = {
      jobId: "job", botId: bot.id, taskId: null, rootTaskId: task.id, planHash: "plan", baseCommit: target, workspaceId: ws.id,
      itemId: "item", item: { number: "TEAM-2", title: task.title }, botTaskId: home.taskId, botSessionId: home.id, state: "review", mode: "managed", useWorktree: true,
      delivery: { rootTaskId: task.id, sessionId: null, state: "submitted", resultId, summary: "交付界面调整", verification: "已复测", worktrees: [] },
      originalReview: review,
    };
    const now = new Date().toISOString();
    const workflow: TaskWorkflow = { rootTaskId: task.id, decisions: [], deliveryIssues: [], results: [
      { id: resultId, taskId: task.id, sessionId: home.id, managerTaskId: null, state: "submitted", summary: "交付界面调整", verification: "已复测", createdAt: now, updatedAt: now },
    ] };
    const posted: unknown[] = [];
    let response = baseJob;
    await page.route(`**/api/tasks/${task.id}/workflow?view=delivery`, route => route.fulfill({ json: workflow }));
    let taskJob = baseJob;
    await page.route(`**/api/team-board/local/${task.id}/bot`, route => route.fulfill({ json: taskJob }));
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, route => route.fulfill({ json: [baseJob] }));
    await page.route(`**/api/tasks/${task.id}/workflow/user-review`, route => {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ json: {} });
    });
    await page.route(`**/api/team-board/local/${task.id}/bot/original-review`, route => {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ json: response });
    });
    const normalPayload = { action: "integrate", resultId, commit };
    const remotePayload = { ...normalPayload, preserveLocal: true };
    const checkbox = (scope: Locator) => scope.getByRole("checkbox", { name: "确认仅推送到 origin/Feature/Board，保留本地" });
    const remoteButton = (scope: Locator) => scope.getByRole("button", { name: "仅推送远端并通过" });
    const verifyRemote = async (scope: Locator) => {
      const notice = scope.locator(".plane-remote-notice");
      await expect(notice).toContainText("保留本地分支和文件");
      await expect(notice.locator("code")).toHaveText(["origin/Feature/Board", "aaaaaaaaaa"]);
      await expect(notice).toContainText("推送只包含本单独立验收的业务改动，不包含本地未推送的提交。");
      await expect(scope.getByRole("checkbox", { name: /Unity/ })).toHaveCount(0);
      await expect(scope.getByRole("button", { name: "在我的工程里验证" })).toHaveCount(0);
      await expect(checkbox(scope)).not.toBeChecked();
      await expect(remoteButton(scope)).toBeDisabled();
    };
    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    await page.getByTestId("sidebar-activity").click();
    const open = page.getByRole("region", { name: "关联的团队原单" }).getByRole("button", { name: "验收交付" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "交付与验收" });
    await verifyRemote(dialog);
    await checkbox(dialog).check();
    await dialog.getByRole("button", { name: "仅标记通过" }).click();
    await expect(checkbox(dialog)).toHaveCount(0);
    await dialog.getByRole("button", { name: "仅推送远端", exact: true }).click();
    await expect(remoteButton(dialog)).toBeDisabled();
    await checkbox(dialog).check();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await open.click();
    await verifyRemote(dialog);
    await dialog.getByRole("tab", { name: /诊断与日志/ }).click();
    await expect(dialog.locator(".plane-original-review-meta")).toContainText("远端验收基准 origin/Feature/Board");
    await expect(dialog.locator(".plane-original-review").getByRole("button", { name: "在我的工程里验证" })).toHaveCount(0);
    await dialog.getByRole("tab", { name: /看效果/ }).click();
    await checkbox(dialog).check();
    taskJob = { ...baseJob, originalReview: { ...review, branch: "Release/Board", target: "c".repeat(40), commit: "d".repeat(40) } };
    await studio.api("PATCH", `/api/tasks/${task.id}`, { description: "更新远端验收基准" });
    await expect(dialog.locator(".plane-remote-notice code")).toHaveText(["origin/Release/Board", "cccccccccc"]);
    await expect(dialog.getByRole("checkbox", { name: /确认仅推送到 origin\/Release\/Board/ })).not.toBeChecked();
    await expect(remoteButton(dialog)).toBeDisabled();
    taskJob = baseJob;
    await studio.api("PATCH", `/api/tasks/${task.id}`, { description: "再次核对原目标" });
    await verifyRemote(dialog);
    await checkbox(dialog).check();
    await screenshot(app, "studio", "plane-remote-approval", page);
    expect(posted).toEqual([]);
    response = { ...baseJob, originalReview: { ...review, state: "integrating", needsCheckoutConfirmation: false } };
    await remoteButton(dialog).click();
    const retry = dialog.getByRole("button", { name: "核对远端推送并继续" });
    await expect(retry).toBeDisabled();
    await expect(checkbox(dialog)).not.toBeChecked();
    expect(posted).toEqual([remotePayload]);
    await checkbox(dialog).check();
    response = { ...baseJob, originalReview: { ...review, preserveLocal: false } };
    await retry.click();
    const normal = dialog.getByRole("button", { name: "确认推送并通过" });
    await expect(normal).toBeDisabled();
    await expect(dialog.locator(".plane-remote-notice")).toHaveCount(0);
    await dialog.getByRole("checkbox", { name: "Unity 已退出运行模式" }).check();
    await normal.click();
    await expect.poll(() => posted).toEqual([remotePayload, remotePayload, normalPayload]);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();

    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByTestId("plane-bot-conversation").getByRole("button", { name: "验收交付" }).click();
    const chat = page.getByRole("dialog", { name: "Bot 工单" });
    await verifyRemote(chat);
    await chat.getByRole("button", { name: "退回修改", exact: true }).click();
    await chat.getByLabel("验收意见或退回原因").fill("请补充验证");
    await chat.getByRole("button", { name: "确认退回" }).click();
    await expect.poll(() => posted.at(-1)).toEqual({ action: "return", resultId, commit, text: "请补充验证" });
    await chat.getByRole("button", { name: "关闭", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "远端审核员 的 Bot 侧栏" });
    await panel.getByTestId("bot-tab-home").click();
    await panel.getByRole("region", { name: "团队工单" }).locator(".station-job").first().click();
    const detail = page.getByTestId("bot-action").locator(".plane-original-review");
    await expect(detail).toHaveAccessibleName("独立验收");
    await verifyRemote(detail);
    await checkbox(detail).check();
    await remoteButton(detail).scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "plane-remote-detail", page);
    expect(posted).toHaveLength(4);
    await remoteButton(detail).click();
    await expect(detail.getByRole("button", { name: "接入并推送后通过" })).toBeDisabled();
    expect(posted.at(-1)).toEqual(remotePayload);
    await detail.getByRole("checkbox", { name: /已保存工程/ }).check();
    await detail.getByRole("button", { name: "接入并推送后通过" }).click();
    await expect.poll(() => posted.slice(4)).toEqual([remotePayload, normalPayload]);
  } finally {
    await studio.close();
  }
});
