import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { Store } from "../../packages/host/dist/store/store.js";
import type { BotWorkStartReceipt, Session, TaskResult } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { createBot, firstSession, items, project, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { composerModel } from "../support/bot-composer.js";

async function start(studio: Studio, title: string, text: string, readOnly = false) {
  const ws = await project(studio, "SuperCards");
  const bot = await createBot(studio, ws, "项目助理");
  const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
  const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start",
    { operationId: "direct", workspaceId: ws.id, sessionId: home.id, title, text, readOnly });
  const worker = await firstSession(studio, taskId);
  await studio.page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  return { worker, taskId, bot, home };
}

test("shows the question and the actual selection on the same work card", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  try {
    const { worker } = await start(studio, "选择卡牌主题", "请准备一个问题");
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === worker.id)?.status).toBe("idle");
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill("还没写完的草稿");
    await submitMessage(studio, worker.id, "[[ask-async]] 请确认卡牌的季节主题");
    const card = page.locator(".turn-work-card");
    const question = card.getByTestId("question-card");
    await expect(question).toBeVisible({ timeout: 20000 });
    await expect(input).toBeFocused();
    await page.keyboard.type("2");
    await expect(input).toContainText("还没写完的草稿2");
    await expect(question.locator("[aria-checked=true]")).toHaveCount(0);
    await screenshot(app, "studio", "rc-1230/inline-question", page);
    await question.getByText("春天", { exact: true }).click();
    await question.getByText("稍后回答").press("Enter");
    await expect(question).toHaveAttribute("data-minimized", "true");
    expect((await items(studio, worker.id)).find(i => i.type === "question")).toMatchObject({ state: "pending" });
    await question.locator(".qc-head-actions button").first().press("Enter");
    await expect(question.getByRole("radio", { name: /春天/ })).toHaveAttribute("aria-checked", "true");
    await question.getByText("提交", { exact: true }).click();
    await expect(card.getByTestId("contact-receipt")).toContainText("春天");
    await expect(page.getByTestId("contact-receipt")).toHaveCount(1);
    await expect(card.locator(".turn-work-status")).not.toContainText("等你处理");
    await screenshot(app, "studio", "rc-1230/inline-receipt", page);
  } finally { await studio.close(); }
});

test("skipping an inline question never records a positive answer", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    await start(studio, "选择卡牌主题", "[[ask-async]] 请确认卡牌的季节主题");
    const card = studio.page.locator(".turn-work-card");
    await card.getByTestId("question-card").getByText("跳过", { exact: true }).press("Enter", { timeout: 20000 });
    await expect(card.getByTestId("contact-receipt")).toContainText("已跳过");
    await expect(card.getByTestId("contact-receipt")).not.toContainText("已回答");
  } finally { await studio.close(); }
});

