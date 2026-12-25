import { expect, test, type Locator } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TINY_PNG_BASE64 } from "@amo-studio/testkit";
import type { SessionItem, StateSnapshot, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function paste(input: Locator, name: string) {
  await input.evaluate((el, { name, b64 }) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], name, { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, { name, b64: TINY_PNG_BASE64 });
}

for (const [botName, skill, count, drag] of [["薄荷", "code-review", 1, true], ["阿橙", "release-notes", 2, false]] as const) {
  test(`待办首条消息保留机器人、任务引用、技能和图片 · ${botName}`, async () => {
    studio = await launchStudio({ taskSidebar: false });
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("todo-rich") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: botName, purpose: "检查", memory: "", profileId: "claude-mock", workspaceId: null, enabled: true });
    const reference = "设计记录" + count;
    const { task: ref } = await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: ws.id, title: reference });
    const original = "核对手机端" + count;
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: ws.id, firstMessage: original });
    const card = page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`);
    await card.click();
    const input = page.getByRole("textbox", { name: "补充指令" });
    const start = page.getByRole("button", { name: "开始新会话" });
    await page.route("**/api/commands", route => route.fulfill({ json: { commands: [{ name: skill, description: "检查", group: "skill" }] } }));
    if (drag) await page.getByTestId("bots-nav").getByRole("button", { name: botName, exact: true }).dragTo(input);
    else {
      await input.fill("@" + botName);
      await page.getByTestId("suggest").locator('[data-kind="bot"]').click();
    }
    const chip = input.locator(".bot-mention-chip");
    await expect(chip).toHaveText(botName);
    await expect(chip.locator(".bot-avatar")).toBeVisible();
    await input.press("End");
    await page.keyboard.insertText(" 请用 $" + skill.slice(0, 3));
    const skillOption = page.getByTestId("slash-menu").locator('[data-group="skill"]');
    await expect(skillOption).toBeVisible();
    if (drag) await input.press("Enter");
    else await skillOption.click();
    await expect(input.locator(".skill-token")).toHaveText("$" + skill);
    await expect(input).toBeFocused();
    await input.press("End");
    await page.keyboard.insertText(" 查看 @" + reference);
    await page.getByTestId("suggest").locator('[data-kind="task"]').filter({ hasText: reference }).click();
    await expect(input.locator('[data-ref-kind="task"]')).toHaveText("@" + reference);
    for (let i = 1; i <= count; i++) {
      await input.press("End");
      await paste(input, `手机${i}.png`);
      await expect(input.locator('.resource-image[data-state="ready"]')).toHaveCount(i);
    }
    await page.reload();
    await expect(card.or(input).first()).toBeVisible();
    if (!await input.isVisible()) await card.click();
    await expect(chip).toHaveText(botName);
    await expect(chip.locator(".bot-avatar")).toBeVisible();
    await expect(input.locator(".skill-token")).toHaveText("$" + skill);
    await expect(input.locator('[data-ref-kind="task"]')).toHaveText("@" + reference);
    await expect(input.locator(".resource-image img")).toHaveCount(count);
    await expect(input.locator(".resource-image .resource-label")).toHaveText(Array.from({ length: count }, (_, i) => `图片 ${i + 1} · 手机${i + 1}.png`));
    if (!drag) {
      await chip.click();
      await page.getByRole("menu", { name: "Bot 发送设置" }).getByRole("combobox").selectOption("new");
      await input.press("Escape");
      const file = join(ws.path, "手机说明.md");
      writeFileSync(file, "内容");
      await page.getByTestId("todo-attach-input").setInputFiles(file);
      await expect(input.locator(".resource-file")).toHaveAttribute("title", file);
    }
    await expect(page.getByTestId("new-session-card").getByLabel("权限")).toBeVisible();
    await screenshot(app, "studio", "todo-rich-" + count, page);
    const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`/tasks/${task.id}/sessions`));
    if (drag) await input.press("Enter");
    else await start.click();
    const body = (await posted).postDataJSON();
    expect(body.todoStart.recipients).toEqual([{ botId: bot.id, destination: drag ? "home" : "new" }]);
    expect(body.text).toContain(original + "\n\n@" + botName);
    expect(body.text).toContain("$" + skill);
    expect(body.text).toContain("AMO 任务 " + ref.id);
    expect(body.text).not.toContain("[[amo:");
    expect(body.attachments).toHaveLength(count);
    const sent = page.getByTestId("msg-user");
    await expect(sent).toHaveCount(1);
    await expect(sent.locator(".bot-mention-chip")).toHaveText(botName);
    await expect(sent.getByTestId("msg-mention")).toHaveText("@" + reference);
    await expect(sent.locator(".msg-images img")).toHaveCount(count);
    if (!drag) await expect(sent.getByTestId("msg-file")).toContainText("手机说明.md");
    await expect(page.getByTestId("msg-agent").last()).toContainText(`[images: ${count}]`, { timeout: 30_000 });
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    expect(state.tasks.find(t => t.id === task.id)?.firstMessage).toBeUndefined();
    const sessions = state.sessions.filter(s => s.taskId === task.id);
    expect(sessions).toHaveLength(1);
    const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${sessions[0]!.id}/items`);
    expect(items.filter(i => i.type === "user")).toMatchObject([{ botLetter: { kind: "mention", botId: bot.id, text: body.text }, images: body.attachments.map((id: string) => ({ id })) }]);
  });
}

