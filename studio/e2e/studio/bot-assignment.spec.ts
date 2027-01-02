import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { TINY_PNG_BASE64, defaultScript } from "@amo-studio/testkit";
import type { BotWorkBoard, Session, StateSnapshot, StudioBot, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { appointment, firstSession, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";

test("普通本机会话和机器人新聊天带图提及时，模型选择交办才预览，退出后保留原草稿", async () => {
  const decisions: string[] = [];
  const studio = await launchStudio({ mockScript: req => {
    if (!req.lastUserText.includes('"带材料联系已选成员":true')) return defaultScript(req);
    decisions.push(JSON.parse(req.lastUserText).text);
    return { kind: "text", text: '{"action":"preview"}' };
  } });
  const { page } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Client") });
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", { name, purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    const author = await create("发起助理");
    const recipient = await create("校稿员");
    await studio.api("POST", "/api/tasks", { title: "普通会话测试", firstSession: { profileId: "codex-mock", text: "检查" } });
    await page.getByTestId("task-card").filter({ hasText: "普通会话测试" }).click();
    for (const fresh of [false, true]) {
      if (fresh) {
        await page.getByTestId("bots-nav").getByRole("button", { name: author.name, exact: true }).click();
        await page.getByTestId("bot-tab-chats").click();
        await page.getByRole("button", { name: "新建临时聊天", exact: true }).click();
      }
      const input = page.getByRole("textbox", { name: fresh ? "聊天消息" : "输入消息", exact: true });
      await input.pressSequentially("@");
      await page.getByRole("option", { name: /校稿员/ }).first().click();
      const actions = page.locator(".chat-send-actions").filter({ has: page.getByRole("button", { name: "预览交办", exact: true }) });
      await expect(actions.locator(".dispatch-preview")).toBeDisabled();
      await input.pressSequentially("核对文本");
      await expect(actions.locator(".dispatch-preview")).toBeEnabled();
      await expect(actions.locator(".dispatch-count")).toHaveCount(0);
      await expect(actions.locator(".send")).toHaveAccessibleName(fresh ? "发送消息" : /发送|排队|插话/);
      await expect(page.locator(".bot-dispatch-bar")).toHaveCount(0);
      await page.getByTestId(fresh ? "bot-chat-attach-input" : "attach-input").setInputFiles({ name: "文稿.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
      await expect(input.locator(".resource-image")).toHaveAttribute("data-state", "ready");
      await expect(actions.getByRole("button", { name: "预览交办", exact: true })).toHaveCount(1);
      await expect(actions.locator(".send")).toHaveAccessibleName(fresh ? "发送消息" : /发送|排队|插话/);
      const before = decisions.length;
      await input.press("Enter");
      const modal = page.getByRole("dialog", { name: "交办预览" });
      await expect(modal).toBeVisible();
      expect(decisions.slice(before)).toHaveLength(1);
      expect(decisions.at(-1)).toContain("@校稿员");
      await modal.getByRole("combobox", { name: "执行项目" }).selectOption(project.id);
      await expect(modal).toContainText("1 张图");
      await expect(modal.locator(".bot-avatar")).toHaveCount(1);
      await modal.getByRole("button", { name: /回输入框发送/ }).click();
      await expect(modal).toBeHidden();
      await expect(page.getByRole("button", { name: "发送交办" })).toBeEnabled();
      await page.getByRole("button", { name: "重新预览", exact: true }).click();
      await modal.getByText("移除", { exact: true }).click();
      await expect(modal.getByRole("alert")).toContainText("已删除");
      await expect(modal.getByRole("button", { name: /回输入框发送/ })).toBeDisabled();
      await modal.getByText("返回编辑").click();
      await expect(input).toContainText("核对文本");
      await expect(input.locator(".resource-image")).toHaveCount(1);
      await input.press("End");
      await input.pressSequentially("补充");
      await page.getByRole("button", { name: "预览交办", exact: true }).click();
      expect(decisions).toHaveLength(before + 1);
      await modal.getByRole("combobox", { name: "执行项目" }).selectOption(project.id);
      await modal.getByRole("button", { name: /回输入框发送/ }).click();
      await input.press("End");
      await input.pressSequentially("改动");
      await expect(page.getByRole("button", { name: "发送交办" })).toBeDisabled();
      await page.getByRole("button", { name: "重新预览", exact: true }).click();
      await expect(modal.getByRole("textbox", { name: "交办要求" })).toHaveValue(/改动/);
      await modal.getByText("返回编辑").click();
    }
    expect((await studio.api<BotWorkBoard>("GET", "/api/bots/" + recipient.id + "/work")).cards).toHaveLength(0);
  } finally { await studio.close(); }
});

test("工位只回答原请求，并使用原任务的验收入口", async () => {
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Review") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "审核助手", purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    const start = (title: string, text: string) => studio.api("POST", "/api/bots/" + bot.id + "/work/start", { title, text, workspaceId: project.id, operationId: title });
    await start("选择位置", '[[mcp: decision_request {"question":"保留哪个位置？","options":["顶部","底部"]}]]');
    // Select personal review before submitting. The default automatic delivery has no pending decision.
    const { receipt } = await appointment(studio, { operationId: "review-layout", source: { kind: "manual" }, intent: "create",
      title: "核对界面", workspaceId: project.id, topic: { topicTitle: "界面验收" }, botId: bot.id,
      firstMessage: "核对三个按钮的位置。" });
    const lead = await firstSession(studio, receipt.taskId);
    await studio.api("PATCH", "/api/tasks/" + receipt.taskId + "/workflow/delivery-mode", { mode: "strict" });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(session => session.id === lead.id)?.status).toBe("idle");
    await submitMessage(studio, lead.id, '[[mcp: task_submit_result {"summary":"已对齐三个按钮","verification":"核对截图通过","acceptanceChecks":[{"criterion":"按钮","status":"verified","detail":"已检查"}]}]]');
    await resultIn(studio, receipt.taskId, "submitted", 20_000);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByRole("complementary", { name: bot.name + " 的 Bot 侧栏" }).getByRole("button", { name: "Bot 更多操作" }).click();
    await page.getByRole("menuitem", { name: "打开工位" }).click();
    const station = page.getByTestId("bot-action");
    await station.getByRole("button", { name: "回答问题" }).click();
    await expect(station.getByTestId("decision-card")).toContainText("保留哪个位置");
    await station.getByRole("button", { name: "底部", exact: true }).click();
    await expect(station.getByTestId("decision-card")).toHaveCount(0);
    await expect(station.getByRole("button", { name: "回答问题" })).toHaveCount(0);
    await station.getByRole("button", { name: "查看并验收" }).click();
    const review = page.getByTestId("root-delivery-review-dialog");
    await expect(review).toContainText("已对齐三个按钮");
    await review.getByTestId("root-delivery-modal-accept").click();
    await expect(station).toContainText("验收通过");
    await expect(station.getByRole("button", { name: "查看并验收" })).toHaveCount(0);
  } finally { await studio.close(); }
});

test("工位答复卡按原问题显示选项和证据，支持直接点选和手写答复", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Decision") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "审核助手", purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true, avatar: "mascot:B1" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    for (const [index, question, options, detail] of [
      [1, "保留哪个位置？", ["顶部", "底部"], "底部靠近输入区。"],
      [2, "如何处理其余的项目？", ["合并同类项", "保留原来的项目和路径，标出暂时无法核对的条目", "跳过"], "有三项需要核对。"],
    ] as const) {
      await studio.api("POST", "/api/bots/" + bot.id + "/work/start", { title: question, text: `[[mcp: decision_request ${JSON.stringify({question,options,detail})}]]`, workspaceId: project.id, operationId: "choice-" + index });
      await page.getByTestId("bot-tab-home").click();
      const list = page.getByRole("region", { name: "机器人工作清单" });
      const row = list.locator(".employee-row").filter({ hasText: question }).first();
      await row.click();
      await expect(list.getByRole("button", { name: "去回答" })).toBeVisible({ timeout: 10000 });
      const listDecision = list.getByTestId("decision-card");
      await expect(listDecision.locator(".decision-question")).toHaveText(question);
      await expect(listDecision.locator(".decision-option-text")).toHaveText([...options]);
      await expect(listDecision.locator(".decision-option svg")).toHaveCount(options.length);
      await listDecision.scrollIntoViewIfNeeded();
      await screenshot(app, "studio", "worklist-decision-" + index, page);
      await page.getByRole("complementary", { name: bot.name + " 的 Bot 侧栏" }).getByRole("button", { name: "Bot 更多操作" }).click();
      await page.getByRole("menuitem", { name: "打开工位" }).click();
      const station = page.getByTestId("bot-action");
      await station.getByRole("button", { name: "回答问题" }).click({timeout: 12000});
      const card = station.getByTestId("decision-card");
      await expect(card.getByText(question, { exact: true })).toBeVisible();
      await expect(card.locator(".decision-option-text")).toHaveText([...options]);
      await expect(card.getByText("点击选项直接发送")).toBeVisible();
      await expect(card.locator(".decision-option svg")).toHaveCount(options.length);
      await expect(card.getByRole("button", { name: "回答", exact: true })).toBeDisabled();
      await card.getByText("背景与证据").click();
      await expect(card.getByText(detail)).toBeVisible();
      await card.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await screenshot(app, "studio", "station-inline-decision-" + index, page);
      if (index === 1) await card.getByRole("button", { name: "底部", exact: true }).click();
      else {
        await card.getByRole("textbox", { name: "决定" }).fill("保留清单");
        await card.getByRole("button", { name: "回答", exact: true }).click();
      }
      await expect(card).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(station).toHaveCount(0);
      await expect(listDecision).toHaveCount(0);
    }
    await studio.api("POST", "/api/bots/" + bot.id + "/work/start", { title: "确认记录", text: '[[mcp: decision_request {"question":"是否保留记录？","options":["保留","跳过"]}]]', workspaceId: project.id, operationId: "choice-3" });
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await list.locator(".employee-row").filter({ hasText: "确认记录" }).click();
    const direct = list.getByTestId("decision-card");
    await direct.getByRole("button", { name: "保留", exact: true }).click();
    await expect(direct).toHaveCount(0);
  } finally { await studio.close(); }
});

