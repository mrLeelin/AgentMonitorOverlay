import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, BotHomeWorkPreview, GroupWorkPreview, ResponsibilityView, Session, StudioSettings, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { defaultScript, type MockScript } from "@amo-studio/testkit";
import { createBot, firstSession, items, project, resultIn, snapshot, submitMessage, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

const mockScript: MockScript = req => {
  if (req.lastUserText.includes('"单聊意图":true') && JSON.parse(req.lastUserText).本人==="请开发一套完整的商城系统")
    return {kind:"text",text:'{"action":"assign","kind":"lead","changesAllowed":true}'};
  if (req.afterToolOutput || !req.lastUserText.startsWith("检查清单")) return defaultScript(req);
  const exec = req.tools.includes("exec_command");
  const command = "cmd /c echo check-preview";
  return { kind: "function_call", name: exec ? "exec_command" : "shell_command", arguments: {
    ...(exec ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "验证预览清单的本次输出",
  } };
};
const standard = async (studio: Studio) => {
  const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
  await studio.api("PUT", "/api/execution-policy", { expected, value: { ownerBased: true, defaultMode: "standard", projects: [] } });
};
const settled = async (studio: Studio, id: string) => expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === id)?.status, { timeout: 30000 }).toBe("idle");
const approval = async (studio: Studio, id: string) => (await items(studio, id)).filter(i => i.type === "approval").at(-1);
const submit = async (studio: Studio, taskId: string, sessionId: string, summary: string) => studio.api<TaskResult>("POST", "/api/tasks/" + taskId + "/workflow/submit", {
  sessionId, summary, verification: "已逐项核对交办要求，验证通过。", acceptanceChecks: [{ criterion: "界面清单", status: "verified", detail: "预览清单与交办要求一致" }],
});
const room = (studio: Studio) => studio.page.getByTestId("responsibility-dialog");
const open = async (studio: Studio) => {
  await studio.page.getByTestId("responsibility-open").click();
  await expect(room(studio).getByTestId("responsibility-root").first()).toBeVisible();
};

