import { test, expect } from "@playwright/test";
import type { BotRequest, Session, StudioBot, ResponsibilityView, TaskResult } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { createBot, firstSession, items, project, resultIn, snapshot, submitMessage, workflow } from "../support/bot-lead-local.js";

test("returns the reviewed independent version with one image to its original session and accepts v2 only in the commissioning chat", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio, ws = await project(studio, "工作台布局");
    const bot = await createBot(studio, ws, "明月");
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const title = "核对工具栏入口";
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start",
      { operationId: "revise-entry", workspaceId: ws.id, sessionId: home.id, title, text: "检查工具栏入口的位置和名称。" });
    const owner = await firstSession(studio, taskId);
    const idle = () => expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === owner.id)?.status, { timeout: 30000 }).toBe("idle");
    await expect.poll(async () => (await items(studio, owner.id)).filter(i => i.type === "turn").at(-1)?.state, { timeout: 30000 }).toBe("completed");
    await idle();
    const endpoint = "/api/tasks/" + taskId + "/workflow";
    await studio.api("PATCH", endpoint + "/delivery-mode", { mode: "strict" });
    const submit = (summary: string, labels: string[]) => studio.api<TaskResult>("POST", endpoint + "/submit", {
      sessionId: owner.id, summary, deliveryBody: "## 本版入口清单\n\n" + labels.map(l => "- 已检查" + l).join("\n"), verification: "按入口列表核对了 " + labels.length + " 项。",
      acceptanceChecks: labels.map(criterion => ({ criterion, status: "verified", detail: criterion + "与清单一致。" })),
    });
    const first = await submit("**工具栏**位置已核对。", ["入口位置"]);
    expect((await workflow(studio, taskId)).results.at(-1)).toMatchObject({ id: first.id, state: "submitted" });
    const other = await studio.api<Session>("POST", "/api/tasks/" + taskId + "/sessions", { profileId: "codex-mock" });
    expect(other.id).not.toBe(owner.id);
    expect((await workflow(studio, taskId)).results.at(-1)).toMatchObject({ id: first.id, state: "submitted" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(page.getByTestId("thread-head")).toContainText(bot.name);
    const posted = await studio.api("GET", "/api/responsibility/bot/" + bot.id + "/deliveries");
    expect(posted).toMatchObject([{ id: first.id, sessionId: owner.id, contactSessionId: home.id, pendingReview: true }]);
    const card = page.getByTestId("delivery-chat-card");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-result-id", first.id);
    await expect(card).toContainText("已验证 1 / 1 项");
    await expect(card).toContainText("待验收");
    const image = await screenshot(app, "studio", "rc-1230/return-v1", page);
    await card.getByRole("button", { name: /查看交付/ }).click();
    const detail = page.getByTestId("root-delivery-review-dialog");
    await detail.getByRole("button", { name: "继续修改" }).click();
    const target = detail.getByTestId("delivery-return-target");
    await expect(target).toContainText("第 1 版退回原执行卡");
    await expect(target).toContainText(bot.name);
    await expect(target.locator(".bot-avatar")).toHaveCount(1);
    await expect(target).toContainText(ws.path);
    await expect(target.getByTestId("task-models")).toContainText("思考");
    await expect(target.locator(".task-model-name")).toHaveText("mock-model");
    await expect(target.locator(".task-model-effort")).toContainText("默认");
    await detail.getByTestId("delivery-return-images").setInputFiles(image);
    await expect(detail.getByTestId("attach-thumb")).toHaveAttribute("data-state", "ready");
    const reason = "请按图补充入口名称的核对结果。";
    await detail.getByTestId("root-delivery-modal-reason").fill(reason);
    const workTurns = async () => (await items(studio, owner.id)).filter(i => i.type === "turn" && i.state === "completed").length;
    const before = await workTurns();
    await screenshot(app, "studio", "rc-1230/return-independent", page);
    await detail.getByTestId("root-delivery-modal-return").click();
    const returned = await resultIn(studio, taskId, "returned", 15000);
    expect(returned.reviewImages?.ids).toHaveLength(1);
    const received = async (id: string) => (await items(studio, id)).filter(i => i.type === "user" && i.text.includes(reason));
    await expect.poll(() => received(owner.id)).toMatchObject([{ images: [{ id: returned.reviewImages!.ids[0] }] }]);
    // The inbox writes its message before the runtime starts the turn. Waiting for idle alone can race that start.
    await expect.poll(workTurns, { timeout: 30000 }).toBe(before + 1);
    await idle();
    expect(await received(other.id)).toHaveLength(0);
    await expect(card).toContainText("已退回修改");
    const second = await submit("入口位置与名称均已核对。", ["入口位置", "入口名称"]);
    expect((await workflow(studio, taskId)).results.at(-1)).toMatchObject({ id: second.id, state: "submitted" });
    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-result-id", second.id);
    await expect(card).toContainText("第 2 版");
    await expect(card).toContainText("已验证 2 / 2 项");
    await expect(page.getByTestId("delivery-inbox-trigger")).toContainText("待验收 1");
    const history = page.getByTestId("delivery-chat-history");
    await expect(history).toHaveCount(1);
    await expect(history).toContainText("第 1 版 · 已退回修改");
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 10000 });
    await screenshot(app, "studio", "rc-1230/return-v2", page);
    await history.click();
    await expect(detail).toContainText("历史交付 · 只读");
    await expect(detail.getByTestId("delivery-body")).toContainText("已检查入口位置");
    await expect(detail.getByTestId("delivery-body")).not.toContainText("已检查入口名称");
    await expect(detail).toContainText(reason);
    const thumb = detail.locator(".root-review-images img");
    await expect(thumb).toHaveCount(1);
    await expect.poll(() => thumb.evaluate((image: HTMLImageElement) => image.naturalWidth > 0 && image.getBoundingClientRect().bottom <= image.parentElement!.getBoundingClientRect().bottom)).toBe(true);
    await expect(detail.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
    await screenshot(app, "studio", "rc-1230/return-history", page);
    await detail.getByRole("button", { name: "查看最新版本" }).click();
    await expect(detail.getByTestId("delivery-body")).toContainText("已检查入口名称");
    await expect(detail).toContainText(second.summary);
    await expect(detail.locator(".root-review-images img")).toHaveCount(0);
    await detail.getByTestId("root-delivery-modal-accept").click();
    await expect(card).toContainText("已验收");
    await expect(page.getByTestId("delivery-inbox-trigger")).not.toContainText("待验收");
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveAttribute("data-tone", "seen");
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveText("交付记录（1）");
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveCSS("color", await card.locator(".dc-byline > svg").evaluate(el => getComputedStyle(el).color));
    await expect(page.getByTestId("delivery-inbox-trigger")).toHaveAttribute("title", /1 项任务，共 2 版，0 项未读/);
    await expect(page.locator(".bot-nav-work")).toContainText("验收通过");
    await expect(page.locator(".bot-workspace-identity-status")).not.toContainText("待验收");
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 10000 });
    expect((await workflow(studio, taskId)).results).toMatchObject([
      { id: first.id, state: "returned", review: reason, reviewImages: returned.reviewImages },
      { id: second.id, state: "accepted", reviewedBy: "user" },
    ]);
    await screenshot(app, "studio", "rc-1230/return-accepted", page);
  } finally { await studio.close(); }
});

