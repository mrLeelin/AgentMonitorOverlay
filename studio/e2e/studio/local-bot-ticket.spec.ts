import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { TINY_PNG_BASE64 } from "@amo-studio/testkit";
import type { ResponsibilityView, Session } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { createBot, firstSession, items, leadState, project, snapshot } from "../support/bot-lead-local.js";
import { assign, composerModel } from "../support/bot-composer.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function expectChatTicket(own: Studio, botId: string, taskId: string, sessionId: string) {
  const view = await own.api<ResponsibilityView>("GET", `/api/responsibility/bot/${botId}`);
  const entry = { kind: "bot", id: botId, sessionId };
  expect(view.chains.find(chain => chain.rootId === taskId)).toMatchObject({ origin: entry, contact: entry });
}

async function chooseProject(page: Studio["page"]) {
  await expect(page.locator(".assign-chip")).toBeVisible();
  const choose = page.getByRole("button", { name: "创建任务 · 选择专题或项目" });
  if (await choose.isVisible()) {
    await choose.click();
    const picker = page.getByRole("dialog", { name: "创建任务", exact: true });
    await picker.getByRole("button").first().click();
  }
}

const leadership = (page: Studio["page"]) => page.locator(".bot-dispatch-bar").getByRole("checkbox", { name: "由它带队分工" });
async function createTeamTask(page: Studio["page"]) {
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await page.getByRole("menuitem", { name: /创建任务/ }).click();
  await chooseProject(page);
  await leadership(page).check();
}

async function paste(input: Locator, text: string) {
  await input.evaluate((el, value) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", value);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
  }, text);
}

