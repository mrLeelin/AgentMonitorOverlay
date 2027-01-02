import { selectSettingsPage, useWorkbenchSkin } from "../support/settings.js";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { SessionForkOptions, StateSnapshot, StudioSettings, Task, Topic, Workspace } from "@amo-studio/protocol";
import { expectDraftProject, expectDraftTopic, pickDraftProject, pickDraftTopic } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

async function registerWorkspaces(s: Studio, names: string[]): Promise<Workspace[]> {
  const out: Workspace[] = [];
  for (const name of names) out.push(await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace(name) }));
  return out;
}

test("新建任务可搜索分支，回车选择后再应用", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { app, page } = studio;
  const [workspace] = await registerWorkspaces(studio, ["Branch search"]);
  const git: NonNullable<SessionForkOptions["git"]> = {
    branch: "main", head: "0123456789abcdef", branches: [
      "main", ...Array.from({ length: 25 }, (_, i) => `Bugfix/Lin/${i}_修复加载`), "Feature/Lin/Ball_弹球", "Feature/Lin/BallLevel_关卡",
    ],
  };
  await page.route(`**/api/workspaces/${workspace!.id}/git-options`, (route) => route.fulfill({ json: { git } }));
  await page.evaluate(() => {
    localStorage.setItem("amo.taskDraft", JSON.stringify({ pick: { profileId: "codex-mock", model: null } }));
    document.documentElement.dataset.theme = "dark";
  });
  await page.getByTestId("column-todo").locator(".column-new").click();
  await expect(page.getByTestId("draft-start")).toHaveCount(0);
  await expect(page.getByTestId("draft-worktree-open")).toHaveCount(0);
  await page.getByRole("button", { name: "返回看板" }).click();
  await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
  await expect(page.getByTestId("draft-start")).toBeVisible();
  await pickDraftProject(page, workspace!.name);
  const scopeHint = page.getByTestId("scope-hint");
  await expect(scopeHint).toHaveText(`在 ${workspace!.name}（当前分支 · main） 里运行`);
  await screenshot(app, "studio", "newtask-current-branch", page);
  const trigger = page.getByTestId("draft-worktree-open");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "分支与工作树" });
  const branch = dialog.getByRole("button", { name: /^分支：/ });
  const search = page.getByRole("combobox", { name: "搜索分支" });
  const options = page.getByRole("listbox", { name: "分支" }).getByRole("option");
  const worktree = dialog.getByRole("switch", { name: "新建工作树" });
  await expect(branch).toHaveText("main");
  await branch.click();
  await expect(search).toBeFocused();
  await expect(options).toHaveCount(git.branches.length);
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await screenshot(app, "studio", "newtask-branch-search", page);
  await search.fill("找不到的分支");
  await expect(page.getByText("没有匹配的分支", { exact: true })).toBeVisible();
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(search).toBeHidden();
  await expect(branch).toBeFocused();
  await expect(branch).toHaveText("main");
  await expect(worktree).not.toBeChecked();

  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === url)!.setSize(960, 600);
  }, page.url());
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await branch.click();
  await expect(search).toHaveValue("");
  await search.fill("  LIN/bALL  ");
  await expect(options).toHaveText(["Feature/Lin/Ball_弹球", "Feature/Lin/BallLevel_关卡"]);
  await screenshot(app, "studio", "newtask-branch-search-filtered", page);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toBeHidden();
  await expect(branch).toHaveText("Feature/Lin/BallLevel_关卡");
  await expect(worktree).toBeChecked();
  await page.getByTestId("draft-worktree-dialog").getByRole("radio", { name: "按需检出" }).check();
  await dialog.getByRole("button", { name: "应用" }).click();
  await expect(trigger).toHaveAttribute("title", "稀疏工作树 · Feature/Lin/BallLevel_关卡");
  await expect(scopeHint).toHaveText(`在 ${workspace!.name}（稀疏工作树 · Feature/Lin/BallLevel_关卡） 里运行`);
  await trigger.click();
  await expect(branch).toHaveText("Feature/Lin/BallLevel_关卡");
  await worktree.uncheck();
  await expect(branch).toHaveText("main");
  await dialog.getByRole("button", { name: "应用" }).click();
  await expect(trigger).toHaveAttribute("aria-pressed", "false");
  await expect(scopeHint).toHaveText(`在 ${workspace!.name}（当前分支 · main） 里运行`);

  git.branch = null;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(scopeHint).toHaveText(`在 ${workspace!.name}（分离 HEAD · 0123456） 里运行`);
  await trigger.click();
  await expect(branch).toHaveText("0123456（分离）");
  await branch.click();
  await search.fill("分离");
  await expect(options).toHaveText(["0123456（分离）"]);
  await search.fill("弹球");
  await options.getByText("Feature/Lin/Ball_弹球", { exact: true }).click();
  await expect(search).toBeHidden();
  await expect(branch).toHaveText("Feature/Lin/Ball_弹球");
  await expect(worktree).toBeChecked();
  await worktree.uncheck();
  await expect(branch).toHaveText("0123456（分离）");
});

