/// <reference lib="dom" />
import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

// 苹果方向 (2026-12-11): a narrow window folds the side columns to their icon strips on its own (the left column under
// 1000px, the task hub under 1240px); they never vanish. Opened by hand while narrow, a column stays open until the
// window is wide again; the stored choice is not changed by the width.
test("narrow windows fold the side columns to their icons; opened by hand they stay", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const size = (width: number) => app.evaluate(({ BrowserWindow }, { url, width }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.setSize(width, 800); }, { url: page.url(), width });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "窄窗口", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "你好" } });
  await page.getByTestId("task-card").filter({ hasText: "窄窗口" }).click();
  await expect(page.getByTestId("task-title")).toHaveText("窄窗口");
  await expect(page.getByTestId("nav-collapse")).toBeVisible();

  await size(1200);
  await expect(page.getByTestId("sidebar-expand")).toBeVisible();
  await expect(page.getByTestId("nav-collapse")).toBeVisible();
  await screenshot(app, "studio", "narrow-fold-1200-light", page);

  await size(980);
  await expect(page.getByTestId("nav-expand")).toBeVisible();
  await expect(page.getByTestId("sidebar-expand")).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "narrow-fold-980-dark", page);
  // The width does not touch the stored choice: the left column not folded, the hub open.
  expect(await page.evaluate(() => [localStorage.getItem("amo.navCollapsed"), localStorage.getItem("amo.taskSidebar")])).toEqual([null, "1"]);

  await page.getByTestId("nav-expand").click();
  await expect(page.getByTestId("nav-collapse")).toBeVisible();
  await size(990);
  await expect(page.getByTestId("nav-collapse")).toBeVisible();

  await size(1440);
  await expect(page.getByTestId("nav-collapse")).toBeVisible();
  await expect(page.getByTestId("task-title")).toHaveText("窄窗口");
});