test("the commissioning bot resolves the worker's exact approval and rejection through its original conversation", async () => {
  test.setTimeout(135000);
  const studio = await launchStudio({ mockScript, taskSidebar: false });
  try {
    await standard(studio);
    const { page, app } = studio;
    const ws = await project(studio, "星河商城");
    const bot = await createBot(studio, ws, "小禾");
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const draft = { operationId: "new-shop", sessionId: home.id, workspaceId: ws.id, text: "请开发一套完整的商城系统" };
    const start = "/api/bots/" + bot.id + "/home-work/";
    const preview = await studio.api<BotHomeWorkPreview>("POST", start + "resolve", draft);
    expect(preview.kind).toBe("lead");
    const { taskId } = await studio.api<{ taskId: string }>("POST", start + "dispatch", { ...draft, conversationId:preview.conversationId, revision: preview.revision, action: "lead", confirm: true });
    const lead = await firstSession(studio, taskId);
    await settled(studio, lead.id);
    const plan = { summary: "制作并复核商城入口", tasks: [
      { title: "生成商城预览清单", permission: "workspace-write", firstMessage: "整理预览清单" },
      { title: "核对按钮布局", permission: "read-only", firstMessage: "复核布局" },
    ] };
    await submitMessage(studio, lead.id, "[[mcp: task_plan_propose " + JSON.stringify(plan) + "]]");
    const state = async () => (await snapshot(studio)).tasks.filter(t => t.managerTaskId === taskId);
    await expect.poll(async () => (await state()).length, { timeout: 30000 }).toBe(2);
    const child = (await state()).find(t => t.title === plan.tasks[0]!.title)!;
    const worker = await firstSession(studio, child.id);
    await settled(studio, worker.id);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await submitMessage(studio, worker.id, "检查清单并等待本次批准");
    await expect.poll(async () => (await approval(studio, worker.id))?.state, { timeout: 25000 }).toBe("pending");
    const trigger = page.getByTestId("responsibility-open");
    await expect(trigger).toContainText("1 待审批", { timeout: 12000 });
    const inline = page.getByTestId("contact-request");
    await expect(inline).toHaveCount(1);
    await expect(inline).toContainText("check-preview");
    await expect(inline).toContainText(ws.name);
    await expect(inline).toContainText(child.title);
    const navWork = page.locator(".bot-nav-work").filter({ hasText: "商城系统" });
    await expect(navWork).toContainText("等你处理");
    await expect(navWork).not.toContainText("已验收");
    await expect(inline.locator(".rc-actor .task-model-effort").first()).toBeVisible();
    await screenshot(app, "studio", "rc-1230/home-approval", page);
    // An open temporary chat for the same bot must not consume a navigation meant for the commissioning session.
    const head = page.getByTestId("thread-head");
    await head.getByRole("button", { name: "新聊天", exact: true }).click();
    await page.getByRole("textbox", { name: "聊天消息", exact: true }).fill("这次讨论只介绍配色。");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByTestId("msg-agent").filter({ hasText: "只介绍配色" }).first()).toBeVisible({ timeout: 20000 });
    await expect(head).toContainText("临时聊天");
    await expect(inline).toHaveCount(0);
    await expect(page.getByText(/check-preview/)).toHaveCount(0);
    await screenshot(app, "studio", "rc-1230/other-chat", page);
    await page.getByTestId("needs-you").click();
    await page.getByTestId("topbar-pending-" + taskId).click();
    await expect(head).toContainText("主聊天");
    await expect(inline).toHaveCount(1);
    const dialog = room(studio);
    await expect(dialog.getByTestId("responsibility-root")).toHaveCount(1);
    await expect(dialog.getByTestId("responsibility-node")).toHaveCount(0);
    await expect(dialog.getByTestId("approval")).toContainText("check-preview");
    await expect(dialog.locator(".rc-entry").first()).toContainText(bot.name);
    await expect(dialog.locator(".rc-entry .bot-avatar").first()).toBeVisible();
    for (const theme of ["dark", "light"]) {
      await page.evaluate(t => document.documentElement.setAttribute("data-theme", t), theme);
      await screenshot(app, "studio", "rc-1230/tree-approval-" + theme, page);
    }
    const turns = async () => (await items(studio, lead.id)).filter(item => item.type === "turn").length;
    const beforeBrowse = await turns();
    const window = await app.browserWindow(page);
    const [width, height] = await window.evaluate(win => win.getContentSize());
    await window.evaluate(win => { win.setMinimumSize(540, 480); win.setContentSize(650, 780); });
    await expect.poll(() => dialog.locator(".rc-layout").evaluate(el => getComputedStyle(el).flexDirection)).toBe("column");
    await expect.poll(() => dialog.evaluate(el => [...el.querySelectorAll(".rc-branches, .rc-detail, .rc-request")].every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    await expect(dialog.getByTestId("responsibility-root")).toBeInViewport({ ratio: 0.99 });
    await screenshot(app, "studio", "rc-1230/tree-narrow", page);
    await dialog.getByRole("button", { name: "全部收起" }).click();
    await expect(dialog.getByTestId("responsibility-root")).toHaveCount(0);
    await dialog.getByRole("button", { name: "全部展开" }).click();
    await expect(dialog.getByTestId("responsibility-root")).toHaveCount(1);
    await window.evaluate((win, size) => win.setContentSize(size.width, size.height), { width: width!, height: height! });
    await expect.poll(() => dialog.locator(".rc-layout").evaluate(el => getComputedStyle(el).flexDirection)).toBe("row");
    await dialog.getByRole("button", { name: "进入主控系统" }).click();
    await expect(dialog.getByTestId("responsibility-node")).toHaveCount(3);
    await screenshot(app, "studio", "rc-1230/inside", page);
    expect(await turns()).toBe(beforeBrowse);
    await dialog.getByRole("button", { name: "返回责任链" }).click();
    await dialog.getByRole("button", { name: "关闭责任链" }).click();
    await inline.getByRole("button", { name: "批准", exact: true }).click();
    await expect.poll(async () => (await approval(studio, worker.id))?.state).toBe("accepted");
    await settled(studio, worker.id);
    await expect(inline).toHaveCount(0);
    await expect(navWork).not.toContainText("等你处理");
    await expect(page.getByTestId("contact-receipt")).toContainText("已批准");
    await screenshot(app, "studio", "rc-1230/approval-receipt", page);
    await open(studio);
    await submitMessage(studio, worker.id, "检查清单再次申请");
    await expect(dialog.getByTestId("approval")).toBeVisible({ timeout: 25000 });
    await dialog.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => (await approval(studio, worker.id))?.state).toBe("declined");
    await settled(studio, worker.id);
    expect((await items(studio, worker.id)).filter(i => i.type === "approval").map(i => i.state)).toEqual(["accepted", "declined"]);
    expect((await items(studio, home.id)).filter(i => i.type === "approval")).toHaveLength(0);
    expect((await firstSession(studio, child.id)).options.permission).toBe(worker.options.permission);
    await dialog.getByText("审批与答复记录").click();
    await expect(dialog.locator(".rc-receipt")).toHaveCount(2);
    await expect(dialog.locator(".rc-receipt").first()).toContainText("已拒绝");
    await expect(dialog.locator(".rc-receipt").last()).toContainText("已批准");
    await expect(dialog.locator(".rc-history")).not.toContainText("check-preview");
    await expect(page.getByText("已拒绝本次操作", { exact: true })).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "responsibility-history", page);
    await submitMessage(studio, worker.id, "[[ask-async]] [[slow]]");
    const question = dialog.getByTestId("question-card");
    await expect(question).toContainText("你最喜欢哪个季节", { timeout: 26000 });
    await question.getByRole("radio", { name: /夏天/ }).click();
    await question.getByRole("button", { name: "提交" }).click();
    await expect.poll(async () => (await items(studio, worker.id)).some(i => i.type === "question" && i.state === "answered")).toBe(true);
    await expect(question).toHaveCount(0);
    await settled(studio, worker.id);
    await dialog.getByRole("button", { name: "进入主控系统" }).click();
    await dialog.getByRole("button", { name: child.title, exact: true }).click();
    await expect(page.getByTestId("msg-user").filter({ hasText: "检查清单再次申请" }).first()).toBeVisible();
    await open(studio);
    await room(studio).getByRole("button", { name: "打开机器人" }).click();
    await expect(page.getByTestId("thread-head")).toContainText(bot.name);
    await open(studio);
    await dialog.locator(".rc-follow summary").click();
    await dialog.getByLabel("追加要求", { exact: true }).fill("继续核对商城入口的按压效果");
    await dialog.getByRole("button", { name: "发给负责人" }).click();
    await expect.poll(async () => (await items(studio, lead.id)).filter(i => i.type === "user" && i.text.includes("继续核对商城入口的按压效果")).length).toBe(1);
    expect((await state()).length).toBe(2);
  } finally { await studio.close(); }
});