test("continuing a delivery opens its current submitting session even when another session was created first", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { page } = studio;
  try {
    const { worker, taskId } = await start(studio, "核对目录用途", "整理目录清单");
    const idle = (id: string) => expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === id)?.status).toBe("idle");
    await idle(worker.id);
    const second = await studio.api<Session>("POST", "/api/tasks/" + taskId + "/sessions", { profileId: "codex-mock" });
    await submitMessage(studio, second.id, "在第二个会话核对目录用途");
    await expect.poll(async () => (await items(studio, second.id)).filter(i => i.type === "turn").at(-1)?.state).toBe("completed");
    await idle(second.id);
    await studio.api("POST", "/api/tasks/" + taskId + "/workflow/submit", {
      sessionId: second.id, summary: "目录已核对", verification: "已确认用途",
      acceptanceChecks: [{ criterion: "清单", status: "verified", detail: "已逐项核对。" }],
    });
    await expect.poll(async () => (await snapshot(studio)).tasks.find(t => t.id === taskId)?.column).toBe("done");
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await list.getByText("找任务").click();
    await list.getByRole("searchbox").fill("目录");
    await list.getByText("核对目录用途", { exact: true }).click();
    await list.getByText("查看交付", { exact: true }).click();
    const dialog = page.getByTestId("root-delivery-review-dialog");
    const resume = dialog.getByRole("button", { name: "继续任务", exact: true });
    await expect(resume).toBeVisible();
    for (const [skin, width] of [["carbon-cyan", 1152], ["paper", 380]] as const) {
      await page.evaluate(id => {
        localStorage.setItem("amo.skin.active", id);
        window.dispatchEvent(new StorageEvent("storage", { key: "amo.skin.active" }));
      }, skin);
      await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
      await dialog.evaluate((el, w) => { el.style.width = w + "px"; }, width);
      await screenshot(studio.app, "studio", "delivery-continue-" + skin, page);
      const metrics = await resume.evaluate(el => {
        const box = el.getBoundingClientRect(), icon = el.querySelector("svg")!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el.querySelector("span") ?? el.firstChild!);
        const label = range.getBoundingClientRect();
        const center = (rect: DOMRect) => rect.y + rect.height / 2;
        return {
          height: box.height, minimum: parseFloat(getComputedStyle(el).getPropertyValue("--ctl-l")),
          offset: Math.max(Math.abs(center(icon) - center(box)), Math.abs(center(label) - center(box))),
          fits: label.top >= box.top && label.bottom <= box.bottom && icon.left > label.right && icon.right < box.right,
        };
      });
      expect(metrics.height).toBeGreaterThanOrEqual(metrics.minimum);
      expect(metrics.offset).toBeLessThanOrEqual(2);
      expect(metrics.fits).toBe(true);
      await expect(resume).toBeInViewport({ ratio: 1 });
    }
    await resume.click();
    await expect(page.getByTestId("thread")).toContainText("在第二个会话核对目录用途");
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const more = "再补充一下每个目录的用途，仅读取文件。";
    await input.fill(more);
    await input.press("Enter");
    const received = async (id: string) => (await items(studio, id)).filter(i => i.type === "user" && i.text.includes(more)).length;
    await expect.poll(() => received(second.id)).toBe(1);
    expect(await received(worker.id)).toBe(0);
  } finally { await studio.close(); }
});

