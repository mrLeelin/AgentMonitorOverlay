import { expect, test, type Page } from "@playwright/test";
import type { BotLeadTaskView, BotLeadTerm, Session, StudioBot, StudioSettings, Task, TaskHolderView, Topic } from "@amo-studio/protocol";
import { capture, firstSession, project, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, type Studio } from "../support/studio.js";
import { defaultScript } from "@amo-studio/testkit";

// Bot 持卡 step 2b (2026-12-11): the holder shows on the canvas card and the task header, and 换持卡人 there archives the
// old Bot's session and opens one with the new Bot's model and a handoff.
let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

const card = (page: Page, title: string) => page.getByRole("button", { name: title, exact: true }).and(page.getByTestId("canvas-card"));
const holder = (id: string) => studio!.api<TaskHolderView>("GET", `/api/tasks/${id}/holder`);
const sessionsOf = async (id: string) => (await snapshot(studio!)).sessions.filter((s: Session) => s.taskId === id);

test("switches a Bot-held card from the task header and archives the old holder's session", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "holder-project");
  const bot = (name: string, model: string) => studio!.api<StudioBot>("POST", "/api/bots", { name, purpose: "审核当前临时项目的改动", memory: "", profileId: "codex-mock", model, workspaceId: ws.id, enabled: true });
  const first = await bot("审核甲", "a-model");
  const second = await bot("审核乙", "b-model");
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "持卡验证", workspaceIds: [ws.id] });
  const { task } = await studio.api<{ task: Task; session: Session | null }>("POST", "/api/tasks/execute-with-bot", {
    title: "审核登录改动", workspaceId: ws.id, topicId: topic.id, executorBotId: first.id, firstSession: { profileId: "codex-mock", text: "开始审核" },
  });
  await expect.poll(async () => (await sessionsOf(task.id)).map((s) => s.status), { timeout: 25_000 }).toEqual(["idle"]);
  const old = (await sessionsOf(task.id))[0]!;
  // The mock turn ends the card in 待审阅, where a switch is refused: put it back to work, as a card being worked on.
  await studio.api("PATCH", `/api/tasks/${task.id}`, { column: "doing" });
  await studio.api("PUT", `/api/tasks/${task.id}/canvas`, { onCanvas: true });

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-viewport")).toBeVisible();
  await expect(card(page, task.title).getByTestId("holder-badge")).toContainText(first.name);
  await capture(studio, info, "bot-holder-canvas-card");

  await card(page, task.title).click();
  await page.getByRole("button", { name: "打开任务", exact: true }).click();
  const tag = page.getByTestId("holder-tag");
  await expect(tag).toContainText(first.name);
  const effort = old.options.effort === "high" ? "medium" : "high";
  await studio.api("PATCH", `/api/sessions/${old.id}/options`, { effort });
  await expect(tag.getByTestId("holder-override")).toHaveAttribute("title", /思考强度/);
  await capture(studio, info, "bot-holder-effort-override");
  await studio.api("PATCH", `/api/sessions/${old.id}/options`, { effort: old.options.effort ?? null });
  await expect(tag.getByTestId("holder-override")).toHaveCount(0);
  await tag.click();
  await page.getByTestId("holder-menu").getByRole("menuitem", { name: "换持卡人…" }).click();
  const dialog = page.getByTestId("holder-dialog");
  await dialog.getByRole("radio", { name: new RegExp(second.name) }).check();
  await dialog.getByLabel("换人理由（选填，显示在卡上）").fill("乙更熟登录模块");
  await dialog.getByLabel("交接备注（选填，写进新会话的第一句话）").fill("已看完前两个文件");
  await capture(studio, info, "bot-holder-switch-dialog");
  await dialog.getByRole("button", { name: "换", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(async () => (await holder(task.id)).holderBot?.name, { timeout: 25_000 }).toBe(second.name);
  await expect.poll(async () => (await holder(task.id)).switch, { timeout: 25_000 }).toBeUndefined();
  expect((await holder(task.id)).generation).toBe(2);
  const sessions = await sessionsOf(task.id);
  expect(sessions.find((s) => s.id === old.id)?.archivedAt).toBeTruthy();
  const fresh = sessions.find((s) => s.id !== old.id && !s.archivedAt);
  expect(fresh?.options).toMatchObject({ model: "b-model" });
  await expect(tag).toContainText(second.name);
  await expect(tag).toContainText("理由");
  await capture(studio, info, "bot-holder-switched");

  // Step 3: the old holder's session is shown read-only with no way back.
  await page.getByTestId("archived-toggle").click();
  const row = page.getByTestId("archived-row");
  await expect(row).toContainText("换持卡人时归档");
  await row.hover(); // the row's actions only show on hover
  await expect(row.getByRole("button", { name: "恢复", exact: true })).toHaveCount(0);
  await row.getByRole("button", { name: "查看", exact: true }).click();
  const banner = page.getByTestId("session-archived-banner");
  await expect(banner).toContainText("不能恢复");
  await expect(banner.getByTestId("session-unarchive")).toHaveCount(0);
  await capture(studio, info, "bot-holder-retired-session");
});