test("a single lead groups concurrent Claude and Codex approvals without turning DSH read-only denials into grants", async () => {
  test.setTimeout(135000);
  const studio = await launchStudio({ dsh: true, mockScript, taskSidebar: false });
  try {
    await standard(studio);
    const { page } = studio;
    const ws = await project(studio, "交互稿");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "交互稿核对", workspaceIds: [ws.id] });
    const base = { workspaceId: ws.id, topicId: topic.id };
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      ...base, title: "整理交互稿", column: "doing", lead: true, leadMode: "local", leadWorktree: false,
    });
    const child = (title: string, profileId: string, text: string) => studio.api<{ session: Session }>("POST", "/api/tasks", {
      ...base, title, managerTaskId: task.id, firstSession: { profileId, text },
    });
    const a = (await child("准备导出目录", "claude-mock", "[[shell: mkdir export-preview]]")).session;
    const b = (await child("生成预览清单", "codex-mock", "整理导出范围")).session;
    await settled(studio, b.id);
    await submitMessage(studio, b.id, "检查清单并等待批准");
    // Under the standard policy DSH cannot promise a prompt for every edit. Its read-only refusal must stay final.
    const readOnly = (await child("核对文字清单", "dsh-mock", "[[ask: New-Item checklist.md]]")).session;
    expect(readOnly.options.permission).toBe("read-only");
    await settled(studio, readOnly.id);
    expect((await items(studio, readOnly.id)).some(i => i.type === "agent" && i.markdown.includes("REJECTED New-Item checklist.md"))).toBe(true);
    expect(await approval(studio, readOnly.id)).toBeUndefined();
    const state = async (s: Session) => (await approval(studio, s.id))?.state;
    await expect.poll(async () => [await state(a), await state(b)], { timeout: 60000 }).toEqual(["pending", "pending"]);
    const folder = join(a.cwd ?? ws.path, "export-preview");
    expect(existsSync(folder)).toBe(false);
    const inbox = page.getByTestId("needs-you");
    await expect(inbox).toContainText(/待处理\s*1/);
    await inbox.click();
    await page.getByTestId("topbar-pending-" + task.id).click();
    const dialog = room(studio);
    const cards = dialog.getByTestId("approval");
    await expect(cards).toHaveCount(2);
    await expect(dialog).not.toContainText("New-Item checklist.md");
    await screenshot(studio.app, "studio", "responsibility-parallel", page);
    await cards.filter({ hasText: "check-preview" }).getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => [await state(a), await state(b)]).toEqual(["pending", "declined"]);
    await settled(studio, b.id);
    expect(await approval(studio, readOnly.id)).toBeUndefined();
    await expect(cards).toHaveCount(1);
    expect(existsSync(folder)).toBe(false);
    await cards.filter({ hasText: "export-preview" }).getByRole("button", { name: "批准", exact: true }).click();
    await expect.poll(async () => [await state(a), await state(b)]).toEqual(["accepted", "declined"]);
    await settled(studio, a.id);
    expect(existsSync(folder)).toBe(true);
    await expect(cards).toHaveCount(0);
    await expect(inbox).toHaveCount(0);
  } finally { await studio.close(); }
});