test("local lead creation is available only inside a selected topic", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("AmoStudio") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "机器人接单流程", workspaceIds: [ws.id] });
  await page.evaluate(() => {
    localStorage.setItem("amo.taskDraft", JSON.stringify({ localLead: true, topicId: null, pick: { profileId: "codex-mock", model: null } }));
  });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await pickDraftProject(page, ws.name);
  await expect(page.getByTestId("draft-lead")).toHaveCount(0);
  await expect(page.getByText("正在读取这个模型的选项…")).toHaveCount(0);
  await screenshot(app, "studio", "newtask-project-without-lead", page);

  await pickDraftTopic(page, topic.title);
  const lead = page.getByTestId("draft-lead");
  await expect(lead).not.toBeChecked();
  await lead.check();
  await expect(page.getByRole("checkbox", { name: "显示在画布上" })).toHaveCount(0);
  const worktreeBtn = page.getByTestId("draft-worktree-open");
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "false");
  await expect(worktreeBtn).toHaveAttribute("title", /没有可用提交.*原目录/);
  await screenshot(app, "studio", "newtask-topic-with-lead", page);
  await worktreeBtn.click();
  const worktreeDlg = page.getByTestId("draft-worktree-dialog");
  await expect(worktreeDlg.getByTestId("draft-lead-worktree")).toBeChecked();
  await screenshot(app, "studio", "newtask-lead-worktree-dialog", page);
  await worktreeDlg.getByTestId("draft-lead-worktree").uncheck();
  await worktreeDlg.getByRole("button", { name: "应用" }).click();
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "false");
  await worktreeBtn.click();
  await worktreeDlg.getByTestId("draft-lead-worktree").check();
  await worktreeDlg.getByRole("button", { name: "应用" }).click();
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("scope-hint")).toContainText("原目录");
  await pickDraftTopic(page, "不选");
  await expect(lead).toHaveCount(0);
  await page.getByLabel("第一句话").fill("核对项目文件");
  await page.getByTestId("draft-file").click();
  await expect(page.getByLabel("第一句话")).toHaveCount(0);
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const ordinary = state.tasks.find((t) => t.title === "核对项目文件");
  expect(ordinary).toMatchObject({ topicId: null, workspaceId: ws.id });
  expect(ordinary?.lead).toBeFalsy();
  expect(state.topics.map((t) => t.id)).toEqual([topic.id]);

  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  const quickLead = quick.getByTestId("quick-lead");
  await expect(quickLead).toHaveCount(0);
  const pickTopic = async (name: string) => {
    await quick.getByTestId("quick-topic").click();
    await page.getByTestId("choice-picker").getByRole("option", { name: new RegExp(name) }).click();
  };
  await pickTopic(topic.title);
  await quickLead.check();
  await pickTopic("不选");
  await expect(quickLead).toHaveCount(0);
  await pickTopic(topic.title);
  await expect(quickLead).not.toBeChecked();
  await quickLead.check();
  await quick.getByLabel("快速新任务").fill("协调接单流程检查");
  await quick.getByRole("button", { name: "开始", exact: true }).click();
  await expect(quick).toHaveCount(0);
  const after = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(after.tasks.find((t) => t.title === "协调接单流程检查")).toMatchObject({ topicId: topic.id, workspaceId: ws.id, lead: true, leadMode: "local" });
  expect(after.topics.map((t) => t.id)).toEqual([topic.id]);
});

test("the configured to-do shortcut works in both new-task inputs", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await registerWorkspaces(studio, ["alpha"]);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "界面");
  const shortcut = settings.getByLabel("放进待办快捷键");
  await expect(shortcut).toHaveValue("off");
  await shortcut.selectOption("alt");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "alpha");
  const full = page.getByLabel("第一句话");
  await full.fill("完整新任务待办");
  await expect(page.getByTestId("draft-file")).toContainText("Alt+Enter");
  await full.press("Alt+Enter");
  await expect(full).toHaveCount(0);

  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  const input = quick.getByLabel("快速新任务");
  await input.fill("快速新任务待办");
  await expect(quick.getByRole("button", { name: "放进待办" })).toContainText("Alt+Enter");
  await input.press("Alt+Enter");
  await expect(quick).toHaveCount(0);

  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const filed = state.tasks.filter((task) => task.title.endsWith("待办"));
  expect(filed).toHaveLength(2);
  expect(filed.every((task) => task.column === "todo" && !state.sessions.some((session) => session.taskId === task.id))).toBe(true);
});

