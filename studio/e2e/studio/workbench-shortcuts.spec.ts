import { expect, test } from "@playwright/test";
import type { Session, Task } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("topbar activity pill and purified sidebar resolve live work cleanly", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const all = page.getByRole("button", { name: "全部任务", exact: true });
  const recent = page.getByRole("button", { name: "最近会话", exact: true });
  const idlePill = page.getByTestId("topbar-activity-idle");
  const activityPop = page.getByTestId("topbar-activity-popover");
  const shortcutPop = page.locator(".wb-shortcuts:popover-open");

  // Expanded sidebar stays purely spatial: no 待你处理 / inbox / attention table clutter.
  await expect(page.getByRole("button", { name: "待你处理", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("nav-agent-triage")).toHaveCount(0);

  // Idle TopBar pill opens the unified popover right beneath the topbar.
  await idlePill.click();
  await expect(activityPop).toBeVisible();
  await expect(activityPop).toContainText("当前没有待处理事项");
  const pillBox = (await idlePill.boundingBox())!;
  expect((await activityPop.boundingBox())!.y).toBeGreaterThanOrEqual(pillBox.y + pillBox.height);
  await page.keyboard.press("Escape");
  await expect(activityPop).toBeHidden();

  // Sidebar 最近会话 popover opens to the right of the left column.
  await recent.click();
  await expect(shortcutPop).toContainText("还没有最近会话");
  const navBox = (await recent.boundingBox())!;
  expect((await shortcutPop.boundingBox())!.x).toBeGreaterThanOrEqual(navBox.x + navBox.width);
  await page.keyboard.press("Escape");

  // Create a pending approval task + a running task to test both segments of the TopBar pill.
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "核对导航布局", firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo check]]" },
  });
  const { task: runningTask, session: runningSession } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "后台持续校验任务", firstSession: { profileId: "codex-mock", text: "[[slow]]" },
  });
  const card = page.getByTestId("task-card").filter({ hasText: task.title });
  await expect(card).toContainText("待批准", { timeout: 30_000 });
  await expect(all).toHaveText("全部任务2");

  // Dual-segment TopBar pill shows both 待处理 1 and 进行中 1.
  const pendingSeg = page.getByTestId("needs-you");
  const runningSeg = page.getByTestId("topbar-activity-running");
  await expect(pendingSeg).toHaveText(/待处理 1/);
  await expect(runningSeg).toHaveText(/进行中 1/);

  // Clicking 待处理 opens pending triage list; clicking 进行中 switches to running list with model + effort.
  await pendingSeg.click();
  await expect(activityPop).toBeVisible();
  await expect(activityPop.getByTestId(`topbar-pending-${task.id}`)).toContainText("核对导航布局");
  await runningSeg.click();
  await expect(activityPop.getByTestId(`topbar-running-${runningSession.id}`)).toContainText("后台持续校验任务");
  await expect(activityPop.getByTestId(`topbar-running-${runningSession.id}`)).toContainText("思考 ");

  // Capture dark & light theme screenshots with the TopBar triage popover open + purified left sidebar.
  await pendingSeg.click();
  await expect(activityPop).toBeVisible();
  const theme = async (id: string) => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("tab", { name: "外观皮肤" }).click();
    await page.getByTestId("skin-card-" + id).click();
    await page.getByTestId("skin-save").click();
    await expect(page.getByTestId("skin-status")).toContainText("已应用「");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  };
  await theme("carbon-cyan");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await pendingSeg.click();
  await expect(activityPop).toBeVisible();
  await screenshot(app, "studio", "workbench-shortcuts-dark", page);
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "carbon-cyan");

  await theme("default-light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await pendingSeg.click();
  await expect(activityPop).toBeVisible();
  await screenshot(app, "studio", "workbench-shortcuts-light", page);

  // Ctrl+K focuses search and dismisses the TopBar activity popover cleanly even at 960x600.
  await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 600); }, page.url());
  await page.keyboard.press("Control+k");
  await expect(page.getByTestId("search-input")).toBeFocused();
  await expect(activityPop).toBeHidden();
  await page.keyboard.press("Escape");

  // 1-click from TopBar pending row jumps directly into the task session.
  await pendingSeg.click();
  await activityPop.getByTestId(`topbar-pending-${task.id}`).click();
  await expect(page.getByTestId("task-title")).toHaveText(task.title);
  await expect(page.getByTestId("session-row").filter({ hasText: session.title })).toHaveAttribute("aria-current", "true");
  await expect(activityPop).toBeHidden();

  // Board group toggle still works cleanly.
  await page.getByRole("button", { name: "返回看板" }).click();
  const grouped = page.getByTestId("board-group-topics");
  await grouped.uncheck();
  await expect(page.getByTestId("topic-group")).toHaveCount(0);
  await grouped.focus();
  await page.keyboard.press("Space");
  await expect(grouped).toBeChecked();

  // Cleanup slow task so teardown exits promptly.
  await studio.api("POST", `/api/tasks/${runningTask.id}/archive`);
});
