import { expect, test } from "@playwright/test";
import type { BotWorkBoard, Session, StudioBot } from "@amo-studio/protocol";
import { assign, composerModel } from "../support/bot-composer.js";
import { firstSession, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const temporary of [false, true]) test((temporary ? "临时聊天" : "主聊天") + "直接送达，手动创建由本人选择执行方式", async () => {
  const discussion = [
    (temporary ? "/src/main.ts 里" : "") + "开单按钮的说明是怎么写的？最后四个字是，转为任务",
    "今天过得怎么样？",
    "你带队做一个商城系统。等等，先别做，咱们只讨论一下。",
    "/src/main.ts 这个路径放在说明里合适吗？",
  ];
  const instruction = "首页那两列还是挤，就按三列落地吧。";
  const interpreted: string[] = [];
  const studio = await launchStudio({ taskSidebar: false, mockScript: composerModel(({ 本人 }) => {
    interpreted.push(本人);
    return 本人 === instruction ? {...assign(本人, "首页三列布局"),confirmFirst:true} : { action: "chat" };
  }) });
  const { app, api, page } = studio;
  try {
    const ws = await project(studio, "ChatFixture");
    const bot = await api<StudioBot>("POST", "/api/bots", { name: "小禾", purpose: "界面开发", executionMode: "standard",
      profileId: "codex-mock", memory: "", enabled: true, workspaceId: ws.id });
    const base = "/api/bots/" + bot.id;
    const home = await api<Session>("POST", base + "/home", {});
    const cards = async () => (await api<BotWorkBoard>("GET", base + "/work")).cards;
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    if (temporary) {
      await page.getByTestId("bot-tab-chats").click();
      await page.getByRole("button", { name: "新建临时聊天", exact: true }).click();
    }
    const calls: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path.startsWith(base + "/home-work/")) calls.push(path.split("/").at(-1)!);
    });
    const modal = page.locator(".bot-home-work-dialog");
    const manual = page.getByTestId("local-bot-ticket");
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    let session = home.id;
    for (const [i, text] of discussion.entries()) {
      const field = temporary && i === 0 ? page.getByRole("textbox", { name: "聊天消息", exact: true }) : input;
      await field.fill(text);
      if (!i) await page.waitForTimeout(400); // Longer than the old draft debounce.
      expect(calls).toEqual([]);
      expect(interpreted).toEqual(discussion.slice(0, i));
      await expect(page.locator(".bot-home-work-hint, .bot-home-work-dialog, .local-bot-ticket")).toHaveCount(0);
      await field.press("Enter");
      await expect(page.getByTestId("msg-user").filter({ hasText: text })).toHaveCount(1);
      await expect(page.getByTestId("msg-agent").filter({ hasText: text }).first()).toBeVisible({ timeout: 15_000 });
      if (temporary && !i) {
        const chats = await api<Session[]>("GET", base + "/chats");
        session = chats.find(c => c.id !== home.id)!.id;
      }
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session)?.status).toBe("idle");
      if (!temporary || i > 0) await expect(input).toBeFocused();
      expect(interpreted).toEqual(discussion.slice(0, i + 1));
      expect(await cards()).toHaveLength(0);
    }
    await input.fill(instruction);
    await input.press("Enter");
    await expect(modal.getByRole("heading")).toHaveText("确认创建任务？");
    await expect(modal.locator("blockquote")).toHaveText(instruction);
    await expect(manual).toHaveCount(0);
    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await expect(input).toHaveText("");
    await expect(page.getByTestId("msg-user").filter({hasText:instruction})).toHaveCount(1);
    const history = [...discussion, instruction];
    expect(interpreted).toEqual(history);
    expect(calls).toEqual(["cancel"]);
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await page.getByRole("button", { name: "创建任务 · 选择专题或项目" }).click();
    await page.getByRole("dialog", { name: "创建任务", exact: true }).getByRole("button").first().click();
    const mode = page.locator(".bot-dispatch-bar").getByRole("checkbox", { name: "由它带队分工" });
    const readOnly = page.locator(".bot-dispatch-bar").getByRole("checkbox", { name: "本次只读" });
    await input.fill("你带队开发一个商城系统，使用独立工作树");
    await expect(mode).not.toBeChecked();
    await expect(page.locator(".bot-dispatch-bar").getByRole("checkbox", { name: "创建独立工作树" })).not.toBeChecked();
    await mode.check();
    await readOnly.check();
    await input.fill(instruction);
    await expect(mode).toBeChecked();
    await input.press("Enter");
    await expect(manual.getByRole("checkbox", { name: "由它带队分工" })).toBeChecked();
    await expect(manual.getByRole("checkbox", { name: "本次只读" })).toBeChecked();
    if (!temporary) await screenshot(app, "studio", "tmp-bot-composer-manual", page);
    await manual.getByRole("button", { name: "取消", exact: true }).click();
    await expect(input).toHaveText(instruction);
    expect(interpreted).toEqual(history);
    expect(calls).toEqual(["cancel"]);
    expect(await cards()).toHaveLength(0);
    if (!temporary) {
      await mode.uncheck();
      await expect(readOnly).toBeChecked();
      const title = "核对首页列宽";
      await input.fill(title);
      const sent = page.waitForRequest("**" + base + "/work/start");
      await input.press("Enter");
      expect((await sent).postDataJSON()).toMatchObject({ title, readOnly: true, useWorktree: false });
      await expect(input).toHaveText("");
      const task = (await cards()).find(card => card.title === title)!;
      expect((await firstSession(studio, task.taskId)).options.permission).toBe("read-only");
      await page.getByRole("button", { name: "添加", exact: true }).click();
      await page.getByRole("menuitem", { name: /创建任务/ }).click();
      await readOnly.check();
      await input.fill(title);
      await input.press("Enter");
      const duplicate = page.getByRole("dialog", { name: "交办预览" });
      await expect(duplicate.getByRole("checkbox", { name: "本次只读" })).toBeChecked();
      await expect(duplicate).toContainText("有同名任务");
      await screenshot(app, "studio", "tmp-bot-composer-duplicate", page);
      await duplicate.getByRole("button", { name: "返回编辑" }).click();
      await expect(input).toHaveText(title);
      expect(await cards()).toHaveLength(1);
      expect(interpreted).toEqual(history);
    }
  } finally { await studio.close(); }
});