test("quick new task shows the shortcut for the current number of lines", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "界面");
  await settings.getByLabel("发送与开始快捷键").selectOption("multiline-shift");
  await expect(settings.getByLabel("放进待办快捷键").locator('option[value="ctrl"]')).toHaveJSProperty("disabled", true);
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  const input = quick.getByLabel("快速新任务");
  const shortcut = quick.getByRole("button", { name: "开始", exact: true }).locator("kbd");
  await input.fill("快速新建多行任务");
  await input.press("End");
  await expect(shortcut).toHaveText("Enter");
  await input.press("Shift+Enter");
  await input.press("Backspace");
  await expect(shortcut).toHaveText("Enter");
  await input.press("Shift+Enter");
  await expect(shortcut).toHaveText("Ctrl+Enter");
  await input.pressSequentially("Second line");
  await input.press("Enter");
  await input.pressSequentially("Third line");
  await expect(input).toHaveJSProperty("textContent", "快速新建多行任务\nSecond line\nThird line");
  await screenshot(app, "studio", "quick-start-shortcut", page);
  await input.press("Control+Enter");
  await expect(quick).toHaveCount(0);
  await expect(page.getByTestId("msg-user").last()).toContainText("Third line");
});

test("creates a task from the blank task page and streams the first reply", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await registerWorkspaces(studio, ["alpha", "beta"]);
  await expect(page.getByTestId("scope-ws-beta")).toBeVisible();

  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(page.getByText("要推进什么？")).toBeVisible();
  // No dialog: the main area is the draft. No project is picked until the person picks one.
  await expect(page.getByLabel("第一句话")).toBeFocused();
  await expectDraftProject(page, "不选");
  await expect(page.getByTestId("scope-hint")).toContainText("不指定项目：在公共目录里运行");
  await pickDraftProject(page, "alpha");
  await expect(page.getByTestId("scope-hint")).toContainText("在 alpha 里运行");
  // The model control opens the master-detail catalog directly.
  const modelButton = page.getByTestId("all-models");
  const drawer = page.getByTestId("model-drawer");
  const codex = drawer.getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true });
  const claude = drawer.getByRole("group", { name: "Mock Claude", exact: true }).getByRole("button", { name: "mock-claude-b", exact: true });
  await useWorkbenchSkin(page, "dark");
  await modelButton.click();
  await expect(drawer).toBeVisible();
  await expect(page.getByTestId("model-tile")).toHaveCount(0);
  await expect(codex).toHaveAttribute("aria-pressed", "true");
  await expect(drawer.getByRole("tab", { name: "Mock Claude" })).toBeVisible();
  await screenshot(studio.app, "studio", "new-task-model-picker", page);
  await drawer.getByRole("tab", { name: "Mock Claude" }).click();
  await claude.click();
  await expect(drawer).toHaveCount(0);
  await expect(modelButton).toBeFocused();
  await modelButton.click();
  await expect(claude).toHaveAttribute("aria-pressed", "true");
  await drawer.getByRole("tab", { name: "Mock 模型" }).click();
  await codex.click();
  await page.getByTestId("effort").click();
  await page.getByRole("slider", { name: "推理强度" }).press("Home");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("effort-label")).toHaveText("低");
  await expect(page.getByLabel("权限", { exact: true }).locator("option:checked")).toHaveText("逐条询问");
  await screenshot(studio.app, "stage-1", "S1-10-new-task", page);

  await page.getByLabel("第一句话").fill("列出目录结构 [[slow]]");
  await page.getByRole("button", { name: "开始" }).click();

  await expect(page.getByTestId("task-title")).toHaveText("列出目录结构 [[slow]]");
  await expect(page.getByTestId("msg-user")).toHaveText(/列出目录结构/);
  // The task hub now starts expanded. Check both the single session and the collapse control.
  await expect(page.getByTestId("sessions-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await page.getByTestId("sessions-toggle").click();
  await expect(page.getByTestId("sessions-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("complementary", { name: "会话" })).toHaveCount(0);
  await expect(page.getByTestId("session-row")).toHaveCount(0);
  // While streaming, the reply grows and is marked as streaming (a pulsing dot); then it settles.
  await expect(page.getByTestId("msg-agent")).toHaveAttribute("data-streaming", "true", { timeout: 30_000 });
  await expect(page.getByTestId("msg-agent")).toContainText("slow slow");
  await expect(page.getByTestId("msg-agent")).not.toHaveAttribute("data-streaming", /.+/, { timeout: 30_000 });
  await screenshot(studio.app, "stage-1", "S1-10-first-reply", page);

  await page.getByRole("button", { name: "返回看板" }).click();
  await expect(page.getByTestId("column-doing").getByTestId("task-card")).toHaveCount(1);
});

test("files a task into 待办 in the topic in scope, without starting a session", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const [, beta] = await registerWorkspaces(studio, ["alpha", "beta"]);
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "掉落表重构" });
  await page.getByTestId("scope-topic-掉落表重构").click();
  await page.getByTestId("column-todo").locator(".column-new").click();
  await expect(page.getByTestId("draft-start")).toHaveCount(0);
  await expectDraftTopic(page, "掉落表重构");
  await pickDraftProject(page, "beta");
  await page.getByLabel("第一句话").fill("Elite 掉落表补单元测试\n先补边界：0 掉落和满背包");
  await screenshot(studio.app, "studio", "todo-only-create", page);
  await page.getByLabel("第一句话").press("Enter");

  // Back on the board, in 待办; nothing ran.
  const card = page.getByTestId("column-todo").getByTestId("task-card");
  await expect(card).toContainText("Elite 掉落表补单元测试");
  await expect(card).toContainText("第一句话已写好");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const task = state.tasks.find((t) => t.title === "Elite 掉落表补单元测试")!;
  // 2026-11-05: the whole sentence is kept on the task (it used to be cut to the title).
  expect(task).toMatchObject({ workspaceId: beta!.id, topicId: topic.id, column: "todo", firstMessage: "Elite 掉落表补单元测试\n先补边界：0 掉落和满背包" });
  expect(state.sessions.filter((s) => s.taskId === task.id)).toEqual([]);

  // Starting sends the saved message once without a second Enter.
  await card.click();
  await expect(page.getByTestId("task-first-message")).toContainText("先补边界：0 掉落和满背包");
  await screenshot(studio.app, "studio", "filed-first-message", page);
  await page.getByRole("button", { name: "开始新会话" }).click();
  await expect(page.getByTestId("msg-agent")).toContainText("先补边界：0 掉落和满背包", { timeout: 30_000 });
  await expect(page.getByTestId("msg-user")).toHaveCount(1);
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === task.id)!.firstMessage).toBeUndefined();
});

