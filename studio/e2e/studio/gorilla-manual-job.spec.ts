import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PlaneBotJob } from "@amo-studio/protocol";
import { acceptMockResult, capture, createBot, firstSession, items, leadState, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { gorillaWorkOrders } from "../support/gorilla-work-orders.js";
import { openTaskByTitle } from "../support/task-search.js";

test("takes three Gorilla tickets with one bot and opens each from its sidebar", async ({}, info) => {
  test.setTimeout(120_000);
  const fixture = await gorillaWorkOrders([
    { id: "cd_workordertwo", number: "DEMO-20", title: "修复侧栏搜索结果跳动" },
    { id: "cd_workorderthree", number: "DEMO-21", title: "补齐工单附件预览" },
  ]);
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = own;
    const workspace = await project(own, "MultiGorillaProject");
    const scopedWorkspace = await project(own, "GorillaIntakeSource");
    const bot = await createBot(own, workspace, "公司Codex");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const botNav = page.getByTestId("bots-nav").locator(`[data-bot-id="${bot.id}"]`);
    const { source } = fixture;
    for (const item of fixture.workItems) {
      await own.api("POST", `/api/team-board/gorilla/cards/${item.id}/bot`, {
        source, viewerId: fixture.viewerId, botId: bot.id, workspaceId: workspace.id, useWorktree: true,
      });
    }
    const getJobs = () => Promise.all(fixture.workItems.map((item) => own.api<PlaneBotJob>("GET", `/api/team-board/gorilla/cards/${item.id}/bot`)));
    await expect.poll(async () => (await getJobs()).map((job) => job.state)).toEqual(["executing", "executing", "queued"]);
    const jobs = await getJobs();
    expect(new Set(jobs.map((job) => job.jobId)).size).toBe(3);
    expect(jobs.every((job) => job.botId === bot.id)).toBe(true);
    expect(jobs.map((job) => job.workspaceId)).toEqual(fixture.workItems.map(() => workspace.id));
    expect(jobs[0]!.rootTaskId).toBeTruthy();
    expect(jobs[1]!.rootTaskId).toBeTruthy();
    expect(jobs[1]!.rootTaskId).not.toBe(jobs[0]!.rootTaskId);
    const summary = botNav.getByRole("button", { name: /3 张工单/ });
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await capture(own, info, "bot-multi-intake-collapsed");
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(botNav.getByRole("button", { name: /DEMO-21/ })).toContainText("排队");
    const resize = page.getByRole("separator", { name: "调整左栏宽度" });
    const { x, y, width, height } = (await resize.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x - 180, y + height / 2);
    await page.mouse.up();
    await expect(resize).toHaveAttribute("aria-valuenow", "180");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await capture(own, info, "bot-multi-intake-expanded-narrow");
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    for (const item of fixture.workItems) {
      await botNav.locator(".bot-nav-ticket").filter({ hasText: item.number }).click();
      await expect(dialog).toContainText(item.title);
      await expect(dialog).toContainText(item.number);
      if (item.id === fixture.workItems[0]!.id) {
        await dialog.getByTestId("responsibility-open").click();
        const chain = page.getByTestId("responsibility-dialog");
        await expect(chain.getByTestId("responsibility-root").first()).toBeVisible();
        await expect(chain).toContainText("原团队工单");
        await expect(chain.getByRole("checkbox", { name: /需要我最终验收/ })).toHaveCount(0);
        await expect(chain.getByText("转交联系入口")).toHaveCount(0);
        await screenshot(own.app, "studio", "responsibility-team-order", page);
        await chain.getByRole("button", { name: "关闭责任链" }).click();
      }
      await dialog.getByLabel("关闭", { exact: true }).click();
    }
    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    // 卡片下半行是「N 张工单」按钮，点名字那一行才进主聊天
    await botNav.getByRole("button", { name: bot.name, exact: true }).getByText(bot.name, { exact: true }).click();
    await expect(page.getByTestId("plane-bot-conversation")).toBeVisible();
  } finally {
    await studio?.close();
    await fixture.close();
  }
});