test("group work survives an isolated desktop restart, supports a return jump and keeps review choices on the root", async () => {
  test.setTimeout(135000);
  let studio = await launchStudio({ taskSidebar: false });
  try {
    const ws = await project(studio, "远山营地");
    const artist = await createBot(studio, ws, "小杉");
    const leader = await createBot(studio, ws, "阿青");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "营地工作室", memberIds: [artist.id, leader.id] });
    const base = "/api/bot-groups/" + group.id;
    const draft = { operationId: "group-camp", workspaceId: ws.id, sources: [{ postId: "request" }], text: "整理营地任务，核对场景入口和帐篷配色",
      target: { action: "lead", botId: leader.id, title: "营地场景与入口", useWorktree: false } };
    await studio.api("POST", base + "/posts", { id: "request", text: draft.text, targetIds: [] });
    const plan = await studio.api<GroupWorkPreview>("POST", base + "/work/preview", draft);
    const { taskId } = await studio.api<{ taskId: string }>("POST", base + "/work/dispatch", { ...draft, revision: plan.revision });
    const lead = await firstSession(studio, taskId);
    await settled(studio, lead.id);
    const leadTask = (await snapshot(studio)).tasks.find(t => t.id === taskId)!;
    const create = (title: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, topicId: leadTask.topicId, managerTaskId: taskId, firstSession: { profileId: "codex-mock", text: title },
    });
    const a = await create("复核场景入口");
    const b = await create("核对帐篷的四种配色");
    await settled(studio, a.session.id);
    await settled(studio, b.session.id);
    const show = async () => {
      await studio.page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
      await open(studio);
      await expect(room(studio).getByTestId("responsibility-root")).toHaveCount(1);
      await expect(room(studio).getByTestId("responsibility-node")).toHaveCount(0);
    };
    await show();
    await room(studio).getByTestId("responsibility-group").locator(".rc-branch-item").click();
    await expect(room(studio).getByRole("heading", { name: "团队", exact: true })).toBeVisible();
    const avatar = room(studio).locator(".rc-receipt").filter({ hasText: leader.name }).locator(".bot-avatar");
    await expect(avatar).toHaveCSS("width", "20px");
    await expect(avatar).toHaveCSS("height", "20px");
    await room(studio).getByTestId("responsibility-root").locator(".rc-branch-item").click();
    const strict = () => room(studio).getByRole("checkbox", { name: /需要我最终验收/ });
    await submitMessage(studio, lead.id, '[[mcp: decision_request {"question":"营地入口使用哪种配色？","options":["松林绿","雪山蓝"]}]]');
    const question = room(studio).getByTestId("question-card");
    await expect(question).toContainText("营地入口使用哪种配色", { timeout: 25000 });
    await question.getByRole("radio", { name: /松林绿/ }).click();
    await screenshot(studio.app, "studio", "responsibility-group-decision", studio.page);
    await question.getByRole("button", { name: "提交", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect.poll(async () => (await items(studio, lead.id)).filter(i => i.type === "user" && i.text.includes("我的决定：松林绿")).length, { timeout: 20000 }).toBe(1);
    await settled(studio, lead.id);
    expect(await studio.api<BotGroupPost[]>("GET", base + "/posts")).toHaveLength(1);
    await expect(strict()).toHaveCount(0);
    await studio.api("PATCH", "/api/tasks/" + taskId + "/workflow/delivery-mode", { mode: "strict" });
    await expect.poll(async () => (await snapshot(studio)).tasks.find(t => t.id === taskId)?.finalDelivery?.mode).toBe("strict");
    await expect(studio.page.getByText("已开启本人验收", { exact: true })).toHaveCount(0, { timeout: 12000 });
    await screenshot(studio.app, "studio", "responsibility-group", studio.page);
    await room(studio).getByRole("button", { name: "在群里追加要求" }).click();
    const append = studio.page.getByRole("form", { name: "给主控追加要求" });
    await append.getByRole("textbox").fill("保留松林绿，同时检查夜景对比度");
    await append.getByRole("button", { name: "发送追加要求" }).click();
    await expect(append).toHaveCount(0);
    await expect.poll(async () => (await items(studio, lead.id)).filter(i => i.type === "user" && !i.delivery && i.text.includes("同时检查夜景对比度")).length, { timeout: 20000 }).toBe(1);
    await settled(studio, lead.id);
    const before = (await studio.api<BotGroupPost[]>("GET", base + "/posts")).map(p => p.id);
    expect(before).toHaveLength(1);
    const folder = studio.root;
    await studio.close({ keepData: true });
    studio = await launchStudio({ root: folder, taskSidebar: false });
    await studio.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 740), studio.page.url());
    await show();
    await expect(strict()).toHaveCount(0);
    await room(studio).getByRole("button", { name: "进入主控系统" }).click();
    expect((await studio.api<BotGroupPost[]>("GET", base + "/posts")).map(p => p.id)).toEqual(before);
    await room(studio).getByRole("button", { name: a.task.title, exact: true }).click();
    await open(studio);
    await expect(room(studio).getByRole("button", { name: "打开团队" })).toBeVisible();
    await room(studio).getByRole("button", { name: "进入主控系统" }).click();
    await expect(room(studio).locator(".rc-tree li[aria-current=true]")).toContainText(a.task.title);
    await expect.poll(() => room(studio).locator(".rc-detail").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect.poll(() => room(studio).evaluate(el => {
      const box = el.getBoundingClientRect();
      return Math.min(box.top, innerHeight - box.bottom);
    })).toBeGreaterThanOrEqual(16);
    await screenshot(studio.app, "studio", "responsibility-origin-restored", studio.page);
    await room(studio).getByRole("button", { name: "返回责任链" }).click();
    await room(studio).getByRole("button", { name: "打开团队" }).click();
    await expect(studio.page.getByRole("region", { name: "Bot 团队" })).toBeVisible();
    expect((await studio.api<ResponsibilityView>("GET", "/api/responsibility/task/" + b.task.id)).chains[0]?.origin.id).toBe(group.id);
    await open(studio);
    await room(studio).getByRole("button", { name: "打开任务会话" }).click();
    await open(studio);
    await room(studio).getByRole("button", { name: "更换负责机器人", exact: true }).click();
    const replacement = studio.page.getByRole("dialog", { name: "更换负责机器人" });
    await replacement.locator("select").selectOption(artist.id);
    await replacement.locator("textarea").fill("保留已确定的入口配色，继续跟进验收。");
    await replacement.getByRole("button", { name: "确认换任" }).click();
    await expect(replacement).toHaveCount(0);
    const live = async () => (await studio.api<ResponsibilityView>("GET", "/api/responsibility/group/" + group.id)).chains.find(c => c.rootId === taskId);
    await expect.poll(async () => (await live())?.nodes[0]?.bot?.id, { timeout: 25000 }).toBe(artist.id);
    expect((await live())?.origin.id).toBe(group.id);
    expect((await live())?.mode).toBe("strict");
    expect((await live())?.nodes.map(n => n.id)).toEqual([taskId, a.task.id, b.task.id]);
    const hub = room(studio);
    const transfer = hub.locator(".rc-settings details");
    await transfer.locator("summary").click();
    await transfer.getByRole("button").filter({ hasText: artist.name }).click();
    await transfer.getByLabel("转交原因").fill("改为直接联系接任者");
    await transfer.getByRole("button", { name: "确认转交" }).click();
    await expect.poll(async () => (await live())?.rootId).toBeUndefined();
    await hub.getByText("转交记录 · 1").click();
    const row = hub.getByTestId("responsibility-transfer");
    await expect(row).toContainText(artist.name);
    await expect(row).toContainText("改为直接联系接任者");
    await expect(row.locator(".bot-avatar")).toBeVisible();
    await expect(studio.page.getByText("已转交联系入口", { exact: true })).toHaveCount(0, { timeout: 12000 });
    await row.scrollIntoViewIfNeeded();
    await screenshot(studio.app, "studio", "responsibility-fixed-transfer", studio.page);
  } finally { await studio.close(); }
});