test("a task without a project runs in the common folder", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByLabel("第一句话").fill("Rust 生命周期报错怎么理解");
  await page.getByLabel("第一句话").press("Enter");
  await expect(page.getByTestId("msg-agent")).toContainText("MOCK: Rust 生命周期报错怎么理解", { timeout: 30_000 });
  const { commonWorkspace } = await studio.api<StudioSettings>("GET", "/api/settings");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.tasks[0]!.workspaceId).toBe(commonWorkspace.id);
  expect(state.sessions[0]!.workspaceId).toBe(commonWorkspace.id);
  // The page names no project for it.
  await expect(page.getByTestId("task-project")).toHaveText("未指定项目");
});

test("the topic comes first and picks its one preferred project; Ctrl N opens the quick bar with the same draft (2026-10-29)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const [alpha, beta, gamma] = await registerWorkspaces(studio, ["alpha", "beta", "gamma"]);
  // 掉落表重构 has one project (beta, added by hand); 战斗数值 two (alpha by hand, gamma through a task).
  await studio.api<Topic>("POST", "/api/topics", { title: "掉落表重构", workspaceIds: [beta!.id] });
  const battle = await studio.api<Topic>("POST", "/api/topics", { title: "战斗数值", workspaceIds: [alpha!.id] });
  await studio.api("POST", "/api/tasks", { title: "Boxer 墙距", workspaceId: gamma!.id, topicId: battle.id });
  await page.getByRole("button", { name: "+ 新任务" }).click();

  await expectDraftTopic(page, "不选");
  await expectDraftProject(page, "不选");

  // One preferred project: picked with the topic and marked 专题常用.
  await pickDraftTopic(page, "掉落表重构");
  await expectDraftProject(page, "beta");
  await expect(page.getByTestId("draft-project-pick")).toContainText("专题常用");
  await expect(page.getByTestId("scope-hint")).toContainText("在 beta 里运行 · 放进「掉落表重构」");
  // Two: both listed first in the picker under 专题常用, neither auto-picked (the one picked by the topic clears).
  await pickDraftTopic(page, "战斗数值");
  await expectDraftProject(page, "不选");
  await page.getByTestId("draft-project-pick").click();
  const draftPicker = page.getByTestId("choice-picker");
  await expect(draftPicker.locator(".choice-picker-h").first()).toHaveText("专题常用");
  await expect(draftPicker.getByRole("option").nth(1)).toContainText("alpha");
  await expect(draftPicker.getByRole("option").nth(2)).toContainText("gamma");
  await page.keyboard.press("Escape");
  // A project picked by hand stays when the topic changes.
  await pickDraftProject(page, "beta");
  await pickDraftTopic(page, "掉落表重构");
  await pickDraftTopic(page, "不选");
  await expectDraftProject(page, "beta");
  await pickDraftTopic(page, "掉落表重构");

  // # is plain text now.
  const text = page.getByLabel("第一句话");
  await text.pressSequentially("校验掉落表 #1");
  await expect(page.getByTestId("suggest")).toHaveCount(0);
  await expect(text).toHaveText("校验掉落表 #1");
  await screenshot(studio.app, "stage-10", "S10-draft-page", page);
  await screenshot(studio.app, "studio", "newtask-topic-first-light", page);

  // Leave the page: the draft stays; Ctrl N shows it in the quick bar, with the topic and project as two pickers.
  await page.getByRole("button", { name: "返回看板" }).click();
  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  await expect(quick.getByLabel("快速新任务")).toHaveText("校验掉落表 #1");
  await expect(quick.getByTestId("quick-topic")).toHaveAccessibleName("专题：掉落表重构");
  await expect(quick.getByTestId("quick-project")).toHaveAccessibleName("项目：beta");
  await expect(quick.getByTestId("quick-project")).toContainText("专题常用");
  // The topic picker: 不选 first, then the topics. Another topic keeps beta (picked by hand, not by the topic).
  await quick.getByTestId("quick-topic").click();
  const picker = page.getByTestId("choice-picker");
  await expect(picker.getByRole("option").first()).toContainText("不选");
  await picker.getByLabel("搜索专题").fill("战斗");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await picker.getByLabel("搜索专题").press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(quick.getByTestId("quick-topic")).toHaveAccessibleName("专题：战斗数值");
  await expect(quick.getByTestId("quick-project")).toHaveAccessibleName("项目：beta");
  await expect(quick.getByLabel("快速新任务")).toBeFocused();
  // The project picker lists 战斗数值's projects first.
  await quick.getByTestId("quick-project").click();
  await expect(picker.locator(".choice-picker-h").first()).toHaveText("专题常用");
  await expect(picker.getByRole("option").nth(1)).toContainText("alpha");
  await expect(picker.getByRole("option").nth(2)).toContainText("gamma");
  await screenshot(studio.app, "studio", "quick-bar-project-picker-light", page);
  await picker.getByLabel("搜索项目").press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(quick).toBeVisible();
  await screenshot(studio.app, "stage-10", "S10-quick-bar", page);
  await quick.getByLabel("快速新任务").press("Control+Enter");
  await expect(quick).toBeVisible();
  await quick.getByRole("button", { name: "放进待办" }).click();
  await expect(quick).toHaveCount(0);
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.tasks.find((t) => t.title === "校验掉落表 #1")).toMatchObject({ workspaceId: beta!.id, topicId: battle.id, column: "todo" });
});

