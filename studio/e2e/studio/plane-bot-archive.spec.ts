import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { PLANE_BOARD_API, type PlaneBotJob } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";
import { createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("archives a failed Plane intake from the Bot chat without changing the original", async ({}, testInfo) => {
  const projectId = "8af9b331-e9aa-4f1d-ae07-fcbb149ece27";
  const itemId = "9e1afba8-22ae-44c1-b4ad-223fad55ce4a";
  const projectPath = `${PLANE_BOARD_API}/workspaces/demo/projects/${projectId}`;
  const viewer = { id: "plane-member", name: "团队成员" };
  const item = { id: itemId, number: "DEMO-20", title: "读取工程中未提交的文件数量", stateId: "todo", priority: "none", assigneeIds: [], labelIds: [], startDate: null, dueDate: null, revision: 1, archived: false };
  const planeWrites: string[] = [];
  const remote = createServer((request, response) => {
    const json = (body: object, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.headers["x-api-key"] !== "fixture-plane-key") return json({}, 401);
    if (request.method !== "GET") {
      planeWrites.push(`${request.method} ${request.url}`);
      return json({ message: "Plane 拒绝接单" }, 409);
    }
    if (request.url === `${PLANE_BOARD_API}/catalog/`) return json({ identity: viewer,
      workspaces: [{ slug: "demo", name: "Demo", projects: [{ id: projectId, name: "试点项目", writable: true, missing: [] }] }] });
    if (request.url === `${projectPath}/work-items`) return json({ name: "试点项目", viewerId: viewer.id, writable: true,
      states: [{ id: "todo", name: "待办", color: "#777777", group: "unstarted" }], members: [], labels: [], items: [item] });
    if (request.url === `${projectPath}/work-items/${itemId}`) return json({ ...item, description: item.title,
      url: `${origin}/demo/browse/${item.number}/`, creator: viewer.name, files: [], comments: [] });
    return json({}, 404);
  });
  const port = await listenInStudioRange(remote);
  const origin = `http://127.0.0.1:${port}`;
  let studio: Awaited<ReturnType<typeof launchStudio>> | undefined;
  try {
    studio = await launchStudio();
    const { api, app, page } = studio;
    const workspace = await project(studio, "ArchivePlaneBot");
    const bot = await createBot(studio, workspace, "工单助手");
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    await api("POST", "/api/team-board/plane/connect", { server: origin, token: "fixture-plane-key" });
    await api("POST", "/api/team-board/plane/select", { workspace: "demo", project: projectId });
    const workItem = `/api/team-board/plane/work-items/${itemId}`;
    const job = await api<PlaneBotJob>("POST", `${workItem}/bot`, { source: origin + projectPath, viewerId: viewer.id, botId: bot.id, workspaceId: workspace.id });
    expect(job).toMatchObject({ state: "failed", taskId: null, topicId: null, canArchiveFailed: true });
    expect(planeWrites).toEqual([`POST ${projectPath}/work-items/${itemId}`]);

    // 卡片下半行是「N 张工单」按钮，点名字那一行才进主聊天
    await page.getByRole("group", { name: "Bots", exact: true }).getByRole("button", { name: bot.name, exact: true }).getByText(bot.name, { exact: true }).click();
    const card = page.getByTestId("plane-bot-conversation-job");
    await expect(card.getByRole("status")).toHaveText("Bot 执行失败");
    const archive = card.getByRole("button", { name: "归档工单", exact: true });
    await expect(archive).toBeVisible();
    await testInfo.attach("plane-bot-failed-archive", { path: await screenshot(app, "studio", "plane-bot-failed-archive", page), contentType: "image/png" });
    await card.getByRole("button", { name: "查看工单" }).click();
    const detail = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(detail.getByRole("button", { name: "归档工单", exact: true })).toBeVisible();
    await detail.getByRole("button", { name: "关闭", exact: true }).click();
    await archive.click();
    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation.getByText(/Plane 原单会保留/)).toBeVisible();
    await testInfo.attach("plane-bot-failed-archive-confirmation", { path: await screenshot(app, "studio", "plane-bot-failed-archive-confirmation", page), contentType: "image/png" });
    await confirmation.getByRole("button", { name: "取消" }).click();
    await expect(card).toBeVisible();
    await archive.click();
    await confirmation.getByTestId("confirm-action").click();
    await expect(card).toHaveCount(0);
    await expect(confirmation).toHaveCount(0);
    const archivedJob = await api<PlaneBotJob>("GET", `${workItem}/bot`);
    expect(archivedJob).toMatchObject({ jobId: job.jobId, state: "archived" });
    const activeJobs = await api<PlaneBotJob[]>("GET", `/api/team-board/plane/bots/${bot.id}/jobs?unfinished=1`);
    expect(activeJobs.some((entry) => entry.jobId === job.jobId)).toBe(false);
    const original = await api<{ archived: boolean; stateId: string }>("GET", workItem);
    expect(original).toMatchObject({ archived: false, stateId: "todo" });
    expect(planeWrites).toEqual([`POST ${projectPath}/work-items/${itemId}`]);
  } finally {
    await studio?.close();
    await new Promise<void>((resolve) => remote.close(() => resolve()));
  }
});
