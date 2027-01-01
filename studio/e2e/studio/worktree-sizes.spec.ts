import { expect, test } from "@playwright/test";
import type { StudioWorktreeEntry, WorktreeSizes } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("工作树管理按目录显示大小，刷新、切换分组和重开后仍对应原树", async () => {
  const studio = await launchStudio({ mockModel: false });
  const { app, page } = studio;
  try {
    const tree: StudioWorktreeEntry = {
      id: "a", name: "整理场景资源", workspace: "示例项目", workspaceId: "demo", owner: "整理场景资源", kind: "task",
      path: "D:\\Projects\\Demo-a\\worktree", repoPath: "D:\\Projects\\Demo", branch: "scene", head: "ad278c113324",
      state: "using", reason: "会话正在使用工作树", occupants: [], releasedAt: null, reclaimAt: null,
    };
    const other: StudioWorktreeEntry = { ...tree, id: "b", name: "优化菜单布局", owner: "优化菜单布局",
      path: "D:\\Projects\\Demo-b\\worktree", branch: "menu", head: "ff2960178ac3", state: "ready", reason: "可删除", releasedAt: "2026-12-29T02:30:00Z" };
    let refreshed = false;
    let pending = true;
    let unavailable = false;
    await page.route(/\/api\/worktrees\?measure=true$/, route => route.fulfill({ json: refreshed ? [other, tree] : [tree, other] }));
    await page.route("**/api/worktrees/sizes", route => {
      const json: WorktreeSizes = { scanning: pending, sizes: pending ? {} : unavailable ? { a: null, b: { bytes: 4096, partial: true } } : {
        a: { bytes: refreshed ? 1536 : 3 * 1024 ** 3, partial: false },
        b: { bytes: refreshed ? 0 : 256 * 1024 ** 2, partial: false },
      } };
      return route.fulfill({ json });
    });
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const open = async () => {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await selectSettingsPage(settings, "工作树管理");
    };
    await open();
    const row = (name: string) => settings.getByRole("row").filter({ hasText: name });
    const verify = async (first: string, second: string) => {
      for (const [entry, size] of [[tree, first], [other, second]] as const) {
        const field = row(entry.name).locator(".wt-card-size");
        await expect(field).toHaveText(size);
        await expect(field.locator("svg.lucide-hard-drive")).toBeVisible();
        await expect(field).toHaveAttribute("title", /含缓存和未跟踪文件/);
      }
    };
    await verify("统计中…", "统计中…");
    pending = false;
    await verify("3.0 GiB", "256 MiB");
    await screenshot(app, "studio", "worktree-sizes-list", page);
    await row(tree.name).getByRole("button", { name: tree.name, exact: true }).click();
    const details = page.getByRole("dialog", { name: "工作树详情" });
    await expect(details.locator(".wt-card-size")).toHaveText("3.0 GiB");
    await screenshot(app, "studio", "worktree-sizes-detail", page);
    await details.getByRole("button", { name: "关闭", exact: true }).click();
    refreshed = true;
    await settings.getByRole("button", { name: "刷新状态" }).click();
    await verify("1.5 KiB", "0 B");
    await settings.getByRole("button", { name: "状态泳道" }).click();
    await verify("1.5 KiB", "0 B");
    await screenshot(app, "studio", "worktree-sizes-refresh", page);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await open();
    await verify("1.5 KiB", "0 B");
    unavailable = true;
    await settings.getByRole("button", { name: "刷新状态" }).click();
    await verify("无法统计", "至少 4.0 KiB");
    await expect(row(other.name).locator(".wt-card-size")).toHaveAttribute("title", /部分文件无法读取/);
  } finally { await studio.close(); }
});