test("编辑专题 sets its 常用项目, which the new-task page then picks with the topic (2026-10-29)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const [, beta] = await registerWorkspaces(studio, ["alpha", "beta"]);
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "数值" });
  await page.getByTestId("scope-topic-数值").click({ button: "right" });
  await page.getByTestId("edit-topic-item").click();
  const dialog = page.getByTestId("edit-topic");
  const row = dialog.getByTestId("edit-topic-projects");
  await expect(row.getByRole("button", { name: "beta" })).toHaveAttribute("aria-pressed", "false");
  await row.getByRole("button", { name: "beta" }).click();
  await expect(row.getByRole("button", { name: "beta" })).toHaveAttribute("aria-pressed", "true");
  await screenshot(studio.app, "studio", "edit-topic-projects-light", page);
  await dialog.getByTestId("edit-topic-save").click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).topics.find((t) => t.id === topic.id)?.workspaceIds).toEqual([beta!.id]);

  // In the topic's scope, the new task starts in its one project.
  await page.getByTestId("scope-topic-数值").click();
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expectDraftTopic(page, "数值");
  await expectDraftProject(page, "beta");
});

test("切换项目后同一帧打开专题搜索，焦点留在新弹窗且 Esc 正常关闭", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const [workspace] = await registerWorkspaces(studio, ["alpha"]);
  const scope = await studio.api<Topic>("POST", "/api/topics", { title: "任务验收", workspaceIds: [workspace!.id] });
  const lanes = [{ id: "fallback", profileId: "codex-mock", model: null, behaviorIds: [], isFallback: true }];
  await studio.api("PUT", "/api/settings", { routingConfig: { behaviors: [], defaultGroupId: null, groups: [{ id: "verify", name: "验收组", lanes }] } });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("draft-project-pick").click();
  const search = page.getByTestId("choice-picker").getByLabel("搜索项目");
  await search.fill("alpha");
  // Open the next picker after React removes the first portal but before the next animation frame.
  await search.evaluate(input => {
    const observer = new MutationObserver(() => {
      if (input.isConnected) return;
      observer.disconnect();
      document.querySelector<HTMLButtonElement>('[data-testid="draft-topic-pick"]')!.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await search.press("Enter");
  const topic = page.getByTestId("choice-picker").getByLabel("搜索专题");
  await expect(topic).toBeVisible();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(topic).toBeFocused();
  await screenshot(studio.app, "studio", "new-task-topic-focus-after-project", page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("choice-picker")).toHaveCount(0);
  await expectDraftProject(page, "alpha");
  await expect(page.getByLabel("第一句话")).toBeFocused();
  await pickDraftTopic(page, scope.title);
  await page.getByTestId("draft-lead").check();
  const routing = page.getByRole("button", { name: /^主控派工组/ });
  await routing.click();
  await expect(page.getByLabel("搜索派工组")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(routing).toBeFocused();
  await routing.click();
  await page.getByRole("option", { name: "验收组" }).click();
  await expect(routing).toContainText("验收组");
  await expect(page.getByLabel("第一句话")).toBeFocused();
});

test("project pill opens a search over every project: typing filters, Enter picks", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const names = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "BattleConfig", "battle-sim"];
  await registerWorkspaces(studio, names);
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const projectPick = page.getByTestId("draft-project-pick");
  await projectPick.click();
  const picker = page.getByTestId("choice-picker");
  await expect(picker.getByLabel("搜索项目")).toBeFocused();
  await expect(picker.locator(".choice-picker-h")).toHaveText(["全部"]);
  await expect(picker.getByRole("option")).toHaveCount(names.length + 1);
  await picker.getByLabel("搜索项目").pressSequentially("battle");
  const options = picker.getByRole("option");
  await expect(options).toHaveCount(2);
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await picker.getByLabel("搜索项目").press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  const second = (await options.nth(1).locator(".choice-name").textContent())!;
  expect(["BattleConfig", "battle-sim"]).toContain(second);
  await screenshot(studio.app, "studio", "newtask-more-picker-light", page);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(studio.app, "studio", "newtask-more-picker-dark", page);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await picker.getByLabel("搜索项目").press("Enter");
  await expect(picker).toHaveCount(0);
  // The one picked shows on the pill, and the page says where the task runs.
  await expectDraftProject(page, second);
  await expect(page.getByTestId("scope-hint")).toContainText(`在 ${second} 里运行`);
  // Typing while the pill has the focus opens the search with that letter; Esc closes it and keeps the pick.
  await projectPick.focus();
  await page.keyboard.press("z");
  await expect(picker.getByLabel("搜索项目")).toHaveValue("z");
  await expect(picker.getByRole("option")).toHaveCount(1);
  await expect(picker.getByRole("option")).toContainText("zeta");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(page.getByText("要推进什么？")).toBeVisible();
  await expectDraftProject(page, second);
});

test("@ in the first sentence refers to a task (and its sessions) without changing the task's project (2026-10-29)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const [alpha] = await registerWorkspaces(studio, ["alpha", "beta"]);
  const { task: ref } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "冰冻炮迭代复核", workspaceId: alpha!.id, firstSession: { profileId: "codex-mock", text: "数值对比" } });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const text = page.getByLabel("第一句话");
  await text.pressSequentially("按 @冰");
  const suggest = page.getByTestId("suggest");
  await expect(suggest.locator(".suggest-h").first()).toHaveText("任务");
  await expect(suggest.getByRole("option").first()).toContainText("冰冻炮迭代复核");
  // The task's session is listed under it.
  await expect(suggest.locator("button.sub")).toHaveCount(1);
  await expect(suggest.locator("button.sub")).toContainText("└ 会话");
  // No project picked: no files yet.
  await expect(suggest.getByText("找文件…")).toHaveCount(0);
  await screenshot(studio.app, "studio", "newtask-at-task-light", page);
  await text.press("Enter");
  await expect(text).toHaveText("按 @冰冻炮迭代复核 ");
  // The task's project was not picked by it.
  await expectDraftProject(page, "不选");
  // Projects are offered too; picking one keeps it in the text only.
  await text.pressSequentially("的结论改 @be");
  await expect(suggest.getByRole("option", { name: /beta/ })).toBeVisible();
  await text.press("Enter");
  await expect(text).toHaveText("按 @冰冻炮迭代复核 的结论改 @beta ");
  await expectDraftProject(page, "不选");
  await text.press("Enter");

  // The first message says which task and project the names are; the bubble colours them.
  await expect(page.getByTestId("msg-agent")).toContainText("MOCK: 按 @冰冻炮迭代复核", { timeout: 30_000 });
  const bubble = page.getByTestId("msg-user").first();
  await expect(bubble.getByTestId("msg-mention")).toHaveText(["@冰冻炮迭代复核", "@beta"]);
  await expect(bubble.getByTestId("msg-mention-brief")).toHaveAttribute("title", new RegExp(`AMO 任务 ${ref.id}`));
  await screenshot(studio.app, "studio", "chat-mention-links", page);
  await bubble.getByRole("button", { name: "@beta" }).click();
  await expect(page.locator(".board")).toBeVisible();
  await expect(page.locator(".nav-scope-row[aria-current=true]")).toContainText("beta");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const made = state.tasks.find((t) => t.id !== ref.id)!;
  expect(made.workspaceId).toBe((await studio.api<StudioSettings>("GET", "/api/settings")).commonWorkspace.id);
});