test("Bot opens a local ticket using the real composer and starts a filed ticket with its resources and branch", async () => {
  const own = studio = await launchStudio({ mockScript: composerModel(({ 本人, 近期交办 }) => ({
    action: "append", job: 近期交办.find(job => job.标题 === "检查窄窗口任务按钮")?.编号, changesAllowed: true, evidence: 本人,
  })) });
  const workspace = await project(own, "LayoutStudio");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  const base = git(workspace.path, "rev-parse", "HEAD");
  git(workspace.path, "branch", "ticket-base");
  writeFileSync(join(workspace.path, "sample.txt"), "different HEAD\n");
  git(workspace.path, "-c", "user.name=Studio Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "new checkout HEAD");
  const documentPath = join(workspace.path, "验收说明.pdf");
  const video = join(workspace.path, "窄屏录屏.mp4");
  writeFileSync(documentPath, "%PDF-fixture");
  writeFileSync(video, "video reference fixture");
  const bot = await createBot(own, workspace, "小鲸鱼");
  const { page, app } = own;
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const chat = page.getByRole("textbox", { name: "输入消息", exact: true });
  await expect(chat).toBeVisible();
  await chat.fill("草稿图片转为带队任务");
  await page.getByTestId("attach-input").setInputFiles({ name: "入口.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
  await expect(chat.locator(".resource-image")).toHaveAttribute("data-state", "ready");
  await createTeamTask(page);
  await chat.press("Enter");
  const draft = page.getByTestId("local-bot-ticket");
  await draft.getByRole("button", { name: "上一步" }).click();
  await expect(draft.getByLabel("任务标题")).toHaveValue("草稿图片转为带队任务");
  await expect(draft.locator(".resource-image")).toHaveAttribute("data-state", "ready");
  await draft.getByLabel("关闭窗口").click();
  await page.getByRole("button", { name: "取消创建任务" }).click();
  await expect(chat.locator(".resource-image")).toHaveAttribute("data-state", "ready");
  await chat.fill("你带队检查窄窗口按钮");
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /开工单|让它带队/ })).toHaveCount(0);
  await screenshot(app, "studio", "bot-create-task-menu", page);
  await page.getByRole("menuitem", { name: /创建任务/ }).click();
  await chooseProject(page);
  await expect(leadership(page)).not.toBeChecked();
  await leadership(page).check();
  await chat.press("Enter");
  await draft.getByRole("button", { name: "上一步" }).click();
  const dialog = page.getByTestId("local-bot-ticket");
  await dialog.getByLabel("任务标题").fill("检查窄窗口任务按钮");
  const editor = dialog.getByRole("textbox", { name: "需求与验收条件" });
  await expect(editor).toHaveClass(/resource-input/);
  const grip = dialog.getByLabel("移动任务窗口");
  await dialog.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
  });
  const position = (await dialog.boundingBox())!;
  const header = (await grip.boundingBox())!;
  await page.mouse.move(header.x + 80, header.y + 12);
  await page.mouse.down();
  await page.mouse.move(header.x + 150, header.y + 36);
  await page.mouse.up();
  expect((await dialog.boundingBox())!.x).toBeCloseTo(position.x + 70, 0);
  await grip.dblclick();
  await editor.fill("你带队检查点击区域并保留截图。");
  await paste(editor, "https://example.com/acceptance");
  const files = dialog.getByTestId("local-bot-ticket-attachments");
  await files.setInputFiles([documentPath, video]);
  await files.setInputFiles({ name: "工单截图.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
  await expect(editor.locator(".resource-image")).toHaveAttribute("data-state", "ready");
  await expect(editor).toContainText("验收说明.pdf");
  await expect(editor).toContainText("example.com");
  await screenshot(app, "studio", "local-bot-ticket-composer", page);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "local-bot-ticket-composer-dark", page);
  await dialog.getByRole("button", { name: "下一步" }).click();
  await dialog.getByLabel("起始分支").selectOption("ticket-base");
  await expect(dialog.getByRole("checkbox", { name: /创建独立工作树/ })).toBeChecked();
  await screenshot(app, "studio", "local-bot-ticket-project", page);
  await dialog.getByRole("button", { name: "放进待办" }).click();
  await expect(dialog.getByRole("status")).toContainText("已放进待办");
  const task = (await snapshot(own)).tasks.find((task) => task.title === "检查窄窗口任务按钮")!;
  const home = await own.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
  await expectChatTicket(own, bot.id, task.id, home.id);
  expect(task.column).toBe("todo");
  expect(task.firstMessageAttachments).toHaveLength(1);
  expect(task.firstMessage).toContain("https://example.com/acceptance");
  expect(task.firstMessage).toContain("验收说明.pdf");
  expect(task.firstMessage).toContain("窄屏录屏.mp4");
  await dialog.getByRole("button", { name: "返回聊天" }).click();
  await expect(chat).toHaveText("");

  const lead = (await leadState(own, task.id)).state;
  expect(lead?.kind).toBe("appointed");
  if (lead?.kind !== "appointed") throw new Error("expected a Bot lead appointment");
  await own.api("POST", `/api/tasks/${task.id}/bot-lead/control`, { operationId: "start-local-ticket-test", action: "resume", expectedTerm: { termId: lead.term.termId, generation: lead.term.generation } });
  const session = await firstSession(own, task.id, 30_000);
  await expectChatTicket(own, bot.id, task.id, home.id);
  expect(session.cwd).toBeTruthy();
  expect(git(session.cwd!, "rev-parse", "HEAD")).toBe(base);
  await expect.poll(async () => (await items(own, session.id)).find((item) => item.type === "user" && item.text.includes("检查点击区域"))).toMatchObject({ type: "user", images: [{ id: task.firstMessageAttachments![0] }] });
  const original = page.getByRole("article", { name: "工作卡 · " + task.title });
  await expect(original).toHaveCount(1);
  await expect(original).toContainText("待继续");
  await expect(page.getByTestId("bot-chat-empty")).toHaveCount(0);
  await expect(page.locator(".employee-summary")).toHaveCount(0);
  await original.getByRole("button", { name: "工作详情" }).click();
  const work = page.getByRole("region", { name: "机器人工作清单" });
  await expect(work.getByRole("button", { name: "打开原任务" })).toBeVisible();
  await expect(work).not.toContainText(/等待进展|给主控追加要求|暂停主控/);
  await expect(page.getByTestId("bots-nav").locator(".bot-nav-status")).not.toContainText("等待中");
  await screenshot(app, "studio", "bot-single-task-only", page);
  await chat.fill("再加一个限时折扣");
  await expect(page.locator(".bot-home-work-hint")).toHaveCount(0);
  await chat.press("Enter");
  await expect.poll(async () => (await items(own, session.id)).some(i => i.type === "user" && i.text.includes("再加一个限时折扣"))).toBe(true);
  expect((await snapshot(own)).tasks.filter(t => t.holderBot?.id === bot.id)).toHaveLength(1);
});