test("a reply stays in its real conversation, can instead be quoted to the selected existing task and never opens a new job", async () => {
  test.setTimeout(110000);
  const studio = await launchStudio({ taskSidebar: false, mockScript: input => ({ kind: "text", text:
    input.lastUserText.includes('"单聊意图":true') ? '{"action":"chat"}' : input.lastUserText.includes("请举一个布局例子") ? "例如，把筛选放在列表上方，右侧只留新建按钮。" :
    input.lastUserText.includes("咨询入口布局") ? "建议把**搜索框**放在列表上方，右侧只保留常用操作。" : "已记录需要核对的入口。" }) });
  try {
    const { page, app } = studio, ws = await project(studio, "设计工作台");
    const owner = await createBot(studio, ws, "云朵"), reviewer = await createBot(studio, ws, "小禾"), peer = await createBot(studio, ws, "松果");
    const home = await studio.api<Session>("POST", "/api/bots/" + owner.id + "/home", {});
    const request = await studio.api<BotRequest>("POST", "/api/bots/" + reviewer.id + "/requests",
      { id: "layout-opinion", sourceSessionId: home.id, text: "咨询入口布局，保留右侧按钮", destination: "new" });
    const rows = () => studio.api<BotRequest[]>("GET", "/api/bot-requests?sourceSessionId=" + home.id);
    await expect.poll(async () => (await rows())[0]?.status, { timeout: 20000 }).toBe("completed");
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + owner.id + "/work/start",
      { operationId: "layout-notes", workspaceId: ws.id, sessionId: home.id, title: "整理入口建议", text: "整理入口建议" });
    const session = await firstSession(studio, taskId);
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status).toBe("idle");
    const enter = (bot: StudioBot) => page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await enter(owner);
    const row = page.getByTestId("bot-request").filter({ hasText: "咨询入口布局" }).first();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const field = page.getByTestId("reply-draft");
    await expect(row).toBeVisible();
    const preview = page.getByTestId("bots-nav").getByRole("button", { name: reviewer.name, exact: true }).locator(".bot-nav-preview");
    await expect(preview).toContainText("建议把搜索框放在列表上方");
    await expect(preview).not.toContainText("**");
    await row.locator(".bot-reply-chevron").click();
    await expect(row.locator(".bot-reply-body")).toBeVisible();
    await row.locator(".bot-reply-chevron").click();
    await expect(row.locator(".bot-reply-body")).toBeHidden();
    await row.getByRole("button", { name: "回复 小禾" }).click();
    await expect(field).toContainText("原会话");
    await input.fill("请举一个布局例子");
    await field.getByText("查看引用").click();
    await expect(field.locator(".br-question")).toContainText("咨询入口布局，保留右侧按钮");
    await expect(field.locator(".md strong")).toHaveText("搜索框");
    await screenshot(app, "studio", "rc-1230/reply-quote", page);
    await field.getByText("取消引用").click();
    await expect(input).toHaveText("请举一个布局例子");
    await screenshot(app, "studio", "rc-1230/reply-original", page);
    await input.press("Enter");
    await expect.poll(async () => (await rows()).find(r => r.inReplyTo === request.id)).toMatchObject({ sessionId: request.sessionId, text: "请举一个布局例子", botId: reviewer.id });
    await expect(field).toHaveCount(0);
    const rootCount = async () => (await snapshot(studio)).tasks.filter(t => !t.botId).length;
    const before = await rootCount();
    await row.getByRole("button", { name: "回复 小禾" }).click();
    await input.fill("只补充到现有报告，不要新建任务");
    await field.getByRole("button", { name: "收件人 小禾" }).click();
    await field.getByRole("searchbox").fill(peer.name);
    await field.getByRole("button", { name: /松果.*主聊天/ }).click();
    await expect(input).toHaveText("只补充到现有报告，不要新建任务");
    await field.getByRole("button", { name: "收件人 松果" }).click();
    await field.getByRole("searchbox").fill("入口建议");
    const task = field.getByRole("button", { name: /整理入口建议/ });
    await expect(task).toBeVisible();
    await screenshot(app, "studio", "rc-1230/reply-options", page);
    await task.click();
    await expect(field).toContainText("补充到任务");
    await expect(field).toContainText(ws.name);
    await field.getByText("查看引用").click();
    await expect(field).toContainText("小禾");
    await field.getByText("查看引用").click();
    await screenshot(app, "studio", "rc-1230/reply-task", page);
    await input.press("Enter");
    await expect(page.locator(".br-receipt")).toContainText("整理入口建议");
    await expect(page.locator(".br-receipt small")).toHaveText(ws.name);
    await expect.poll(() => page.locator(".br-receipt b").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await expect.poll(async () => (await items(studio, session.id)).filter(i => i.type === "user" && i.text.includes("只补充到现有报告") && i.text.includes("咨询入口布局") && i.text.includes("小禾")).length).toBe(1);
    expect(await rootCount()).toBe(before);
    expect((await rows()).filter(r => r.botId === peer.id)).toHaveLength(0);
    await screenshot(app, "studio", "rc-1230/reply-sent", page);
    await page.getByTestId("responsibility-open").click();
    const tree = page.getByTestId("responsibility-dialog");
    await expect(tree.getByTestId("responsibility-request")).toHaveCount(2);
    await expect(tree.getByTestId("responsibility-root")).toHaveCount(1);
    const requestEntry = tree.getByTestId("responsibility-request").last().locator(".rc-branch-item");
    await screenshot(app, "studio", "rc-1230/reply-tree-work", page);
    await requestEntry.click();
    await screenshot(app, "studio", "rc-1230/reply-tree", page);
    await expect(requestEntry).toHaveAttribute("aria-current", "true");
    await expect(tree.locator(".rc-detail")).toContainText("咨询入口布局");
    await tree.getByRole("button", { name: "关闭责任链" }).click();
    await row.getByRole("button", { name: "打开原会话 小禾" }).click();
    await expect(page.getByTestId("thread-head")).toContainText("小禾");
    await expect(page.getByText("请举一个布局例子").first()).toBeVisible();
    await screenshot(app, "studio", "rc-1230/reply-open", page);
  } finally { await studio.close(); }
});