test("专题提及打开对应画布", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await studio.api<Topic>("POST", "/api/topics", { title: "联调专题", workspaceIds: [] });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const text = page.getByLabel("第一句话");
  await text.pressSequentially("查看 @联调");
  await page.getByTestId("suggest").getByRole("option", { name: /联调专题/ }).click();
  await text.press("Enter");
  await page.getByTestId("msg-user").getByRole("button", { name: "@联调专题" }).click();
  await expect(page.getByTestId("canvas-world")).toBeVisible();
  await expect(page.locator(".nav-scope-row[aria-current=true]")).toContainText("联调专题");
});

test("@派工组 stays bound when a filed first message starts automatically", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const lanes = [{ id: "fallback", profileId: "codex-mock", model: null, behaviorIds: [], isFallback: true }];
  await studio.api("PUT", "/api/settings", { routingConfig: { behaviors: [], defaultGroupId: null, groups: [{ id: "later", name: "待办复查", lanes }] } });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByLabel("第一句话").pressSequentially("晚点复查 @派工组");
  await page.getByRole("option", { name: /待办复查/ }).click();
  await page.getByTestId("draft-file").click();
  await page.getByTestId("column-todo").getByTestId("task-card").first().click();
  await expect(page.getByTestId("task-first-message")).not.toContainText("session_routes");
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/sessions"));
  await page.getByRole("button", { name: "开始新会话" }).click();
  const text = (await posted).postDataJSON().text;
  expect(text).toContain("晚点复查 @派工组·待办复查");
  expect(text).toContain('子会话派工组（仅本条消息） "later"');
  expect((await posted).postDataJSON().text).toContain('子会话派工组（仅本条消息） "later"');
});

