import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, SparseWorktreePreview, StudioWorktreeEntry, Workspace } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("按需工作树详情能搜索未检出文件，核对上限和过期预览，保留已有改动", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { app, page } = studio;
    const repo = studio.workspace("payments");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
    git("init", "-qb", "main");
    const src = "services/pay/src/quote.ts";
    for (const name of ["AGENTS.md", "BUILDING.md", "services/AGENTS.md", src, "services/pay/tests/test.ts", "libs/money/coin.ts", "datasets/data.csv", "extras/rate.ts",
      ...Array.from({ length: 8 }, (_, i) => "notes/" + i + ".txt")]) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), name === src ? "export function quotePayment() {}" : name);
    }
    git("add", ".");
    git("-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "支付服务" });
    const sparsePolicy = { alwaysInclude: ["BUILDING.md"], groups: { 支付单测: ["services/pay/tests", "libs/money"] }, preventWholeDirectory: ["datasets"], maxFiles: 7 };
    await studio.api("PUT", "/api/settings", { worktrees: { startFromRemote: false, projects: { [workspace.id]: { checkoutMode: "sparse", sparsePolicy } } } });
    const title = "核对计价与货币换算";
    const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
      title, workspaceId: workspace.id, worktree: {}, firstSession: { profileId: "codex-mock", text: title },
    });
    const cwd = session.cwd!;
    const entry = (await studio.api<StudioWorktreeEntry[]>("GET", "/api/worktrees"))[0]!;
    expect(entry.sparse).toEqual({ pending: false, shared: false });
    expect(existsSync(join(cwd, src))).toBe(false);
    writeFileSync(join(cwd, "BUILDING.md"), "工作区未提交改动");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "工作树管理");
    const row = settings.getByRole("row").filter({ hasText: title });
    await row.getByRole("button", { name: "按需检出", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "工作树详情" });
    const details = modal.getByRole("region", { name: "按需检出" });
    const editor = details.getByLabel("追加路径");
    const preview = details.getByRole("button", { name: "预览范围" });
    const apply = details.getByRole("button", { name: "追加检出" });
    const group = details.getByRole("checkbox", { name: "支付单测" });
    await expect(group).toBeVisible();
    await expect(apply).toBeDisabled();
    await expect(details).toContainText("当前范围 2 个文件");
    await editor.fill("BUILDING.md");
    await preview.click();
    await expect(details).toContainText("所选路径已在检出范围内");
    await expect(apply).toBeDisabled();
    await editor.fill("datasets");
    await preview.click();
    await expect(details.getByRole("alert")).toContainText("整目录");
    await expect(apply).toBeDisabled();
    await editor.fill("notes");
    await preview.click();
    await expect(details.getByRole("alert")).toContainText("上限");
    await expect(apply).toBeDisabled();
    await editor.fill("");
    await details.getByLabel("搜索当前提交").fill("datasets/");
    await details.getByRole("button", { name: "搜索", exact: true }).click();
    await expect(details.getByText("datasets/data.csv", { exact: true })).toBeVisible();
    await details.getByLabel("搜索方式").selectOption("text");
    await expect(details.getByText("datasets/data.csv", { exact: true })).toHaveCount(0);
    await details.getByLabel("搜索当前提交").fill("quotePayment");
    await details.getByRole("button", { name: "搜索", exact: true }).click();
    await expect(details.getByText("未检出", { exact: true })).toBeVisible();
    await details.getByRole("button", { name: "加入路径 " + src }).click();
    await expect(editor).toHaveValue(src);
    await group.check();
    await preview.click();
    await expect(details).toContainText("预计新增 4 个文件");
    await expect(apply).toBeEnabled();
    expect(existsSync(join(cwd, src))).toBe(false);
    await screenshot(app, "studio", "sparse-worktree-details-preview", page);
    await page.setViewportSize({ width: 440, height: 680 });
    await expect.poll(() => modal.evaluate(el => [el, ...el.querySelectorAll(".wt-sparse-columns, .wt-sparse-details")].every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    await screenshot(app, "studio", "sparse-worktree-details-narrow", page);
    await page.setViewportSize({ width: 1320, height: 900 });
    await group.uncheck();
    await expect(apply).toBeDisabled();
    await group.check();
    await preview.click();
    await expect(apply).toBeEnabled();

    // Another card expands the tree between preview and the person's click. Keep the draft but require a fresh preview.
    const other = { head: entry.head, paths: ["extras/rate.ts"] };
    const receipt = await studio.api<SparseWorktreePreview>("POST", `/api/worktrees/${entry.id}/sparse-preview`, other);
    await studio.api("POST", `/api/worktrees/${entry.id}/sparse-expand`, { ...other, revision: receipt.revision });
    await apply.click();
    await expect(details.getByRole("alert")).toContainText("重新预览");
    await expect(editor).toHaveValue(src);
    await expect(apply).toBeDisabled();
    expect(existsSync(join(cwd, src))).toBe(false);
    await preview.click();
    await expect(details).toContainText("检出后共 7 个文件");
    await apply.click();
    await expect(details.getByText("已更新检出范围")).toBeVisible();
    await details.getByText(/已登记路径/).click();
    await expect(details.getByText("extras/rate.ts", { exact: true })).toBeVisible();
    for (const name of [src, "libs/money/coin.ts", "services/pay/tests/test.ts", "services/AGENTS.md", "extras/rate.ts"]) expect(existsSync(join(cwd, name))).toBe(true);
    for (const name of ["notes", "datasets"]) expect(existsSync(join(cwd, name))).toBe(false);
    expect(readFileSync(join(cwd, "BUILDING.md"), "utf8")).toBe("工作区未提交改动");
    expect(git("status", "--porcelain")).toBe("");
    await screenshot(app, "studio", "sparse-worktree-details-applied", page);
  } finally {
    await studio.close();
  }
});
