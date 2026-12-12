import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("searches the current task's sessions by title, model and latest reply, with keyboard selection", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { api, page, app } = studio;
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { task, session } = await api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "引导联调", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "检查弹窗重新打开时的触发逻辑" },
  });
  await api("PATCH", `/api/sessions/${session.id}`, { title: "新手引导 · 入场动画和触发逻辑" });
  const second = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, {
    profileId: "claude-mock", text: "调整入场动画的停顿和回弹。".repeat(16) + "最后检查重复播放。",
  });
  await api("PATCH", `/api/sessions/${second.id}`, { title: "制作入场动画" });
  const third = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
  await api("PATCH", `/api/sessions/${third.id}`, { title: "窄屏布局 · 两行标题" });
  await expect.poll(async () => (await api<Record<string, string>>("GET", `/api/tasks/${task.id}/session-replies`))[second.id], { timeout: 30_000 }).toContain("重复播放");
  await page.getByTestId("task-card").filter({ hasText: "引导联调" }).click();
  const trigger = page.getByTestId("session-switcher");
  const menu = page.getByTestId("session-switcher-menu");
  const search = menu.getByRole("searchbox");
  const rows = menu.getByRole("menuitemradio");
  await trigger.click();
  await expect(search).toBeFocused();
  await expect(rows).toHaveCount(3);
  await expect(menu).toContainText("检查弹窗重新打开");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "session-switcher-search-dark", page);
  await search.fill("窄屏");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("两行标题");
  await search.fill("cLaUdE");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("制作入场动画");
  await search.fill("不存在的会话");
  await expect(rows).toHaveCount(0);
  await menu.getByRole("button", { name: "清空搜索" }).click();
  await expect(search).toBeFocused();
  await expect(rows).toHaveCount(3);
  await search.fill("重复播放");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("最后检查重复播放");
  await expect(rows.locator("mark")).toHaveText("重复播放");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "session-switcher-search-light", page);
  await search.press("ArrowDown");
  await expect(rows).toBeFocused();
  await rows.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("thread-head")).toContainText("制作入场动画");
  await trigger.click();
  await expect(search).toHaveValue("");
  await search.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