// Bot 持卡 step 3 (2026-12-11): a lead names the holder when it dispatches (主控派), then switches it (主控换).
test("a lead dispatches a card to a named Bot and later switches its holder", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "lead-holder-project");
  const bot = (name: string, model: string) => studio!.api<StudioBot>("POST", "/api/bots", { name, purpose: "审核支付相关改动", memory: "", profileId: "codex-mock", model, workspaceId: ws.id, enabled: true });
  const first = await bot("支付甲", "a-model");
  const second = await bot("支付乙", "b-model");
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "主控派持卡", workspaceIds: [ws.id] });
  const command = (tool: string, args: object) => `[[mcp: ${tool} ${JSON.stringify(args)}]]`;
  const settled = (id: string) => expect.poll(async () => (await snapshot(studio!)).sessions.find((s) => s.id === id)?.status, { timeout: 25_000 }).toMatch(/idle|completed/);
  const { task: lead, session: leadSession } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "支付主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: "等待派工。" },
  });
  await settled(leadSession.id);
  await submitMessage(studio, leadSession.id, command("task_plan_propose", {
    summary: "审核支付改动", tasks: [{ key: "pay", title: "审核支付改动", firstMessage: "审核支付模块的改动。", holderBotId: first.id, holderReason: "甲看过这块代码" }],
  }));
  const findCard = async () => (await snapshot(studio!)).tasks.find((t) => t.managerTaskId === lead.id && t.title === "审核支付改动");
  await expect.poll(findCard, { timeout: 30_000 }).toBeTruthy();
  const cardTask = (await findCard())!;
  expect(cardTask).toMatchObject({ holderBot: { id: first.id }, holderSource: "lead", holderReason: "甲看过这块代码" });
  const old = await firstSession(studio, cardTask.id);
  expect(old.options).toMatchObject({ model: "a-model" });
  await settled(old.id);
  await settled(leadSession.id);
  await studio.api("PATCH", `/api/tasks/${cardTask.id}`, { column: "doing" });

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(card(page, cardTask.title).getByTestId("holder-source")).toHaveText("主控派");
  await card(page, cardTask.title).click();
  await page.getByRole("button", { name: "打开任务", exact: true }).click();
  const tag = page.getByTestId("holder-tag");
  await expect(tag).toContainText(first.name);
  await expect(tag.getByTestId("holder-source")).toHaveText("主控派");
  await expect(tag.getByTestId("holder-source")).toHaveAttribute("title", "派工理由：甲看过这块代码");
  await capture(studio, info, "bot-holder-lead-dispatched");

  await submitMessage(studio, leadSession.id, command("task_holder_set", { taskId: cardTask.id, botId: second.id, reason: "乙负责后半段", summary: "前半段已审完", operationId: "lead-switch-1" }));
  await expect.poll(async () => (await holder(cardTask.id)).holderBot?.name, { timeout: 25_000 }).toBe(second.name);
  await expect.poll(async () => (await holder(cardTask.id)).switch, { timeout: 25_000 }).toBeUndefined();
  const sessions = await sessionsOf(cardTask.id);
  expect(sessions.find((s) => s.id === old.id)).toMatchObject({ holderRetired: true });
  expect(sessions.find((s) => s.id !== old.id && !s.archivedAt)?.options).toMatchObject({ model: "b-model" });
  await expect(tag).toContainText(second.name);
  await expect(tag.getByTestId("holder-source")).toHaveText("主控换");
  await expect(tag.getByTestId("holder-source")).toHaveAttribute("title", "换人理由：乙负责后半段");
  await capture(studio, info, "bot-holder-lead-switched");
});

