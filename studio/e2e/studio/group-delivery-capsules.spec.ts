import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, GroupWorkPreview, GroupWorkReceipt } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { createBot, firstSession, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { useWorkbenchSkin } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("group capsule shows an active reply, a stop, then the next message clears the stale status", async () => {
  const studio = await launchStudio({ mockScript: req => defaultScript({ ...req, lastUserText: "[[slow]]" }) });
  const { page } = studio;
  try {
    const workspace = await project(studio, "交付体验");
    const a = await createBot(studio, workspace, "小禾"), b = await createBot(studio, workspace, "小橙");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "体验核对小组", memberIds: [a.id, b.id] });
    await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
    const room = page.getByRole("region", { name: "Bot 团队" });
    const state = room.getByTestId("group-thread-head").getByRole("status");
    const input = room.getByRole("textbox", { name: "团队消息" });
    await expect(state).toHaveText("空闲");
    await input.fill("@小禾 请核对首页标题。");
    await input.press("Enter");
    await expect(state).toHaveText("回复中", { timeout: 20000 });
    await room.getByRole("button", { name: "停止 小禾 的回复" }).click();
    await expect(state).toHaveText("回复已停止", { timeout: 20000 });
    await screenshot(studio.app, "studio", "delivery-group-stopped", page);
    await room.getByRole("button", { name: /^回复对象：/ }).click();
    await page.getByRole("menuitemradio", { name: "仅在被提及时" }).click();
    await input.fill("我先核对清单。");
    await input.press("Enter");
    await expect(state).toHaveText("空闲");
    await expect(room.getByTestId("bot-request").first()).toContainText("已停止");
  } finally { await studio.close(); }
});