test("opens each idle operation on the correct team ticket from the top bar", async () => {
  test.setTimeout(120_000);
  const fixture = await gorillaWorkOrders([{ id: "cd_workordertwo", number: "DEMO-20", title: "核对工作台布局" }]);
  let studio: Studio | undefined;
  try {
    const own = studio = await launchStudio({ env: fixture.env, taskSidebar: false });
    const { page } = own;
    const workspace = await project(own, "TeamApproval");
    const bot = await createBot(own, workspace, "工作台验收员");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const jobs: Array<{ jobId: string; sessionId: string; number: string }> = [];
    const idle = (id: string) => expect.poll(async () => (await snapshot(own)).sessions.find(s => s.id === id)?.status, { timeout: 25_000 }).toBe("idle");
    const operations = async (id: string) => (await items(own, id)).flatMap(i => i.type === "notice" && i.leadOperation ? [i.leadOperation.state] : []);
    for (const item of fixture.workItems) {
      const path = `/api/team-board/gorilla/cards/${item.id}/bot`;
      await own.api("POST", path, { source: fixture.source, viewerId: fixture.viewerId, botId: bot.id, workspaceId: workspace.id, useWorktree: true });
      const read = () => own.api<PlaneBotJob>("GET", path);
      await expect.poll(async () => (await read()).rootTaskId, { timeout: 15_000 }).toBeTruthy();
      const job = await read(), lead = await firstSession(own, job.rootTaskId!);
      jobs.push({ jobId: job.jobId!, sessionId: lead.id, number: item.number });
      await idle(lead.id);
      const proposal = { action: "browser", url: "https://example.invalid/" + item.number };
      await submitMessage(own, lead.id, "[[mcp: lead_operation " + JSON.stringify(proposal) + "]]");
      await expect.poll(() => operations(lead.id), { timeout: 18_000 }).toEqual(["pending"]);
      await idle(lead.id);
    }
    const top = page.getByTestId("needs-you"), hub = page.getByTestId("responsibility-dialog");
    const entry = (index: number) => page.getByTestId("topbar-pending-plane/" + jobs[index]!.jobId);
    await expect(top).toContainText(/待处理\s*2/, { timeout: 12_000 });
    await top.click();
    for (const [i, job] of jobs.entries()) {
      await expect(entry(i)).toContainText(job.number);
      await expect(entry(i).getByText(bot.name, { exact: true })).toHaveCount(1);
    }
    await screenshot(own.app, "studio", "responsibility-fixed-two-orders", page);
    for (const i of [1, 0]) {
      if (i === 0) {
        await expect(top).toContainText(/待处理\s*1/);
        await top.click();
        await expect(entry(1)).toHaveCount(0);
      }
      await entry(i).click();
      await expect(hub).toContainText("原团队工单");
      await expect(hub).toContainText("example.invalid/" + jobs[i]!.number);
      await expect(hub).not.toContainText("example.invalid/" + jobs[1 - i]!.number);
      if (i === 1) await screenshot(own.app, "studio", "responsibility-fixed-team-action", page);
      await hub.getByRole("button", { name: "拒绝", exact: true }).click();
      await expect.poll(() => operations(jobs[i]!.sessionId)).toEqual(["rejected"]);
      if (i === 1) expect(await operations(jobs[0]!.sessionId)).toEqual(["pending"]);
      await hub.getByRole("button", { name: "关闭责任链" }).click();
    }
    await expect(top).toHaveCount(0, { timeout: 12_000 });
  } finally { await studio?.close(); await fixture.close(); }
});