test("协作主控答复卡通过原通知提交，不跨问题复用", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "工程助手", purpose: "核对记录", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true, avatar: "mascot:A1" });
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const answers: unknown[] = [];
    let index = 0;
    const cases = [
      { question: "优先复核哪一项？", options: ["启动日志", "环境配置"] },
      { question: "还有哪些资料需要补充？", options: [] },
    ];
    const id = () => "decision-" + index;
    const notice = () => "i-collaboration-choice-" + index;
    await page.route("**/api/decisions?*", route => route.fulfill({json:[{...cases[index], id:id(), sessionId:"worker", taskId:"worker-task", state:"open", answer:null, createdAt:home.updatedAt, answeredAt:null}]}));
    await page.route("**/api/sessions/" + home.id + "/items*", route => route.fulfill({ json: [{
      type:"notice", level:"info", message:"协作请求", collaborationDecisionId:id(), id:notice(), seq:1, sessionId:home.id, createdAt:home.updatedAt,
    }] }));
    await page.route("**/api/responsibility/collaboration/*/decision", route => route.fulfill({json:{ kind:"bot", id:bot.id, taskId:"worker-task", decisionId:id(), revision:"rev-" + index }}));
    await page.route("**/api/responsibility/bot/" + bot.id + "/respond", route => {
      answers.push(route.request().postDataJSON());
      return route.fulfill({json:{ok:true}});
    });
    for (const entry of cases) {
      await page.reload();
      await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
      const card = page.locator(".thread-inner").getByTestId("decision-card");
      await expect(card.getByText(entry.question)).toBeVisible();
      await expect(card.locator(".decision-option-text")).toHaveText(entry.options);
      await expect(card.locator(".decision-option svg")).toHaveCount(entry.options.length);
      await expect(card.getByText("点击选项直接发送")).toHaveCount(entry.options.length ? 1 : 0);
      const answer = entry.options[0] ?? "提交版本检查记录";
      if (!entry.options.length) await card.getByRole("textbox", { name: "决定" }).fill(answer);
      await screenshot(app, "studio", "collab-inline-" + index, page);
      await card.getByRole("button", { name: entry.options[0] ?? "回答", exact: true }).click();
      await expect.poll(() => answers[index]).toEqual({taskId:"worker-task", revision:"rev-" + index, response:{kind:"decision", answer}, collaborationNoticeId:notice()});
      ++index;
    }
  } finally { await studio.close(); }
});