// Bot 持卡 step 4 (2026-12-11): a 派工组 hands a behavior to a Bot (the 「交给 Bot」 column); the lead's route then puts
// that Bot on the card (路线指派), and a disabled Bot shows red and makes the dispatch fail with how to fix it.
test("a routing group hands a behavior to a Bot and the lead's route puts it on the card", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "route-holder-project");
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "界面助手", purpose: "做复杂界面", memory: "", profileId: "codex-mock", model: "ui-model", workspaceId: ws.id, enabled: true });
  const behaviors = [
    { id: "beh-ui", key: "ui", name: "复杂 UI", description: "多状态的界面和交互" },
    { id: "beh-fix", key: "fix", name: "小修", description: "一两处的改动" },
  ];
  await studio.api("PUT", "/api/settings", { routingConfig: {
    behaviors, defaultGroupId: "ui-group",
    groups: [{ id: "ui-group", name: "界面组", lanes: [{ id: "fallback", profileId: "codex-mock", model: "mock-model", isFallback: true, behaviorIds: ["beh-fix"] }] }],
  } });

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("tab", { name: "主控派工组", exact: true }).click();
  const column = dialog.getByTestId("rg-bot-lane");
  await dialog.locator(".rg-pool-chip", { hasText: "复杂 UI" }).dragTo(column);
  const row = column.getByTestId("rg-bot-route");
  await expect(row).toContainText("复杂 UI");
  await expect(row).toContainText(bot.name);
  await expect(row).toContainText("ui-model");
  const routes = async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).routingConfig.groups[0]?.botRoutes;
  await expect.poll(routes).toEqual([{ behaviorId: "beh-ui", botId: bot.id }]);
  await capture(studio, info, "bot-holder-routing-column");
  await page.keyboard.press("Escape");

  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "路线指派持卡", workspaceIds: [ws.id] });
  const command = (tool: string, args: object) => `[[mcp: ${tool} ${JSON.stringify(args)}]]`;
  const settled = (id: string) => expect.poll(async () => (await snapshot(studio!)).sessions.find((s) => s.id === id)?.status, { timeout: 25_000 }).toMatch(/idle|completed/);
  const { task: lead, session: leadSession } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "界面主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: "等待派工。" },
  });
  await settled(leadSession.id);
  await submitMessage(studio, leadSession.id, command("task_plan_propose", { summary: "做设置页", tasks: [{ key: "ui", title: "做设置页界面", firstMessage: "做设置页的界面。", route: "ui" }] }));
  const findCard = async (title: string) => (await snapshot(studio!)).tasks.find((t) => t.managerTaskId === lead.id && t.title === title);
  await expect.poll(() => findCard("做设置页界面"), { timeout: 30_000 }).toBeTruthy();
  const cardTask = (await findCard("做设置页界面"))!;
  expect(cardTask).toMatchObject({ holderBot: { id: bot.id }, holderSource: "route", holderReason: "派工组「界面组」· 复杂 UI" });
  const first = await firstSession(studio, cardTask.id);
  expect(first.options).toMatchObject({ model: "ui-model" });
  await settled(first.id);
  await settled(leadSession.id);
  await studio.api("PATCH", `/api/tasks/${cardTask.id}`, { column: "doing" });

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(card(page, cardTask.title).getByTestId("holder-source")).toHaveText("路线指派");
  await card(page, cardTask.title).click();
  await page.getByRole("button", { name: "打开任务", exact: true }).click();
  const tag = page.getByTestId("holder-tag");
  await expect(tag.getByTestId("holder-source")).toHaveText("路线指派");
  await expect(tag.getByTestId("holder-source")).toHaveAttribute("title", "派工组「界面组」· 复杂 UI");
  await capture(studio, info, "bot-holder-route-dispatched");

  // A disabled Bot stays on the route, shown red; the lead's dispatch on it fails and nothing is created.
  await studio.api("PATCH", `/api/bots/${bot.id}`, { enabled: false });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await dialog.getByRole("tab", { name: "主控派工组", exact: true }).click();
  await expect(row).toHaveAttribute("data-unavailable", "");
  await expect(row).toContainText("Bot 已停用，派工会失败");
  await capture(studio, info, "bot-holder-routing-unavailable");
  await page.keyboard.press("Escape");

  await submitMessage(studio, leadSession.id, command("task_plan_propose", { summary: "再做一页", tasks: [{ key: "ui2", title: "做关于页界面", firstMessage: "做关于页的界面。", route: "ui" }] }));
  const lastReply = async () => (await studio!.api<Array<{ type: string; markdown?: string }>>("GET", `/api/sessions/${leadSession.id}/items`)).filter((i) => i.type === "agent").at(-1)?.markdown ?? "";
  await expect.poll(lastReply, { timeout: 25_000 }).toContain("接不了这张卡");
  expect(await findCard("做关于页界面")).toBeUndefined();
  await settled(leadSession.id);
  const reason = "界面助手已停用，先用兜底模型改文案";
  await submitMessage(studio, leadSession.id, command("task_plan_propose", { summary: "改文案", tasks: [
    { key: "copy", title: "修改关于页文案", route: "ui", holderBotId: null, holderReason: reason, firstMessage: "仅修改文案。" },
  ] }));
  await expect.poll(lastReply, { timeout: 25_000 }).toContain("proposalId");
  const fallbackTask = await findCard("修改关于页文案");
  expect(fallbackTask).toMatchObject({ holderReason: reason });
  expect((await firstSession(studio, fallbackTask!.id)).options.model).toBe("mock-model");
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  const fallback = card(page, "修改关于页文案");
  await expect(fallback.getByTestId("route-decline")).toHaveAttribute("title", `派工时改用兜底模型的理由：${reason}`);
  await capture(studio, info, "bot-holder-route-declined");
  await fallback.click();
  await page.getByRole("button", { name: "打开任务", exact: true }).click();
  await expect(page.getByTestId("task-title").getByTestId("route-decline")).toHaveAttribute("title", `派工时改用兜底模型的理由：${reason}`);
  await capture(studio, info, "bot-holder-route-declined-task");
});

