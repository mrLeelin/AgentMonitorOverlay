import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, StudioWorktreeEntry, Task, Workspace } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function withWindowsFileLock(path: string, share: "Read" | "None", check: () => Promise<void>) {
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    "$file = [IO.File]::Open($env:AMO_TEST_LOCKED_FILE, 'Open', 'Read', $env:AMO_TEST_FILE_SHARE)",
    "try { [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }",
  ].join("; ")], { env: { ...process.env, AMO_TEST_LOCKED_FILE: path, AMO_TEST_FILE_SHARE: share }, windowsHide: true });
  const closed = once(holder, "close");
  try {
    const received = await Promise.race([once(holder.stdout, "data"), closed]);
    expect(String(received[0]).trim()).toBe("locked");
    await check();
  } finally {
    holder.stdin.end();
    await closed;
  }
}

test("工作树管理列出真实目录，释放后可手动删除，Git 状态变化时阻止删除", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const repo = studio.workspace("worktree-demo");
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "original\n", "utf8");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-m", "baseline");
  const external = join(dirname(repo), "outside-amo");
  git(repo, "worktree", "add", "--detach", "--", external, "HEAD");
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "工作树测试项目" });
  const title = "独立工作树验证";
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: workspace.id, worktree: {}, firstSession: { profileId: "codex-mock", text: "核对测试工作树" },
  });
  const list = () => studio!.api<StudioWorktreeEntry[]>("GET", "/api/worktrees");
  const entries = await list();
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  expect(entry).toMatchObject({ name: title, kind: "task", state: "using", releasedAt: null });
  expect(existsSync(entry.path)).toBe(true);
  await expect(studio.api("DELETE", `/api/worktrees/${entry.id}`)).rejects.toThrow(/仍在使用/);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "工作树管理");
  const row = settings.getByRole("row").filter({ hasText: title });
  const remove = row.getByRole("button", { name: `删除 ${title}`, exact: true });
  await expect(row).toContainText("尚未释放");
  await remove.click();
  const occupied = page.getByRole("alertdialog", { name: "强制删除工作树？", exact: true });
  await expect(occupied).toContainText("会话");
  await expect(occupied.getByRole("button", { name: "确认删除", exact: true })).toHaveCount(0);
  await expect(occupied.getByRole("button", { name: "强制删除", exact: true })).toBeEnabled();
  await screenshot(app, "studio", "worktree-management-force-occupied", page);
  await occupied.getByRole("button", { name: "取消", exact: true }).click();
  expect(existsSync(entry.path)).toBe(true);

  const readSession = async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((item) => item.id === session.id);
  await expect.poll(async () => (await readSession())?.status).toMatch(/idle|completed/);
  await studio.api("POST", `/api/tasks/${task.id}/archive`);
  const archivedAt = (await readSession())?.archivedAt;
  expect(archivedAt).toBeTruthy();
  await settings.getByRole("button", { name: "刷新状态", exact: true }).click();
  await expect(row).toContainText("可删除");
  const firstRelease = (await list())[0]?.releasedAt;
  expect(Date.parse(firstRelease!)).toBeGreaterThanOrEqual(Date.parse(archivedAt!));
  await expect(row.locator("time")).toHaveAttribute("datetime", firstRelease!);
  await screenshot(app, "studio", "worktree-management-released", page);

  git(entry.path, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "--allow-empty", "-m", "detached change");
  const saved = git(entry.path, "rev-parse", "HEAD");
  expect((await list())[0]?.state).toBe("unmerged");
  await expect(studio.api("DELETE", `/api/worktrees/${entry.id}`)).rejects.toThrow(/未找到包含当前提交/);
  git(repo, "branch", "saved-worktree", saved);
  await settings.getByRole("button", { name: "刷新状态", exact: true }).click();
  await expect(row).toContainText("可删除");

  await remove.click();
  const confirm = page.getByRole("alertdialog", { name: "删除工作树？" });
  await expect(confirm).toContainText(entry.path);
  const localFile = join(entry.path, "late-local.txt");
  writeFileSync(localFile, "keep this change\n", "utf8");
  await confirm.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(occupied.getByRole("alert")).toContainText("未提交");
  await expect(occupied.getByRole("button", { name: "强制删除", exact: true })).toBeEnabled();
  await screenshot(app, "studio", "worktree-management-force-dirty", page);
  await occupied.getByRole("button", { name: "取消", exact: true }).click();
  expect(existsSync(localFile)).toBe(true);
  await expect(row).toContainText("有本地改动");
  unlinkSync(localFile);
  await settings.getByRole("button", { name: "刷新状态", exact: true }).click();
  await expect(row).toContainText("可删除");
  await remove.click();
  await confirm.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(existsSync(entry.path)).toBe(false);
  expect(existsSync(external)).toBe(true);
  expect(existsSync(join(repo, "tracked.txt"))).toBe(true);
  expect(git(repo, "branch", "--list", "main")).toContain("main");
  expect(git(repo, "rev-parse", "refs/heads/saved-worktree")).toBe(saved);
  expect((await readSession())?.archivedAt).toBe(archivedAt);

  const second = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "保留释放时间", workspaceId: workspace.id, worktree: { sparse: false }, firstSession: { profileId: "codex-mock", text: "第二个工作树" },
  });
  const secondSession = async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((item) => item.id === second.session.id);
  await expect.poll(async () => (await secondSession())?.status).toMatch(/idle|completed/);
  await studio.api("POST", `/api/tasks/${second.task.id}/archive`);
  const secondArchived = (await secondSession())?.archivedAt;
  expect(secondArchived).toBeTruthy();
  await expect.poll(async () => (await list())[0]?.state).toBe("ready");
  const released = (await list())[0]?.releasedAt;
  expect(Date.parse(released!)).toBeGreaterThanOrEqual(Date.parse(secondArchived!));
  await studio.api("POST", "/api/data/purge", { kind: "session", id: second.session.id });
  expect(await secondSession()).toBeUndefined();
  expect(await list()).toEqual([expect.objectContaining({ name: "保留释放时间", releasedAt: released, state: "ready" })]);
  if (process.platform === "win32") {
    const [remaining] = await list();
    await settings.getByRole("button", { name: "刷新状态", exact: true }).click();
    const secondRow = settings.getByRole("row").filter({ hasText: "保留释放时间" });
    const removeSecond = secondRow.getByRole("button", { name: "删除 保留释放时间", exact: true });
    await withWindowsFileLock(join(remaining!.path, "tracked.txt"), "Read", async () => {
      await removeSecond.click();
      await confirm.getByRole("button", { name: "确认删除", exact: true }).click();
      await expect(occupied.getByRole("alert")).toContainText("无法删除工作树");
      expect(existsSync(remaining!.path)).toBe(true);
      await occupied.getByRole("button", { name: "取消", exact: true }).click();
    });
    await settings.getByRole("button", { name: "刷新状态", exact: true }).click();
    await removeSecond.click();
    await expect(occupied).toContainText("目录里还有文件");
    await occupied.getByRole("button", { name: "强制删除", exact: true }).click();
    await expect(secondRow).toHaveCount(0);
    expect(existsSync(remaining!.path)).toBe(false);
  }
});