test("reopening a formally accepted version requires confirmation and retains the prior delivery", async () => {
  const title = "整理一份项目目录结构说明，仅读取文件";
  const first = "刚才的目录结构说明，再补充一下每个目录的具体用途，仅读取文件。";
  const text = "继续之前的「" + title + "」任务，补充每个目录的具体用途。";
  const decisions: string[] = [];
  const studio = await launchStudio({ taskSidebar: false, mockScript: composerModel(({ 本人, 近期交办 }) => {
    decisions.push(本人);
    return { action: "append", job: 近期交办.find(job => job.标题 === title)?.编号, changesAllowed: false, evidence: 本人 };
  }) });
  const { page, app } = studio;
  try {
    const { worker, taskId, bot } = await start(studio, title, title, true);
    await studio.api("PATCH", "/api/tasks/" + taskId + "/workflow/delivery-mode", { mode: "strict" });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === worker.id)?.status).toBe("idle");
    const result = await studio.api<TaskResult>("POST", "/api/tasks/" + taskId + "/workflow/submit", {
      sessionId: worker.id, summary: "目录用途一览", verification: "已核对项目根目录。",
      acceptanceChecks: [{ criterion: "目录", status: "verified", detail: "已列出目录。" }],
    });
    await studio.api("POST", "/api/tasks/" + taskId + "/workflow/user-review", { resultId: result.id, accept: true, review: "逐项核对目录后验收。" });
    await expect.poll(async () => (await snapshot(studio)).tasks.find(t => t.id === taskId)?.column).toBe("done");
    const inbox = page.getByTestId("delivery-inbox-trigger");
    await expect(inbox).toHaveAttribute("data-tone", "new");
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await list.getByText("找任务").click();
    await list.getByRole("searchbox").fill("目录");
    await list.getByText(title, { exact: true }).click();
    await expect(list).not.toContainText(/目录用途一览|用这版|组合选稿/);
    await expect(list.getByText("继续任务", { exact: true })).toBeVisible();
    await list.getByText("查看交付", { exact: true }).click();
    const dialog = page.getByTestId("root-delivery-review-dialog");
    await expect(dialog.getByText("继续任务", { exact: false })).toBeVisible();
    await expect(dialog).toContainText("目录用途一览");
    await page.keyboard.press("Escape");
    await expect(inbox).toHaveAttribute("data-tone", "seen");
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const endpoint = "/api/bots/" + bot.id + "/home-work/dispatch";
    const sent: { body: Record<string, unknown>; status: number }[] = [];
    await page.route("**" + endpoint, async route => {
      const body = route.request().postDataJSON();
      const response = await route.fetch();
      sent.push({ body, status: response.status() });
      // Lose only the HTTP response. The confirmation dialog must recover the committed operation's receipt.
      await route.abort();
    });
    await input.fill(first);
    await input.press("Enter");
    const modal = page.locator(".bot-home-work-dialog");
    await expect(modal.locator(".bot-home-targets button")).toContainText(title);
    await modal.getByText("取消", { exact: true }).click();
    await expect(input).toHaveText(first);
    expect((await snapshot(studio)).tasks.find(t => t.id === taskId)?.column).toBe("done");
    await input.fill(text);
    await input.press("Enter");
    await expect(modal.locator(".bot-home-targets button").filter({ hasText: title })).toHaveAttribute("aria-pressed","true");
    await expect(modal.getByRole("searchbox")).toHaveCount(0);
    expect(sent).toHaveLength(0);
    await screenshot(app, "studio", "rc-1230/reopen", page);
    await modal.getByText("确认重开并发送").click();
    await expect.poll(() => sent.map(entry => entry.status)).toEqual([200]);
    const body = sent[0]!.body;
    expect(body).toMatchObject({ action: "append", taskId, reopenResultId: result.id, confirm: true, text });
    await expect(modal).toHaveCount(0, { timeout: 15_000 });
    await expect(input).toHaveText("");
    expect(await studio.api<BotWorkStartReceipt>("POST", endpoint, body)).toMatchObject({ taskId, repeated: true });
    expect(decisions).toEqual([first, text]);
    await expect.poll(async () => (await items(studio, worker.id)).filter(i => i.type === "user" && i.text.includes(text)).length).toBe(1);
    expect((await items(studio, worker.id)).some(i => i.type === "user" && i.text.includes(first))).toBe(false);
    await expect(page.locator(".turn-work-card")).toContainText("补充每个目录的具体用途");
    await expect(page.getByTestId("delivery-chat-history")).toHaveCount(1);
    expect(result.taskId).toBe(taskId);
  } finally { await studio.close(); }
});

test("a paged-out task keeps a single actionable question in the current chat", async () => {
  let studio = await launchStudio({ taskSidebar: false });
  try {
    const { home, bot } = await start(studio, "核对主题", "[[ask-async]] 请确认季节");
    await expect(studio.page.getByTestId("contact-request")).toBeVisible({ timeout: 20000 });
    const { root, dataDir } = studio;
    await studio.close({ keepData: true });
    const store = new Store(join(dataDir, "studio.db"));
    try {
      for (let i = 0; i < 520; i++) {
        const id = "later-" + i;
        store.appendItem({ sessionId: home.id, id, createdAt: new Date().toISOString(), type: "notice",
          message: "后续消息 " + i, level: "info", raw: { runtime: "codex", method: "event", turnId: id } });
      }
    } finally { store.close(); }
    studio = await launchStudio({ root, taskSidebar: false });
    const { page, app } = studio;
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const request = page.getByTestId("contact-request");
    await expect(page.getByTestId("turn-earlier")).toHaveCount(1);
    await expect(request).toHaveCount(1);
    await expect(request.getByText("提交", { exact: true })).toBeInViewport();
    await screenshot(app, "studio", "rc-fixed/long-chat", page);
    for (let n = 0; n < 6 && !await page.locator(".turn-work-card").count(); n++) {
      await page.getByTestId("turn-earlier").click();
      // The final page replaces the disabled paging button with the original work card.
      // Do not ask Playwright for another click while that page is still loading.
      await expect(page.locator('.turn-work-card, [data-testid="turn-earlier"]:enabled').first()).toBeAttached();
      await expect(request).toHaveCount(1);
    }
    await expect(page.locator(".turn-work-card").getByTestId("contact-request")).toHaveCount(1);
    await expect(request).toHaveCount(1);
  } finally { await studio.close(); }
});