// Bot 持卡 step 5 (2026-12-11): 编辑项目 → 可接卡的 Bot limits which Bots may hold the project's cards; a lead's dispatch
// to a Bot off the list fails with how to fix it, and one on it goes through.
test("a project's 可接卡 Bot list is set in 编辑项目 and refuses a dispatch to a Bot off it", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "allowed-bots-project");
  const bot = (name: string, model: string) => studio!.api<StudioBot>("POST", "/api/bots", { name, purpose: "做这个项目的改动", memory: "", profileId: "codex-mock", model, workspaceId: ws.id, enabled: true });
  const inside = await bot("名单内", "in-model");
  const outside = await bot("名单外", "out-model");

  await page.getByTestId(`scope-ws-${ws.name}`).click({ button: "right" });
  await page.getByTestId("edit-project-item").click();
  const edit = page.getByTestId("edit-project");
  const section = edit.getByTestId("edit-project-bots");
  await expect(section.getByRole("checkbox")).toHaveCount(2);
  await section.getByRole("checkbox", { name: new RegExp(inside.name) }).check();
  await capture(studio, info, "bot-holder-project-allowed");
  await edit.getByTestId("edit-project-save").click();
  await expect(edit).toHaveCount(0);
  const allowed = async () => (await snapshot(studio!)).workspaces.find((w) => w.id === ws.id)?.allowedBotIds;
  await expect.poll(allowed).toEqual([inside.id]);

  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "可接卡名单", workspaceIds: [ws.id] });
  const command = (tool: string, args: object) => `[[mcp: ${tool} ${JSON.stringify(args)}]]`;
  const settled = (id: string) => expect.poll(async () => (await snapshot(studio!)).sessions.find((s) => s.id === id)?.status, { timeout: 25_000 }).toMatch(/idle|completed/);
  const { task: lead, session: leadSession } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "名单主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: "等待派工。" },
  });
  await settled(leadSession.id);
  const findCard = async (title: string) => (await snapshot(studio!)).tasks.find((t) => t.managerTaskId === lead.id && t.title === title);
  const lastReply = async () => (await studio!.api<Array<{ type: string; markdown?: string }>>("GET", `/api/sessions/${leadSession.id}/items`)).filter((i) => i.type === "agent").at(-1)?.markdown ?? "";

  await submitMessage(studio, leadSession.id, command("task_plan_propose", { summary: "派给名单外", tasks: [{ key: "out", title: "名单外的卡", firstMessage: "改一处。", holderBotId: outside.id, holderReason: "试名单" }] }));
  await expect.poll(lastReply, { timeout: 25_000 }).toContain("可接卡 Bot 名单里没有「名单外」");
  expect(await findCard("名单外的卡")).toBeUndefined();
  await settled(leadSession.id);

  await submitMessage(studio, leadSession.id, command("task_plan_propose", { summary: "派给名单内", tasks: [{ key: "in", title: "名单内的卡", firstMessage: "改一处。", holderBotId: inside.id, holderReason: "在名单里" }] }));
  await expect.poll(() => findCard("名单内的卡"), { timeout: 30_000 }).toMatchObject({ holderBot: { id: inside.id } });

  // Reopened, the dialog shows the saved list.
  await page.getByTestId(`scope-ws-${ws.name}`).click({ button: "right" });
  await page.getByTestId("edit-project-item").click();
  await expect(section.getByRole("checkbox", { name: new RegExp(inside.name) })).toBeChecked();
  await expect(section.getByRole("checkbox", { name: new RegExp(outside.name) })).not.toBeChecked();
});

