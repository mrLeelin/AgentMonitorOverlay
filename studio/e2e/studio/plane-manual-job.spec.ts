import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { PLANE_BOARD_API, type PlaneBotJob } from "@amo-studio/protocol";
import { DEMO_FILE, DEMO_FILE_TEXT, listenInStudioRange } from "@amo-studio/testkit";
import { capture, createBot, firstSession, items, leadState, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

async function planeFixture(additionalItems: { id: string; number: string; title: string }[] = []) {
  const projectId = "b56372d1-4e7b-4c84-9f57-825c428ef81f";
  const itemId = "c6426757-f560-49ef-a79a-fe74ab90ed93";
  const viewerId = "studio-reviewer", title = "修订发布说明", number = "DEMO-19";
  const token = "manual-workflow-test-key", api = `${PLANE_BOARD_API}/workspaces/demo/projects/${projectId}`;
  const item = { id: itemId, number, title, stateId: "todo", priority: "none", assigneeIds: [], labelIds: [], startDate: null, dueDate: null, revision: 1, archived: false };
  const states = [{ id: "todo", name: "Todo", group: "unstarted" }, { id: "doing", name: "In Progress", group: "started" },
    { id: "review", name: "待验收", group: "started" },
    { id: "done", name: "Done", group: "completed" }, { id: "cancelled", name: "Cancelled", group: "cancelled" }];
  const notifications = new Map<string, string>();
  const starts: string[] = [];
  const comments: { id: string; author: string; text: string; at: number; files: never[]; canEdit: boolean; canDelete: boolean }[] = [];
  const workItems = [item, ...additionalItems.map((extra) => ({ ...item, ...extra }))];
  const itemComments = new Map(workItems.map((entry) => [entry.id, entry === item ? comments : []]));
  const original = { deleted: false, projectUnavailable: false, writable: true, writes: 0 };
  let remotePort = 0;
  const remote = createServer(async (req, res) => {
    const send = (data: object, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.headers["x-api-key"] !== token) return send({}, 401);
    const path = req.url?.split("?")[0];
    if (path === PLANE_BOARD_API + "/catalog/") return send({ identity: { id: viewerId, name: "工程验收人" }, workspaces: [{ slug: "demo", name: "Demo", projects: [{ id: projectId, name: "验证项目", writable: true, missing: [] }] }] });
    if (path === api + "/work-items" && req.method === "GET") {
      if (original.projectUnavailable) return send({ message: "Plane 项目暂时不可用" }, 503);
      return send({ viewerId, writable: original.writable, name: "验证项目", states: states.map((s) => ({ ...s, color: "#777777", default: s.id === "todo" })), members: [], labels: [], items: original.deleted ? [] : workItems });
    }
    const current = workItems.find((entry) => entry.id === path?.split("/work-items/")[1]?.split("/")[0]);
    if (!current) return send({}, 404);
    const thread = itemComments.get(current.id)!;
    const detail = { ...current, description: current === item ? "修订仓库内的发布说明。" : current.title, creator: "工单发起人", url: `http://127.0.0.1:${remotePort}/demo/browse/${current.number}/`, files: [], comments: thread };
    const itemPath = api + "/work-items/" + current.id;
    if (path === itemPath && req.method === "GET") return original.deleted ? send({ message: "团队原单不存在或已归档" }, 404) : send(detail);
    if (path === itemPath + "/context" && req.method === "GET") return original.deleted ? send({ message: "团队原单不存在或已归档" }, 404)
      : send({ viewerId, readAt: Date.now(), item: detail, comments: { items: [...thread].reverse(), nextOffset: null } });
    if (path !== itemPath || req.method !== "POST") return send({}, 404);
    original.writes++;
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as { action: string; viewerId: string; resultId: string; text: string };
    if (body.viewerId !== viewerId) return send({}, 403);
    if (body.action === "bot-start") {
      starts.push(current.stateId);
      current.stateId = "doing";
      return send({ id: current.id });
    }
    if (body.action === "bot-finish") {
      const id = "delivery-" + body.resultId;
      if (!notifications.has(body.resultId)) {
        current.stateId = "review";
        thread.push({ id, text: body.text, author: "工程验收人", at: Date.now(), files: [], canEdit: false, canDelete: false });
        notifications.set(body.resultId, "工单发起人");
      }
      return send({ id });
    }
    if (body.action === "bot-feedback") {
      const receipt = thread.findIndex((comment) => comment.id === "delivery-" + body.resultId);
      const confirmation = receipt < 0 ? null : thread.slice(receipt + 1).find((comment) => comment.author === "工单发起人" && comment.text === "验收通过");
      return send(confirmation ? { status: "confirmed", commentId: confirmation.id } : { status: "waiting" });
    }
    return send({}, 400);
  });
  remotePort = await listenInStudioRange(remote);
  return { projectId, itemId, viewerId, title, number, api, item, workItems, original, notifications, starts, comments, token, remotePort,
    close: () => new Promise<void>((done) => remote.close(() => done())) };
}

test("takes three Plane tickets with one bot and opens each from its sidebar", async ({}, info) => {
  test.setTimeout(120_000);
  const fixture = await planeFixture([
    { id: "4289477a-6961-4066-a067-2699a3d84a0b", number: "DEMO-20", title: "修复侧栏搜索结果跳动" },
    { id: "98f84172-9b32-458f-9354-e1fa0c51c4e9", number: "DEMO-21", title: "补齐工单附件预览" },
  ]);
  let studio: Studio | undefined;
  try {
    studio = await launchStudio();
    const own = studio, { page } = own;
    const workspace = await project(own, "MultiPlaneProject");
    const scopedWorkspace = await project(own, "PlaneIntakeSource");
    const bot = await createBot(own, workspace, "公司Codex");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/plane/connect", { server: `http://127.0.0.1:${fixture.remotePort}`, token: fixture.token });
    await own.api("POST", "/api/team-board/plane/select", { workspace: "demo", project: fixture.projectId });
    const scope = page.getByRole("navigation", { name: "范围" });
    const botNav = page.getByTestId("bots-nav").locator(`[data-bot-id="${bot.id}"]`);
    const intake = page.getByRole("dialog", { name: "交给 Bot" });
    for (const item of fixture.workItems) {
      await scope.getByTestId(`scope-ws-${scopedWorkspace.name}`).click();
      await scope.getByRole("button", { name: "团队任务", exact: true }).click();
      await page.getByRole("button", { name: new RegExp(item.title) }).click();
      await page.getByRole("button", { name: "交给 Bot", exact: true }).click();
      await intake.getByRole("group", { name: "接单机器人" }).getByRole("button", { name: bot.name }).click();
      await intake.getByRole("button", { name: "下一步" }).click();
      const projects = intake.getByRole("group", { name: "本地 Git 项目" });
      await expect(projects.getByRole("button", { name: /PlaneIntakeSource/ })).toBeVisible();
      const executionProject = projects.getByRole("button", { name: /MultiPlaneProject/ });
      await expect(executionProject).toBeVisible();
      if (item === fixture.item) await capture(own, info, "plane-intake-all-projects-from-project-scope");
      await executionProject.click();
      await intake.getByRole("button", { name: "开始接单" }).click();
      await expect(intake).toHaveCount(0, { timeout: 25_000 });
    }
    const getJobs = () => Promise.all(fixture.workItems.map((item) => own.api<PlaneBotJob>("GET", `/api/team-board/plane/work-items/${item.id}/bot`)));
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
      await botNav.getByRole("button", { name: new RegExp(item.number) }).click();
      await expect(dialog).toContainText(item.title);
      await expect(dialog).toContainText(item.number);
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

for (const useWorktree of [true, false]) test(`starts on the selected intake branch in the ${useWorktree ? "worktree" : "project directory"}`, async ({}, info) => {
  const fixture = await planeFixture();
  let studio: Studio | undefined;
  try {
    studio = await launchStudio();
    const own = studio, { page } = own;
    const workspace = await project(own, "PlaneBranchProject");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, encoding: "utf8" }).trim();
    const originalBranch = git(workspace.path, "branch", "--show-current");
    const startBranch = "feature/intake";
    git(workspace.path, "switch", "-qc", startBranch);
    git(workspace.path, "commit", "--allow-empty", "-qm", "Plane starting point");
    const selectedCommit = git(workspace.path, "rev-parse", "HEAD");
    git(workspace.path, "switch", "-q", originalBranch);
    const bot = await createBot(own, workspace, "分支验证机器人");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/plane/connect", { server: `http://127.0.0.1:${fixture.remotePort}`, token: fixture.token });
    await own.api("POST", "/api/team-board/plane/select", { workspace: "demo", project: fixture.projectId });
    const getJob = () => own.api<PlaneBotJob>("GET", `/api/team-board/plane/work-items/${fixture.itemId}/bot`);
    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(fixture.title) }).click();
    await page.getByRole("button", { name: "交给 Bot", exact: true }).click();
    const intake = page.getByRole("dialog", { name: "交给 Bot" });
    await intake.getByRole("group", { name: "接单机器人" }).getByRole("button", { name: bot.name }).click();
    await intake.getByRole("button", { name: "下一步" }).click();
    await intake.getByRole("group", { name: "本地 Git 项目" }).getByRole("button", { name: /PlaneBranchProject/ }).click();
    const branches = intake.getByRole("combobox", { name: "起始分支" });
    await expect(branches).toHaveValue(originalBranch);
    await branches.selectOption(startBranch);
    const worktree = intake.getByRole("checkbox", { name: "创建独立工作树（worktree）" });
    await expect(worktree).toBeChecked();
    if (!useWorktree) {
      await intake.evaluate((element) => { element.style.width = "500px"; document.documentElement.dataset.theme = "dark"; });
      await worktree.uncheck();
      await worktree.scrollIntoViewIfNeeded();
      await expect(branches).toBeInViewport();
      await expect(intake.getByText(`开工时把项目原目录切换到「${startBranch}」。接单后无法更改。`)).toBeVisible();
    }
    await capture(own, info, useWorktree ? "plane-intake-start-branch-worktree" : "plane-intake-start-branch-original");
    expect(git(workspace.path, "branch", "--show-current")).toBe(originalBranch);
    await intake.getByRole("button", { name: "开始接单" }).click();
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

for (const useWorktree of [true, false]) test(`keeps a manual Plane job in its ${useWorktree ? "worktree" : "project directory"} through review, requester rework and archive`, async ({}, info) => {
  test.setTimeout(210_000);
  const fixture = await planeFixture();
  const { projectId, itemId, title, number, item, notifications, starts, comments, token, remotePort } = fixture;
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
    if (useWorktree) {
      await expect.poll(async () => (await items(own, worker.id)).some((i) =>
        i.type === "tool" && i.kind === "command" && i.summary.includes("plane-managed-permission") && i.exitCode === 0)).toBe(true);
      expect((await items(own, worker.id)).some((i) => i.type === "approval" && i.summary.includes("plane-managed-permission"))).toBe(false);
      await expect(approval).toHaveCount(0);
    } else {
      await expect(approval).toContainText("plane-managed-permission");
      await approval.getByRole("button", { name: "拒绝", exact: true }).click();
      await expect.poll(async () => (await items(own, worker.id)).some((i) => i.type === "approval" && i.state === "declined")).toBe(true);
    }
    await dialog.getByLabel("关闭", { exact: true }).click();
    let previousLeaf: string | undefined, previousRoot: string | undefined;
    async function deliver(round: number) {
      await settled(worker.id);
      await writeFile(join(worker.cwd!, "sample.txt"), `Release notes, revision ${round}\n`);
      await runTool(worker.id, "task_submit_result", { summary: `已改文案第 ${round} 版`, verification: "已逐行检查 sample.txt", acceptanceChecks: [{ criterion: `改文案第 ${round} 版`, status: "verified", detail: "已逐行检查 sample.txt" }] });
      const leaf = await resultIn(own, worker.taskId!, "submitted", 25_000, previousLeaf);
      await settled(worker.id);
      await runTool(lead.id, "task_review_result", { resultId: leaf.id, accept: true, review: "已核对执行目录" });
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
    await expect(dialog.getByText(`执行位置：${useWorktree ? "独立工作树" : "项目原目录"} · 起始分支 ${job.startBranch} · 接单后已锁定`)).toBeVisible();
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
      await expect(evidence.getByText("交付第 1 版发布说明")).toBeVisible();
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
    await dialog.getByRole("button", { name: "确认退回", exact: true }).click();
    const response = await returned;
    expect(response.ok(), await response.text()).toBe(true);
    await expect.poll(async () => (await items(own, lead.id)).some((i) => i.type === "user" && i.text.includes("补充回滚步骤")), { timeout: 30_000 }).toBe(true);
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
      await sourceTab.click();
      const nextReview = own.app.waitForEvent("window");
      await dialog.getByRole("button", { name: "打开专题 Review" }).click();
      const recorded = await nextReview;
      await expect(recorded.getByTestId("review-file-head")).toContainText(DEMO_FILE);
      await expect(recorded.locator(".gr-scroll")).toContainText("retries=3");
      await expect(recorded.getByRole("navigation", { name: "专题交付文件" })).not.toContainText("sample.txt");
      const path = await screenshot(own.app, "studio", "plane-topic-files-review", recorded, "review");
      await info.attach("plane-topic-files-review", { path, contentType: "image/png" });
      await recorded.close();
      await runtimeTab.click();
    }
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: firstAccepted } });
    const archiveRoute = `/api/team-board/plane/bots/${bot.id}/jobs/${job.jobId}/archive`;
    expect(item.stateId).toBe("review");
    await expect(dialog.getByRole("button", { name: "归档工单专题" })).toHaveCount(0);
    expect(notifications.get(firstAccepted)).toBe("工单发起人");
    const rejection = "恢复步骤缺少目录";
    comments.push({ id: "requester-rejection", text: rejection, author: "工单发起人", at: Date.now(), files: [], canEdit: false, canDelete: false });
    await dialog.getByRole("textbox", { name: "给机器人留言" }).fill("看工单发起人的最新评论");
    await dialog.getByRole("button", { name: "交给机器人处理" }).click();
    await expect.poll(async () => (await items(own, lead.id)).some((i) => i.type === "user" && i.text.includes(rejection)), { timeout: 30_000 }).toBe(true);
    expect(item.stateId).toBe("doing");
    expect(starts).toEqual(["todo", "review"]);
    const lastAccepted = await deliver(3);
    await dialog.getByRole("button", { name: "验收通过", exact: true }).click();
    await expect.poll(getJob).toMatchObject({ requesterReview: "waiting", writeback: { resultId: lastAccepted } });
    expect([...notifications.keys()]).toEqual([firstAccepted, lastAccepted]);
    expect(item.stateId).toBe("review");
    await expect(own.api("POST", archiveRoute, { resultId: lastAccepted })).rejects.toThrow(/Done.*Cancelled/);
    if (useWorktree) {
      comments.push({ id: "requester-confirmation", text: "验收通过", author: "工单发起人", at: Date.now(), files: [], canEdit: false, canDelete: false });
    } else {
      item.stateId = "done";
    }
    await expect.poll(getJob, { timeout: 75_000 }).toMatchObject({ jobId: job.jobId, botId: bot.id, rootTaskId: rootId, topicId: job.topicId,
      requesterReview: useWorktree ? "confirmed" : "waiting", archiveReason: useWorktree ? "requester-confirmed" : "done" });
    await expect(dialog.getByRole("button", { name: "归档工单专题" })).toBeVisible({ timeout: 75_000 });
    await expect(card.getByRole("status")).toContainText(useWorktree ? /发起人.*验收.*可.*归档/ : /Done.*可.*归档/);
    if (!useWorktree) await expect(dialog.getByRole("textbox", { name: "给机器人留言" })).toBeVisible();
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
    if (!useWorktree) {
      item.stateId = "doing";
      await expect(own.api("POST", archiveRoute, { scope: "topic" })).rejects.toThrow(/Done.*Cancelled/);
      await expect(dialog.getByRole("button", { name: "归档工单专题" })).toHaveCount(0);
      item.stateId = "done";
      await expect(dialog.getByRole("button", { name: "归档工单专题" })).toBeVisible({ timeout: 75_000 });
      await capture(own, info, "plane-manual-done-archive");
    }
    await dialog.getByRole("button", { name: "归档工单专题" }).click();
    const confirmArchive = page.getByRole("alertdialog", { name: `归档 ${number} 的工单专题？` });
    await expect(confirmArchive.getByText(/其中 2 个任务/)).toBeVisible();
    await confirmArchive.getByRole("button", { name: "归档专题", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await snapshot(own)).topics.find((topic) => topic.id === job.topicId)?.archivedAt).toBeTruthy();
    await expect.poll(async () => (await own.api<Array<{ id: string }>>("GET", "/api/team-board/plane/bot-attention")).some((notice) => notice.id === job.jobId)).toBe(false);
    await expect(botStatus).toHaveText("空闲");
    expect(item.stateId).toBe(useWorktree ? "review" : "done");
    expect(item.archived).toBe(false);
    await expect.poll(getJob).toMatchObject({ state: "archived", writebackHistory: expect.arrayContaining([
      expect.objectContaining({ resultId: lastAccepted, state: "sent" }),
    ]) });
    await botPanel.getByRole("button", { name: "工单", exact: true }).click();
    const archivedTicket = tickets.getByRole("button", { name: new RegExp(number) });
    await expect(archivedTicket.getByText("工单已归档", { exact: true })).toBeVisible();
    if (useWorktree) await capture(own, info, "plane-bot-tickets-archived");
  } finally {
    await studio?.close();
    await fixture.close();
  }
});

