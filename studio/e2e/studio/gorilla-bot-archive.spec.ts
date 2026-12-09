import { expect, test } from "@playwright/test";
import type { PlaneBotJob } from "@amo-studio/protocol";
import { gorillaWorkOrders } from "../support/gorilla-work-orders.js";
import { createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("archives a failed Gorilla intake from the Bot chat without changing the original", async ({}, testInfo) => {
  const fixture = await gorillaWorkOrders([], { rejectClaim: true });
  let studio: Awaited<ReturnType<typeof launchStudio>> | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const { api, app, page } = studio;
    const workspace = await project(studio, "ArchiveGorillaBot");
    const bot = await createBot(studio, workspace, "工单助手");
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    await api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const workItem = `/api/team-board/gorilla/cards/${fixture.itemId}`;
    const job = await api<PlaneBotJob>("POST", `${workItem}/bot`, { source: fixture.source, viewerId: fixture.viewerId, botId: bot.id, workspaceId: workspace.id });
    await expect.poll(() => api<PlaneBotJob>("GET", `${workItem}/bot`)).toMatchObject({ state: "failed", taskId: null, topicId: null, canArchiveFailed: true });
    expect(fixture.writes).toEqual(["claim"]);

    // 卡片下半行是「N 张工单」按钮，点名字那一行才进主聊天
    await page.getByRole("group", { name: "Bots", exact: true }).getByRole("button", { name: bot.name, exact: true }).getByText(bot.name, { exact: true }).click();
    const card = page.getByTestId("plane-bot-conversation-job");
    await expect(card.getByRole("status")).toHaveText("Bot 执行失败");
    const archive = card.getByRole("button", { name: "归档工单", exact: true });
    await expect(archive).toBeVisible();
    await testInfo.attach("gorilla-bot-failed-archive", { path: await screenshot(app, "studio", "gorilla-bot-failed-archive", page), contentType: "image/png" });
    await card.getByRole("button", { name: "查看工单" }).click();
    const detail = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(detail.getByRole("button", { name: "归档工单", exact: true })).toBeVisible();
    await detail.getByLabel("关闭", { exact: true }).click();
    await archive.click();
    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation.getByText(/猩球原单会保留/)).toBeVisible();
    await testInfo.attach("gorilla-bot-failed-archive-confirmation", { path: await screenshot(app, "studio", "gorilla-bot-failed-archive-confirmation", page), contentType: "image/png" });
    await confirmation.getByRole("button", { name: "取消" }).click();
    await expect(card).toBeVisible();
    await archive.click();
    await confirmation.getByTestId("confirm-action").click();
    await expect(card).toHaveCount(0);
    await expect(confirmation).toHaveCount(0);
    const archivedJob = await api<PlaneBotJob>("GET", `${workItem}/bot`);
    expect(archivedJob).toMatchObject({ jobId: job.jobId, state: "archived" });
    const activeJobs = await api<PlaneBotJob[]>("GET", `/api/team-board/bots/${bot.id}/jobs?unfinished=1`);
    expect(activeJobs.some((entry) => entry.jobId === job.jobId)).toBe(false);
    expect(fixture.item.stateId).toBe("todo");
    expect(fixture.writes).toEqual(["claim"]);
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
