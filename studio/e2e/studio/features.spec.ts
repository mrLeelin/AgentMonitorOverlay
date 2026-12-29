import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import type { Topic } from "@amo-studio/protocol";
import { createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 设置 → 功能: optional features turned off disappear from the workbench (tabs, panels, the canvas sidebar) and come
// back when turned on again.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("turn planning off and on again", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await studio.api<Topic>("POST", "/api/topics", { title: "专题甲" });

  await page.getByRole("button", { name: "画布" }).click();
  await expect(page.getByRole("tab", { name: "整体待办" })).toHaveCount(0);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "功能开关");
  // 扩展包 was removed (2026-10-31).
  await expect(dialog.getByTestId("feature-packs")).toHaveCount(0);
  await expect(dialog.getByTestId("feature-planning")).toBeChecked();
  await dialog.getByTestId("feature-planning").uncheck();
  await expect(dialog.getByTestId("feature-planning")).not.toBeChecked();
  await screenshot(studio.app, "stage-11", "R4-features-off", page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("side-tab-memory")).toBeVisible();
  await expect(page.getByRole("tab", { name: "整体待办" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "沟通" })).toBeVisible();
  expect((await studio.api<{ disabledFeatures: string[] }>("GET", "/api/settings")).disabledFeatures).toEqual(["planning"]);

  // On again.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await dialog.getByTestId("feature-planning").check();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("side-tab-memory")).toBeVisible();
  await expect(page.getByRole("tab", { name: "整体待办" })).toHaveCount(0);
});

test("全景开关同时控制恢复、当前视图和后退历史", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const entry = page.getByTestId("nav-panorama");
  const tab = (name: string) => page.getByRole("navigation", { name: "视图" }).getByRole("button", { name, exact: true });
  const panorama = page.getByText(/全景画的是每个专题/);
  await studio.api("PUT", "/api/settings", { experimentalFeatures: ["panorama"] });
  await entry.click();
  await expect(panorama).toBeVisible();
  await page.reload();
  await expect(panorama).toBeVisible();
  await tab("画布").click();
  await expect(tab("画布")).toHaveAttribute("aria-current", "page");
  await entry.click();
  await expect(panorama).toBeVisible();
  await studio.api("PUT", "/api/settings", { experimentalFeatures: [] });
  await expect(entry).toHaveCount(0);
  await expect(tab("看板")).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(tab("画布")).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Alt+ArrowRight");
  await expect(tab("看板")).toHaveAttribute("aria-current", "page");
  await studio.api("PUT", "/api/settings", { experimentalFeatures: ["panorama"] });
  await expect(entry).toBeVisible();
  await expect(tab("看板")).toHaveAttribute("aria-current", "page");
});

test("从机器人团队打开带队画布，关闭 Bots 后改为返回看板", async () => {
  studio = await launchStudio({ dsh: true });
  const { page, api } = studio;
  const workspace = await project(studio, "canvas-origin");
  const owner = await createBot(studio, workspace, "画布负责人", "dsh-mock");
  const peer = await createBot(studio, workspace, "画布协作", "dsh-mock");
  await api("POST", "/api/bot-groups", { name: "画布团队", memberIds: [owner.id, peer.id] });
  const topic = await api<Topic>("POST", "/api/topics", { title: "画布返回", workspaceIds: [workspace.id] });
  await api("POST", "/api/bot-leads/appointments", {
    operationId: "canvas-origin", source: { kind: "manual" }, intent: "create", workspaceId: workspace.id,
    title: "核对导航", topic: { topicId: topic.id }, botId: owner.id,
  });
  const nav = page.getByTestId("bots-nav");
  const group = page.getByTestId("bot-groups-nav").getByRole("button", { name: "画布团队", exact: true });
  await group.click();
  await expect(group).toHaveAttribute("aria-current", "true");
  const open = async () => {
    await nav.getByRole("button", { name: owner.name, exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "带队专题…", exact: true }).click();
    await page.getByRole("button", { name: "打开专题画布", exact: true }).click();
    await expect(page.getByRole("button", { name: "返回 Bots", exact: true })).toBeVisible();
  };
  await open();
  await page.getByRole("button", { name: "返回 Bots", exact: true }).click();
  await expect(group).toHaveAttribute("aria-current", "true");
  await open();
  await api("PUT", "/api/settings", { botsEnabled: false });
  await expect(nav).toHaveCount(0);
  const back = page.getByRole("button", { name: "返回看板", exact: true });
  await expect(back).toBeVisible();
  await screenshot(studio.app, "studio", "canvas-back-after-bots-disabled", page);
  await back.click();
  await expect(page.locator(".view-tab[aria-current=page]")).toHaveText("看板");
});

// 命令行适配 (2026-11-06): Python's UTF-8 variables and the Windows command lines for every agent, on by default; one
// switch turns both off for sessions started from then on.
test("命令行适配 is on by default and can be turned off", async () => {
  studio = await launchStudio();
  const { page } = studio;
  expect((await studio.api<{ shellHelp: boolean }>("GET", "/api/settings")).shellHelp).toBe(true);
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "功能开关");
  const box = dialog.getByTestId("shell-help");
  await box.scrollIntoViewIfNeeded();
  await expect(box).toBeChecked();
  await screenshot(studio.app, "studio", "shell-help-setting", page);
  await box.uncheck();
  await expect.poll(async () => (await studio!.api<{ shellHelp: boolean }>("GET", "/api/settings")).shellHelp).toBe(false);
  await box.check();
  await expect.poll(async () => (await studio!.api<{ shellHelp: boolean }>("GET", "/api/settings")).shellHelp).toBe(true);
});