test("可以强制删除正在使用、含本地改动且被 Git 锁定的工作树，并保留独立提交", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const repo = studio.workspace("force-worktree-demo");
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "tracked.txt"), "original\n", "utf8");
  git(repo, "add", "tracked.txt");
  git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-m", "baseline");
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "强制删除测试项目" });
  const title = "待强制删除";
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
    title, workspaceId: workspace.id, worktree: {}, firstSession: { profileId: "codex-mock", text: "验证强制删除" },
  });
  const [entry] = await studio.api<StudioWorktreeEntry[]>("GET", "/api/worktrees");
  expect(entry).toMatchObject({ state: "using" });
  const tree = entry!;
  git(tree.path, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "--allow-empty", "-m", "detached change");
  const detachedHead = git(tree.path, "rev-parse", "HEAD");
  writeFileSync(join(tree.path, "tracked.txt"), "uncommitted\n", "utf8");
  writeFileSync(join(tree.path, "local.txt"), "local\n", "utf8");
  git(repo, "worktree", "lock", "--", tree.path);
  await expect(studio.api("DELETE", `/api/worktrees/${tree.id}`)).rejects.toThrow(/仍在使用/);
  await expect(studio.api("DELETE", `/api/worktrees/${tree.id}?force=true`)).rejects.toThrow(/请确认/);
  await expect(studio.api("DELETE", `/api/worktrees/${tree.id}?force=true&head=${tree.head}`)).rejects.toThrow(/提交已变化/);
  await expect(studio.api("DELETE", `/api/worktrees/${tree.id}?force=true&background=true&head=${tree.head}`)).rejects.toThrow(/提交已变化/);
  expect(existsSync(join(tree.path, "local.txt"))).toBe(true);

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "工作树管理");
  const row = settings.getByRole("row").filter({ hasText: title });
  await row.getByRole("button", { name: `删除 ${title}`, exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "强制删除工作树？", exact: true });
  await expect(confirm).toContainText("仍在使用");
  await expect(confirm).toContainText("未提交的改动");
  if (process.platform === "win32") {
    await withWindowsFileLock(join(tree.path, "local.txt"), "None", async () => {
      const statusRoute = "**/api/worktrees/removals";
      // Hold the first status read so even a fast Git failure cannot race the pending-state screenshot.
      let releaseStatus = () => {};
      const statusGate = new Promise<void>((resolve) => { releaseStatus = resolve; });
      await page.route(statusRoute, async (route) => { await statusGate; await route.continue(); });
      try {
        await confirm.getByRole("button", { name: "强制删除", exact: true }).click();
        await expect(confirm).toHaveCount(0);
        await expect(row).toContainText("后台删除中");
        await expect(row.getByRole("button", { name: `删除 ${title}`, exact: true })).toBeDisabled();
        await screenshot(studio!.app, "studio", "worktree-management-background-removing", page);
      } finally {
        releaseStatus();
        await page.unroute(statusRoute);
      }
      await expect(row).toContainText("删除失败");
      expect(existsSync(join(tree.path, "local.txt"))).toBe(true);
      await screenshot(studio!.app, "studio", "worktree-management-background-failed", page);
      await selectSettingsPage(settings, "数据管理");
      await selectSettingsPage(settings, "工作树管理");
      await row.getByRole("button", { name: `重试删除 ${title}`, exact: true }).click();
      await expect(confirm.getByRole("alert")).toContainText("无法删除工作树");
      await expect(confirm).toContainText("目录里还有文件");
    });
  }
  await confirm.getByRole("button", { name: "强制删除", exact: true }).click();
  await expect(settings.getByRole("status").filter({ hasText: `已删除工作树「${title}」` })).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(existsSync(tree.path)).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(git(repo, "rev-parse", `refs/amo/removed-worktrees/${tree.id}/${detachedHead}`)).toBe(detachedHead);
  expect(git(repo, "rev-parse", "main")).toBe(tree.head);
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find((item) => item.id === session.id)).toBeDefined();
});