for (const useWorktree of [true, false]) test(`starts on the selected intake branch in the ${useWorktree ? "worktree" : "project directory"}`, async ({}, info) => {
  const fixture = await gorillaWorkOrders();
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = own;
    const workspace = await project(own, "GorillaBranchProject");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, encoding: "utf8" }).trim();
    const originalBranch = git(workspace.path, "branch", "--show-current");
    const startBranch = "feature/intake";
    git(workspace.path, "switch", "-qc", startBranch);
    git(workspace.path, "commit", "--allow-empty", "-qm", "Plane starting point");
    const selectedCommit = git(workspace.path, "rev-parse", "HEAD");
    git(workspace.path, "switch", "-q", originalBranch);
    const bot = await createBot(own, workspace, "分支验证机器人");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const getJob = () => own.api<PlaneBotJob>("GET", `/api/team-board/gorilla/cards/${fixture.itemId}/bot`);
    expect(git(workspace.path, "branch", "--show-current")).toBe(originalBranch);
    await own.api("POST", `/api/team-board/gorilla/cards/${fixture.itemId}/bot`, {
      source: fixture.source, viewerId: fixture.viewerId, botId: bot.id, workspaceId: workspace.id, useWorktree, startBranch,
    });
    await expect.poll(getJob).toMatchObject({ mode: "managed", useWorktree, startBranch, baseCommit: selectedCommit, rootTaskId: expect.any(String) });
    const rootId = (await getJob()).rootTaskId!;
    const lead = await firstSession(own, rootId);
    expect(git(lead.cwd ?? workspace.path, "rev-parse", "HEAD")).toBe(selectedCommit);
    expect(git(workspace.path, "branch", "--show-current")).toBe(useWorktree ? originalBranch : startBranch);
    await expect.poll(async () => (await snapshot(own)).sessions.find((session) => session.id === lead.id)?.status).toBe("idle");
    await submitMessage(own, lead.id, '[[mcp: task_plan_propose {"summary":"验证任务目录","tasks":[{"title":"读取选定分支"}]}]]');
    const findWorker = async () => (await snapshot(own)).tasks.find((task) => task.managerTaskId === rootId);
    await expect.poll(findWorker).toBeTruthy();
    const worker = await firstSession(own, (await findWorker())!.id);
    expect(worker.cwd).toBe(lead.cwd ?? workspace.path);
    expect(worker.cwd === workspace.path).toBe(!useWorktree);
  } finally {
    await studio?.close();
    await fixture.close();
  }
});