test("@派工组 quick start attaches a stable group to the first message", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const lanes = [{ id: "fallback", profileId: "codex-mock", model: null, behaviorIds: [], isFallback: true }];
  await studio.api("PUT", "/api/settings", { routingConfig: { behaviors: [], defaultGroupId: "daily", groups: [{ id: "daily", name: "团队默认", lanes }, { id: "triage", name: "问题排查", lanes }] } });
  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  const text = quick.getByRole("textbox", { name: "快速新任务", exact: true });
  await text.pressSequentially("复核修复 @派工组");
  await quick.getByRole("option", { name: /问题排查/ }).click();
  await expect(text.locator(".mention-token")).toHaveText("@派工组·问题排查");
  await screenshot(studio.app, "studio", "quick-start-routing", page);
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/tasks"));
  await text.press("Enter");
  expect((await posted).postDataJSON().firstSession.text).toContain('子会话派工组（仅本条消息） "triage"');
  await expect(page.getByTestId("msg-user").first().getByTestId("msg-mention")).toHaveText("@派工组·问题排查");
});

test("@派工组 on the new-task page survives leaving the page and goes with the first message", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const lanes = [{ id: "fallback", profileId: "codex-mock", model: null, behaviorIds: [], isFallback: true }];
  await studio.api("PUT", "/api/settings", { routingConfig: { behaviors: [], defaultGroupId: null, groups: [{ id: "triage", name: "问题排查", lanes }] } });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const text = page.getByLabel("第一句话");
  await text.pressSequentially("先查原因 @排查");
  await expect(page.getByTestId("suggest").locator('[data-kind="routing"]')).toHaveCount(1);
  await text.press("Enter");
  const tag = "派工组·问题排查";
  await expect(text).toHaveText(`先查原因 @${tag} `);
  await screenshot(studio.app, "studio", "newtask-routing-mention", page);
  // Back to the board and in again: the pick is kept with the draft.
  await page.getByRole("button", { name: "返回看板" }).click();
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(text).toHaveText(`先查原因 @${tag} `);
  await text.press("End");
  const posted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/api/tasks"));
  await text.press("Enter");
  const body = (await posted).postDataJSON();
  expect(body.firstSession).not.toHaveProperty("subsessions");
  expect(body.firstSession.text).toContain('子会话派工组（仅本条消息） "triage"');
  await expect(page.getByTestId("msg-agent")).toContainText(`MOCK: 先查原因 @${tag}`, { timeout: 30_000 });
  const bubble = page.getByTestId("msg-user").first();
  await expect(bubble.getByTestId("msg-mention")).toHaveText([`@${tag}`]);
  await expect(bubble.getByTestId("msg-mention-brief")).toHaveAttribute("title", /session_routes/);
});

