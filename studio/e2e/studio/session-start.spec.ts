import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { defaultClaudeScript, defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 开会话 (session_start, 2026-10-22): a session starts another main session in its own task, without asking the person;
// with report, the new session's first finished turn comes back into the caller's conversation. 委派 (10-22): on another
// model when named, and the session list shows it under the caller with its own icon.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

for (const [profileId, other] of [["claude-mock", "codex-mock"], ["codex-mock", "claude-mock"]] as const) {
  test(`session_start from a ${profileId} session: a second session in the task on ${other}, under it, its result reported back`, async () => {
    studio = await launchStudio();
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const beta = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });
    const start = `[[mcp: session_start ${JSON.stringify({ text: "数一下掉落表有几张", title: "数表", model: other, report: true, workspace: "beta" })}]]`;
    const { task, session: caller } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "掉落表",
      workspaceId: ws.id,
      firstSession: { profileId, text: start },
    });
    const sessions = async () => (await studio!.api<{ sessions: Session[] }>("GET", "/api/state")).sessions.filter((s) => s.taskId === task.id);
    // No approval asked: the second main session is there, named, on the model asked for, marked as the caller's.
    await expect.poll(async () => (await sessions()).find((s) => s.id !== caller.id)?.title, { timeout: 60_000 }).toBe("数表");
    const started = (await sessions()).find((s) => s.id !== caller.id)!;
    expect(started).toMatchObject({ kind: "main", parentId: null, title: "数表", profileId: other, startedBy: caller.id, workspaceId: beta.id, taskId: task.id });

    await page.getByTestId("task-card").first().click();
    const thread = page.getByTestId("thread");
    // The caller's conversation gets the report once the new session's turn ends.
    await expect(thread).toContainText(`【你开的会话「数表」（${started.id}）这一轮做完了】`, { timeout: 60_000 });
    await expect(thread).toContainText("MOCK:");
    await expect(thread.getByTestId("delegation-row")).toContainText("数表");
    await expect(thread.getByTestId("delegation-row")).toContainText("本轮已回传");
    // In the list it hangs under the caller, with the 委派 icon and its own model's mark.
    const row = page.locator('[data-testid="session-row"][title^="数表"]');
    await expect(row).toHaveAttribute("data-depth", "1");
    await expect(row).toHaveAttribute("data-delegated", "true");
    await expect(row).toHaveAttribute("title", /委派会话/);
    await expect(page.getByTestId("session-fold")).toHaveText(/1/);
    // It works in another project than the task's: the row says which.
    await expect(row.getByTestId("session-project")).toHaveText("beta");
    // The new session says who started it.
    await expect(row).toHaveAttribute("title", /由「/);
    const switcher = page.getByTestId("session-switcher");
    await expect(switcher).toHaveAccessibleName("切换会话（共 2 个）");
    await switcher.click();
    await page.getByTestId("session-switcher-menu").getByRole("menuitemradio", { name: "数表", exact: true }).click();
    await expect(thread).toContainText("【由本任务的会话", { timeout: 30_000 });
    await expect(thread).toContainText("数一下掉落表有几张");
    if (profileId === "claude-mock") await screenshot(studio.app, "stage-18", "S18-session-start", page);
  });
}

test("the caller shows a live child above the composer while it is idle", async () => {
  studio = await launchStudio({ transcriptView: "compact", mockScript: (request) => request.lastUserText.includes("[[delegation-delay]]")
    ? { kind: "text", text: "接入代码已完成", waitMs: 16_000 }
    : defaultScript(request) });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = `[[mcp: session_start ${JSON.stringify({ text: "[[delegation-delay]]", title: "接入代码", model: "codex-mock", report: true })}]]`;
  await studio.api("POST", "/api/tasks", { title: "动画联调", workspaceId: workspace.id, firstSession: { profileId: "claude-mock", text } });

  await page.getByTestId("task-card").first().click();
  const progress = page.getByTestId("delegation-summary");
  const list = page.getByTestId("delegation-summary-list");
  const row = page.getByTestId("delegation-row");
  await expect(progress).toContainText("1 个运行中 · 等待回传", { timeout: 20_000 });
  await expect(row).toContainText("接入代码");
  const composer = page.getByLabel("输入消息");
  await composer.fill("动画再快一点");
  const before = await composer.boundingBox();
  await progress.click();
  await expect(list).toContainText("已回传 0 / 1");
  expect((await composer.boundingBox())?.y).toBe(before?.y);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "delegation-summary-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "delegation-summary-light", page);
  await list.getByRole("button", { name: /接入代码/ }).click();
  await expect(row).toHaveAttribute("open", "");
  await expect(row.locator("summary")).toBeFocused();
  await expect(composer).toHaveText("动画再快一点");
  await row.getByRole("button", { name: "打开子会话" }).click();
  await expect(page.getByTestId("thread")).toContainText("[[delegation-delay]]");
  await page.getByRole("button", { name: "后退", exact: true }).click();
  await expect(row).toHaveAttribute("open", "");
  await expect(composer).toHaveText("动画再快一点");
  await expect(row).toContainText("本轮已回传", { timeout: 25_000 });
  await expect(progress).toHaveCount(0, { timeout: 20_000 });
});

test("a question in a delegated session can be opened from the caller's summary", async () => {
  studio = await launchStudio({ claudeMockScript: (request) => defaultClaudeScript(request.lastUserText.includes("[[delegation-question]]")
    ? { ...request, lastUserText: "[[ask]]" }
    : request) });
  const { page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = `[[mcp: session_start ${JSON.stringify({ text: "[[delegation-question]]", title: "动画参数", model: "claude-mock", report: true })}]]`;
  await studio.api("POST", "/api/tasks", { title: "对齐动画参数", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text } });

  await page.getByTestId("task-card").first().click();
  const progress = page.getByTestId("delegation-summary");
  await expect(progress).toContainText("1 个需要你", { timeout: 30_000 });
  await expect(page.getByTestId("delegation-row")).toContainText("待你回答");
  await progress.click();
  await page.getByTestId("delegation-summary-list").getByRole("button", { name: "查看问题" }).click();
  await expect(page.getByTestId("question-popup")).toBeVisible();
});