test("an idle lead's single operation stays in the inbox until rejection, then a model-filed report closes without a signature", async () => {
  const reports: string[] = [];
  const studio = await launchStudio({ taskSidebar: false, mockScript: req => {
    if (req.lastUserText.includes("【主控单次操作回执】")) {
      const itemId = /itemId=([\w-]+)/.exec(req.lastUserText)?.[1];
      if (itemId && !req.afterToolOutput) return defaultScript({ ...req, lastUserText: "[[mcp: lead_operation " + JSON.stringify({ action: "status", itemId }) + "]]" });
      if (req.afterToolOutput) reports.push(req.lastTool?.output ?? "");
    }
    return defaultScript(req);
  } });
  const { page } = studio;
  try {
    const ws = await project(studio, "主控申请");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "验收入口", workspaceIds: [ws.id] });
    const lead = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "检查原任务的操作范围", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: '[[mcp: lead_operation {"action":"browser","url":"https://example.invalid/"}]]' },
    });
    await settled(studio, lead.session.id);
    await expect(page.getByTestId("needs-you")).toBeVisible({ timeout: 20000 });
    await page.getByTestId("needs-you").click();
    await page.getByTestId("topbar-pending-" + lead.task.id).click();
    await expect(room(studio)).toContainText("Chrome 验收");
    await room(studio).getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => (await items(studio, lead.session.id)).some(i => i.type === "notice" && i.leadOperation?.state === "rejected")).toBe(true);
    const receipts = async () => (await items(studio, lead.session.id)).filter(i => i.type === "user" && i.id.startsWith("i-lead-operation-receipt-"));
    await expect.poll(receipts, { timeout: 15000 }).toMatchObject([{ messagePurpose: "notification", text: expect.stringContaining("本人已拒绝") }]);
    await expect.poll(() => reports.join(" "), { timeout: 18000 }).toContain("rejected");
    await settled(studio, lead.session.id);
    expect(await receipts()).toHaveLength(1);
    expect((await items(studio, lead.session.id)).filter(i => i.type === "notice" && i.leadOperation)).toHaveLength(1);
    await expect(page.getByTestId("needs-you")).toHaveCount(0);
    const report = { summary: "静态核对完成", verification: "仅核对了交办范围内的说明", acceptanceChecks: [{ criterion: "说明", status: "verified", detail: "核对原文" }] };
    await submitMessage(studio, lead.session.id, "[[mcp: task_submit_result " + JSON.stringify(report) + "]]");
    const result = await resultIn(studio, lead.task.id, "delivered", 25000);
    expect(result.autoFinish?.turnItemId).toBeTruthy();
    expect(result.reviewedBy).toBeUndefined();
    expect((await items(studio, lead.session.id)).find(i => i.id === result.autoFinish!.turnItemId)).toMatchObject({ type: "turn", state: "completed" });
    await expect(room(studio)).toContainText("已交付");
  } finally { await studio.close(); }
});