test("设置 → 默认路径: 选择文件夹 starts there when adding a project (2026-10-17, in place of 默认项目)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const root = studio.workspace("projects");
  const game = studio.workspace("game");

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "项目与目录");
  await expect(dialog.getByRole("radiogroup", { name: "默认项目" })).toHaveCount(0);
  const field = dialog.getByRole("textbox", { name: "默认路径" });
  await expect(field).toHaveValue("");
  await field.fill(root);
  await dialog.getByRole("region", { name: "默认路径" }).getByRole("button", { name: "保存" }).click();
  await screenshot(studio.app, "stage-16", "S16-A-default-folder", page);
  await page.keyboard.press("Escape");

  // Adding a project: Studio's own picker (2026-10-25) starts at the default path; a folder made and one renamed
  // there; the folder picked becomes the project.
  mkdirSync(join(root, "old"));
  await page.getByRole("button", { name: "+ 添加项目" }).click();
  const createProject = page.getByRole("dialog", { name: "新建项目" });
  const associate = createProject.getByRole("button", { name: "关联电脑上的文件夹" });
  const projectName = createProject.getByRole("textbox", { name: "项目名称" });
  const save = createProject.getByRole("button", { name: "保存" });
  await projectName.fill("游戏客户端");
  await associate.click();
  const picker = page.getByRole("dialog", { name: "选择文件夹" });
  await expect(picker.getByRole("textbox", { name: "路径" })).toHaveValue(root);
  await expect(picker.getByRole("group", { name: "磁盘" }).getByRole("button", { name: root.slice(0, 2).toUpperCase() })).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "+ 新建文件夹" }).click();
  await picker.getByRole("textbox", { name: "新文件夹的名字" }).fill("游戏");
  await picker.getByRole("textbox", { name: "新文件夹的名字" }).press("Enter");
  await expect(picker.getByRole("option", { name: "游戏" })).toHaveAttribute("aria-selected", "true");
  expect(existsSync(join(root, "游戏"))).toBe(true);
  await picker.getByRole("option", { name: "old" }).click();
  await picker.getByRole("listbox", { name: "文件夹" }).press("F2");
  await picker.getByRole("textbox", { name: "新名字" }).fill("client");
  await picker.getByRole("textbox", { name: "新名字" }).press("Enter");
  await expect(picker.getByRole("option", { name: "client" })).toHaveAttribute("aria-selected", "true");
  expect(existsSync(join(root, "client")) && !existsSync(join(root, "old"))).toBe(true);
  // A network path is never opened.
  await picker.getByRole("textbox", { name: "路径" }).fill("\\\\nas.example\\share");
  await picker.getByRole("textbox", { name: "路径" }).press("Enter");
  await expect(picker.getByRole("alert")).toContainText("网络路径");
  await picker.getByRole("option", { name: "游戏" }).click();
  await screenshot(studio.app, "stage-16", "S16-A-folder-picker", page);
  await picker.getByRole("button", { name: "选择「游戏」" }).click();
  await expect(picker).toHaveCount(0);
  await expect(createProject).toContainText(join(root, "游戏"));
  await expect(projectName).toHaveValue("游戏客户端");
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).workspaces.some((w) => w.path === join(root, "游戏"))).toBe(false);
  await screenshot(studio.app, "studio", "create-project-folder-linked", page);
  await save.click();
  await expect(page.getByTestId("scope-ws-游戏客户端")).toHaveAttribute("aria-current", "true");
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).workspaces.find((w) => w.name === "游戏客户端")?.path).toBe(join(root, "游戏"));

  // A path typed in; no way to the system dialog (it hung again, 2026-10-25).
  await page.getByRole("button", { name: "添加项目", exact: true }).click();
  await associate.click();
  await expect(picker.getByRole("button", { name: "用系统对话框…" })).toHaveCount(0);
  await picker.getByRole("textbox", { name: "路径" }).fill(game);
  await picker.getByRole("textbox", { name: "路径" }).press("Enter");
  await expect(picker.getByRole("textbox", { name: "路径" })).toHaveValue(game);
  await picker.getByRole("button", { name: "选择这个文件夹" }).click();
  await expect(projectName).toHaveValue("game");
  await save.click();
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).workspaces.some((w) => w.path === game)).toBe(true);

  // Cleared: from beside the folder picked last.
  await page.getByRole("button", { name: "设置" }).click();
  await selectSettingsPage(dialog, "项目与目录");
  await expect(field).toHaveValue(root);
  await dialog.getByRole("region", { name: "默认路径" }).getByRole("button", { name: "清除" }).click();
  await expect(field).toHaveValue("");
});