test("explicit memory saves once through the selected bot's model tool and quoted examples stay in chat", async () => {
  const { defaultScript } = await import("@amo-studio/testkit");
  const note = "我更喜欢把章节名放在页眉左侧";
  const example = "请记住，" + note + "。这是文档里的例子，只讨论写法。";
  const preference = note + "，今后都照这个习惯来。";
  const repeat = "请记住：" + note;
  const receipts: string[] = [];
  let studio = await launchStudio({ taskSidebar: false, mockScript: req => {
    if (req.afterToolOutput && req.lastTool?.name.endsWith("memory_save")) {
      receipts.push(req.lastTool.output);
      return { kind: "text", text: receipts.length === 1 ? "以后按这个习惯排版。" : "这条偏好之前已经保存过。" };
    }
    if (req.lastUserText === example) return { kind: "text", text: "明白，这是文档示例。" };
    if (req.lastUserText === preference || req.lastUserText === repeat)
      return defaultScript({ ...req, lastUserText: `[[mcp: memory_save ${JSON.stringify({note,evidence:req.lastUserText})}]]` });
    return defaultScript(req);
  } });
  try {
    const { page, app } = studio, ws = await project(studio, "排版实验");
    const bot = await createBot(studio, ws, "云朵"), other = await createBot(studio, ws, "小禾");
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill(example);
    await input.press("Enter");
    await expect(page.getByTestId("thread").getByText("明白，这是文档示例。", {exact:true})).toBeVisible({timeout:20000});
    expect((await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === bot.id)?.memory).not.toContain(note);
    expect(receipts).toHaveLength(0);
    await input.fill(preference);
    await input.press("Enter");
    await expect(page.getByTestId("thread").getByText("以后按这个习惯排版。", {exact:true})).toBeVisible({timeout:20000});
    await submitMessage(studio, home.id, repeat);
    await expect(page.getByTestId("thread").getByText("这条偏好之前已经保存过。", {exact:true})).toBeVisible({timeout:20000});
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatch(/alreadySaved\D*false/);
    expect(receipts[1]).toMatch(/alreadySaved\D*true/);
    const bots = await studio.api<StudioBot[]>("GET", "/api/bots");
    expect(bots.find(b => b.id === bot.id)?.memory.split(note)).toHaveLength(2);
    expect(bots.find(b => b.id === other.id)?.memory).not.toContain(note);
    const history = await items(studio, home.id);
    expect(history.filter(i => i.type === "turn")).toHaveLength(3);
    expect(history.filter(i => i.type === "notice" && i.key === "bot-memory")).toHaveLength(1);
    expect(history.filter(i => i.type === "tool" && i.name.endsWith("memory_save") && i.status === "completed")).toHaveLength(2);
    await screenshot(app, "studio", "rc-1230/memory", page);
    const folder = studio.root;
    await studio.close({ keepData: true });
    studio = await launchStudio({ root: folder, taskSidebar: false });
    const restored = await studio.api<StudioBot[]>("GET", "/api/bots");
    expect(restored.find(b => b.id === bot.id)?.memory.split(note)).toHaveLength(2);
    expect(restored.find(b => b.id === other.id)?.memory).not.toContain(note);
    await studio.page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(studio.page.getByTestId("thread").getByText(/已保存到当前机器人的长期记忆/)).toContainText(note);
    await expect(studio.page.getByTestId("thread").getByText("这条偏好之前已经保存过。", {exact:true})).toBeVisible();
    expect((await items(studio, home.id)).filter(i => i.type === "turn")).toHaveLength(3);
    await screenshot(studio.app, "studio", "rc-1230/memory-restored", studio.page);
  } finally { await studio.close(); }
});