test("a failed single browser operation keeps its progress and explanation in the open responsibility dialog", async () => {
  test.skip(process.env.AMO_TEST_CHROME !== "1" || !existsSync("C:/Program Files/Google/Chrome/Application/chrome.exe"), "需要本机 Chrome");
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end("<main>当前页面没有确认按钮</main>");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("临时页面未启动");
    const ws = await project(studio, "验收回执");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "核对按钮", workspaceIds: [ws.id] });
    const job = { action: "browser", url: "http://127.0.0.1:" + address.port, clicks: ["不存在的按钮"] };
    const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "查验按钮", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: "[[mcp: lead_operation " + JSON.stringify(job) + "]]" },
    });
    await settled(studio, session.id);
    await studio.page.getByTestId("needs-you").click();
    await studio.page.getByTestId("topbar-pending-" + task.id).click();
    const dialog = room(studio);
    await dialog.getByRole("button", { name: "确认Chrome 验收" }).click();
    const status = dialog.getByTestId("responsibility-operation-progress");
    await expect(status).toContainText("正在执行");
    await expect(dialog.getByRole("alert")).toContainText("无法确认操作结果", { timeout: 35000 });
    await expect(status.getByRole("button", { name: "核对原会话" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "确认Chrome 验收" })).toHaveCount(0);
    await dialog.getByText("审批与答复记录").click();
    await expect(dialog.locator(".rc-receipt")).toContainText("未确认成功");
    await screenshot(studio.app, "studio", "responsibility-fixed-operation-history", studio.page);
    await status.getByRole("button", { name: "知道了" }).click();
    await expect(status).toHaveCount(0);
  } finally { server.close(); await studio.close(); }
});