test("相同短回复随上文改变含义，模型返回异常时保留原话并允许重试", async () => {
  const phrase = "对的，确实你安排吧";
  const explain = "你可以先讲一下页面上开单按钮的用法吗？";
  const discuss = "我先安排讲解顺序，暂时不建任务，可以吗？";
  const request = "首页想改成三列，你觉得呢？";
  const proposal = "我可以把首页调整成三列，现在就实施吗？";
  const previous: string[] = [];
  const studio = await launchStudio({ taskSidebar: false, mockScript: composerModel(({ 本人, 上下文 }) => {
    if (本人 !== phrase) return { action: "chat" };
    const last = 上下文.at(-1)?.回复 ?? "";
    previous.push(last);
    if (last !== proposal && previous.length===1) return { action: "chat" };
    if (previous.length === 2) return { action: "unknown" };
    return { action: "approve", round: 上下文.findIndex(r=>r.回复===proposal)+1, kind: "execute", changesAllowed: true, confirmFirst:true, evidence: phrase };
  }, ({ lastUserText }) => ({ kind: "text", text: lastUserText.includes(explain) ? discuss : lastUserText.includes(request) ? proposal : "先介绍按钮的位置和作用。" })) });
  const { page, api } = studio;
  try {
    const ws = await project(studio, "ContextFixture");
    const bot = await api<StudioBot>("POST", "/api/bots", { name: "小禾", purpose: "界面开发", memory: "",
      executionMode: "standard", profileId: "codex-mock", enabled: true, workspaceId: ws.id });
    const path = "/api/bots/" + bot.id;
    const home = await api<Session>("POST", path + "/home", {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    for (const [text, answer] of [[explain, discuss], [phrase, "先介绍按钮的位置和作用。"], [request, proposal]] as const) {
      await input.fill(text);
      await input.press("Enter");
      await expect(page.getByTestId("msg-agent").filter({ hasText: answer })).toHaveCount(1);
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === home.id)?.status).toBe("idle");
    }
    expect(previous).toEqual([discuss]);
    await input.fill(phrase);
    await input.press("Enter");
    await expect(page.getByTestId("msg-agent").filter({hasText:"工具参数"})).toHaveCount(1,{timeout:15000});
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === home.id)?.status).toBe("idle");
    await expect(input).toBeEditable();
    await expect(input).toHaveText("");
    await expect(input).toBeFocused();
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    await expect(page.getByTestId("msg-user").filter({ hasText: phrase })).toHaveCount(2);
    await input.fill(phrase);
    await input.press("Enter");
    const dialog = page.getByRole("dialog", { name: "确认创建任务？" });
    await expect(dialog).toContainText(proposal);
    await expect(dialog.locator("blockquote")).toHaveText(phrase);
    expect(previous).toEqual([discuss, proposal,expect.stringContaining("工具参数")]);
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    expect((await api<BotWorkBoard>("GET", path + "/work")).cards).toHaveLength(0);
  } finally { await studio.close(); }
});