test("Bot slash, manual drafting, original messages and excerpts keep the commissioning chat", async () => {
  const own = studio = await launchStudio({ mockScript: composerModel(({ 本人 }) =>
    本人 === "修复窗口尺寸，并保留现场截图。" ? {...assign(本人, "修复窗口尺寸",{changesAllowed:false}),confirmFirst:true} : { action: "chat" }) });
  const workspace = await project(own, "convert-ticket-fixture");
  const bot = await createBot(own, workspace, "转单机器人");
  const { page } = own;
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const chat = page.getByRole("textbox", { name: "输入消息", exact: true });
  await chat.fill("整理验收说明");
  await createTeamTask(page);
  await chat.press("Enter");
  const dialog = page.getByTestId("local-bot-ticket");
  await dialog.getByRole("button", { name: "上一步" }).click();
  const home = await own.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
  const fileTicket = async (title: string) => {
    await dialog.getByLabel("任务标题").fill(title);
    const editor = dialog.getByRole("textbox", { name: "需求与验收条件" });
    await editor.fill("你带队，" + await editor.innerText());
    await dialog.getByRole("button", { name: "下一步" }).click();
    await dialog.getByRole("checkbox", { name: "由它带队分工" }).check();
    await dialog.getByRole("checkbox", { name: /创建独立工作树/ }).uncheck();
    await dialog.getByRole("button", { name: "放进待办" }).click();
    await expect(dialog.getByRole("status")).toContainText("已放进待办");
    const task = (await snapshot(own)).tasks.find(t => t.title === title)!;
    await expectChatTicket(own, bot.id, task.id, home.id);
    await dialog.getByRole("button", { name: "返回聊天" }).click();
  };
  await expect(dialog.getByLabel("任务标题")).toHaveValue("整理验收说明");
  await expect(dialog.getByRole("textbox", { name: "需求与验收条件" })).toContainText("整理验收说明");
  const grip = dialog.getByLabel("移动任务窗口");
  await dialog.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const initial = (await dialog.boundingBox())!;
  await grip.press("ArrowRight");
  await grip.press("ArrowDown");
  const placed = { ...initial, x: initial.x + 16, y: initial.y + 16 };
  expect(await dialog.boundingBox()).toEqual(placed);
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(chat).toContainText("整理验收说明");
  expect((await snapshot(own)).tasks.some((task) => task.title === "整理验收说明")).toBe(false);
  await chat.press("Enter");
  await dialog.getByRole("button", { name: "上一步" }).click();
  await expect.poll(() => dialog.boundingBox()).toEqual(placed);
  await grip.press("Home");
  expect(await dialog.boundingBox()).toEqual(initial);
  await fileTicket("根据聊天草稿开单");
  await chat.fill("/");
  await page.getByText("/创建任务", { exact: true }).click();
  await chooseProject(page);
  await leadership(page).check();
  await chat.fill("你带队整理验收结果");
  await chat.press("Enter");
  await dialog.getByRole("button", { name: "上一步" }).click();
  await fileTicket("斜杠指令开单");
  // An explicitly requested preview offers to start ordinary work. Cancelling must leave the chat available.
  const originalTasks = (await snapshot(own)).tasks.map(task => task.id).sort();
  await chat.fill("修复窗口尺寸，并保留现场截图。");
  await chat.press("Enter");
  const ordinary = page.getByRole("dialog", { name: "确认创建任务？" });
  await ordinary.getByRole("button", { name: "取消", exact: true }).click();
  expect((await snapshot(own)).tasks.map(task => task.id).sort()).toEqual(originalTasks);
  const observation = "窗口尺寸异常，已保留现场截图。";
  await chat.fill(observation);
  await chat.press("Enter");
  const message = page.getByTestId("msg-user").filter({ hasText: observation });
  await expect(page.locator(".msg-agent:not([data-streaming])").filter({ hasText: observation })).toBeVisible();
  await message.locator("xpath=ancestor::*[contains(@class,'msg-user-row')]").screenshot({ path: "screenshots/studio/bot-chat-message.png" });
  await message.getByText(observation).click({ button: "right" });
  await page.getByRole("menuitem", { name: "用这段内容创建任务" }).click();
  await expect(dialog.getByRole("textbox", { name: "需求与验收条件" })).toContainText(observation);
  await fileTicket("本人原消息开单");
  await message.locator(".msg-text").evaluate((element) => {
    const text = element.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0); range.setEnd(text, 6);
    const selection = window.getSelection()!;
    selection.removeAllRanges(); selection.addRange(range);
    element.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
  });
  await page.getByRole("toolbar", { name: "选中的文字" }).getByRole("button", { name: "创建任务" }).click();
  await expect(dialog.getByRole("textbox", { name: "需求与验收条件" })).toHaveText("窗口尺寸异常");
  await fileTicket("本人消息选段开单");
  await page.locator(".msg-agent:not([data-streaming]) p").last().evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
  });
  await page.getByRole("toolbar", { name: "选中的文字" }).getByRole("button", { name: "创建任务" }).click();
  await fileTicket("机器人回复选段开单");
});

