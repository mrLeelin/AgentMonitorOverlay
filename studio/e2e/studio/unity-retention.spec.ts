import { expect, test } from "@playwright/test";
import type { StudioSettings } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("Unity screenshot retention can be changed independently of checkout cleanup", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await page.getByRole("button", { name: "设置", exact: true }).click({ timeout: 30_000 });
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await page.route("**/api/worktrees", route => route.fulfill({ json: [{
      id: "sample", name: "#13 全量验收树", owner: "#13 · 主界面验收", taskId: "sample",
      kind: "unity", workspace: "JellybeanUnity", workspaceId: "sample", path: "R:/AMO/UnityAcceptance/sample/worktree",
      repoPath: "D:/Game", head: "bf55cf1".padEnd(40, "0"), branch: null, state: "blocked", occupants: [],
      reason: "共享 Unity 验收树永久保留，空闲时供下一次验收复用。", createdAt: "2026-12-06T13:42:00Z", releasedAt: "2026-12-14T12:34:00Z",
    }, {
      id: "git-baseline-test", name: "JellybeanUnity", owner: "AMO 自动维护", kind: "baseline", workspace: "JellybeanUnity", workspaceId: "sample",
      path: "R:/AMO/Baselines/sample/files", repoPath: "D:/Game", head: "f752c8d".padEnd(40, "0"), branch: null, state: "blocked", occupants: [],
      reason: "Git 基准树永久保留，由 AMO 自动更新，不能手动删除。", createdAt: "2026-12-29T14:39:41Z", releasedAt: null,
      baseline: { syncedAt: "2026-12-29T14:39:41Z", bytes: 5368946903, sharedBytes: 5279535104, unavailable: false },
    }, {
      id: "ordinary", name: "Git 基准检出", owner: "Git 基准检出", kind: "task", workspace: "JellybeanUnity", workspaceId: "sample",
      path: "R:/AMO/Worktrees/JellybeanUnity-amo-checkout-sample/worktree", repoPath: "D:/Game", head: "f752c8d".padEnd(40, "0"), branch: "amo/git-699b40",
      state: "ready", occupants: [], reason: "工作树已释放", createdAt: "2026-12-29T14:39:45Z", releasedAt: "2026-12-29T14:39:48Z",
    }] }));
    await selectSettingsPage(settings, "工作树管理");
    const unity = settings.locator('.wt-row[data-kind="unity"]');
    await expect(unity).toContainText("永久保留");
    await expect(settings.locator('.worktree-mini-pill[data-state="retained"]')).toContainText("永久保留");
    await expect(unity.locator(".worktree-delete-btn")).toHaveCount(0);
    const retained = settings.getByRole("region", { name: "基准与验收树" });
    const baseline = retained.locator('.wt-row[data-kind="baseline"]');
    await expect(retained.locator(".wt-row")).toHaveCount(2);
    await expect(retained.locator(".worktree-delete-btn")).toHaveCount(0);
    await expect(baseline).toContainText("Git 基准树");
    await expect(baseline).toContainText("最近同步");
    await expect(baseline.locator("time")).toHaveAttribute("datetime", "2026-12-29T14:39:41Z");
    await expect(settings.locator('.wt-row[data-kind="task"] .worktree-delete-btn')).toHaveCount(1);
    await retained.evaluate(el => el.scrollIntoView({ block: "start" }));
    await screenshot(studio.app, "studio", "git-baseline-retained", page);
    await baseline.getByRole("button", { name: "JellybeanUnity", exact: true }).click();
    const details = page.getByRole("dialog", { name: "工作树详情" });
    await expect(details).toContainText("最近同步");
    await expect(details).not.toContainText("分离 HEAD");
    await details.getByRole("button", { name: "关闭", exact: true }).click();
    await settings.getByRole("button", { name: "状态泳道" }).click();
    await expect(retained.locator(".wt-row")).toHaveCount(2);
    await expect(settings.locator(".wt-row")).toHaveCount(3);
    await settings.getByRole("button", { name: "Git 地址组", exact: true }).click();
    await settings.getByRole("group", { name: "状态筛选" }).getByRole("button", { name: /永久保留/ }).click();
    await expect(settings.locator(".wt-row")).toHaveCount(2);
    await screenshot(studio.app, "studio", "unity-retained-tree", page);
    await settings.getByRole("tab", { name: "回收设置" }).click();
    const days = settings.getByLabel("成功验收截图保留时间");
    await expect(days).toHaveValue("30");
    await days.scrollIntoViewIfNeeded();
    await screenshot(studio.app, "studio", "unity-retention", page);
    for (const value of ["", "14"]) {
      await days.selectOption(value);
      await expect.poll(() => studio.api<StudioSettings>("GET", "/api/settings")).toMatchObject({
        unityFrameRetentionDays: value ? Number(value) : null, planeWorktreeRetentionDays: null,
      });
      await expect(days).toHaveValue(value);
    }
  } finally {
    await studio.page.unrouteAll({ behavior: "ignoreErrors" });
    await studio.close();
  }
});
