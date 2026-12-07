import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=AMO Test", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
}

test("1B right command hub, 48px left icon rail, and board/canvas viewbar breadcrumb", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const dir = studio.workspace("AmoDemo");
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, "init", "-q", "-b", "feat/studio-bots");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");

  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "界面改版专题" });
  const title = "使用 $ui-ux-pro-max 设计一下 5版 都试试 全屏界面 比如放到右侧的侧栏里。各种想法布局。";
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
    title,
    workspaceId: ws.id,
    topicId: topic.id,
    firstSession: { profileId: "codex-mock", text: "请按 1B 右侧中枢和左侧图标栏完成制作" },
  });

  // Open task from board
  await page.locator(`[data-task-id="${task.id}"]`).click();
  await expect(page.getByTestId("task-title")).toContainText("使用 $ui-ux-pro-max");
  await expect(page.getByTestId("task-header")).toHaveCount(0);
  await expect(page.getByTestId("back")).toContainText("看板");
  await expect(page.getByTestId("task-review")).toBeVisible();
  await expect(page.getByTestId("task-session-changes")).toBeVisible();
  await expect(page.getByTestId("task-marks")).toBeVisible();
  await expect(page.getByTestId("task-archive")).toBeVisible();
  await expect(page.getByTestId("session-switcher")).toBeVisible();
  await expect(page.getByTestId("thread-head")).toBeVisible();
  expect((await page.getByTestId("thread-head").boundingBox())!.height).toBeLessThan(56);

  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows().find((v) => v.webContents.getURL() === url)!.setSize(1440, 900);
  }, page.url());
  await page.waitForTimeout(150);
  await screenshot(app, "studio", "task-1b-board-light", page);

  // Switch to dark mode via the real ThemeShortcut button
  await page.locator(".wb-theme").click();
  await page.waitForTimeout(150);
  await screenshot(app, "studio", "task-1b-board-dark", page);

  // Collapse left ScopeNav into 48px icon rail; fold button stays at the bottom row in both states
  const collapseBox = (await page.getByTestId("nav-collapse").boundingBox())!;
  await page.getByTestId("nav-collapse").click();
  await expect(page.getByTestId("nav-expand")).toBeVisible();
  await expect(page.getByTestId("nav-rail-all")).toBeVisible();
  await expect(page.getByTestId("nav-rail-projects")).toBeVisible();
  await expect(page.getByTestId("nav-rail-topics")).toBeVisible();
  const railBox = (await page.locator(".scope-nav.collapsed").boundingBox())!;
  expect(railBox.width).toBeGreaterThanOrEqual(46);
  expect(railBox.width).toBeLessThanOrEqual(52);
  const expandBox = (await page.getByTestId("nav-expand").boundingBox())!;
  expect(expandBox.y).toBeGreaterThan(railBox.y + railBox.height - 60);
  expect(Math.abs((expandBox.y + expandBox.height / 2) - (collapseBox.y + collapseBox.height / 2))).toBeLessThanOrEqual(2);
  await screenshot(app, "studio", "task-1b-rail-dark", page);

  // Clicking the collapsed rail host dot opens a popover instead of expanding the sidebar
  await page.getByTestId("nav-rail-host").click();
  await expect(page.getByTestId("nav-expand")).toBeVisible();
  await expect(page.locator(".usage-rail-popover")).toBeVisible();
  await expect(page.locator(".usage-rail-popover")).toContainText("Host 运行中");
  await expect(page.locator(".usage-rail-popover")).toContainText("额度与余额");
  await screenshot(app, "studio", "task-1b-rail-host-popover-dark", page);
  await page.keyboard.press("Escape");
  await expect(page.locator(".usage-rail-popover")).toHaveCount(0);
  await expect(page.getByTestId("nav-expand")).toBeVisible();

  // Light theme check with 48px rail + 1B hub + host popover
  await page.locator(".wb-theme").click();
  await page.waitForTimeout(150);
  await screenshot(app, "studio", "task-1b-rail-light", page);
  await page.getByTestId("nav-rail-host").click();
  await expect(page.locator(".usage-rail-popover")).toBeVisible();
  await screenshot(app, "studio", "task-1b-rail-host-popover-light", page);
  await page.getByTestId("nav-rail-host").click();
  await expect(page.locator(".usage-rail-popover")).toHaveCount(0);
  await page.locator(".wb-theme").click();
  await page.waitForTimeout(100);

  // Compact the task hub card inside right sidebar, then verify reload remembers it
  await page.getByTestId("task-hub-compact").click();
  await expect(page.getByTestId("task-review")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("task-hub-compact")).toHaveAttribute("aria-expanded", "false");
  await page.getByTestId("task-hub-compact").click();
  await expect(page.getByTestId("task-review")).toBeVisible();

  // Fold and expand right sidebar
  const thread = page.locator(".thread-col");
  const wBefore = (await thread.boundingBox())!.width;
  await page.getByTestId("sidebar-collapse").click();
  await expect(page.getByTestId("sidebar-expand")).toBeVisible();
  await expect(page.getByTestId("sidebar-toggle")).toHaveAttribute("aria-pressed", "false");
  expect((await thread.boundingBox())!.width).toBeGreaterThan(wBefore + 200);
  await page.getByTestId("sidebar-expand").click();
  await expect(page.getByRole("complementary", { name: "任务侧栏" })).toBeVisible();

  // Jump to topic Canvas via ViewBar sibling button, verify ViewBar shows 看板 | 画布, then open task from Canvas
  await page.getByTestId("nav-expand").click();
  await page.locator(".viewbar-sibling", { hasText: "画布" }).click();
  await expect(page.locator(".view-tabs .view-tab[aria-current='page']")).toHaveText("画布");
  await screenshot(app, "studio", "canvas-viewbar-dark", page);

  // Double-click task card on Canvas -> ViewBar should show "< 画布" + "看板" sibling
  await page.locator(`.canvas-card`, { hasText: "使用 $ui-ux-pro-max" }).dblclick();
  await expect(page.getByTestId("back")).toContainText("画布");
  await expect(page.locator(".viewbar-sibling", { hasText: "看板" })).toBeVisible();
  await screenshot(app, "studio", "task-1b-from-canvas-dark", page);
});