// Bot 持卡 step 6 (2026-12-11): the Bot's home lists the cards it holds, by project with the project's review counts, and
// 换持卡人 shows each candidate's record in this project and how many cards it holds now.
test("a Bot's home lists the cards it holds, and 换持卡人 shows each Bot's record", async ({}, info) => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "held-project");
  const bot = (name: string, model: string) => studio!.api<StudioBot>("POST", "/api/bots", { name, purpose: "改当前临时项目的界面", memory: "", profileId: "codex-mock", model, workspaceId: ws.id, enabled: true });
  const first = await bot("界面甲", "a-model");
  const second = await bot("界面乙", "b-model");
  const { task } = await studio.api<{ task: Task; session: Session | null }>("POST", "/api/tasks/execute-with-bot", {
    title: "改设置页布局", workspaceId: ws.id, executorBotId: first.id, firstSession: { profileId: "codex-mock", text: "开始改" },
  });
  await expect.poll(async () => (await sessionsOf(task.id)).map((s) => s.status), { timeout: 25_000 }).toEqual(["idle"]);
  await studio.api("PATCH", `/api/tasks/${task.id}`, { column: "doing" });
  // The counts come from reviews (host tests cover the counting); here they are served as the Host would.
  const at = new Date().toISOString();
  await page.route("**/api/bots/delivery-stats", (route) => route.fulfill({ json: [
    { botId: first.id, rows: [{ workspaceId: ws.id, model: "a-model", accepted: 2, returned: 1, lastAt: at }, { workspaceId: ws.id, lead: true, accepted: 4, returned: 0, lastAt: at }] },
    { botId: second.id, rows: [{ workspaceId: "elsewhere", accepted: 3, returned: 0, lastAt: at }] },
  ] }));

  await page.getByTestId("bots-nav").getByRole("button", { name: first.name, exact: true }).click();
  const home = page.getByTestId("bot-workspace");
  const section = home.locator("details").filter({ has: page.locator("summary", { hasText: "持有的卡" }) });
  await expect(section.locator("summary")).toContainText("1");
  const group = section.getByRole("region", { name: `持有的卡：${ws.name}` });
  await expect(group).toContainText("验收 2 · 退回 1");
  await expect(group.getByTestId("bot-held-card")).toContainText(task.title);
  await expect(group.getByTestId("bot-held-card")).toContainText("进行中");
  await capture(studio, info, "bot-held-cards");
  // The other Bot holds nothing: no section.
  await page.getByTestId("bots-nav").getByRole("button", { name: second.name, exact: true }).click();
  await expect(home.locator("summary", { hasText: "持有的卡" })).toHaveCount(0);

  await page.getByTestId("bots-nav").getByRole("button", { name: first.name, exact: true }).click();
  await group.getByTestId("bot-held-card").click();
  const tag = page.getByTestId("holder-tag");
  await expect(tag).toContainText(first.name);
  await tag.click();
  await page.getByTestId("holder-menu").getByRole("menuitem", { name: "换持卡人…" }).click();
  const dialog = page.getByTestId("holder-dialog");
  await expect(dialog.getByRole("radio", { name: new RegExp(second.name) })).toBeVisible();
  const records = dialog.getByTestId("holder-record");
  await expect(records.filter({ hasText: "这个工程还没有验收记录 · 手上 0 张没结束的卡" })).toHaveCount(1);
  await expect(records.filter({ hasText: "这个工程验收 2 次、退回 1 次 · 手上 1 张没结束的卡" })).toHaveCount(1);
  await capture(studio, info, "bot-holder-switch-record");
});