for (const useWorktree of [true, false]) test(`keeps a manual Gorilla job in its ${useWorktree ? "worktree" : "project directory"} through review, requester rework and archive`, async ({}, info) => {
  test.setTimeout(210_000);
  const fixture = await gorillaWorkOrders();
  const { source, itemId, title, number, item, submissions, starts, comments, token } = fixture;
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = studio;
    const workspace = await project(studio, "GorillaManualProject");
    const bot = await createBot(studio, workspace, "发布机器人");
    const botRow = page.getByTestId("bots-nav").locator(".bot-nav-profile").filter({ hasText: bot.name });
    const botStatus = botRow.locator(".bot-nav-status");
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await studio.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const getJob = () => own.api<PlaneBotJob>("GET", `/api/team-board/gorilla/cards/${itemId}/bot`);
    await own.api("POST", `/api/team-board/gorilla/cards/${itemId}/bot`, {
      source, viewerId: fixture.viewerId, botId: bot.id, workspaceId: workspace.id, useWorktree,
    });
    await botRow.getByText(bot.name, { exact: true }).click();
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
    await botPanel.getByTestId("bot-tab-home").click();
    const homeJobs = botPanel.getByRole("region", { name: "团队工单" });
    await expect(homeJobs).toContainText(number);
    await homeJobs.getByRole("button", { name: "查看全部" }).click();
    const tickets = page.getByTestId("bot-action").getByRole("region", { name: "猩球工单" });
    await expect(tickets.getByText(`${number} · ${title}`, { exact: true })).toBeVisible();
    if (useWorktree) await capture(own, info, "plane-bot-tickets-tab");
    await page.keyboard.press("Escape");
    await expect(tickets).toHaveCount(0);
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
    await expect.poll(workerTask, { timeout: 30000, message: "等待主控实际派出修订文案任务" }).toBeTruthy();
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
    await dialog.getByLabel("关闭", { exact: true }).click();
    let previousLeaf: string | undefined, previousRoot: string | undefined;
    async function deliver(round: number) {
      await settled(worker.id);
      await writeFile(join(worker.cwd!, "sample.txt"), `Release notes, revision ${round}\n`);
      await runTool(worker.id, "task_submit_result", { summary: `已改文案第 ${round} 版`, verification: "已逐行检查 sample.txt", acceptanceChecks: [{ criterion: `改文案第 ${round} 版`, status: "verified", detail: "已逐行检查 sample.txt" }] });
      const leaf = await resultIn(own, worker.taskId!, "submitted", 25_000, previousLeaf);
      await settled(worker.id);
      await settled(lead.id);
      await acceptMockResult(own, lead.id, leaf.id, "已核对执行目录");
      await resultIn(own, worker.taskId!, "accepted", 25_000, previousLeaf);
      previousLeaf = leaf.id;
      await runTool(lead.id, "task_submit_result", { summary: `交付第 ${round} 版发布说明`, verification: "请打开执行工程，检查 sample.txt。", acceptanceChecks: [{ criterion: `交付第 ${round} 版发布说明`, status: "verified", detail: "请打开执行工程，检查 sample.txt。" }] });
      const result = await resultIn(own, rootId, "submitted", 25_000, previousRoot);
      previousRoot = result.id;
      await settled(lead.id);
      await expect.poll(getJob).toMatchObject({ state: "review", delivery: { resultId: result.id } });
      return result.id;
    }
    const firstDelivery = await deliver(1);
    await card.getByRole("button", { name: "验收交付" }).click();
    const sourceTab = dialog.getByRole("tab", { name: /查代码/ });
    const runtimeTab = dialog.getByRole("tab", { name: /看效果/ });
    await sourceTab.click();
    const workingDirectory = dialog.getByText(worker.cwd!, { exact: true }).filter({ visible: true });
    if (useWorktree && !await workingDirectory.count()) await dialog.getByText(/执行工作树 · \d+ 项/).click();
    await expect(workingDirectory).toBeVisible();
    await expect(dialog.getByText(`执行位置：${useWorktree ? "独立工作树 · 完整检出" : "项目原目录"}${job.startBranch ? ` · 起始分支 ${job.startBranch}` : ""} · 接单后已锁定`)).toBeVisible();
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
    await runtimeTab.click();
    const returnButton = dialog.getByRole("button", { name: "退回修改", exact: true });
    const reason = dialog.getByLabel("验收意见或退回原因");
    await returnButton.click();
    await reason.fill("补充回滚步骤");
    if (useWorktree) {
      const evidence = dialog.locator(".plane-bot-review-body");
      const reviewPane = dialog.locator(".plane-bot-review-decision");
      await expect(evidence.locator(".workflow-summary-text")).toHaveText("交付第 1 版发布说明");
      await expect(reviewPane.getByRole("button", { name: "验收通过", exact: true })).toBeInViewport({ ratio: 1 });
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
      await expect(runtimeTab).toHaveAttribute("aria-selected", "true");
      await expect(reason).toHaveValue("补充回滚步骤");
      await expect(reviewPane.getByRole("button", { name: "退回修改", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(dialog.getByLabel("关闭", { exact: true })).toBeInViewport({ ratio: 1 });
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
      await expect(runtimeTab).toHaveAttribute("aria-selected", "true");
      await expect(reason).toHaveValue("补充回滚步骤");
    }
    await capture(own, info, useWorktree ? "plane-manual-project-review" : "plane-manual-original-project-review");
    const unityStopped = dialog.getByRole("checkbox", { name: "Unity 已退出运行模式" });
    if (await unityStopped.isVisible()) await unityStopped.check();
    const returned = page.waitForResponse((response) => response.request().method() === "POST" &&
      (new URL(response.url()).pathname.endsWith("/user-review") || new URL(response.url()).pathname.endsWith("/original-review")));
    // A slot is available now, but the requester can still have changed the original during review.
    if (!useWorktree) item.title = "另一项工作";
    await dialog.getByRole("button", { name: "确认退回", exact: true }).click();
    const response = await returned;
    expect(response.ok(), await response.text()).toBe(true);
    const returns = async () => (await items(own, lead.id)).filter(i => i.type === "user" && i.text.includes("补充回滚步骤") && !i.delivery).length;
    if (!useWorktree) {
      await expect.poll(getJob).toMatchObject({ state: "failed", canRetry: true, failureStage: "rework", rootTaskId: rootId });
      await expect(dialog.getByText("返工已暂停", { exact: true })).toBeVisible();
      await expect(dialog.getByRole("alert").filter({ hasText: "原单范围已变化" })).toBeVisible();
      expect(await returns()).toBe(0);
      await capture(own, info, "lead-rework-blocked");
      await dialog.getByLabel("关闭", { exact: true }).click();
      await botPanel.getByTestId("bot-tab-home").click();
      await homeJobs.getByRole("button", { name: "查看全部" }).click();
      await tickets.getByRole("button", { name: /DEMO-19.*修订发布说明/ }).click();
      await expect(tickets).toContainText("原单范围已变化");
      item.stateId = "todo";
      await tickets.getByRole("button", { name: "重试返工" }).click();
      await expect(tickets).toContainText("不在「进行中」");
      await capture(own, info, "lead-rework-station");
      await page.keyboard.press("Escape");
      await expect(tickets).toHaveCount(0);
      await openTaskByTitle(page, (await snapshot(own)).tasks.find(t => t.id === rootId)!.title);
      await page.getByTestId("sidebar-activity").click();
      const actions = page.locator(".plane-bot-delivery").filter({ hasText: "返工已暂停" });
      await expect(actions).toBeVisible();
      await expect(actions).toContainText("不在「进行中」");
      item.stateId = "doing";
      await actions.getByRole("button", { name: "重试返工" }).click();
      await expect(actions).toContainText("原单范围已变化");
      await capture(own, info, "lead-rework-task");
      expect(await returns()).toBe(0);
      await botRow.getByText(bot.name, { exact: true }).click();
      await card.getByRole("button", { name: "查看工单", exact: true }).click();
      await expect(dialog.getByRole("alert")).toContainText("原单范围已变化");
      item.title = title;
      await dialog.getByRole("button", { name: "重试返工", exact: true }).click();
    }
    await expect.poll(returns, { timeout: 30_000 }).toBe(1);
    await expect.poll(getJob).toMatchObject({ rootTaskId: rootId, jobId: job.jobId, topicId: job.topicId });
    expect(starts).toEqual(["todo"]);
    if (!useWorktree) {
      await expect(dialog.getByRole("button", { name: "重试返工" })).toHaveCount(0);
      await expect(dialog.getByRole("alert").filter({ hasText: "原单范围已变化" })).toHaveCount(0);
      await capture(own, info, "lead-rework-resumed");
    }
    expect(submissions.length).toBe(0);
    const firstAccepted = await deliver(2);
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: firstAccepted } });
    const archiveRoute = `/api/team-board/bots/${bot.id}/jobs/${job.jobId}/archive`;
    expect(item.stateId).toBe("review");
    await expect(dialog.getByRole("button", { name: "归档工单专题" })).toHaveCount(0);
    expect(submissions).toEqual(["delivery-1"]);
    item.stateId = "doing";
    const rejection = "恢复步骤缺少目录";
    comments.push({ id: "requester-rejection", text: rejection, author: "工单发起人", at: Date.now() });
    await dialog.getByRole("textbox", { name: "给机器人留言" }).fill("看工单发起人的最新评论");
    await dialog.getByRole("button", { name: "交给机器人处理" }).click();
    await expect.poll(async () => (await items(own, lead.id)).some((i) => i.type === "user" && i.text.includes(rejection)), { timeout: 30_000 }).toBe(true);
    expect(item.stateId).toBe("doing");
    expect(starts).toEqual(["todo"]);
    const lastAccepted = await deliver(3);
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: lastAccepted } });
    expect(submissions).toEqual(["delivery-1", "delivery-2"]);
    expect(item.stateId).toBe("review");
    await expect(own.api("POST", archiveRoute, { resultId: lastAccepted })).rejects.toThrow(/已完成.*已取消/);
    item.stateId = "done";
    await expect.poll(getJob, { timeout: 75_000 }).toMatchObject({ jobId: job.jobId, botId: bot.id, rootTaskId: rootId, topicId: job.topicId,
      requesterReview: "confirmed", archiveReason: "requester-confirmed" });
    await expect(dialog.getByRole("button", { name: "归档工单专题" })).toBeVisible({ timeout: 75_000 });
    await expect(card.getByRole("status")).toContainText(/发起人.*验收.*可.*归档/);
    if (useWorktree) await capture(own, info, "plane-manual-archive-reminder");
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(botRow).toHaveAccessibleDescription(/归档/);
    await expect(botRow).toHaveAttribute("title", /归档/);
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
    await expect.poll(async () => (await own.api<Array<{ id: string }>>("GET", "/api/team-board/bot-attention")).some((notice) => notice.id === job.jobId)).toBe(false);
    await expect(botStatus).toHaveText("空闲");
    expect(item.stateId).toBe("done");
    await expect.poll(getJob).toMatchObject({ state: "archived", writebackHistory: expect.arrayContaining([
      expect.objectContaining({ resultId: lastAccepted, state: "sent" }),
    ]) });
    await botPanel.getByTestId("bot-tab-home").click();
    await homeJobs.getByRole("button", { name: "查看全部" }).click();
    const archivedTicket = tickets.getByRole("button", { name: new RegExp(number) });
    await expect(archivedTicket.getByText("工单已归档", { exact: true })).toBeVisible();
    if (useWorktree) await capture(own, info, "plane-bot-tickets-archived");
  } finally {
    await studio?.close();
    await fixture.close();
  }
});

