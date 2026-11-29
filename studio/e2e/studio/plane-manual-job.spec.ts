import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { PLANE_BOARD_API, type PlaneBotJob } from "@amo-studio/protocol";
import { DEMO_FILE, DEMO_FILE_TEXT, listenInStudioRange } from "@amo-studio/testkit";
import { capture, createBot, firstSession, items, leadState, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

for (const useWorktree of [true, false]) test(`keeps a manual Plane job in its ${useWorktree ? "worktree" : "project directory"} through review, requester rework and archive`, async ({}, info) => {
  test.setTimeout(210_000);
  const projectId = "b56372d1-4e7b-4c84-9f57-825c428ef81f";
  const itemId = "c6426757-f560-49ef-a79a-fe74ab90ed93";
  const viewerId = "studio-reviewer", title = "修订发布说明", number = "DEMO-19";
  const token = "manual-workflow-test-key", api = `${PLANE_BOARD_API}/workspaces/demo/projects/${projectId}`;
  const item = { id: itemId, number, title, stateId: "todo", priority: "none", assigneeIds: [], labelIds: [], startDate: null, dueDate: null, revision: 1, archived: false };
  const states = [{ id: "todo", name: "Todo", group: "unstarted" }, { id: "doing", name: "In Progress", group: "started" }, { id: "done", name: "Done", group: "completed" }];
  const notifications = new Map<string, string>();
  const starts: string[] = [];
  const comments: { id: string; author: string; text: string; at: number; files: never[]; canEdit: boolean; canDelete: boolean }[] = [];
  let remotePort = 0;
  const remote = createServer(async (req, res) => {
    const send = (data: object, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.headers["x-api-key"] !== token) return send({}, 401);
    const path = req.url?.split("?")[0];
    if (path === PLANE_BOARD_API + "/catalog/") return send({ identity: { id: viewerId, name: "工程验收人" }, workspaces: [{ slug: "demo", name: "Demo", projects: [{ id: projectId, name: "验证项目", writable: true, missing: [] }] }] });
    if (path === api + "/work-items" && req.method === "GET") return send({ viewerId, writable: true, name: "验证项目", states: states.map((s) => ({ ...s, color: "#777777", default: s.id === "todo" })), members: [], labels: [], items: [item] });
    const detail = { ...item, description: "修订仓库内的发布说明。", creator: "工单发起人", url: `http://127.0.0.1:${remotePort}/demo/browse/${number}/`, files: [], comments };
    const itemPath = api + "/work-items/" + itemId;
    if (path === itemPath && req.method === "GET") return send(detail);
    if (path === itemPath + "/context" && req.method === "GET") return send({ viewerId, readAt: Date.now(), item: detail, comments: { items: [...comments].reverse(), nextOffset: null } });
    if (path !== itemPath || req.method !== "POST") return send({}, 404);
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as { action: string; viewerId: string; resultId: string; text: string };
    if (body.viewerId !== viewerId) return send({}, 403);
    if (body.action === "bot-start") {
      starts.push(item.stateId);
      item.stateId = "doing";
      return send({ id: itemId });
    }
    if (body.action === "bot-finish") {
      const id = "delivery-" + body.resultId;
      if (!notifications.has(body.resultId)) {
        item.stateId = "done";
        comments.push({ id, text: body.text, author: "工程验收人", at: Date.now(), files: [], canEdit: false, canDelete: false });
        notifications.set(body.resultId, "工单发起人");
      }
      return send({ id });
    }
    if (body.action === "bot-feedback") {
      const receipt = comments.findIndex((comment) => comment.id === "delivery-" + body.resultId);
      const confirmation = receipt < 0 ? null : comments.slice(receipt + 1).find((comment) => comment.author === "工单发起人" && comment.text === "验收通过");
      return send(confirmation ? { status: "confirmed", commentId: confirmation.id } : { status: "waiting" });
    }
    return send({}, 400);
  });
  remotePort = await listenInStudioRange(remote);
  let studio: Studio | undefined;
  try {
    studio = await launchStudio();
    const own = studio, { page } = studio;
    const workspace = await project(studio, "PlaneManualProject");
    const bot = await createBot(studio, workspace, "发布机器人");
    const botRow = page.getByTestId("bots-nav").locator(".bot-nav-profile").filter({ hasText: bot.name });
    const botStatus = botRow.locator(".bot-nav-status");
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await studio.api("POST", "/api/team-board/plane/connect", { server: `http://127.0.0.1:${remotePort}`, token });
    await studio.api("POST", "/api/team-board/plane/select", { workspace: "demo", project: projectId });
    const getJob = () => own.api<PlaneBotJob>("GET", `/api/team-board/plane/work-items/${itemId}/bot`);
    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(title) }).click();
    await page.getByRole("button", { name: "交给 Bot", exact: true }).click();
    const intake = page.getByRole("dialog", { name: "交给 Bot" });
    const beforeResize = await intake.boundingBox();
    if (!beforeResize) throw new Error("接单弹窗不可见");
    await page.mouse.move(beforeResize.x + beforeResize.width - 3, beforeResize.y + beforeResize.height - 3);
    await page.mouse.down();
    await page.mouse.move(beforeResize.x + beforeResize.width + 100, beforeResize.y + beforeResize.height + 60, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await intake.boundingBox())?.width ?? 0).toBeGreaterThan(beforeResize.width);
    await intake.getByLabel("搜索机器人").fill("发机人");
    await intake.getByRole("group", { name: "接单机器人" }).getByRole("button", { name: "发布机器人" }).click();
    await intake.getByRole("button", { name: "下一步" }).click();
    await intake.getByPlaceholder("搜索项目名称").fill("PlaneProject");
    await intake.getByRole("group", { name: "本地 Git 项目" }).getByRole("button", { name: /PlaneManualProject/ }).click();
    await expect(intake.getByRole("button", { name: "开始接单" })).toBeEnabled();
    const worktree = intake.getByRole("checkbox", { name: "创建独立工作树（worktree）" });
    await expect(worktree).toBeChecked();
    if (!useWorktree) {
      await worktree.uncheck();
      await expect(intake.getByText("执行任务直接使用项目原目录，改动会留在该目录。接单后无法更改。")).toBeVisible();
    }
    await capture(own, info, useWorktree ? "plane-manual-intake" : "plane-manual-intake-project");
    if (!useWorktree) {
      const priorWidth = await intake.evaluate((element) => {
        const original = element.style.width;
        element.style.width = "500px";
        document.documentElement.dataset.theme = "dark";
        return original;
      });
      await expect(worktree).toBeVisible();
      await expect(intake.getByRole("button", { name: "开始接单" })).toBeInViewport({ ratio: 1 });
      await capture(own, info, "plane-manual-intake-project-dark-narrow");
      await intake.evaluate((element, width) => {
        element.style.width = width;
        document.documentElement.dataset.theme = "light";
      }, priorWidth);
    }
    await intake.getByRole("button", { name: "开始接单" }).click();
    await expect.poll(async () => {
      const record = await getJob();
      return record?.error || record;
    }, { timeout: 30_000 }).toMatchObject({ mode: "managed", useWorktree, botId: bot.id, rootTaskId: expect.any(String), topicId: expect.any(String) });
    const job = await getJob(), rootId = job.rootTaskId!;
    expect(item.stateId).toBe("doing");
    expect(starts).toEqual(["todo"]);
    expect((await leadState(own, rootId)).state).toMatchObject({ kind: "appointed", term: { botId: bot.id } });
    const botJobs = page.getByTestId("plane-bot-conversation"), card = botJobs.getByTestId("plane-bot-conversation-job").filter({ hasText: number });
    await expect(botJobs).toBeVisible();
    const botPanel = page.getByRole("complementary", { name: "发布机器人 的 Bot 侧栏" });
    await expect(botPanel.getByRole("region", { name: "Plane 工单" })).toHaveCount(0);
    await botPanel.getByRole("button", { name: "工单", exact: true }).click();
    const tickets = botPanel.getByRole("region", { name: "Plane 工单" });
    await expect(tickets.getByText(`${number} · ${title}`, { exact: true })).toBeVisible();
    if (useWorktree) await capture(own, info, "plane-bot-tickets-tab");
    await botPanel.getByRole("button", { name: "主页", exact: true }).click();
    await expect(botPanel.getByRole("region", { name: "Plane 工单" })).toHaveCount(0);
    const lead = await firstSession(own, rootId);
    const settled = async (id: string) => {
      await expect.poll(async () => (await snapshot(own)).sessions.find((s) => s.id === id)?.status, { timeout: 30_000 }).toBe("idle");
    };
    const runTool = async (sessionId: string, tool: string, args: object) => {
      await settled(sessionId);
      await submitMessage(own, sessionId, `[[mcp: ${tool} ${JSON.stringify(args)}]]`);
    };
    await runTool(lead.id, "task_plan_propose", { summary: "修订发布说明", tasks: [{ key: "release-notes", title: "修订文案", firstMessage: "核对发布文案" }] });
    const workerTask = async () => (await snapshot(own)).tasks.find((t) => t.managerTaskId === rootId);
    await expect.poll(workerTask).toBeTruthy();
    const worker = await firstSession(own, (await workerTask())!.id);
    if (useWorktree) expect(worker.cwd).not.toBe(workspace.path);
    else expect(worker.cwd).toBe(workspace.path);
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await settled(worker.id);
    await submitMessage(own, worker.id, "[[ask-async]] [[slow]]");
    await card.getByRole("button", { name: "答复 Bot" }).click();
    await dialog.getByRole("button", { name: "答复「你最喜欢哪个季节？」" }).click();
    const question = dialog.getByTestId("question-card");
    await question.getByRole("radio", { name: /夏天/ }).click();
    await question.getByRole("button", { name: "提交" }).click();
    await expect.poll(async () => (await items(own, worker.id)).some((i) => i.type === "question" && i.state === "answered")).toBe(true);
    await settled(worker.id);
    await submitMessage(own, worker.id, "[[shell: cmd /c echo plane-managed-permission]]");
    const approval = dialog.getByTestId("approval");
    await expect(approval).toContainText("plane-managed-permission");
    await approval.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => (await items(own, worker.id)).some((i) => i.type === "approval" && i.state === "declined")).toBe(true);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    let previousLeaf: string | undefined, previousRoot: string | undefined;
    async function deliver(round: number) {
      await settled(worker.id);
      await writeFile(join(worker.cwd!, "sample.txt"), `Release notes, revision ${round}\n`);
      await runTool(worker.id, "task_submit_result", { summary: `已改文案第 ${round} 版`, verification: "已逐行检查 sample.txt" });
      const leaf = await resultIn(own, worker.taskId!, "submitted", 25_000, previousLeaf);
      await settled(worker.id);
      await runTool(lead.id, "task_review_result", { resultId: leaf.id, accept: true, review: "已核对执行目录" });
      await resultIn(own, worker.taskId!, "accepted", 25_000, previousLeaf);
      previousLeaf = leaf.id;
      await runTool(lead.id, "task_submit_result", { summary: `交付第 ${round} 版发布说明`, verification: "请打开执行工程，检查 sample.txt。" });
      const result = await resultIn(own, rootId, "submitted", 25_000, previousRoot);
      previousRoot = result.id;
      await settled(lead.id);
      await expect.poll(getJob).toMatchObject({ state: "review", delivery: { resultId: result.id } });
      return result.id;
    }
    const firstDelivery = await deliver(1);
    await card.getByRole("button", { name: "验收交付" }).click();
    await expect(dialog.getByText(worker.cwd!, { exact: true }).first()).toBeVisible();
    await expect(dialog.getByText(`执行位置：${useWorktree ? "独立工作树" : "项目原目录"} · 接单后已锁定`)).toBeVisible();
    await expect(dialog.getByRole("checkbox", { name: /独立工作树/ })).toHaveCount(0);
    if (!useWorktree) await expect(dialog.getByRole("button", { name: "查看项目差异" })).toBeVisible();
    const opening = own.app.waitForEvent("window");
    await dialog.getByRole("button", { name: "打开专题 Review" }).click();
    const review = await opening;
    if (useWorktree) {
      await expect(review.getByTestId("review-file-head")).toContainText("sample.txt");
      await expect(review.locator(".gr-scroll")).toContainText("Release notes, revision 1");
    } else {
      await expect(review.getByTestId("review-scope")).toHaveText("专题文件 Review");
      expect(new URLSearchParams(new URL(review.url()).hash.split("?")[1]).get("planeResult")).toBe(firstDelivery);
      await expect(review.getByText("这份专题交付没有已记录的文件改动。")).toBeVisible();
      await expect(review.getByRole("navigation", { name: "专题交付文件" })).not.toContainText("sample.txt");
      const path = await screenshot(own.app, "studio", "plane-topic-files-review-empty", review, "review");
      await info.attach("plane-topic-files-review-empty", { path, contentType: "image/png" });
    }
    await review.close();
    if (useWorktree) {
      const layout = dialog.locator(".plane-bot-review-layout");
      const evidence = dialog.locator(".plane-bot-review-body");
      const reviewPane = dialog.locator(".plane-bot-review-decision");
      const reason = dialog.getByLabel("验收意见或退回原因");
      await expect(layout).toHaveCSS("display", "grid");
      await expect(evidence.getByText("交付第 1 版发布说明")).toBeVisible();
      await expect(reviewPane.getByRole("button", { name: "验收通过", exact: true })).toBeInViewport({ ratio: 1 });
      await reason.fill("补充回滚步骤");
      const resize = async (dx: number, dy: number) => {
        const box = await dialog.boundingBox();
        if (!box) throw new Error("工单验收弹窗不可见");
        const x = box.x + box.width - 3, y = box.y + box.height - 3;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 6 });
        await page.mouse.up();
        return box;
      };
      const initial = await resize(-260, -180);
      await expect.poll(async () => (await dialog.boundingBox())?.width).toBeLessThan(initial.width);
      await expect.poll(async () => (await dialog.boundingBox())?.height).toBeLessThan(initial.height);
      await expect(layout).toHaveCSS("display", "flex");
      await expect(reason).toHaveValue("补充回滚步骤");
      await expect(reviewPane.getByRole("button", { name: "退回修改", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeInViewport({ ratio: 1 });
      const theme = await dialog.evaluate(() => {
        const previous = document.documentElement.dataset.theme;
        document.documentElement.dataset.theme = "dark";
        return previous;
      });
      await capture(own, info, "plane-manual-review-narrow-dark");
      await dialog.evaluate((_, previous) => {
        if (previous === undefined) delete document.documentElement.dataset.theme;
        else document.documentElement.dataset.theme = previous;
      }, theme);
      const compact = await resize(300, 220);
      await expect.poll(async () => (await dialog.boundingBox())?.width).toBeGreaterThan(compact.width);
      await expect.poll(async () => (await dialog.boundingBox())?.height).toBeGreaterThan(compact.height);
      await expect(layout).toHaveCSS("display", "grid");
      await expect(reason).toHaveValue("补充回滚步骤");
    }
    await capture(own, info, useWorktree ? "plane-manual-project-review" : "plane-manual-original-project-review");
    await dialog.getByLabel("验收意见或退回原因").fill("补充回滚步骤");
    await dialog.getByRole("button", { name: "退回修改", exact: true }).click();
    await expect.poll(async () => (await items(own, lead.id)).some((i) => i.type === "user" && i.text.includes("补充回滚步骤"))).toBe(true);
    expect(notifications.size).toBe(0);
    if (!useWorktree) {
      await settled(worker.id);
      await writeFile(join(worker.cwd!, DEMO_FILE), DEMO_FILE_TEXT);
      await submitMessage(own, worker.id, "[[demo]] 给导入器加上重试");
      await expect.poll(async () => {
        const transcript = await items(own, worker.id);
        for (const approval of transcript) {
          if (approval.type === "approval" && approval.state === "pending") {
            await own.api("POST", `/api/approvals/${approval.approvalId}`, { sessionId: worker.id, decision: "accept" });
          }
        }
        return transcript.some((entry) => entry.type === "agent" && !entry.streaming && entry.markdown.includes("已经给 `fetch` 加上了失败重试"));
      }, { timeout: 35_000 }).toBe(true);
    }
    const firstAccepted = await deliver(2);
    if (!useWorktree) {
      const nextReview = own.app.waitForEvent("window");
      await dialog.getByRole("button", { name: "打开专题 Review" }).click();
      const recorded = await nextReview;
      await expect(recorded.getByTestId("review-file-head")).toContainText(DEMO_FILE);
      await expect(recorded.locator(".gr-scroll")).toContainText("retries=3");
      await expect(recorded.getByRole("navigation", { name: "专题交付文件" })).not.toContainText("sample.txt");
      const path = await screenshot(own.app, "studio", "plane-topic-files-review", recorded, "review");
      await info.attach("plane-topic-files-review", { path, contentType: "image/png" });
      await recorded.close();
    }
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: firstAccepted } });
    await expect(botStatus).toHaveText("待验收");
    const archiveRoute = `/api/team-board/plane/bots/${bot.id}/jobs/${job.jobId}/archive`;
    await expect(own.api("POST", archiveRoute, { resultId: firstAccepted })).rejects.toThrow(/发起人确认/);
    expect(item.stateId).toBe("done");
    expect(notifications.get(firstAccepted)).toBe("工单发起人");
    const rejection = "恢复步骤缺少目录";
    comments.push({ id: "requester-rejection", text: rejection, author: "工单发起人", at: Date.now(), files: [], canEdit: false, canDelete: false });
    await dialog.getByRole("textbox", { name: "给机器人留言" }).fill("看工单发起人的最新评论");
    await dialog.getByRole("button", { name: "交给机器人处理" }).click();
    await expect.poll(async () => (await items(own, lead.id)).some((i) => i.type === "user" && i.text.includes(rejection)), { timeout: 30_000 }).toBe(true);
    expect(item.stateId).toBe("doing");
    const lastAccepted = await deliver(3);
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: lastAccepted } });
    await expect(botStatus).toHaveText("待验收");
    expect([...notifications.keys()]).toEqual([firstAccepted, lastAccepted]);
    expect(item.stateId).toBe("done");
    comments.push({ id: "requester-confirmation", text: "验收通过", author: "工单发起人", at: Date.now(), files: [], canEdit: false, canDelete: false });
    await expect(dialog.getByText(/可以归档/).first()).toBeVisible({ timeout: 75_000 });
    expect(await getJob()).toMatchObject({ jobId: job.jobId, botId: bot.id, rootTaskId: rootId, topicId: job.topicId, requesterReview: "confirmed" });
    if (useWorktree) await capture(own, info, "plane-manual-archive-reminder");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(botRow).toHaveAccessibleDescription("验收通过");
    await expect(botRow).toHaveAttribute("title", /发起者已验收，等待归档/);
    if (!useWorktree) {
      const resize = page.getByRole("separator", { name: "调整左栏宽度" });
      const { x, y, width, height } = (await resize.boundingBox())!;
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.mouse.move(x - 80, y + height / 2);
      await page.mouse.up();
      await expect(resize).toHaveAttribute("aria-valuenow", "180");
      expect(await botRow.locator(".bot-nav-title strong").evaluate((name) => name.scrollWidth <= name.clientWidth)).toBe(true);
    }
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, useWorktree ? "dark" : "light");
    await capture(own, info, useWorktree ? "bots-status-accepted-dark" : "bots-status-accepted-light-compact");
    await card.getByRole("button", { name: "查看工单", exact: true }).click();
    const unrelated = await own.api<{ task: { id: string } }>("POST", "/api/tasks", { title: "独立事项", workspaceId: workspace.id, topicId: job.topicId, column: "todo" });
    await expect(dialog.getByRole("button", { name: "归档工单专题" })).toHaveCount(0);
    await expect(own.api("POST", archiveRoute, { resultId: lastAccepted })).rejects.toThrow(/范围已变化/);
    await own.api("PATCH", `/api/tasks/${unrelated.task.id}`, { topicId: null });
    await dialog.getByRole("button", { name: "归档工单专题" }).click();
    const confirmArchive = page.getByRole("alertdialog", { name: `归档 ${number} 的工单专题？` });
    await expect(confirmArchive.getByText(/其中 2 个任务/)).toBeVisible();
    await confirmArchive.getByRole("button", { name: "归档专题", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await snapshot(own)).topics.find((topic) => topic.id === job.topicId)?.archivedAt).toBeTruthy();
    await expect.poll(async () => (await own.api<Array<{ id: string }>>("GET", "/api/team-board/plane/bot-attention")).some((notice) => notice.id === job.jobId)).toBe(false);
    await expect(botStatus).toHaveText("空闲");
    expect(item.stateId).toBe("done");
    await expect.poll(getJob).toMatchObject({ state: "archived", writebackHistory: expect.arrayContaining([
      expect.objectContaining({ resultId: lastAccepted, state: "sent" }),
    ]) });
    await botPanel.getByRole("button", { name: "工单", exact: true }).click();
    const archivedTicket = tickets.getByRole("button", { name: new RegExp(number) });
    await expect(archivedTicket.getByText("工单已归档", { exact: true })).toBeVisible();
    if (useWorktree) await capture(own, info, "plane-bot-tickets-archived");
  } finally {
    await studio?.close();
    await new Promise<void>((done) => remote.close(() => done()));
  }
});
