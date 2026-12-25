import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 设置 → 值守: a new item runs a command or starts a session at its times; 立即运行 runs
// it now and the card says how it went; it can be turned off, edited and removed.

let studio: Studio | undefined;

for (const target of [".duty-card", ".duty-nav-btn.is-bot"]) {
  test(`值守: 点击 ${target} 头像打开对应工位`, async () => {
    studio = await launchStudio();
    const { page, app } = studio;
    const bot = await studio.api<{ id: string }>("POST", "/api/bots", { name: "薄荷", purpose: "检查设计", memory: "", profileId: "codex-mock", avatar: "mascot:B1", workspaceId: null, enabled: true });
    await studio.api("POST", "/api/duty/items", { title: "检查设计", enabled: false, schedule: { daily: "03:00" }, action: { kind: "bot", botId: bot.id, prompt: "检查设计" } });
    await page.getByRole("button", { name: "更多工具" }).click();
    await page.getByTestId("topbar-duty").click();
    await page.locator(".duty-bot-filter").filter({ hasText: "薄荷" }).click();
    await expect(page.locator(".duty-nav-btn.is-active")).toContainText("薄荷");
    if (target === ".duty-card") await screenshot(app, "studio", "duty-bot-station", page);
    const row = page.locator(target).filter({ hasText: target === ".duty-card" ? "检查设计" : "薄荷" });
    await row.getByRole("button", { name: "打开 薄荷 的工位" }).click();
    await expect(page.locator(".duty-dialog")).toBeHidden();
    await expect(page.getByRole("dialog", { name: "机器人工位 · 薄荷" })).toBeVisible();
  });
}

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("值守: make a command item and a session item, run them now, edit and remove", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "值守");
  await expect(dialog.getByTestId("duty-list")).toContainText("还没有值守项");

  // A command, every 2 minutes.
  await dialog.getByTestId("duty-new").click();
  const form = dialog.getByTestId("duty-form");
  await form.getByLabel("值守项名字").fill("报个平安");
  await form.getByLabel("间隔", { exact: true }).fill("2");
  await form.getByLabel("间隔单位").selectOption({ label: "分钟" });
  await form.getByRole("radio", { name: "跑命令" }).click();
  await form.getByLabel("命令", { exact: true }).fill(`node -e "console.log('值守好了')"`);
  await form.getByTestId("duty-save").click();
  const command = dialog.getByTestId("duty-item").filter({ hasText: "报个平安" });
  await expect(command).toContainText("每 2 分钟");
  await expect(command).toContainText("下次");
  await command.getByRole("button", { name: "立即运行" }).click();
  await expect(command.getByTestId("duty-run")).toContainText("✓ 完成");
  await expect(command.getByTestId("duty-run")).toContainText("完成：值守好了");

  // A session, daily, in a new task each time.
  await dialog.getByTestId("duty-new").click();
  await form.getByLabel("值守项名字").fill("早上看一眼");
  await form.getByRole("radio", { name: "每天定时" }).click();
  await form.getByLabel("每天几点").fill("9:30");
  await form.getByLabel("开会话时说的话").fill("看一下有没有新问题");
  // The profile's own permissions, to pick one that does not stop to ask (2026-10-31).
  const permission = form.getByLabel("值守会话的权限");
  await permission.selectOption({ index: 1 });
  const chosen = await permission.inputValue();
  expect(chosen).not.toBe("");
  // The retired team-service check is no longer selectable. Local command checks still run.
  await expect(form.getByRole("radio", { name: "Studio 自带检查" })).toHaveCount(0);
  await form.getByRole("radio", { name: "跑检查命令" }).click();
  await form.getByLabel("检查命令", { exact: true }).fill(`node -e ""`);
  await expect(form).toContainText("AMO_DUTY_DONE");
  await form.getByLabel("AI 做完可以关掉值守").check();
  await screenshot(app, "studio", "settings-duty-form", page);
  await form.getByTestId("duty-save").click();
  const checked = dialog.getByTestId("duty-item").filter({ hasText: "早上看一眼" });
  await expect(checked).toContainText("先跑检查命令");
  await expect(checked).toContainText("做完了 AI 可以关掉它");
  await checked.getByRole("button", { name: "立即运行" }).click();
  await expect(checked.getByTestId("duty-run")).toContainText("○ 跳过");
  await expect(checked.getByTestId("duty-run")).toContainText("检查过了，没有要做的");
  await checked.getByRole("button", { name: "编辑" }).click();
  await checked.getByRole("radio", { name: "不检查，到点就开" }).click();
  await checked.getByTestId("duty-save").click();
  const session = dialog.getByTestId("duty-item").filter({ hasText: "早上看一眼" });
  await expect(session).toContainText("每天 09:30");
  await expect(session).toContainText("每次新建任务");
  await session.getByRole("button", { name: "立即运行" }).click();
  await expect(session.getByTestId("duty-run")).toContainText("✓ 完成", { timeout: 30_000 });
  await screenshot(app, "studio", "settings-duty", page);

  // Turned off: no next time. Edited: the new name shows. Removed: gone.
  // The box follows the Host's answer (it is not flipped before the Host has it).
  await command.getByRole("checkbox").click();
  await expect(command.getByRole("checkbox")).not.toBeChecked();
  await expect(command).not.toContainText("下次");
  await command.getByRole("button", { name: "编辑" }).click();
  await command.getByLabel("值守项名字").fill("报平安");
  await command.getByTestId("duty-save").click();
  const renamed = dialog.getByTestId("duty-item").filter({ hasText: "报平安" });
  await expect(renamed).toContainText("命令：node -e");
  page.once("dialog", (d) => void d.accept());
  await renamed.getByRole("button", { name: "删除" }).click();
  await expect(dialog.getByTestId("duty-item")).toHaveCount(1);

  // 值守 outside 设置 (2026-10-31): the top bar's button and dialog; the session an item started is marked, and so is
  // the task an item opens its sessions in (now the one its run made).
  await session.getByRole("button", { name: "编辑" }).click();
  await session.getByLabel("在哪个任务里开会话").selectOption({ index: 1 });
  await session.getByTestId("duty-save").click();
  await expect(session).toContainText("在任务「早上看一眼");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("topbar-duty")).toContainText("1 项开着");
  await expect(page.getByTestId("card-duty")).toHaveCount(1);
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByTestId("topbar-duty").click();
  const panel = page.getByTestId("duty-dialog");
  await expect(panel.getByTestId("duty-dialog-item")).toContainText("早上看一眼");
  await expect(panel.getByTestId("duty-dialog-item")).toContainText("✓ 完成");
  await screenshot(app, "studio", "duty-dialog", page);
  await panel.getByTestId("duty-dialog-session").click();
  await expect(panel).toBeHidden();
  await expect(page.getByTestId("session-duty")).toHaveText("值守开的");
  await expect(page.getByTestId("task-duty")).toContainText("早上看一眼");
  await screenshot(app, "studio", "duty-marks", page);
  await page.getByTestId("task-duty").click();
  await expect(panel).toBeVisible();
});