test("manual task routing respects a leading image, duplicate titles and the chosen mode", async () => {
  const own = studio = await launchStudio();
  const workspace = await project(own, "task-routing");
  const bot = await createBot(own, workspace, "任务助手");
  const { page } = own;
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const chat = page.getByRole("textbox", { name: "输入消息", exact: true });
  const dialog = page.getByTestId("local-bot-ticket");
  const title = "你带队开发一个商城系统";
  await page.getByRole("button", { name: "添加", exact: true }).click();
  await page.getByRole("menuitem", { name: /创建任务/ }).click();
  await chooseProject(page);
  await chat.focus();
  await page.getByTestId("attach-input").setInputFiles({ name: "需求.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
  await expect(chat.locator(".resource-image")).toHaveAttribute("data-state", "ready");
  await chat.press("Control+End");
  await page.keyboard.insertText(title);
  await expect(leadership(page)).not.toBeChecked();
  await leadership(page).check();
  await chat.press("Enter");
  await dialog.getByRole("button", { name: "放进待办" }).click();
  await dialog.getByRole("button", { name: "返回聊天" }).click();
  await chat.fill(title);
  await createTeamTask(page);
  await chat.press("Enter");
  await dialog.getByRole("button", { name: "放进待办" }).click();
  await expect(dialog).toContainText("已有同名任务");
  await dialog.getByRole("button", { name: "取消" }).click();
  const orders = (await snapshot(own)).tasks.filter(t => t.title === title);
  expect(orders).toHaveLength(1);
  expect(orders[0]!.firstMessageAttachments).toHaveLength(1);
  await chat.fill("开发一个商城系统，这个你自己做");
  await expect(leadership(page)).toBeChecked();
  await chat.press("Enter");
  await dialog.getByRole("checkbox", { name: "由它带队分工" }).uncheck();
  await expect(dialog).toContainText("独立执行");
  await expect(dialog.getByLabel("起始分支")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "放进待办" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "创建并开始" }).click();
  await expect(dialog.getByRole("button", { name: "打开任务", exact: true })).toBeVisible();
  const solo = (await snapshot(own)).tasks.find(t => t.title === "开发一个商城系统，这个你自己做");
  expect(solo?.holderBot?.id).toBe(bot.id);
  expect(solo?.lead).toBeFalsy();
});

test("a new Bot chat draft can file a local ticket before its first chat message", async () => {
  const own = studio = await launchStudio();
  const workspace = await project(own, "new-chat-ticket");
  const bot = await createBot(own, workspace, "新聊天接单助手");
  const home = await own.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
  const { page } = own;
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
  await sidebar.getByRole("button", { name: "聊天", exact: true }).click();
  await sidebar.getByRole("button", { name: "新建临时聊天", exact: true }).click();
  const chat = page.getByRole("textbox", { name: "聊天消息", exact: true });
  await chat.fill("/");
  await expect(page.getByRole("button", { name: /^(交办任务|让它带队)$/ })).toHaveCount(0);
  await page.getByText("/创建任务", { exact: true }).click();
  await chooseProject(page);
  await chat.fill("你带队检查这份说明");
  await leadership(page).check();
  await chat.press("Enter");
  const dialog = page.getByTestId("local-bot-ticket");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();

  await expect(chat).toContainText("你带队检查这份说明");
  await page.getByRole("button", { name: "取消创建任务" }).click();
  await chat.fill("你带队核对新聊天的草稿");
  await createTeamTask(page);
  await chat.press("Enter");
  await dialog.getByRole("button", { name: "上一步" }).click();
  await expect(dialog.getByLabel("任务标题")).toHaveValue("你带队核对新聊天的草稿");
  await dialog.getByRole("button", { name: "下一步" }).click();
  await dialog.getByRole("button", { name: "放进待办" }).click();
  await expect(dialog.getByRole("status")).toContainText("已放进待办");
  const chats = await own.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
  expect(chats.map((session) => session.id)).toEqual([home.id]);
  const created = (await snapshot(own)).tasks.find((task) => task.title === "你带队核对新聊天的草稿");
  expect(created).toMatchObject({ column: "todo", firstMessage: "你带队核对新聊天的草稿" });
  await expectChatTicket(own, bot.id, created!.id, home.id);
});