test("a personal task can require an explicit signature before the very first turn and use the existing review dialog", async () => {
  const declaration = { summary: "启动界面已核对", verification: "已核对配色要求", acceptanceChecks: [{ criterion: "启动配色", status: "verified", detail: "与设计一致" }] };
  const studio = await launchStudio({ taskSidebar: false, mockScript: request => !request.afterToolOutput && request.lastUserText.includes("核对启动界面的配色")
    ? defaultScript({ ...request, lastUserText: "[[mcp: task_submit_result " + JSON.stringify(declaration) + "]]" }) : defaultScript(request) });
  const { page, app } = studio;
  try {
    await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
    await expect(page.getByTestId("draft-personal-review")).not.toBeChecked();
    await page.getByTestId("draft-personal-review").check();
    await page.getByLabel("第一句话").fill("核对启动界面的配色并交给我验收");
    await screenshot(app, "studio", "responsibility-new-task", page);
    await page.getByTestId("draft-start").click();
    await expect(page.getByTestId("responsibility-open")).toBeVisible({ timeout: 22000 });
    const task = (await snapshot(studio)).tasks.find(t => t.personalReview)!;
    expect(task.finalDelivery?.mode).toBe("strict");
    const main = await firstSession(studio, task.id);
    const report = await resultIn(studio, task.id, "submitted", 20000);
    await settled(studio, main.id);
    expect(report.sessionId).toBe(main.id);
    await open(studio);
    await room(studio).getByRole("button", { name: "查看交付与验收" }).click();
    const existing = page.getByTestId("root-delivery-review-dialog");
    await expect(existing).toContainText(report.summary);
    await existing.getByRole("button", { name: "确认完成" }).click();
    await expect(existing).toHaveCount(0);
    const signed = await resultIn(studio, task.id, "accepted", 10000);
    expect(signed).toMatchObject({ id: report.id, reviewedBy: "user", userReview: { state: "accepted" } });
  } finally { await studio.close(); }
});