test("值守: an item hangs under another, shown under it; the parent off turns it off (2026-11-01)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "值守");
  const make = async (name: string, under?: string) => {
    await dialog.getByTestId("duty-new").click();
    const form = dialog.getByTestId("duty-form");
    await form.getByLabel("值守项名字").fill(name);
    await form.getByRole("radio", { name: "跑命令" }).click();
    await form.getByLabel("命令", { exact: true }).fill(`node -e ""`);
    if (under) await form.getByLabel("挂在哪个值守项下面").selectOption({ label: `「${under}」下面` });
    await form.getByTestId("duty-save").click();
    await expect(dialog.getByTestId("duty-form")).toHaveCount(0);
  };
  await make("日常值守");
  await make("别的");
  await make("自动打包", "日常值守");
  // Listed right under its parent, marked so.
  await expect(dialog.getByTestId("duty-item")).toHaveText([/日常值守/, /自动打包/, /别的/]);
  const child = dialog.getByTestId("duty-item").filter({ hasText: "自动打包" });
  await expect(child).toContainText("挂在「日常值守」下");
  await screenshot(app, "studio", "settings-duty-child", page);

  // The parent off: the child goes off with it and cannot be turned on alone.
  const parent = dialog.getByTestId("duty-item").filter({ hasText: "日常值守" }).first();
  await parent.getByRole("checkbox").click();
  await expect(child.getByRole("checkbox")).not.toBeChecked();
  await expect(child.getByRole("checkbox")).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByTestId("topbar-duty").click();
  const panel = page.getByTestId("duty-dialog");
  await expect(panel.getByTestId("duty-dialog-item").filter({ hasText: "自动打包" })).toContainText("挂在「日常值守」下");
  await screenshot(app, "studio", "duty-dialog-child", page);
});