test("工作树设置支持全局配置、高级选项、项目级覆盖与自动建分支", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const repo = studio.workspace("worktree-settings-demo");
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "readme.md"), "hello\n", "utf8");
  git(repo, "add", "readme.md");
  git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-m", "init");
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "AmoStudio" });

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "工作树管理");
  await settings.getByRole("tab", { name: "工作树设置", exact: true }).click();
  const panel = settings.getByTestId("worktree-settings-panel");
  await expect(panel).toBeVisible();

  // Expand both advanced sections and adjust branch prefix + cleanup toggles.
  const advancedButtons = panel.getByRole("button", { name: /高级/ });
  await advancedButtons.nth(0).click();
  await advancedButtons.nth(1).click();
  await panel.getByLabel("子模块").selectOption("recursive");
  await panel.getByLabel("分支前缀").fill("t3");
  await panel.getByLabel("分支前缀").press("Enter");
  await panel.getByLabel("删除会话时删除工作树").check();
  await panel.getByLabel("删除已合并的工作树").check();
  await panel.getByLabel("删除不活跃的工作树").check();
  await panel.getByLabel("删除已搞定会话的工作树").check();
  await panel.getByLabel("删除无改动的工作树").check();
  await screenshot(app, "studio", "worktree-settings-global", page);

  // Switch scope to specific project and verify project override UI.
  await panel.getByLabel("设置应用于").selectOption(workspace.id);
  await expect(panel.getByLabel("工作树位置")).toHaveCount(0);
  await expect(panel.getByLabel("自动清理工作树")).toBeVisible();
  await panel.getByLabel("自动清理工作树").selectOption("disabled");
  await screenshot(app, "studio", "worktree-settings-project", page);

  // Verify a newly created task worktree uses the configured branch prefix.
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "Add search bar",
    workspaceId: workspace.id,
    worktree: {},
    firstSession: { profileId: "codex-mock", text: "Add search bar" },
  });
  const entries = await studio.api<StudioWorktreeEntry[]>("GET", "/api/worktrees");
  expect(entries).toHaveLength(1);
  expect(entries[0]?.branch).toBe("t3/add-search-bar");
});

