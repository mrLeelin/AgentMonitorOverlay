/// <reference lib="dom" />
import { expect, test } from "@playwright/test";
import { release } from "node:os";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

// 云母 (苹果方向, 2026-12-11): on Windows 11 22H2+ the workbench sits over Mica and the left column lets it show through;
// 设置 → 界面 turns it off and on, kept for the next start. Tests keep it off unless AMO_STUDIO_MICA=1.
const micaWindows = process.platform === "win32" && Number(release().split(".")[2] ?? 0) >= 22621;

test("云母背景: the left column over Mica, turned off and on in 设置", async () => {
  test.skip(!micaWindows, "Mica needs Windows 11 22H2 or later.");
  studio = await launchStudio({ env: { AMO_STUDIO_MICA: "1" } });
  const { page, app } = studio;
  const html = page.locator("html");
  const navBg = () => page.locator(".scope-nav").evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect(html).toHaveAttribute("data-mica", "");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  expect(await navBg()).toMatch(/^(rgba|color)\(/);
  await screenshot(app, "studio", "mica-on-light", page);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  const toggle = dialog.getByRole("checkbox", { name: "云母背景" });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(html).not.toHaveAttribute("data-mica");
  expect(await navBg()).toBe("rgb(238, 238, 242)");
  await toggle.check();
  await expect(html).toHaveAttribute("data-mica", "");
  await dialog.getByRole("radio", { name: "深色" }).click();
  await page.keyboard.press("Escape");
  await screenshot(app, "studio", "mica-on-dark", page);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  await dialog.getByRole("checkbox", { name: "云母背景" }).uncheck();
  await page.reload();
  await expect(page.getByTestId("nav-collapse")).toBeVisible();
  await expect(html).not.toHaveAttribute("data-mica");
});

test("云母背景 is not offered where the window has no Mica (tests, by default)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await expect(page.getByTestId("nav-collapse")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-mica");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await expect(dialog.getByRole("radio", { name: "深色" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "云母背景" })).toHaveCount(0);
});