test("值守: 机器人值守卡片、按机器人筛选与表单选择器均展示头像", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const orca = await studio.api<{ id: string }>("POST", "/api/bots", {
    name: "Orca 更新观察员",
    purpose: "跟踪上游发布并整理实用建议",
    memory: "",
    profileId: "codex-mock",
    avatar: "mascot:B1",
    workspaceId: null,
    enabled: true,
  });
  const releaser = await studio.api<{ id: string }>("POST", "/api/bots", {
    name: "发版机器人",
    purpose: "每日例行检查与发版准备",
    memory: "",
    profileId: "codex-mock",
    avatar: "mascot:F1",
    workspaceId: null,
    enabled: false,
  });
  await studio.api("POST", "/api/duty/items", {
    title: "Orca 每日更新与实用建议",
    enabled: true,
    schedule: { daily: "00:00" },
    action: {
      kind: "bot",
      botId: orca.id,
      prompt: "联网查官方发布说明，按时间汇总上次成功检查以来的新发布，给出日期、版本、原文直链、重要变化、修复和升级风险，并结合现状给出优先级最高的一条借鉴建议与最小验证方法。",
    },
  });
  const dutyState = await studio.api<{ items: Array<{ id: string; title: string }> }>("GET", "/api/duty");
  const parentId = dutyState.items.find((i) => i.title === "发版机器人 · 整理记忆")!.id;
  await studio.api("POST", "/api/duty/items", {
    title: "每天 0 点发版",
    enabled: true,
    parentId,
    schedule: { daily: "00:00" },
    action: { kind: "bot", botId: releaser.id, prompt: "开始发版本" },
  });

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "值守");

  const botStrip = dialog.getByRole("group", { name: "按机器人筛选" });
  await expect(botStrip.locator(".bot-avatar img")).toHaveCount(2);
  await expect(dialog.getByTestId("duty-item")).toHaveCount(4);
  await expect(dialog.getByTestId("duty-item").first().locator(".duty-page-avatar .bot-avatar img")).toHaveCount(1);
  await expect(dialog.getByTestId("duty-item").filter({ hasText: "每天 0 点发版" }).locator(".duty-parent-tag .bot-avatar img")).toHaveCount(1);
  await screenshot(app, "studio", "settings-duty-bots", page);

  // Filter by Orca bot chip.
  await botStrip.getByTitle("Orca 更新观察员", { exact: true }).click();
  await expect(dialog.getByTestId("duty-item")).toHaveCount(2);
  await botStrip.getByRole("button", { name: /全部机器人/ }).click();
  await expect(dialog.getByTestId("duty-item")).toHaveCount(4);

  // Open new item form and verify visual Bot avatar picker.
  await dialog.getByTestId("duty-new").click();
  const form = dialog.getByTestId("duty-form");
  await form.getByRole("radio", { name: "运行 Bot" }).click();
  const picker = form.getByTestId("duty-bot-picker");
  await expect(picker.locator(".bot-avatar img")).toHaveCount(2);
  await picker.getByRole("radio", { name: /Orca 更新观察员/ }).click();
  await expect(picker.getByRole("radio", { name: /Orca 更新观察员/ })).toHaveAttribute("aria-checked", "true");
  await screenshot(app, "studio", "settings-duty-bot-picker", page);
});
