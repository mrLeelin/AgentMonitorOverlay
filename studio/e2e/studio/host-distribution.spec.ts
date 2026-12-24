import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { StudioModules, StudioSettings } from "@amo-studio/protocol";
import { packedApp } from "../support/packed.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

// No intercepted settings or renderer overrides. Verify the actual configuration of the running program.
test("发行清单决定 Host 装配和工作台入口，刷新与重开后仍使用当前设置", async () => {
  const modules: StudioModules = packedApp
    ? JSON.parse(readFileSync(join(packedApp, "AMO Studio/resources/app/packages/host/package.json"), "utf8")).amoHostModules
    : { unity: true, teamPlatform: true };
  const { teamPlatform, unity } = modules;
  const studio = await launchStudio();
  const { page, api, app } = studio;
  try {
    const initial = await api<StudioSettings>("GET", "/api/settings");
    expect(initial.modules).toEqual(modules);
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const platform = dialog.getByRole("button", { name: "平台接入", exact: true });
    const team = page.getByRole("button", { name: "团队任务", exact: true });
    const name = (teamPlatform ? "team" : "local") + (unity ? "-unity" : "");
    for (const [board, orderDays, frameDays] of [[true, 30, 3], [false, 7, 90]] as const) {
      const changed = await api<StudioSettings>("PUT", "/api/settings", {
        ...(teamPlatform && { teamTasksEnabled: board, planeWorktreeRetentionDays: orderDays }),
        ...(unity && { unityFrameRetentionDays: frameDays }),
      });
      expect(changed.modules).toEqual(modules);
      expect(changed.planeWorktreeRetentionDays).toBe(teamPlatform ? orderDays : undefined);
      expect(changed.unityFrameRetentionDays).toBe(unity ? frameDays : undefined);
      const received = page.waitForResponse(r => r.url().endsWith("/api/settings") && r.request().method() === "GET");
      await page.reload();
      await received;
      await expect(team).toHaveCount(Number(teamPlatform && board));
      if (teamPlatform && board) {
        await expect(team).toBeVisible();
        await expect(team.locator("svg path")).toHaveAttribute("d", "M7 3v14m6-14v14");
        await expect(team).toHaveAttribute("aria-pressed", "false");
      }
      for (let pass = 0; pass < 2; pass++) {
        await page.getByRole("button", { name: "设置", exact: true }).click();
        await expect(dialog).toBeVisible();
        await expect(platform).toHaveCount(Number(teamPlatform));
        if (teamPlatform) await expect(platform.locator("svg")).toBeVisible();
        await selectSettingsPage(dialog, "工作树管理");
        await dialog.getByRole("tab", { name: "回收设置" }).click();
        const order = dialog.getByLabel("工单归档后多久回收");
        const frame = dialog.getByLabel("成功验收截图保留时间");
        await expect(order).toHaveCount(Number(teamPlatform));
        await expect(frame).toHaveCount(Number(unity));
        if (teamPlatform) await expect(order).toHaveValue(String(orderDays));
        if (unity) await expect(frame).toHaveValue(String(frameDays));
        const presets = dialog.locator(".worktree-preset-card");
        await expect(presets).toHaveCount(3);
        await expect(presets.filter({ hasText: "工单" })).toHaveCount(teamPlatform ? 2 : 0);
        await expect(presets.filter({ hasText: "适合 Unity" })).toHaveCount(Number(unity));
        if (!pass && board) await screenshot(app, "studio", "host-settings-" + name, page);
        await dialog.getByRole("button", { name: "关闭设置" }).click();
        await expect(dialog).toHaveCount(0);
      }
    }
  } finally {
    await studio.close();
  }
});