test("待办拖到协作区借用能力，移除后不留下收件人", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("todo-join") });
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "薄荷", purpose: "检查", memory: "", profileId: "claude-mock", workspaceId: null, enabled: true });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: ws.id, firstMessage: "检查页面" });
  await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();
  await page.getByTestId("new-session-toggle").click();
  const input = page.getByRole("textbox", { name: "补充指令" });
  await expect(input).toBeFocused();
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).hover();
  await page.mouse.down();
  await page.mouse.move(360, 240, { steps: 8 });
  await page.locator(".todo-composer .draft-bot-drop").hover();
  await page.mouse.up();
  const chip = page.locator(".todo-composer .capability-chip");
  await expect(chip).toContainText(bot.name);
  await expect(chip.locator(".bot-avatar")).toBeVisible();
  await chip.getByRole("button", { name: "移除" + bot.name }).click();
  await expect(chip).toHaveCount(0);
  await expect(input.locator(".bot-mention-chip")).toHaveCount(0);
  await expect(input).toHaveText("");
});

test("仅有标题的待办阻止发送未就绪的图片，删除失败图片后可重新粘贴", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("todo-upload") });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: ws.id, title: "手机端检查" });
  await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();
  const input = page.getByRole("textbox", { name: "补充指令" });
  const start = page.getByRole("button", { name: "开始新会话" });
  await input.fill("仅在手机端复现");
  const upload = new Promise<import("@playwright/test").Route>(resolve => {
    void page.route("**/api/attachments?*", resolve, { times: 1 });
  });
  await paste(input, "失败.png");
  const route = await upload;
  await expect(start).toBeDisabled();
  await route.fulfill({ status: 500, json: { error: { code: "internal", message: "上传失败" } } });
  await expect(input.locator('.resource-image[data-state="failed"]')).toHaveCount(1);
  await expect(start).toBeDisabled();
  await input.locator(".resource-remove").click();
  await expect(start).toBeEnabled();
  await paste(input, "重试.png");
  await expect(input.locator('.resource-image[data-state="ready"]')).toHaveCount(1);
  await start.click();
  await expect(page.getByTestId("msg-user")).toHaveCount(1);
  await expect(page.getByTestId("msg-user")).toContainText("仅在手机端复现");
  await expect(page.getByTestId("msg-user").locator(".msg-images img")).toHaveCount(1);
  await expect(page.getByTestId("msg-agent").last()).toContainText("[images: 1]", { timeout: 30_000 });
});