test("archives a Gorilla job before delivery when its original is cancelled", async ({}, info) => {
  const fixture = await gorillaWorkOrders();
  const { source, itemId, viewerId, number, item, writes, submissions, token } = fixture;
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = studio;
    const workspace = await project(studio, "CancelledOrderProject");
    const bot = await createBot(studio, workspace, "工单归档机器人");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: token });
    const route = `/api/team-board/gorilla/cards/${itemId}/bot`;
    const job = await own.api<PlaneBotJob>("POST", route, { source, viewerId, botId: bot.id, workspaceId: workspace.id });
    await expect.poll(() => own.api<PlaneBotJob>("GET", route), { timeout: 30_000 }).toMatchObject({ rootTaskId: expect.any(String) });
    const active = await own.api<PlaneBotJob>("GET", route);
    const lead = await firstSession(own, active.rootTaskId!);
    const discussion = "请在归档时保留这段工单对话。";
    await submitMessage(own, active.botSessionId!, discussion);
    await expect.poll(async () => (await snapshot(own)).sessions.find((session) => session.id === active.botSessionId)?.status).toBe("idle");
    expect(item.stateId).toBe("doing");
    const archiveRoute = `/api/team-board/bots/${bot.id}/jobs/${job.jobId}/archive`;
    const expectArchiveBlocked = async (reason: RegExp) => {
      await expect(async () => {
        await expect(own.api("POST", archiveRoute, { scope: "topic" })).rejects.toThrow(reason);
      }).toPass({ timeout: 10_000 });
    };
    await expectArchiveBlocked(/已完成.*已取消/);
    await page.getByTestId("bots-nav").locator(".bot-nav-profile").filter({ hasText: bot.name }).getByText(bot.name, { exact: true }).click();
    const card = page.getByTestId("plane-bot-conversation-job").filter({ hasText: number });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "查看工单", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    const archive = dialog.getByRole("button", { name: "归档工单专题" });
    await expect(archive).toHaveCount(0);
    await expect(dialog.getByText(/验收通过.*已完成.*已取消/)).toBeVisible();
    item.stateId = "cancelled";
    await expect(archive).toBeVisible({ timeout: 65_000 });
    await expect(card.getByRole("status")).toContainText(/已取消.*可.*归档/);
    const current = await own.api<PlaneBotJob>("GET", route);
    expect({ archiveReason: current.archiveReason, delivery: current.delivery }).toEqual({ archiveReason: "cancelled", delivery: undefined });
    await capture(own, info, "gorilla-cancelled-archive");
    await archive.click();
    const confirm = page.getByRole("alertdialog", { name: `归档 ${number} 的工单专题？` });
    await expect(confirm.getByText(/其中 1 个任务/)).toBeVisible();
    await capture(own, info, "gorilla-cancelled-archive-confirm");
    await confirm.getByRole("button", { name: "归档专题", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => {
      const state = await snapshot(own);
      return [state.topics.find((topic) => topic.id === active.topicId), state.tasks.find((task) => task.id === active.rootTaskId),
        state.sessions.find((session) => session.id === lead.id), state.sessions.find((session) => session.id === active.botSessionId)].map((entry) => Boolean(entry?.archivedAt));
    }).toEqual([true, true, true, true]);
    await page.getByRole("navigation", { name: "Bot 页面" }).getByRole("button", { name: "聊天", exact: true }).click();
    const history = page.getByRole("region", { name: "Bot 聊天列表" }).locator("details").filter({ hasText: "已归档" });
    await history.locator("summary").click();
    await history.getByRole("button", { name: new RegExp("^" + number + ".*已归档") }).click();
    await expect(page.getByTestId("session-archived-banner")).toBeVisible();
    await expect(page.getByText(discussion, { exact: true })).toBeVisible();
    await expect(page.getByTestId("bots-nav").locator(`[data-bot-id="${bot.id}"] .bot-nav-status`).first()).toHaveText("空闲");
    await capture(own, info, "gorilla-cancelled-chat-archived");
    expect(item.stateId).toBe("cancelled");
    expect(writes).toEqual(["claim"]);
    expect(submissions.length).toBe(0);
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
