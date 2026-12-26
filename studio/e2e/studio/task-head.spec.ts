import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// The task page head (2026-10-14, 方案 A): the title, and under it status · project · branch · topic as quiet words
// that open their own pickers; the right column hidden until 侧栏; 编辑项目 from the left column.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=AMO Test", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
}

test("status, topic and project from the line under the title; the right column waits behind 侧栏", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  const dir = studio.workspace("mining");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "init", "-q", "-b", "feature/drops");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  await studio.api<Topic>("POST", "/api/topics", { title: "数值" });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "掉落表", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "hello" } });
  await page.getByTestId("task-card").filter({ hasText: "掉落表" }).click();
  await expect(page.getByTestId("switch-model")).toBeVisible();
  await expect(page.getByTestId("switch-permission")).toBeVisible();

  await expect(page.getByTestId("sidebar-toggle")).toHaveAttribute("aria-pressed", "false");
  // Collapsed right rail shows the task status button below + and lets you switch status directly.
  const railStatus = page.getByTestId("task-status");
  await expect(railStatus).toBeVisible();
  await expect(railStatus).toHaveAttribute("aria-label", "状态：进行中");
  await expect(railStatus).toHaveAttribute("data-column", "doing");
  const plusBox = (await page.getByTestId("new-session-toggle").boundingBox())!;
  const statusBox = (await railStatus.boundingBox())!;
  expect(statusBox.y).toBeGreaterThan(plusBox.y);
  await railStatus.click();
  await expect(page.getByTestId("status-menu")).toBeVisible();
  await page.getByTestId("status-review").click();
  await expect(railStatus).toHaveAttribute("aria-label", "状态：待审阅");
  await expect(railStatus).toHaveAttribute("data-column", "review");
  await screenshot(app, "studio", "task-rail-status-review", page);
  await railStatus.click();
  await expect(page.getByTestId("status-menu")).toBeVisible();
  await page.getByTestId("status-doing").click();
  await expect(railStatus).toHaveAttribute("aria-label", "状态：进行中");
  await page.getByTestId("sidebar-toggle").click();
  const meta = page.getByTestId("task-meta");
  await expect(page.getByTestId("task-status")).toHaveText("进行中");
  await expect(page.getByTestId("task-project")).toHaveText("mining");
  await expect(page.getByTestId("task-branch")).toHaveText("feature/drops");
  await expect(page.getByTestId("task-topic")).toHaveText("—");
  await expect(meta).toContainText("·");
  // Branch opens the configured Git client; the project opens the workspace picker.
  await expect(meta.getByRole("button")).toHaveCount(3);
  await screenshot(app, "stage-14", "S14-E-task-head", page);

  // Status: a small menu, also by number.
  await page.getByTestId("task-status").click();
  await expect(page.getByTestId("status-menu")).toBeVisible();
  await page.keyboard.press("4");
  await expect(page.getByTestId("task-status")).toHaveText("完成");

  // Topic: a search box; a name that matches none makes the topic.
  await page.getByTestId("task-topic").click();
  const picker = page.getByTestId("topic-picker");
  await expect(picker.getByTestId("topic-option")).toHaveCount(2);
  await picker.getByRole("textbox").fill("关卡");
  await expect(picker.getByTestId("topic-option")).toHaveText(["+新建专题「关卡」并放进去"]);
  await screenshot(app, "stage-14", "S14-E-topic-picker", page);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("task-topic")).toHaveText("关卡");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.topics.find((t) => t.id === state.tasks.find((x) => x.id === task.id)!.topicId)!.title).toBe("关卡");

  // Project: its name in AMO and a note, from the left column.
  await page.getByTestId("scope-ws-mining").click({ button: "right" });
  await page.getByTestId("edit-project-item").click();
  const edit = page.getByTestId("edit-project");
  await edit.getByTestId("edit-project-name").fill("挖矿主工程");
  await edit.getByTestId("edit-project-description").fill("Unity 主工程，策划表在 Docs/");
  await screenshot(app, "stage-14", "S14-E-edit-project", page);
  await edit.getByTestId("edit-project-save").click();
  await expect(page.getByTestId("task-project")).toHaveText("挖矿主工程");
  await expect(page.getByTestId("scope-ws-挖矿主工程")).toBeVisible();
  const after = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(after.workspaces.find((w) => w.id === ws.id)).toMatchObject({ name: "挖矿主工程", description: "Unity 主工程，策划表在 Docs/" });

  // The left column folds to a strip; 会话 in the head hides the session list completely (no strip), and is
  // remembered; 新会话 brings the list back with its form.
  await page.getByTestId("nav-collapse").click();
  await expect(page.getByTestId("scope-all")).toHaveCount(0);
  const sessionsToggle = page.getByTestId("sessions-toggle");
  await expect(sessionsToggle).toHaveAttribute("aria-pressed", "true");
  await sessionsToggle.click();
  await expect(sessionsToggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("complementary", { name: "会话" })).toHaveCount(0);
  await expect(page.getByTestId("session-row")).toHaveCount(0);
  await screenshot(app, "stage-14", "S14-I-sessions-hidden", page);
  await page.getByTestId("new-session-toggle").click();
  await expect(page.getByRole("button", { name: "开始新会话" })).toBeVisible();
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await expect(sessionsToggle).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("new-session-toggle").click();
  await sessionsToggle.click();
  await page.reload();
  // Back on the same task after the reload (2026-10-15: the place is remembered).
  await expect(page.getByTestId("task-title")).toHaveText("掉落表");
  await expect(page.getByTestId("session-row")).toHaveCount(0);
  await page.getByTestId("sessions-toggle").click();
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await page.getByTestId("nav-expand").click();
  await expect(page.getByTestId("scope-all")).toBeVisible();

  // The open sidebar contains the current session tree and is remembered.
  await expect(page.getByRole("complementary", { name: "任务侧栏" })).toBeVisible();
  await page.getByTestId("sidebar-activity").click();
  await expect(page.getByTestId("note-count")).toBeVisible();
  // What is being written in the session's box survives a reload (2026-10-15: a restart emptied it).
  await page.getByLabel("输入消息").fill("写到一半的话");
  await page.reload();
  await expect(page.getByTestId("sidebar-activity")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("note-count")).toBeVisible();
  await expect(page.getByLabel("输入消息")).toHaveText("写到一半的话");

  // The session bar: 追踪 (2026-11-03, 问题 #15), 分支 with the git-branch glyph, 归档 right of it on a red-tinted face
  // (2026-10-28), ⋯ (the openers outside Studio since 11-03, 书签); no 仅工作台.
  await expect(page.getByTestId("writer")).toHaveCount(0);
  const bar = page.getByTestId("thread-head");
  await expect(bar.getByTestId("session-track")).toHaveText("追踪");
  await expect(bar.getByRole("button", { name: "在终端打开" })).toHaveCount(0);
  await expect(bar.getByTestId("session-fork").locator("svg circle")).toHaveCount(3);
  const fork = bar.getByTestId("session-fork");
  const forkBox = await fork.boundingBox();
  await expect(fork).toBeInViewport({ ratio: 1 });
  expect(forkBox!.height).toBeGreaterThanOrEqual(24);
  await screenshot(app, "stage-14", "S14-I-session-bar", page);
  const archive = bar.getByTestId("session-archive");
  // On narrow windows 归档 can wrap onto the following line.
  const currentFork = (await fork.boundingBox())!;
  const archiveBox = (await archive.boundingBox())!;
  expect(archiveBox.y >= currentFork.y + currentFork.height || archiveBox.x > currentFork.x).toBe(true);
  await expect(archive).toHaveClass(/soft-danger/);
  // 「B」 (2026-10-28): the face of 分支 beside it, only the glyph in deep red — the task's 归档 the same.
  const glyph = (el: Element) => getComputedStyle(el.querySelector("svg")!).color;
  expect(await archive.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  expect(await archive.evaluate(glyph)).not.toBe(await bar.getByTestId("session-fork").evaluate(glyph));
  expect(await page.getByTestId("task-archive").evaluate(glyph)).toBe(await archive.evaluate(glyph));
  await page.getByTestId("session-more").click();
  const { vscode } = await studio.api<{ vscode: boolean }>("GET", "/api/open-in/apps");
  // (绑定到待办… follows when 便签 is there to bind to.)
  const items = page.getByTestId("session-menu").getByRole("menuitem");
  await expect(items.first()).toBeVisible();
  expect((await items.allTextContents()).slice(0, vscode ? 4 : 3)).toEqual([...(vscode ? ["VS Code 打开文件夹"] : []), "在资源管理器中显示", "在终端打开", "书签"]);
  await screenshot(app, "studio", "issue15-session-menu", page);
  await page.keyboard.press("Escape");
  await archive.hover();
  await screenshot(app, "stage-14", "S14-I-archive-danger", page);
});