// Bot 持卡 step 7 (2026-12-11): a Bot files 开专题提案 with bot_topic_propose; the cards sit under the turn that filed them,
// 「同意，开专题」 builds the topic with the Bot as its read-only root lead, 「不用了」 sets one aside.
test("a Bot's 开专题提案 shows under its reply, and 同意 builds the topic with the Bot as its root lead", async ({}, info) => {
  let workspaceId = "";
  studio = await launchStudio({ mockScript: (req) => {
    if (req.afterToolOutput) return { kind: "text", text: "提案写好了，你看要不要开。" };
    const text = req.lastUserText;
    const second = text.includes("【第二个提案】");
    if (!text.includes("【开专题】") && !second) return { kind: "text", text: "好的。" };
    return defaultScript({ ...req, lastUserText: `[[mcp: bot_topic_propose ${JSON.stringify({
      operationId: second ? "release-docs-2" : "release-docs-1",
      workspaceId: workspaceId,
      topicTitle: second ? "清理发布脚本" : "补齐发布说明",
      goal: second ? "删掉发布脚本里没人用的旧步骤。" : "给发布流程补一份人和 AI 都能照着做的说明。",
      split: second ? "1. 找出没人用的步骤\n2. 逐个删掉并验证" : "1. 读一遍 release.mjs\n2. 写出步骤和坑\n3. 放进 studio/docs",
      useWorktree: !second,
    })}]]` });
  } });
  const { page } = studio;
  const ws = await project(studio, "提案项目");
  workspaceId = ws.id;
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "发布助手", purpose: "整理发布流程", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true });
  await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});

  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const input = page.getByRole("textbox", { name: "输入消息", exact: true });
  await input.fill("【开专题】发布流程该补点什么？");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  const cards = page.getByTestId("bot-topic-proposal");
  await expect(cards).toHaveCount(1, { timeout: 45_000 });
  const first = cards.filter({ hasText: "补齐发布说明" });
  await expect(first).toContainText("等你决定");
  await expect(first).toContainText("项目：提案项目");
  await expect(first).toContainText("执行目录：新的共享工作树");
  await expect(first).toContainText("给发布流程补一份人和 AI 都能照着做的说明。");
  await first.locator("summary", { hasText: "拆分思路" }).click();
  await expect(first).toContainText("放进 studio/docs");
  await capture(studio, info, "bot-topic-proposal");

  await first.getByTestId("bot-topic-proposal-accept").click();
  await expect(first).toContainText("已开专题");
  const topic = (await studio.api<{ topics: Topic[] }>("GET", "/api/state")).topics.find((entry) => entry.title === "补齐发布说明")!;
  const state = await studio.api<{ tasks: Task[] }>("GET", "/api/state");
  const held = state.tasks.find((task) => task.topicId === topic.id)!;
  expect(held.title).toBe("补齐发布说明");
  // The Bot is its root lead, read-only; a second click on 打开专题 just goes back to it.
  const view = await studio.api<BotLeadTaskView>("GET", `/api/tasks/${held.id}/bot-lead`);
  expect(view.state).toMatchObject({ kind: "appointed", term: { botId: bot.id } });
  if (view.state?.kind !== "appointed") throw new Error("专题未任命主控");
  const term = await studio.api<BotLeadTerm>("GET", `/api/tasks/${held.id}/bot-lead/terms/${view.state.term.termId}`);
  expect(term).toMatchObject({ botId: bot.id, source: { kind: "bot-proposal" }, snapshot: { options: { permission: "read-only" } } });
  await first.getByRole("button", { name: "打开专题", exact: true }).click();
  await expect(page.getByTestId("canvas-viewport")).toBeVisible({ timeout: 15_000 });
  await expect(card(page, held.title)).toBeVisible();
  await capture(studio, info, "bot-topic-proposal-accepted");

  // Back in the chat, a second proposal is set aside with 不用了; the card stays, greyed, and builds nothing.
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  await input.fill("【第二个提案】发布脚本能删点什么？");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const extra = page.getByTestId("bot-topic-proposal").filter({ hasText: "清理发布脚本" });
  await expect(extra).toContainText("等你决定", { timeout: 45_000 });
  await expect(extra).toContainText("执行目录：项目原目录");
  await extra.getByRole("button", { name: "不用了", exact: true }).click();
  await expect(extra).toContainText("已拒绝");
  await expect(extra.getByTestId("bot-topic-proposal-accept")).toHaveCount(0);
  expect((await studio.api<{ topics: Topic[] }>("GET", "/api/state")).topics.some((entry) => entry.title === "清理发布脚本")).toBe(false);
  await capture(studio, info, "bot-topic-proposal-declined");
});
