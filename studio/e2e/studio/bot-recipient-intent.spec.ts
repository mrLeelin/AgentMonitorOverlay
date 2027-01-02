import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { splitFileRefItems, type BotRequest, type BotWorkBoard, type Session, type StudioBot } from "@amo-studio/protocol";
import { defaultScript, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { createBot, items, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { fillDraftTitle, pickDraftProject } from "../support/newtask.js";

async function select(page: Page, field: Locator, bot: StudioBot) {
  await field.pressSequentially("@");
  await page.getByRole("option", { name: new RegExp(bot.name) }).first().click();
  await expect(field.locator(".bot-mention-chip")).toHaveText(bot.name);
}

async function paste(field: Locator, value: string) {
  await field.evaluate((el, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, value);
}

test("替换正文、前缀重合和引用不会恢复旧收件人或投递方式", async () => {
  const studio = await launchStudio();
  const { api, page, app } = studio;
  try {
    const workspace = await project(studio, "AddressFixture");
    const bot = await createBot(studio, workspace, "小甲");
    const { session } = await api<{ session: Session }>("POST", "/api/tasks", {
      title: "确认原收件人", workspaceId: workspace.id, firstSession: { profileId: "codex-mock" },
    });
    await page.getByTestId("task-card").filter({ hasText: "确认原收件人" }).click();
    const field = page.getByRole("textbox", { name: "输入消息", exact: true });
    await select(page, field, bot);
    await field.pressSequentially("核对说明");
    await field.locator(".bot-mention-chip").click();
    await page.getByLabel("目标聊天").selectOption("new");
    await page.getByLabel("由当前 AI 转交").uncheck();
    await page.keyboard.press("Escape");
    await field.press("Control+End");
    await paste(field, "，引用“@小甲 原话”。");
    await expect(field.locator(".bot-mention-chip")).toHaveCount(1);
    await field.press("Control+a");
    await paste(field, "@小甲方 并不是一个收件人");
    await expect(field.locator(".bot-mention-chip")).toHaveCount(0);
    await field.press("Control+z");
    await expect(field.locator(".bot-mention-chip")).toHaveCount(0);
    await field.fill("");
    await select(page, field, bot);
    await field.locator(".bot-mention-chip").click();
    await expect(page.getByLabel("目标聊天")).toHaveValue("home");
    await expect(page.getByLabel("由当前 AI 转交")).toBeChecked();
    await page.keyboard.press("Escape");
    const literal = "@小甲 这几个字是给用户看的示例。";
    await field.fill(literal);
    await expect(field.locator(".bot-mention-chip")).toHaveCount(0);
    await screenshot(app, "studio", "tmp-bot-recipient-unbound", page);
    await field.press("Enter");
    await expect.poll(async () => (await items(studio, session.id)).filter(i => i.type === "user" && i.text === literal && !i.botLetter).length).toBe(1);
    expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
  } finally { await studio.close(); }
});

for (const room of ["普通会话", "主聊天", "临时聊天"] as const) test(room + "带图和文件询问已选成员，模型选择消息时不弹交办窗", async () => {
  const delegated = room === "普通会话", first = room === "临时聊天";
  const question = "先只解释画面，不开单，可以吗？";
  const answer = first ? "先只看图" : "对的";
  const decisions: { text: string; 图片数: number; 文件数: number; 收件人: { name: string }[];
    本轮澄清?: { 本人: string; 追问: string }[]; 本人补充?: string }[] = [];
  const studio = await launchStudio({ taskSidebar: false, mockScript: req => {
    const text = req.lastUserText;
    if (text.includes('"带材料联系已选成员":true')) {
      decisions.push(JSON.parse(text));
      if (room === "主聊天" && decisions.length === 1) return { kind: "text", text: "没有结构化结果" };
      const last = decisions.at(-1)!;
      const answered = last.本轮澄清?.[0]?.追问 === question && last.本轮澄清[0].本人.includes("这张图什么意思") && last.本人补充?.trim() === answer;
      return { kind: "text", text: JSON.stringify(answered ? { action: "message" } : { action: "clarify", question }) };
    }
    if (text.includes("【AMO Bot 提及】")) {
      const mentionId = text.match(/mentionId 为 ([\w-]+)/)?.[1];
      if (!req.afterToolOutput && mentionId) return defaultScript({ ...req, lastUserText: "[[mcp: bot_ask " + JSON.stringify({ mentionId, text: "这张图什么意思？" }) + "]]" });
      return { kind: "text", text: "已经转交给选中的成员。" };
    }
    return defaultScript(req);
  } });
  const { api, page, app } = studio;
  try {
    const workspace = await project(studio, "ConsultFixture");
    const recipient = await createBot(studio, workspace, "校稿员");
    const author = await createBot(studio, workspace, "项目助手");
    const file = join(workspace.path, "标注说明.md");
    writeFileSync(file, "这是示意图。");
    if (delegated) {
      await api("POST", "/api/tasks", { title: "了解标注", workspaceId: workspace.id, firstSession: { profileId: "codex-mock" } });
      await page.getByTestId("task-card").filter({ hasText: "了解标注" }).click();
    } else {
      await page.getByTestId("bots-nav").getByRole("button", { name: author.name, exact: true }).click();
      if (first) {
        await page.getByTestId("bot-tab-chats").click();
        await page.getByRole("button", { name: "新建临时聊天", exact: true }).click();
      }
    }
    const field = page.getByRole("textbox", { name: first ? "聊天消息" : "输入消息", exact: true });
    const picker = page.getByTestId(first ? "bot-chat-attach-input" : "attach-input");
    const dialog = page.getByRole("dialog", { name: "交办预览" });
    await select(page, field, recipient);
    await field.locator(".bot-mention-chip").click();
    await page.getByLabel("目标聊天").selectOption("new");
    await page.keyboard.press("Escape");
    await field.press("Control+End");
    await paste(field, "这张图什么意思？");
    await picker.setInputFiles({ name: "说明.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
    await expect(field.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    await picker.setInputFiles(file);
    await expect(field.getByTestId("inline-resource")).toHaveCount(2);
    await expect(field.locator(".bot-mention-chip")).toHaveCount(1);
    await expect(dialog).toHaveCount(0);
    expect(decisions).toHaveLength(0);
    const sent: string[] = [];
    if (first) await page.route("**/api/bots/" + recipient.id + "/requests", async route => {
      sent.push(route.request().postDataJSON().id);
      if (sent.length > 1) return route.continue();
      await route.fetch();
      await route.abort();
    });
    if (room === "主聊天") {
      const failed = page.waitForResponse("**/api/bot-mentions/resolve");
      await field.press("Enter");
      expect((await failed).ok()).toBe(false);
      await expect(field).toBeEditable();
      await expect(field.getByTestId("inline-resource")).toHaveCount(2);
      expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
      await expect(dialog).toHaveCount(0);
    }
    await field.press("Enter");
    const notice = page.getByTestId("recipient-question");
    await expect(notice).toContainText(question);
    await expect(field).toBeFocused();
    await expect(field).toContainText("这张图什么意思");
    await expect(field.getByTestId("inline-resource")).toHaveCount(2);
    await expect(dialog).toHaveCount(0);
    expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
    await page.keyboard.insertText(answer);
    await expect(notice).toContainText(question);
    await expect(field).toContainText(answer);
    if (first) await screenshot(app, "studio", "tmp-bot-attachment-consult", page);
    await field.press("Enter");
    if (first) {
      await expect.poll(() => sent.length).toBe(1);
      await expect(field).toBeEditable();
      await expect(field.getByTestId("inline-resource")).toHaveCount(2);
      await field.press("Enter");
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1]).toBe(sent[0]);
      await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(recipient.name);
      expect(await api<Session[]>("GET", "/api/bots/" + author.id + "/chats")).toHaveLength(1);
    } else await expect(field).toHaveText("");
    const requests = async () => (await api<BotRequest[]>("GET", "/api/bot-requests")).filter(r => r.botId === recipient.id);
    await expect.poll(async () => (await requests()).filter(r => r.sessionId).length, { timeout: 20_000 }).toBe(1);
    const [letter] = await requests();
    expect(letter!.destination).toBe("new");
    expect(letter!.text).not.toContain(question);
    if (!delegated) expect(letter!.text).toContain(answer);
    await expect(notice).toHaveCount(0);
    expect(!!letter!.reportToSource).toBe(delegated);
    expect(splitFileRefItems(letter!.text).refs.map(ref => ref.path)).toContain(file);
    await expect.poll(async () => (await items(studio, letter!.sessionId!)).some(i => i.type === "user" && i.images?.length === 1)).toBe(true);
    expect(decisions).toHaveLength(room === "主聊天" ? 3 : 2);
    for (const decision of decisions) {
      expect(decision).toMatchObject({ 图片数: 1, 文件数: 1, 收件人: [{ name: recipient.name }] });
      expect(decision.text).toContain("@校稿员");
      expect(decision.text).toContain("这张图什么意思");
    }
    await expect(dialog).toHaveCount(0);
    expect((await api<BotWorkBoard>("GET", "/api/bots/" + recipient.id + "/work")).cards).toHaveLength(0);
  } finally { await studio.close(); }
});

test("临时草稿只保留本次追问，撤回、切换收件目标或更换附件都不复用", async () => {
  const calls: { 本轮澄清?: unknown }[] = [];
  const studio = await launchStudio({ mockScript: req => {
    if (!req.lastUserText.includes('"带材料联系已选成员":true')) return defaultScript(req);
    calls.push(JSON.parse(req.lastUserText));
    return { kind: "text", text: JSON.stringify({ action: "clarify", question: "先说明第 " + calls.length + " 处吗？" }) };
  } });
  const { page, api } = studio;
  try {
    const work = await project(studio, "RecipientDraftFixture");
    const author = await createBot(studio, work, "项目助手");
    const reviewer = await createBot(studio, work, "校稿员");
    const open = async () => {
      await page.getByTestId("bots-nav").getByRole("button", { name: author.name, exact: true }).click();
      await page.getByTestId("bot-tab-chats").click();
      await page.getByRole("button", { name: "新建临时聊天", exact: true }).click();
    };
    await open();
    const field = page.getByRole("textbox", { name: "聊天消息", exact: true });
    const notice = page.getByTestId("recipient-question");
    const image = async (name: string) => {
      await page.getByTestId("bot-chat-attach-input").setInputFiles({ name, mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
      await expect(field.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    };
    const ask = async (count: number) => {
      await field.press("Enter");
      await expect(notice).toContainText("先说明第 " + count + " 处吗？");
      await expect(field).toBeEditable();
      expect(calls).toHaveLength(count);
    };
    await select(page, field, reviewer);
    await paste(field, "这张图怎么看？");
    await image("草稿.png");
    await ask(1);
    await open();
    await expect(notice).toContainText("先说明第 1 处吗？");
    await ask(1);
    await notice.getByRole("button", { name: "撤回追问" }).click();
    await expect(notice).toHaveCount(0);
    await expect(field).toContainText("这张图怎么看");
    await ask(2);
    await field.locator(".bot-mention-chip").click();
    await page.getByLabel("目标聊天").selectOption("new");
    await page.keyboard.press("Escape");
    await expect(notice).toHaveCount(0);
    await ask(3);
    await field.getByRole("button", { name: /移除 .*草稿.png/ }).click();
    await expect(notice).toHaveCount(0);
    await image("换一张.png");
    await ask(4);
    await field.fill("不再发给刚才的人。");
    await expect(notice).toHaveCount(0);
    expect(calls.every(c => c.本轮澄清 === undefined)).toBe(true);
    expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
  } finally { await studio.close(); }
});

test("新建任务中直接联系机器人，首次回执丢失后只补发给原收件人并保留原图", async () => {
  const studio = await launchStudio();
  const { api, page, app } = studio;
  try {
    const workspace = await project(studio, "NewTaskMaterials");
    const recipient = await createBot(studio, workspace, "校稿员");
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await pickDraftProject(page, workspace.name);
    await fillDraftTitle(page, "咨询校稿员");
    const field = page.getByRole("textbox", { name: "第一句话", exact: true });
    await select(page, field, recipient);
    await field.locator(".bot-mention-chip").click();
    await page.getByLabel("目标聊天").selectOption("new");
    await page.keyboard.press("Escape");
    await field.press("Control+End");
    await paste(field, "这张图的标题清楚吗？");
    await page.getByTestId("draft-attach-input").setInputFiles({ name: "首图.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
    await expect(field.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    const sent: { id: string; text: string; sourceSessionId: string; attachments: string[]; destination: string }[] = [];
    const routed: string[] = [];
    page.on("request", request => { if (request.url().endsWith("/bot-mentions/resolve")) routed.push(request.url()); });
    await page.route("**/api/bots/" + recipient.id + "/requests", async route => {
      sent.push(route.request().postDataJSON());
      if (sent.length > 1) return route.continue();
      await route.fetch();
      await route.abort();
    });
    await page.getByTestId("draft-start").click();
    const retry = page.getByRole("textbox", { name: "输入消息", exact: true });
    await expect(retry.locator(".bot-mention-chip")).toHaveText(recipient.name);
    await expect(retry.locator(".resource-image")).toHaveAttribute("data-state", "ready");
    await retry.locator(".bot-mention-chip").click();
    await expect(page.getByLabel("目标聊天")).toHaveValue("new");
    await expect(page.getByLabel("由当前 AI 转交")).not.toBeChecked();
    await page.keyboard.press("Escape");
    await screenshot(app, "studio", "tmp-bot-newtask-retry", page);
    await retry.press("Enter");
    await expect(retry).toHaveText("");
    expect(routed).toHaveLength(0);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    expect(sent[0]!.attachments).toHaveLength(1);
    const letters = (await api<BotRequest[]>("GET", "/api/bot-requests")).filter(r => r.botId === recipient.id);
    expect(letters).toHaveLength(1);
    const received = (await items(studio, letters[0]!.sessionId!)).filter(i => i.type === "user" && i.images?.length);
    expect(received).toHaveLength(1);
    expect((await items(studio, sent[0]!.sourceSessionId)).some(i => i.type === "user" && i.images?.length)).toBe(false);
  } finally { await studio.close(); }
});

test("快速提交授权仅限当前会话，和收件人同选时保留草稿，重发历史不再授权", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "收到模拟消息。" }) });
  const { api, page, app } = studio;
  try {
    const workspace = await project(studio, "CommitSelection");
    const reviewer = await createBot(studio, workspace, "校稿员");
    const { session } = await api<{ session: Session }>("POST", "/api/tasks", { title: "核对提交范围", workspaceId: workspace.id, firstSession: { profileId: "codex-mock" } });
    await page.getByTestId("task-card").filter({ hasText: "核对提交范围" }).click();
    const field = page.getByRole("textbox", { name: "输入消息", exact: true });
    await select(page, field, reviewer);
    await field.pressSequentially("这条消息");
    await field.press("Control+Shift+p");
    await expect(page.getByTestId("quickcommit-dialog")).toBeVisible();
    await page.keyboard.press("2");
    await page.keyboard.press("Enter");
    const scope = page.getByTestId("commit-scope");
    await expect(scope).toContainText("仅当前会话");
    await expect(scope).toContainText("并推送");
    await expect(page.getByText(/快速提交只适用于当前会话/).first()).toBeVisible();
    await screenshot(app, "studio", "tmp-commit-selected-recipient", page);
    await field.press("Enter");
    await expect(field.locator(".bot-mention-chip")).toHaveCount(1);
    await expect(field).toContainText("这条消息");
    await expect(scope).toContainText("并推送");
    await expect(page.getByRole("dialog", { name: "交办预览" })).toHaveCount(0);
    const sent = async () => (await items(studio, session.id)).flatMap(item => item.type === "user" ? [item.text] : []);
    expect(await sent()).toHaveLength(0);
    expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
    await field.press("Control+Home");
    await field.press("Delete");
    await expect(field.locator(".bot-mention-chip")).toHaveCount(0);
    await expect(scope).toContainText("并推送");
    await field.press("Enter");
    await expect.poll(async () => (await sent())[0]).toContain("git push 到上游");
    await expect(page.getByTestId("msg-agent").first()).toContainText("收到模拟消息");
    await field.press("ArrowUp");
    await expect(scope).toContainText("本次仅保留文字");
    await field.press("Enter");
    await expect.poll(async () => (await sent())[1]).toBe("这条消息 @快速提交");
    expect(await api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(0);
  } finally { await studio.close(); }
});