test("项目级共享树在顶栏、项目右键、编辑项目与设置页可见且支持一键跳转", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const repo = studio.workspace("shared-tree-demo");
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "readme.md"), "shared\n", "utf8");
  git(repo, "add", "readme.md");
  git(repo, "-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-m", "init");
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "JellybeanDemo" });
  const topic = await studio.api<{ id: string }>("POST", "/api/topics", { title: "MergeGame" });
  const title = "合成小棋盘｜总主控";
  const { task } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local",
    firstSession: { profileId: "codex-mock", text: "核对项目共享树" },
  });

  await expect.poll(async () => (await studio!.api<StudioWorktreeEntry[]>("GET", `/api/worktrees?workspaceId=${workspace.id}`)).length).toBe(1);
  const [shared] = await studio.api<StudioWorktreeEntry[]>("GET", `/api/worktrees?workspaceId=${workspace.id}`);
  expect(shared).toMatchObject({ kind: "lead", workspaceId: workspace.id, taskId: task.id });

  // 切换到该项目后，顶栏项目名旁出现「共享树 · 1」胶囊，点击展开浮层。
  const projectBtn = page.locator("button.nav-scope-row").filter({ hasText: "JellybeanDemo" });
  await projectBtn.click();
  const pill = page.getByTestId("topbar-shared-trees");
  await expect(pill).toBeVisible();
  await expect(pill).toContainText("共享树 · 1");
  await pill.click();
  const popover = page.getByTestId("topbar-shared-trees-popover");
  await expect(popover).toBeVisible();
  await expect(popover).toContainText(title);
  await expect(popover).toContainText(shared!.path);
  await screenshot(app, "studio", "shared-tree-topbar-popover", page);

  // 点击浮层「工作树管理 ↗」直接打开设置页并预选该项目，顶部高亮展示「项目级共享树」。
  await popover.getByTestId("shared-trees-open-settings").click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const sharedSection = settings.getByTestId("worktree-shared-section");
  await expect(sharedSection).toBeVisible();
  await expect(sharedSection).toContainText("JellybeanDemo");
  await expect(sharedSection).toContainText(title);
  await expect(settings.getByLabel("按项目筛选")).toHaveValue(workspace.id);
  await screenshot(app, "studio", "shared-tree-settings-grouped", page);

  // 点击「跳到任务 →」关闭设置并导航到主控任务页。
  await sharedSection.getByRole("button", { name: "跳到任务 →", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByTestId("task-title")).toContainText(title);

  // 左栏右键项目菜单出现共享树快捷项，编辑项目弹窗展示本项目共享树摘要。
  await projectBtn.click({ button: "right" });
  await expect(page.getByTestId("project-open-shared-tree")).toBeVisible();
  await expect(page.getByTestId("project-manage-shared-trees")).toContainText("查看项目共享树（1）");
  await page.getByTestId("edit-project-item").click();
  const editDialog = page.getByTestId("edit-project");
  await expect(editDialog.getByTestId("edit-project-shared-trees")).toBeVisible();
  await expect(editDialog.getByTestId("edit-project-shared-trees")).toContainText(shared!.path);
  await screenshot(app, "studio", "shared-tree-edit-project", page);
});