test("continuing a reviewed job remains a deliberate choice, with no fallback to the only unrelated candidate", async () => {
  const extra="再补充一下每个目录的用途", choice="资源仓库里的目录说明那张。";
  const question="你想补充目录说明，还是责任链界面？";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const m=text.startsWith("{") ? JSON.parse(text) : undefined;
    if (!m?.单聊意图) return {kind:"text",text:"已收到。"};
    const answer=m.本人===extra ? {action:"clarify",question} : m.本人===choice && m.上下文.at(-1)?.回复===question ?
      {action:"append",job:m.近期交办.find((job:{标题:string})=>job.标题.startsWith("核对项目目录")).编号,round:m.上下文.length,changesAllowed:true} :
      {action:"assign",kind:"lead",changesAllowed:false,useWorktree:false};
    return {kind:"text",text:JSON.stringify(answer)};
  }});
  try {
    const { page, app } = studio, ws = await project(studio, "资源仓库");
    const bot = await createBot(studio, ws, "松果");
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const start = async (title: string, operationId: string) => (await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start",
      { operationId, workspaceId: ws.id, sessionId: home.id, title, text: title })).taskId;
    const a = await start("核对项目目录结构说明与资源归属，并列出需要重新整理的长路径名称及用途", "directories");
    const b = await start("测试责任链界面", "other");
    const worker = await firstSession(studio, a);
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === worker.id)?.status).toBe("idle");
    await studio.api("PATCH", "/api/tasks/" + a, { column: "review" });
    const view = await studio.api<ResponsibilityView>("GET", "/api/responsibility/bot/" + bot.id);
    expect(view.chains.map(c => c.rootId)).toEqual(expect.arrayContaining([a, b]));
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill(extra);
    await input.press("Enter");
    const modal=page.locator(".bot-home-work-dialog");
    await expect(page.getByTestId("bot-conversation-reply")).toContainText(question);
    await expect(modal).toHaveCount(0);
    expect((await items(studio,worker.id)).some(i=>i.type==="user" && i.text.includes(extra))).toBe(false);
    await screenshot(app,"studio","rc-1230/continue",page);
    await input.fill(choice);
    await input.press("Enter");
    await expect.poll(async () => (await items(studio, worker.id)).filter(i => i.type === "user" && i.text.includes("再补充一下每个目录的用途")).length).toBe(1);
    expect((await items(studio, (await firstSession(studio, b)).id)).some(i => i.type === "user" && i.text.includes("再补充一下"))).toBe(false);
    await input.fill("你带队全面审查工具栏交互，分别安排检查，最后汇总给我。只读检查，不修改任何文件。");
    await input.press("Enter");
    await expect(modal.locator(".bot-home-project")).toContainText(ws.path);
    await expect(modal.locator(".bot-home-project")).toContainText("包含当前未提交的改动");
    await expect(modal).toContainText("只读审查");
    await expect(page.getByText(/已发送到原任务 · 核对项目目录/)).toHaveCount(0);
    await screenshot(app, "studio", "rc-1230/confirm-project", page);
    await modal.getByRole("button", { name: "取消" }).click();
    await expect(input).toContainText("只读检查");
  } finally { await studio.close(); }
});