test("图文逐人核对、调整顺序、断线后只补未送达者，同名要求在原会话继续", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const folder = studio.workspace("Client");
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
    const create = (name: string, model?: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, model, avatar: model ? "mascot:A1" : "mascot:B1", purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true,
    });
    const host = await create("项目助理");
    const a = await create("设计师");
    const b = await create("实现助手", "deepseek-chat");
    const board = (bot: StudioBot) => studio.api<BotWorkBoard>("GET", "/api/bots/" + bot.id + "/work");
    const nav = page.getByTestId("bots-nav");
    await nav.getByRole("button", { name: host.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    async function pick(bot: StudioBot) {
      await input.pressSequentially("@");
      await page.getByRole("option", { name: new RegExp(bot.name) }).first().click();
    }
    await pick(a);
    await pick(b);
    await input.pressSequentially("背包改版");
    const actions = page.locator(".chat-send-actions");
    await expect(actions.locator(".dispatch-count")).toHaveText("分别发给 2 位");
    await expect(actions.locator(".dispatch-preview")).toBeEnabled();
    await expect(page.locator(".bot-dispatch-bar")).toHaveCount(0);
    await expect(page.locator(".bot-home-work-bar")).toHaveCount(0);
    await page.getByRole("button", { name: "收起 Bot 侧栏" }).click();
    await page.getByTestId("nav-collapse").click();
    await page.setViewportSize({ width: 460, height: 650 });
    await expect.poll(() => actions.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await actions.locator(".dispatch-preview").click({ trial: true });
    await actions.locator(".send").click({ trial: true });
    await screenshot(app, "studio", "bot-assignment-text-narrow", page);
    await page.setViewportSize({ width: 1320, height: 900 });
    await page.getByTestId("nav-expand").click();
    await page.getByRole("button", { name: "展开 Bot 侧栏" }).click();
    const file = join(folder, "交互说明.md");
    writeFileSync(file, "保留底栏");
    await page.getByTestId("attach-input").setInputFiles(["顶栏", "整页", "按钮"].map(name => ({
      name: name + ".png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64"),
    })));
    await expect(input.locator('.resource-image[data-state="ready"]')).toHaveCount(3);
    await page.getByTestId("attach-input").setInputFiles(file);
    await expect(input.getByTestId("inline-resource")).toHaveCount(4);
    await expect(actions.locator(".dispatch-count")).toHaveText("分别发给 2 位");
    await expect(actions.locator(".dispatch-preview")).toBeEnabled();
    await expect(actions.locator(".send")).toHaveAccessibleName(/发送|排队|插话/);
    await page.getByRole("button", { name: "预览交办" }).click();
    const modal = page.getByRole("dialog", { name: "交办预览" });
    const row = (bot: StudioBot) => modal.getByRole("article", { name: bot.name });
    const send = modal.getByRole("button", { name: /回输入框发送/ });
    const submit = page.getByRole("button", { name: "发送交办", exact: true });
    await expect(row(a).locator(".bot-avatar img")).toBeVisible();
    await expect(row(b).locator(".bot-avatar img")).toBeVisible();
    await expect(row(b)).toContainText("不支持直接接收图片");
    await expect(send).toBeDisabled();
    await row(b).getByRole("checkbox").uncheck();
    await expect(send).toBeEnabled();
    await row(b).getByRole("checkbox").check();
    await row(a).getByRole("button", { name: "前移【图 3】" }).click();
    await expect(row(a).getByRole("textbox", { name: "交办要求" })).toHaveValue(/图 1.*图 3.*图 2/);
    await expect(row(a)).toContainText("3 张图、1 份文件");
    expect((await board(a)).cards).toHaveLength(0);
    await expect(send).toBeInViewport({ ratio: 1 });
    await screenshot(app, "studio", "bot-assignment-preview", page);
    await studio.api("PUT", "/api/bots/" + b.id, { ...b, model: null });
    await modal.getByRole("button", { name: "重新核对" }).click();
    await expect(send).toBeEnabled();
    let attempts = 0;
    await page.route("**/api/bots/" + b.id + "/work/dispatch", route => ++attempts === 1 ? route.abort() : route.continue());
    const firstRequest = page.waitForRequest("**/api/bots/" + a.id + "/work/dispatch");
    await send.click();
    await expect(modal).toBeHidden();
    await expect(page.locator(".assignment-ready .bot-avatar")).toHaveCount(2);
    expect((await board(a)).cards).toHaveLength(0);
    expect(attempts).toBe(0);
    await screenshot(app, "studio", "bot-assignment-ready", page);
    await submit.click();
    const posted = (await firstRequest).postDataJSON();
    await expect(row(a).getByText("打开原任务")).toBeVisible();
    await expect(row(b).getByRole("alert")).toBeVisible();
    await modal.getByRole("button", { name: "返回编辑" }).click();
    await expect(input.getByTestId("inline-resource")).toHaveCount(4);
    await page.getByRole("button", { name: "预览交办" }).click();
    await expect(row(a).getByText("打开原任务")).toBeVisible();
    await modal.getByRole("button", { name: "回输入框重试剩余 1 位" }).click();
    await submit.click();
    await expect(row(b).getByText("打开原任务")).toBeVisible();
    await modal.getByText("完成交办").click();
    await expect(page.locator(".bot-home-work-bar")).toHaveCount(0);
    await expect(input).toBeVisible();
    expect(attempts).toBe(2);
    const cards = (await board(a)).cards;
    expect(cards).toHaveLength(1);
    expect((await board(b)).cards).toHaveLength(1);
    const original = await studio.api<{ attachments: string[]; text: string }>("GET", "/api/bots/" + a.id + "/work/" + cards[0]!.taskId + "/original");
    expect(original.attachments).toEqual(posted.attachments);
    expect(original.text).toMatch(/图片 1：顶栏.*图片 3：整页.*图片 2：按钮/s);
    expect(original.text).toContain(file);
    await pick(a);
    await input.pressSequentially("调整按钮");
    await page.getByRole("button", { name: "预览交办" }).click();
    await row(a).getByRole("textbox", { name: "任务标题" }).fill(cards[0]!.title);
    const target = row(a).getByRole("radio");
    await expect(target).not.toBeChecked();
    await expect(send).toBeDisabled();
    await target.check();
    await page.setViewportSize({ width: 460, height: 650 });
    await expect.poll(() => modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "bot-assignment-append-narrow", page);
    await send.click();
    await screenshot(app, "studio", "bot-assignment-ready-narrow", page);
    await submit.click();
    await modal.getByText("完成交办").click();
    expect((await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter(t => t.title === cards[0]!.title)).toHaveLength(1);
    await page.setViewportSize({ width: 1320, height: 900 });
    await nav.getByRole("button", { name: a.name, exact: true }).click();
    await page.getByRole("complementary", { name: a.name + " 的 Bot 侧栏" }).getByRole("button", { name: "Bot 更多操作" }).click();
    await page.getByRole("menuitem", { name: "打开工位" }).click();
    const station = page.getByTestId("bot-action");
    await expect(station.locator(".station-work-row")).toContainText(cards[0]!.title);
    await screenshot(app, "studio", "bot-assignment-station", page);
  } finally { await studio.close(); }
});