for (const { name, reason, status } of [
  { name: "Cancelled", reason: "cancelled", status: /Cancelled.*可.*归档/ },
  { name: "Archived", reason: "original-archived", status: /原单.*已归档.*可.*归档/ },
  { name: "Deleted", reason: "original-missing", status: /找不到原单.*可.*归档/ },
]) test(`archives a Plane job before delivery when its original is ${name}`, async ({}, info) => {
  const fixture = await planeFixture();
  const { api, projectId, itemId, viewerId, number, item, original, notifications, token, remotePort } = fixture;
  let studio: Studio | undefined;
  try {
    studio = await launchStudio();
    const own = studio, { page } = studio;
    const workspace = await project(studio, `Plane${name}Project`);
    const bot = await createBot(studio, workspace, "工单归档机器人");
    const server = `http://127.0.0.1:${remotePort}`;
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/plane/connect", { server, token });
    await own.api("POST", "/api/team-board/plane/select", { workspace: "demo", project: projectId });
    const route = `/api/team-board/plane/work-items/${itemId}/bot`;
    const job = await own.api<PlaneBotJob>("POST", route, { source: server + api, viewerId, botId: bot.id, workspaceId: workspace.id });
    await expect.poll(() => own.api<PlaneBotJob>("GET", route), { timeout: 30_000 }).toMatchObject({ rootTaskId: expect.any(String) });
    const active = await own.api<PlaneBotJob>("GET", route);
    const lead = await firstSession(own, active.rootTaskId!);
    expect(item.stateId).toBe("doing");
    const archiveRoute = `/api/team-board/plane/bots/${bot.id}/jobs/${job.jobId}/archive`;
    const expectArchiveBlocked = async (reason: RegExp) => {
      await expect(async () => {
        await expect(own.api("POST", archiveRoute, { scope: "topic" })).rejects.toThrow(reason);
      }).toPass({ timeout: 10_000 });
    };
    await expectArchiveBlocked(/Done.*Cancelled/);
    await page.getByTestId("bots-nav").locator(".bot-nav-profile").filter({ hasText: bot.name }).getByText(bot.name, { exact: true }).click();
    const card = page.getByTestId("plane-bot-conversation-job").filter({ hasText: number });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "查看工单", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    const archive = dialog.getByRole("button", { name: "归档工单专题" });
    await expect(archive).toHaveCount(0);
    await expect(dialog.getByText(/评论.*Done.*Cancelled/)).toBeVisible();
    if (reason === "original-missing") {
      original.projectUnavailable = true;
      await expectArchiveBlocked(/Plane 项目暂时不可用/);
      await expect(archive).toHaveCount(0);
      expect((await snapshot(own)).topics.find((topic) => topic.id === active.topicId)?.archivedAt).toBeFalsy();
      original.projectUnavailable = false;
      original.deleted = true;
      original.writable = false;
      await expectArchiveBlocked(/Done.*Cancelled/);
      await expect(archive).toHaveCount(0);
      original.writable = true;
    } else if (reason === "original-archived") item.archived = true;
    else item.stateId = "cancelled";
    await expect(archive).toBeVisible({ timeout: 65_000 });
    await expect(card.getByRole("status")).toContainText(status);
    const current = await own.api<PlaneBotJob>("GET", route);
    expect({ archiveReason: current.archiveReason, delivery: current.delivery }).toEqual({ archiveReason: reason, delivery: undefined });
    await capture(own, info, `plane-manual-${name.toLowerCase()}-archive`);
    await archive.click();
    const confirm = page.getByRole("alertdialog", { name: `归档 ${number} 的工单专题？` });
    await expect(confirm.getByText(/其中 1 个任务/)).toBeVisible();
    await capture(own, info, `plane-manual-${name.toLowerCase()}-archive-confirm`);
    await confirm.getByRole("button", { name: "归档专题", exact: true }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => {
      const state = await snapshot(own);
      return [state.topics.find((topic) => topic.id === active.topicId), state.tasks.find((task) => task.id === active.rootTaskId),
        state.sessions.find((session) => session.id === lead.id)].map((entry) => Boolean(entry?.archivedAt));
    }).toEqual([true, true, true]);
    expect(item.stateId).toBe(reason === "cancelled" ? "cancelled" : "doing");
    expect(item.archived).toBe(reason === "original-archived");
    expect(original.deleted).toBe(reason === "original-missing");
    expect(original.writes).toBe(1);
    expect(notifications.size).toBe(0);
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