test("switches a task's workspace and starts new sessions there while keeping the existing session", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const oldDir = studio.workspace("Frame");
  const newDir = studio.workspace("Tools");
  for (const [dir, branch] of [[oldDir, "frame-main"], [newDir, "tools-main"]] as const) {
    git(dir, "init", "-q", "-b", branch);
    git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  }
  const from = await studio.api<Workspace>("POST", "/api/workspaces", { path: oldDir });
  const to = await studio.api<Workspace>("POST", "/api/workspaces", { path: newDir });
  const archived = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Archived") });
  await studio.api("POST", `/api/workspaces/${archived.id}/archive`);
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "跨项目专题" });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "可以切换工作区", workspaceId: from.id, topicId: topic.id, worktree: {}, firstSession: { profileId: "codex-mock", text: "hello" } });
  expect(session.cwd).toBeTruthy();
  writeFileSync(join(session.cwd!, "frame-worktree.txt"), "kept in the original worktree\n");
  await page.getByTestId("scope-ws-Frame").click();
  const card = page.getByTestId("task-card").filter({ hasText: task.title });
  await card.click();

  const project = page.getByTestId("task-project");
  const dialog = page.getByRole("dialog", { name: "切换工作区" });
  const select = dialog.getByRole("combobox", { name: "任务工作区" });
  const save = dialog.getByRole("button", { name: "切换", exact: true });
  await project.click();
  await expect(select).toHaveValue(from.id);
  await expect(save).toBeDisabled();
  await expect(select.locator("option")).toHaveText(["公共目录（未指定项目）", "Frame", "Tools"]);
  await select.selectOption(to.id);
  await expect(dialog).toContainText(newDir);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(project).toHaveText("Frame");

  await project.press("Enter");
  await select.selectOption(to.id);
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await screenshot(app, "studio", `task-workspace-${theme}`, page);
  }
  await save.click();
  await expect(project).toHaveText("Tools");
  await expect(page.getByTestId("task-branch")).toHaveText("tools-main");
  await expect(page.getByTestId("env-facts")).toContainText("Frame");
  await expect(page.getByTestId("env-facts")).toContainText("frame-main");
  await expect(page.getByTestId("task-topic")).toHaveText(topic.title);
  const worktreeBar = page.getByTestId("worktree-bar");
  await expect(worktreeBar.getByTestId("worktree-bar-diff")).toContainText(/Diff/);
  await expect(worktreeBar.getByRole("dialog")).toBeHidden();
  await worktreeBar.getByTestId("session-worktree").click();
  await expect(worktreeBar.getByRole("dialog")).toContainText(session.cwd!);
  await expect(worktreeBar.getByRole("button", { name: "打开文件夹", exact: true })).toBeVisible();
  await expect(worktreeBar.getByRole("button", { name: "刷新", exact: true })).toBeVisible();
  await expect(worktreeBar.getByRole("button", { name: "清理工作树", exact: true })).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "worktree-open-folder", page);
  const openedFolder = page.waitForResponse((res) => res.url().endsWith("/api/open-in") && res.request().method() === "POST");
  await worktreeBar.getByRole("button", { name: "打开文件夹", exact: true }).click();
  const folderResponse = await openedFolder;
  expect(await folderResponse.json()).toEqual({ app: "explorer", path: session.cwd, dryRun: true });

  const reviewOpened = app.waitForEvent("window");
  await page.getByTestId("task-review").click();
  const review = await reviewOpened;
  await expect(review.getByTestId("review-file")).toHaveText([/frame-worktree\.txt/]);
  await review.close();

  await page.getByTestId("new-session-toggle").click();
  await page.getByRole("button", { name: "开始新会话" }).click();
  await expect(page.getByTestId("env-facts")).toContainText("Tools");
  await expect(page.getByTestId("env-facts")).toContainText("tools-main");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.tasks.find((t) => t.id === task.id)).toMatchObject({ workspaceId: to.id, topicId: topic.id });
  const previous = state.sessions.find((s) => s.id === session.id);
  expect(previous).toMatchObject({ taskId: task.id, workspaceId: from.id });
  expect(previous?.cwd).toBe(session.cwd);
  expect(state.sessions.find((s) => s.taskId === task.id && s.id !== session.id)?.workspaceId).toBe(to.id);

  await page.getByTestId("scope-ws-Frame").click();
  await expect(card).toHaveCount(0);
  await page.getByTestId("scope-ws-Tools").click();
  await card.click();
  await project.click();
  await select.selectOption("");
  await save.click();
  await expect(project).toHaveText("未指定项目");
});

test("编辑项目 from the left column's right-click menu", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await page.getByTestId("scope-ws-alpha").click({ button: "right" });
  await page.getByTestId("edit-project-item").click();
  await page.getByTestId("edit-project-name").fill("阿尔法");
  await page.getByTestId("edit-project-save").click();
  await expect(page.getByTestId("scope-ws-阿尔法")).toBeVisible();
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.workspaces.find((w) => w.id === ws.id)!.name).toBe("阿尔法");
});

test("编辑专题 from the left column's right-click menu: name and a note agents read", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "数值" });
  await page.getByTestId(`scope-topic-数值`).click({ button: "right" });
  await page.getByTestId("edit-topic-item").click();
  const dialog = page.getByTestId("edit-topic");
  await dialog.getByTestId("edit-topic-name").fill("第三章数值");
  await dialog.getByTestId("edit-topic-description").fill("中期掉落更平滑，先在测试服验证");
  await screenshot(app, "stage-14", "S14-M-edit-topic", page);
  await dialog.getByTestId("edit-topic-save").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("scope-topic-第三章数值")).toBeVisible();
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.topics.find((t) => t.id === topic.id)).toMatchObject({ title: "第三章数值", description: "中期掉落更平滑，先在测试服验证" });
});
