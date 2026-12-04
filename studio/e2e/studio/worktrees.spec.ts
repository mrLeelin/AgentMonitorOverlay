import { execFileSync } from "node:child_process";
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
  const occupied = page.getByRole("dialog", { name: "工作树正在使用", exact: true });
  await expect(occupied).toContainText("会话");
  await expect(occupied.getByRole("button", { name: "确认删除", exact: true })).toHaveCount(0);
  await screenshot(app, "studio", "worktree-management-occupied", page);
  await occupied.getByRole("button", { name: "我知道了", exact: true }).click();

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
  await expect(settings.getByRole("alert")).toContainText("未提交");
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
    title: "保留释放时间", workspaceId: workspace.id, worktree: {}, firstSession: { profileId: "codex-mock", text: "第二个工作树" },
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
});
