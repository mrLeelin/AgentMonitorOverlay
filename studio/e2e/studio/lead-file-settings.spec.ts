import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import type { StudioSettings, Workspace } from "@amo-studio/protocol";
import { appointment, createBot, firstSession, items, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("lead file settings persist project and independent Bot choices and apply only to personal work", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-settings") });
    const bot = await createBot(studio, ws, "工程负责人");
    await createBot(studio, ws, "产品负责人");
    const open = async () => {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await selectSettingsPage(page.getByRole("dialog", { name: "设置", exact: true }), "执行权限");
      await page.getByTestId("execution-lead-details").locator("summary").first().click();
    };
    const id = (key: string) => page.getByTestId("lp-" + key);
    const setting = id("bot-setting-" + bot.id);
    await open();
    await expect(id("save-btn")).toHaveCount(0);
    await expect(id("reset-btn")).toHaveCount(0);
    await expect(id("global-readonly")).toHaveAttribute("aria-pressed", "true");
    await id("proj-setting-" + ws.id).selectOption("readonly");
    await id("global-autowrite").click();
    await expect(id("proj-badge-" + ws.id)).toHaveText("单独 · 只读");
    await id("bot-default-readonly").click();
    await setting.selectOption("autowrite");
    await expect(id("bot-badge-" + bot.id)).toHaveText("单独 · 自动读写");
    await expect.poll(async () => (await studio.api<StudioSettings>("GET", "/api/settings")).leadFilePolicy?.botOverrides).toEqual({ [bot.id]: "autowrite" });
    await screenshot(studio.app, "studio", "lead-file-settings", page);
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toHaveCount(0);
    await open();
    await expect(id("global-autowrite")).toHaveAttribute("aria-pressed", "true");
    await expect(id("proj-setting-" + ws.id)).toHaveValue("readonly");
    await expect(setting).toHaveValue("autowrite");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toHaveCount(0);
    const policy = (await studio.api<StudioSettings>("GET", "/api/settings")).leadFilePolicy!;
    expect(policy.botOverrides).toEqual({ [bot.id]: "autowrite" });
    expect(policy.overrides).toContainEqual({ projectId: ws.id, enabled: true, mode: "readonly" });
    const { receipt } = await appointment(studio, { operationId: "lead-file-auto", source: { kind: "manual" }, intent: "create", title: "主控自动读写", workspaceId: ws.id, topic: { topicTitle: "团队协作" }, botId: bot.id, firstMessage: "工作回合" });
    const lead = await firstSession(studio, receipt.taskId);
    await expect.poll(async () => (await items(studio, lead.id)).some(it => it.type === "notice" && it.message.includes("本轮可修改工作区"))).toBe(true);
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === lead.id)?.status).toBe("idle");
    await page.getByTestId("scope-topic-团队协作").click();
    await page.getByTestId("task-card").filter({ hasText: "主控自动读写" }).click();
    await expect(page.getByTestId("switch-permission")).toContainText("自动读写");
    await page.getByTestId("switch-permission").click();
    await page.getByRole("button", { name: "本会话固定只读" }).click();
    await expect(page.getByTestId("switch-permission")).toContainText("固定只读");
    await page.getByTestId("switch-permission").click();
    await page.getByRole("button", { name: "恢复跟随设置" }).click();
    await expect(page.getByTestId("switch-permission")).toContainText("自动读写");
  } finally { await studio.close(); }
});