test("group deliveries stay in the private timeline as chat continues and each opens the right report", async () => {
  test.setTimeout(125000);
  const studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  try {
    const workspace = await project(studio, "商城体验");
    const leads = [await createBot(studio, workspace, "阿岚"), await createBot(studio, workspace, "小橙")];
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "商城开发组", memberIds: leads.map(bot => bot.id) });
    const base = "/api/bot-groups/" + group.id;
    const posts = () => studio.api<BotGroupPost[]>("GET", base + "/posts");
    const room = page.getByRole("region", { name: "Bot 团队" });
    const timeline = room.locator(".bot-group-timeline");
    const header = room.getByTestId("group-thread-head");
    const inbox = header.getByTestId("delivery-inbox-trigger");
    const jobs = [
      { title: "商城首页适配", summary: "商品在窄屏下保持双列，价格未被截断。" },
      { title: "结算异常提示", summary: "已核对余额不足、网络超时和重试提示。" },
    ];
    await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
    await expect(header.locator(".thread-island-left")).toContainText(group.name);
    await expect(header.locator(".thread-island-left .bot-group-faces .bot-avatar")).toHaveCount(2);
    await expect(header.locator(".thread-island-right").getByTestId("responsibility-open")).toBeVisible();
    await expect(inbox).toHaveText("交付记录");
    await inbox.click();
    await expect(page.getByTestId("delivery-inbox-dialog")).toContainText("尚未提交交付");
    await page.getByRole("button", { name: "关闭交付记录" }).click();
    const reports = timeline.getByTestId("delivery-chat-card");
    const roots: string[] = [];
    for (const [index, job] of jobs.entries()) {
      const sourceId = "store-request-" + index;
      const text = "请负责" + job.title + "，先整理检查清单。";
      await studio.api("POST", base + "/posts", { id: sourceId, text, targetIds: [] });
      const draft = { operationId: "store-task-" + index, workspaceId: workspace.id, sources: [{ postId: sourceId }], text,
        target: { action: "lead", botId: leads[index]!.id, title: job.title, useWorktree: false } };
      const plan = await studio.api<GroupWorkPreview>("POST", base + "/work/preview", draft);
      const { taskId } = await studio.api<GroupWorkReceipt>("POST", base + "/work/dispatch", { ...draft, revision: plan.revision });
      roots.push(taskId);
      const session = await firstSession(studio, taskId);
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status, { timeout: 25000 }).toBe("idle");
      await studio.api("PATCH", "/api/tasks/" + taskId + "/workflow/delivery-mode", { mode: "strict" });
      const report = { summary: job.summary, verification: "已核对样例清单。", acceptanceChecks: [{ criterion: job.title, status: "verified", detail: job.summary }] };
      await submitMessage(studio, session.id, "[[mcp: task_submit_result " + JSON.stringify(report) + "]]");
      await resultIn(studio, taskId, "submitted", 25000);
      await expect(reports.filter({ hasText: job.summary })).toHaveCount(1, { timeout: 15000 });
    }
    await expect(inbox).toContainText("2");
    const counts = room.locator(".bot-group-stats dd");
    await expect(counts).toHaveText(["2", "2", "0"]);
    await expect(header.getByTestId("responsibility-open")).not.toContainText("待处理");
    await expect(reports).toHaveCount(2);
    await expect(timeline.locator(".gw-card")).toHaveCount(2);
    const originals = timeline.getByTestId("group-original-commission");
    await expect(originals).toHaveCount(2);
    await expect(room.locator(".bot-group-overview .gw-card")).toHaveCount(2);
    await expect(room.locator(".bot-group-overview .gw-original")).toHaveCount(0);
    await originals.first().locator("summary").first().click();
    await expect(originals.first().getByRole("button", { name: "查看任务" })).toBeVisible();
    await originals.first().locator("summary").first().click();
    await expect(timeline.locator(".gw-card").getByRole("button", { name: "去验收" })).toHaveCount(0);
    expect(await posts()).toHaveLength(2);
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "delivery-group-two", page);
    const follow = "我先看一下，稍后回复。";
    const input = room.getByRole("textbox", { name: "团队消息" });
    await room.getByRole("button", { name: /^回复对象：/ }).click();
    await page.getByRole("menuitemradio", { name: "仅在被提及时" }).click();
    await input.fill(follow);
    await input.press("Enter");
    await expect(timeline.locator(".bot-group-bubble").filter({ hasText: follow })).toBeVisible({ timeout: 20000 });
    await expect(reports).toHaveCount(2);
    const sequence = await timeline.locator(".bot-group-bubble, [data-testid=delivery-chat-card]").allTextContents();
    const first = sequence.findIndex(t => t.includes(jobs[0]!.summary));
    const second = sequence.findIndex(t => t.includes(jobs[1]!.summary));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(sequence.findIndex(t => t.includes(follow))).toBeGreaterThan(second);
    await expect(inbox).toBeInViewport();
    await expect(inbox).toContainText("2");
    await screenshot(app, "studio", "delivery-group-continued", page);
    await useWorkbenchSkin(page, "light");
    await screenshot(app, "studio", "delivery-group-light", page);
    await inbox.click();
    const list = page.getByTestId("delivery-inbox-dialog").getByTestId("delivery-inbox-item");
    await expect(list).toHaveCount(2);
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 7000 });
    await screenshot(app, "studio", "delivery-group-inbox", page);
    await page.getByRole("button", { name: "在聊天中定位交付卡 · 商城首页适配 · 第 1 版" }).click();
    await expect(page.getByTestId("delivery-inbox-dialog")).toHaveCount(0);
    await expect(page.getByTestId("root-delivery-review-dialog")).toHaveCount(0);
    await expect(reports.first()).toHaveClass(/md-flash/);
    await expect(reports.last()).not.toHaveClass(/md-flash/);
    await expect(reports.first()).toBeInViewport();
    await inbox.click();
    await list.filter({ hasText: jobs[0]!.title }).click();
    const dialog = page.getByTestId("root-delivery-review-dialog");
    await expect(dialog).toContainText(jobs[0]!.summary);
    await dialog.getByTestId("root-delivery-modal-accept").click();
    await resultIn(studio, roots[0]!, "accepted", 15000);
    await resultIn(studio, roots[1]!, "submitted", 15000);
    await expect(inbox).toContainText("1");
    await expect(counts).toHaveText(["2", "1", "1"]);
    await (await app.browserWindow(page)).evaluate(win => {
      win.setMinimumSize(540, 480);
      win.setContentSize(700, 720);
    });
    await expect(room.locator(".bot-group-overview")).toHaveCount(0);
    await expect.poll(() => header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(inbox).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "delivery-group-narrow", page);
    await header.getByRole("button", { name: "团队信息", exact: true }).click();
    await expect(counts).toHaveText(["2", "1", "1"]);
    await screenshot(app, "studio", "delivery-group-narrow-side", page);
    await room.getByRole("button", { name: "关闭团队信息" }).click({ timeout: 5000 });
    await reports.filter({ hasText: jobs[1]!.summary }).getByRole("button", { name: "查看交付" }).click();
    await expect(dialog).toContainText(jobs[1]!.summary);
    await expect(dialog).not.toContainText(jobs[0]!.summary);
    const visible = await posts();
    expect(visible).toHaveLength(3);
    for (const job of jobs) expect(JSON.stringify(visible)).not.toContain(job.summary);
  } finally { await studio.close(); }
});