test("a local lead cannot skip its worker's review and can finish after a verified revision without a human signature", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("展示") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "界面交付", workspaceIds: [ws.id] });
    const create = (title: string, managerTaskId?: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, topicId: topic.id, ...(managerTaskId ? { managerTaskId } : { lead: true, leadMode: "local", leadWorktree: false }),
      firstSession: { profileId: "codex-mock", text: title },
    });
    const lead = await create("界面交付主控");
    const workCompleted = async (id: string, after = 0) => expect.poll(async () =>
      (await items(studio, id)).some(i => i.type === "turn" && i.state === "completed" && (!i.messagePurpose || i.messagePurpose === "work") && i.seq > after),
      { timeout: 20000 }).toBe(true);
    await workCompleted(lead.session.id);
    await settled(studio, lead.session.id);
    const worker = await create("逐项复核", lead.task.id);
    // There is also a transient idle state between starting the session and receiving turn/started.
    await workCompleted(worker.session.id);
    await settled(studio, worker.session.id);
    await expect(submit(studio, lead.task.id, lead.session.id, "提前完成")).rejects.toThrow(/下辖|直属/);
    const first = await submit(studio, worker.task.id, worker.session.id, "第一版");
    const review = async (resultId: string, accept: boolean) => studio.api("POST", "/api/tasks/" + lead.task.id + "/workflow/review", {
      sessionId: lead.session.id, resultId, accept, review: accept ? "按要求核实了第二版" : "补一项实测",
    });
    await review(first.id, false);
    const revision = () => items(studio, worker.session.id).then(list => list.find(i =>
      i.type === "user" && !i.delivery && i.id === "i-" + first.id + "-return" && i.text.includes("补一项实测")));
    await expect.poll(revision, { timeout: 15000 }).toBeTruthy();
    await workCompleted(worker.session.id, (await revision())!.seq);
    await settled(studio, worker.session.id);
    const second = await submit(studio, worker.task.id, worker.session.id, "第二版");
    expect(second.id).not.toBe(first.id);
    expect(second.state).toBe("submitted");
    await review(second.id, true);
    await settled(studio, lead.session.id);
    const final = await submit(studio, lead.task.id, lead.session.id, "已逐项核对入口和配色");
    const filed = await resultIn(studio, lead.task.id, "delivered", 20000).catch(async error => {
      const result = (await workflow(studio, lead.task.id)).results.find(r => r.id === final.id);
      const inputs = (await items(studio, lead.session.id)).flatMap(item =>
        item.type === "turn" ? [item.id + "/" + item.messagePurpose + "/" + item.state] :
          item.type === "user" ? [item.id + "/" + item.communication?.kind + "/" + (item.delivery ?? item.raw?.turnId)] : []);
      throw new Error(JSON.stringify({ basis: result?.submissionBasis, issue: result?.autoFinish?.issue, inputs }), { cause: error });
    });
    expect(filed.id).toBe(final.id);
    expect(filed.includedResultIds).toEqual([second.id]);
    expect(filed.userReview).toBeUndefined();
    expect((await workflow(studio, worker.task.id)).results.at(-1)).toMatchObject({ reviewedBy: "manager", state: "accepted" });
    expect((await snapshot(studio)).tasks.find(t => t.id === lead.task.id)?.column).toBe("done");
    await studio.page.getByTestId("scope-all").click();
    await studio.page.getByTestId("task-card").filter({ hasText: lead.task.title }).first().click();
    await open(studio);
    await expect(room(studio).locator(".rc-heading strong")).toHaveText("已交付");
    await room(studio).getByRole("button", { name: /查看交付 · 已交付/ }).click();
    const filedDialog = studio.page.getByTestId("root-delivery-review-dialog");
    await expect(filedDialog).toContainText("已交付");
    await filedDialog.getByRole("button", { name: "关闭", exact: true }).first().click();
    await screenshot(studio.app, "studio", "responsibility-delivered", studio.page);
    await room(studio).locator(".rc-follow summary").click();
    await room(studio).getByLabel("追加要求", { exact: true }).fill("按新版要求补测小窗口");
    await room(studio).getByRole("button", { name: "确认重开并发送" }).click();
    await resultIn(studio, lead.task.id, "returned", 15000);
    expect((await snapshot(studio)).tasks.find(t => t.id === lead.task.id)?.column).toBe("doing");
  } finally { await studio.close(); }
});
