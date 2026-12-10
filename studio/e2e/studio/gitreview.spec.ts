import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { GitReviewComment, Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, windowState, type Studio, confirmBookmarkNote } from "../support/studio.js";

// S11-D acceptance: a project under git → Review from the task page → file list and both diff views → a comment on
// a line → 复制注释 (2026-10-23, in place of 发给会话: the person pastes them where the work goes on). The window is
// reused per project; folders without git cannot be reviewed.

let studio: Studio | undefined;
const copied = () => studio!.app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied?.at(-1) ?? "");

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=AMO Test", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true });

/** A repository with a feature branch (one commit) and working changes: a modified CRLF file, a deleted and an untracked one. */
function makeRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, "drop.lua"), ["local M = {}", "M.rate = 0.1", "M.boss = 'Lv20'", "M.items = { 'sword', 'shield' }", "M.gold = 100", "M.exp = 50", "M.limit = 3", "M.note = 'base'", "return M", ""].join("\r\n"));
  writeFileSync(join(dir, "old.txt"), "to be removed\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "feature.lua"), "return { on = true }\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "feature");
  writeFileSync(join(dir, "drop.lua"), ["local M = {}", "M.rate = 0.25", "M.items = { 'sword', 'shield' }", "M.gold = 100", "M.exp = 50", "M.limit = 3", "M.note = 'base'", "return M", "-- tuned", ""].join("\r\n"));
  git(dir, "rm", "-q", "old.txt");
  writeFileSync(join(dir, "notes.md"), "# 调整说明\n\n概率提高\n");
}

test("Review follows the active session's worktree", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const repo = studio.workspace("review-repo");
  const dir = join(repo, "Game");
  mkdirSync(dir);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "tracked.txt"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "base");
  writeFileSync(join(dir, "main-only.txt"), "main checkout\n");
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
    title: "工作树 Review", workspaceId: ws.id, worktree: { sparse: false },
    firstSession: { profileId: "codex-mock", text: "开始" },
  });
  expect(session.cwd).toBeTruthy();
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "history.txt"), "committed in worktree\n");
  git(cwd, "add", "history.txt");
  git(cwd, "commit", "-qm", "worktree history");
  writeFileSync(join(cwd, "worktree-only.txt"), "worktree checkout\n");
  await studio.api("POST", `/api/workspaces/${ws.id}/review-comments`, {
    range: "working", path: "main-only.txt", side: "new", line: 1, note: "主工作区批注",
  });
  await page.getByTestId("task-card").filter({ hasText: "工作树 Review" }).click();
  await expect(page.getByTestId("session-worktree")).toBeVisible();
  const sessionChanges = page.getByTestId("task-session-changes");
  await expect(sessionChanges).toHaveAttribute("title", /当前会话没有已记录的文件改动.*工作树/);
  const opened = app.waitForEvent("window");
  await sessionChanges.click();
  const review = await opened;
  await expect(review.getByRole("button", { name: "工作树改动" })).toHaveAttribute("aria-pressed", "true");
  await expect(review.getByTestId("review-file")).toHaveText([/worktree-only\.txt/]);
  await expect(review.locator(".gr-line.add")).toContainText("worktree checkout");
  await page.getByTestId("task-review").click();
  await expect(review.getByTestId("review-file")).toHaveText([/worktree-only\.txt/]);
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 0 条");
  await screenshot(app, "studio", "review-session-worktree", review, "review");

  await review.locator('[data-line="new:1"]').getByTestId("add-comment").click();
  await review.getByTestId("comment-draft").getByLabel("批注内容").fill("工作树批注");
  await review.getByTestId("comment-draft").getByRole("button", { name: "保存" }).click();
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 1 条");
  await review.getByTestId("review-copy").click();
  await expect.poll(copied).toContain("工作树批注");
  expect(await copied()).not.toContain("主工作区批注");
  const projectComments = await studio.api<GitReviewComment[]>("GET", `/api/workspaces/${ws.id}/review-comments`);
  expect(projectComments).toMatchObject([{ note: "主工作区批注", state: "draft" }]);

  const viewerOpened = app.waitForEvent("window");
  await review.getByTestId("review-open-viewer").click();
  const viewer = await viewerOpened;
  await expect(viewer.getByTestId("viewer-code")).toContainText("worktree checkout");

  await review.getByTestId("review-history").click();
  const top = review.getByTestId("commit-row").first();
  await expect(top).toContainText("worktree history");
  const commitOpened = app.waitForEvent("window");
  await top.click();
  const commit = await commitOpened;
  await expect(commit.getByTestId("review-file")).toHaveText([/history\.txt/]);
  await expect(commit.locator(".gr-line.add")).toContainText("committed in worktree");
});

test("review a project's changes, comment a line and send it to the session", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("game");
  makeRepo(dir);
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const plain = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("plain") });
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "调整掉落",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "调掉落概率" },
  });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: 调掉落概率", { timeout: 30_000 });

  // Open from the task: a window of its own, off-screen and never focused in tests.
  const opened = app.waitForEvent("window");
  await page.getByTestId("task-review").click();
  const review = await opened;
  await review.waitForLoadState("domcontentloaded");
  expect(review.url()).toContain(`#review?workspace=${ws.id}&session=${session.id}`);
  await expect.poll(() => windowState(app, "review")).toMatchObject({ visible: true, onScreen: false, anyFocused: false });
  await expect(review.getByTestId("review-branch")).toHaveText("feature");

  // The window cannot be made narrower than the head's buttons need (2026-10-23): 历史 … 刷新 on one line, whole.
  const narrowed = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes("#review"))!;
    w.setSize(400, 700);
    return { size: w.getSize()[0], min: w.getMinimumSize()[0] };
  });
  expect(narrowed.min).toBeGreaterThan(400);
  expect(narrowed.size).toBe(narrowed.min);
  const refresh = await review.getByRole("button", { name: /刷新/ }).boundingBox();
  const history = await review.getByTestId("review-history").boundingBox();
  expect(refresh!.x + refresh!.width).toBeLessThanOrEqual(await review.evaluate(() => document.documentElement.clientWidth));
  expect(Math.abs(refresh!.y - history!.y)).toBeLessThan(4);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes("#review"))!.setSize(1280, 860));

  // 工作区改动: modified, deleted and untracked files with their counts.
  const files = review.getByTestId("review-file");
  await expect(files).toHaveCount(3);
  await expect(files.nth(0)).toContainText("drop.lua");
  await expect(files.nth(0)).toContainText("+2 −2");
  await expect(files.nth(1)).toContainText("notes.md");
  await expect(files.nth(2)).toContainText("old.txt");
  await expect(files.nth(2).getByRole("img", { name: "删除" })).toHaveText("−");
  await expect(files.nth(1).getByRole("img", { name: "未跟踪的新文件" })).toHaveText("+");

  // 只看改动 shows the hunk; 完整文件 the whole file with its deleted line in place.
  await expect(review.getByTestId("review-file-head")).toContainText("drop.lua");
  await expect(review.getByTestId("diff-hunk")).toHaveCount(1);
  await expect(review.locator('[data-line="new:2"]')).toContainText("M.rate = 0.25");
  await expect(review.locator('[data-line="old:3"]')).toContainText("M.boss = 'Lv20'");
  await review.getByRole("button", { name: "完整文件" }).click();
  await expect(review.getByTestId("diff-hunk")).toHaveCount(0);
  await expect(review.getByTestId("diff-line")).toHaveCount(11);

  // Comment the changed line; it shows under the line and can be edited.
  await review.locator('[data-line="new:2"]').hover();
  await review.locator('[data-line="new:2"]').getByTestId("add-comment").click();
  await review.getByTestId("comment-draft").getByLabel("批注内容").fill("概率太高，先改成 0.15");
  await review.getByTestId("comment-draft").getByRole("button", { name: "保存" }).click();
  const comments = review.getByTestId("review-comment");
  await expect(comments).toHaveCount(1);
  await expect(comments.first()).toContainText("概率太高");
  await comments.first().getByRole("button", { name: "编辑" }).click();
  await review.getByLabel("修改批注").fill("概率太高，先改成 0.15，再看留存");
  await review.getByRole("button", { name: "保存" }).click();
  await expect(comments.first()).toContainText("再看留存");
  // A second one on a deleted line, then j / n move between files and changes.
  await review.locator('[data-line="old:3"]').hover();
  await review.locator('[data-line="old:3"]').getByTestId("add-comment").click();
  await review.getByLabel("批注内容").fill("Boss 掉落为什么删掉");
  await review.getByLabel("批注内容").press("Control+Enter");
  await expect(comments).toHaveCount(2);
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 2 条");
  await expect(files.nth(0).locator(".gr-badge")).toHaveText("2");
  await screenshot(app, "stage-11", "S11-D-review-full", review, "review");
  await review.locator("body").press("n");
  await expect(review.locator(".gr-line.active")).toHaveCount(1);
  await review.locator("body").press("j");
  await expect(review.getByTestId("review-file-head")).toContainText("notes.md");
  await review.locator("body").press("k");
  await expect(review.getByTestId("review-file-head")).toContainText("drop.lua");
  await expect(review.getByTestId("diff-line")).toHaveCount(11);

  // Tab / Shift+Tab between the commented lines, round at the ends (2026-10-23).
  const activeLine = review.locator(".gr-line.active");
  await review.locator("body").press("Tab");
  await expect(activeLine).toHaveCount(1);
  const first = await activeLine.getAttribute("data-line");
  expect(["new:2", "old:3"]).toContain(first);
  const second = first === "new:2" ? "old:3" : "new:2";
  await review.locator("body").press("Tab");
  await expect(activeLine).toHaveAttribute("data-line", second);
  await review.locator("body").press("Tab");
  await expect(activeLine).toHaveAttribute("data-line", first!);
  await review.locator("body").press("Shift+Tab");
  await expect(activeLine).toHaveAttribute("data-line", second);
  // E cycles the three layouts and keeps comments on their lines.
  const layout = (name: string) => review.getByRole("group", { name: "版式" }).getByRole("button", { name });
  await review.locator("body").press("e");
  await expect(layout("左右对照")).toHaveAttribute("aria-pressed", "true");
  await review.locator("body").press("e");
  await expect(layout("Rider 对比")).toHaveAttribute("aria-pressed", "true");
  await expect(review.getByTestId("diff-rider").getByTestId("review-comment")).toHaveCount(2);
  await review.locator("body").press("e");
  await expect(layout("单栏")).toHaveAttribute("aria-pressed", "true");

  // q to 本分支全部: it adds the branch's commit.
  const range = (name: string) => review.getByRole("group", { name: "对比范围" }).getByRole("button", { name });
  await review.locator("body").press("q");
  await expect(range("本分支全部")).toHaveAttribute("aria-pressed", "true");
  await expect(files).toHaveCount(4);
  // r reads it again; q goes on to 已暂存 and round to 工作区改动.
  await review.locator("body").press("r");
  await expect(files).toHaveCount(4);
  await review.locator("body").press("q");
  await expect(range("已暂存")).toHaveAttribute("aria-pressed", "true");
  await review.locator("body").press("q");
  await expect(range("工作区改动")).toHaveAttribute("aria-pressed", "true");
  await review.locator("body").press("q");
  await expect(range("本分支全部")).toHaveAttribute("aria-pressed", "true");
  await expect(files).toHaveCount(4);
  await expect(files.filter({ hasText: "feature.lua" })).toHaveCount(1);
  await expect(review.getByTestId("review-branch")).toContainText("对比 main");
  await review.getByRole("button", { name: "只看改动" }).click();
  await screenshot(app, "stage-11", "S11-D-review-branch", review, "review");

  // 复制注释: no session to pick any more; the drafts as one text on the clipboard, then they leave the drafts.
  await expect(review.getByTestId("review-session")).toHaveCount(0);
  await review.getByTestId("review-copy").click();
  await expect(review.getByTestId("toast")).toContainText("已复制 2 条批注");
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 0 条");
  await expect(comments).toHaveCount(0);
  await review.getByText("显示已发送（2）").click();
  await expect(comments).toHaveCount(2);
  await expect.poll(copied).toContain("Git Review 批注");
  const summary = await copied();
  expect(summary).toContain("drop.lua:2");
  expect(summary).toContain("M.rate = 0.25");
  expect(summary).toContain("再看留存");
  expect(summary).toContain("drop.lua（旧版第 3 行，已删除）");

  // The task head opens the same window again (one per project), pointed at the session in front.
  const windows = app.windows().length;
  await page.getByTestId("task-review").click();
  await expect.poll(() => review.url()).toContain(`session=${session.id}`);
  expect(app.windows().length).toBe(windows);
  await review.close();
  await screenshot(app, "stage-11", "S11-D-sent", page);

  // The left column: a project under git offers Git Review, a plain folder does not.
  await page.getByTestId("scope-ws-plain").click({ button: "right" });
  const reviewItem = page.getByRole("menu", { name: "项目" }).getByRole("menuitem").filter({ hasText: "Git Review" });
  await expect(reviewItem).toHaveText("Git Review（不是 git 仓库）");
  await expect(reviewItem).toBeDisabled();
  await page.keyboard.press("Escape");
  const reopened = app.waitForEvent("window");
  await page.getByTestId("scope-ws-game").click({ button: "right" });
  await page.getByRole("menu", { name: "项目" }).getByRole("menuitem", { name: "Git Review" }).click();
  const fromProject = await reopened;
  expect(fromProject.url()).toContain(`#review?workspace=${ws.id}`);
  expect(fromProject.url()).not.toContain("session=");
  await expect(fromProject.getByTestId("review-file")).toHaveCount(3);

  // A plain folder: the Host says why.
  expect((await studio.api<{ repo: boolean; reason?: string }>("GET", `/api/workspaces/${plain.id}/git/status`)).reason).toBe("不是 git 仓库");
});

/** S12-A: a repository with nested folders, a C# file with a long name and a block comment, a deleted file. */
function makeNestedRepo(dir: string): { cs: string } {
  const cs = "Assets/Scripts/Player/PlayerInventoryControllerWithAVeryLongName.cs";
  const csLines = (name: string, slots: number, gold: boolean, tail: boolean) =>
    [
      "using System;",
      "/* Inventory rules:",
      "   public class NotCode {} stays a comment */",
      "public class PlayerInventory",
      "{",
      `    private const string Name = "${name}";`,
      `    public int Slots = ${slots};`,
      ...(gold ? ["    public int Gold = 0;"] : []),
      "    public void Clear() { }",
      ...(tail ? ["    // added"] : []),
      "}",
      "",
    ].join("\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  mkdirSync(join(dir, "Assets", "Scripts", "Player"), { recursive: true });
  mkdirSync(join(dir, "src", "game", "drop"), { recursive: true });
  writeFileSync(join(dir, cs), csLines("bag", 10, true, false));
  writeFileSync(join(dir, "src", "game", "drop", "table.lua"), "return { rate = 0.1 }\n");
  writeFileSync(join(dir, "README.md"), "# Game\n");
  writeFileSync(join(dir, "old.txt"), "to be removed\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  writeFileSync(join(dir, cs), csLines("backpack", 12, false, true));
  writeFileSync(join(dir, "src", "game", "drop", "table.lua"), "return { rate = 0.25 }\n");
  writeFileSync(join(dir, "README.md"), "# Game\n\nTuned.\n");
  git(dir, "rm", "-q", "old.txt");
  return { cs };
}

test("S12-A: file tree, syntax colours, side by side and opening files", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("unity");
  const { cs } = makeNestedRepo(dir);
  await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const apps = await studio.api<{ vscode: boolean }>("GET", "/api/open-in/apps");

  const opened = app.waitForEvent("window");
  await page.getByTestId("scope-ws-unity").click({ button: "right" });
  await page.getByRole("menu", { name: "项目" }).getByRole("menuitem", { name: "Git Review" }).click();
  const review = await opened;
  await review.waitForLoadState("domcontentloaded");

  // 平铺 by default, as in Fork: whole paths by path, a status square and a type icon on each row.
  const files = review.getByTestId("review-file");
  const folders = review.getByTestId("review-folder");
  await expect(files).toHaveCount(4);
  await expect(folders).toHaveCount(0);
  await expect(files.nth(0)).toHaveAttribute("title", cs);
  await expect(files.nth(0).locator(".gr-name-head")).toHaveText("Assets/Scripts/Player/");
  await expect(files.nth(0).locator(".gr-name-tail")).toHaveText("PlayerInventoryControllerWithAVeryLongName.cs");
  await expect(files.nth(0).getByRole("img", { name: "修改" })).toHaveText("M");
  await expect(files.nth(0).locator("svg.file-type-icon text")).toHaveText("C#");
  await expect(files.nth(1)).toContainText("old.txt");
  await expect(files.nth(1).getByRole("img", { name: "删除" })).toHaveText("−");
  await expect(files.nth(2)).toContainText("README.md");
  await expect(files.nth(2).locator("svg.file-type-icon text")).toHaveText("MD");
  await expect(files.nth(3).locator(".gr-name-head")).toHaveText("src/game/drop/");
  await expect(review.getByTestId("review-file-head")).toContainText(cs);
  // The colours come from the highlight worker, not the window.
  await expect(review.locator('[data-line="new:3"] span[style*="--shiki-token-comment"]').first()).toBeVisible();
  expect(await review.evaluate(() => performance.getEntriesByType("resource").some((e) => /highlight\.worker/.test(e.name)))).toBe(true);
  await review.mouse.move(0, 0);
  await screenshot(app, "stage-12", "S12-A-fork-list", review, "review");

  // 目录树: folders first, lone-folder chains in one row; the long name keeps its extension and end.
  await review.getByRole("button", { name: "目录树" }).click();
  await expect(folders).toHaveText([/^▾Assets\/Scripts\/Player1$/, /^▾src\/game\/drop1$/]);
  await expect(files.nth(0).locator(".gr-name-tail")).toHaveText("ngName.cs");
  await expect(files.nth(2)).toContainText("old.txt");
  await expect(files.nth(3)).toContainText("README.md");

  // C# colours, with the block comment coloured on its second line too.
  await expect(review.locator('[data-line="new:3"] span[style*="--shiki-token-comment"]').first()).toContainText("NotCode");
  expect(await review.locator('[data-line="new:4"] span[style*="--shiki-token-"]').count()).toBeGreaterThan(0);
  await expect(review.locator('[data-line="old:8"]')).toContainText("Gold");
  await screenshot(app, "stage-12", "S12-A-tree-colours", review, "review");

  // Folding a folder hides its file; j walks into it and the folder opens again.
  await folders.nth(1).click();
  await expect(folders.nth(1)).toHaveAttribute("aria-expanded", "false");
  await expect(files).toHaveCount(3);
  await review.locator("body").press("j");
  await expect(review.getByTestId("review-file-head")).toContainText("src/game/drop/table.lua");
  await expect(files).toHaveCount(4);
  await review.locator("body").press("k");
  await expect(review.getByTestId("review-file-head")).toContainText(cs);

  // 左右对照: old left, new right; three deleted lines pair with two added ones, the added tail has a blank on the left.
  await review.getByRole("button", { name: "左右对照" }).click();
  await expect(review.getByTestId("diff-split")).toBeVisible();
  const pairOf = (line: string) => review.getByTestId("diff-pair").filter({ has: review.locator(`[data-line="${line}"]`) });
  await expect(pairOf("old:6").getByTestId("diff-cell-new")).toContainText('"backpack"');
  await expect(pairOf("old:8").locator(".gr-cell.blank.new")).toHaveCount(1);
  await expect(pairOf("new:9").locator(".gr-cell.blank.old")).toHaveCount(1);
  expect(await review.locator('[data-line="old:8"] span[style*="--shiki-token-"]').count()).toBeGreaterThan(0);
  // Comments: a deleted line's on the left, an added line's on the right.
  await review.locator('[data-line="old:8"]').hover();
  await review.locator('[data-line="old:8"]').getByTestId("add-comment").click();
  await review.getByLabel("批注内容").fill("Gold 字段为什么去掉");
  await review.getByLabel("批注内容").press("Control+Enter");
  await expect(review.locator(".gr-pair-notes > div:first-child").getByTestId("review-comment")).toContainText("Gold 字段");
  await review.locator('[data-line="new:9"]').hover();
  await review.locator('[data-line="new:9"]').getByTestId("add-comment").click();
  await review.getByLabel("批注内容").fill("注释写清楚一点");
  await review.getByLabel("批注内容").press("Control+Enter");
  await expect(review.locator(".gr-pair-notes > div:last-child").getByTestId("review-comment")).toContainText("注释写清楚");
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 2 条");
  await review.locator("body").press("n");
  await expect(review.locator(".gr-pair.active")).toHaveCount(1);
  await screenshot(app, "stage-12", "S12-A-side-by-side", review, "review");

  // Open in: VS Code at the active change's new line (when this machine has VS Code), Explorer always; test runs only record.
  const posted = () => review.waitForResponse((r) => r.url().endsWith("/api/open-in") && r.request().method() === "POST");
  const vscode = review.getByTestId("review-open-vscode");
  await expect(vscode).toHaveCount(apps.vscode ? 1 : 0);
  if (apps.vscode) {
    const res = posted();
    await vscode.click();
    const r = await res;
    expect(r.request().postDataJSON()).toMatchObject({ path: cs, app: "vscode", line: 6 });
    expect(await r.json()).toMatchObject({ app: "vscode", dryRun: true });
  }
  let res = posted();
  await review.getByTestId("review-reveal").click();
  expect(await (await res).json()).toMatchObject({ app: "explorer", dryRun: true });
  await review.getByTestId("mark-file").click();
  await confirmBookmarkNote(review);
  await expect(review.getByTestId("mark-file")).toHaveText("已加书签");
  // The file list's right-click menu does the same; a deleted file has nothing to open.
  await files.filter({ hasText: "table.lua" }).click({ button: "right" });
  const menu = review.getByRole("menu", { name: "文件" });
  await expect(menu.getByRole("menuitem")).toHaveText(["在查看器中打开O", ...(apps.vscode ? ["用 VS Code 打开V"] : []), "在资源管理器中显示E", "复制路径C"]);
  await expect(review.getByTestId("diff-cell-new").first()).toContainText("return");
  await screenshot(app, "stage-12", "S12-A-file-menu", review, "review");
  res = posted();
  await menu.getByRole("menuitem", { name: "在资源管理器中显示" }).click();
  expect((await res).request().postDataJSON()).toMatchObject({ path: "src/game/drop/table.lua", app: "explorer" });
  await expect(menu).toHaveCount(0);
  await files.filter({ hasText: "old.txt" }).click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "在资源管理器中显示" })).toBeDisabled();
  await review.keyboard.press("Escape");
  await expect(review.getByTestId("review-reveal")).toBeDisabled();

  // The list is as wide as dragged (180–600) and 平铺 shows whole paths again; both stay after a reload.
  const nav = review.locator("nav.gr-files");
  const before = (await nav.boundingBox())!.width;
  const bar = (await review.getByTestId("review-splitter").boundingBox())!;
  await review.mouse.move(bar.x + bar.width / 2, bar.y + 200);
  await review.mouse.down();
  await review.mouse.move(bar.x + bar.width / 2 + 120, bar.y + 200, { steps: 4 });
  await review.mouse.up();
  await expect.poll(async () => Math.round((await nav.boundingBox())!.width)).toBe(Math.round(before + 120));
  await review.getByRole("button", { name: "平铺" }).click();
  await expect(folders).toHaveCount(0);
  await expect(files.filter({ hasText: "table.lua" }).locator(".gr-name-head")).toHaveText("src/game/drop/");
  await files.filter({ hasText: "PlayerInventory" }).click();
  await expect(review.locator('[data-line="new:9"]')).toBeVisible();
  await review.mouse.move(0, 0);
  await screenshot(app, "stage-12", "S12-A-flat-wide", review, "review");
  await review.reload();
  await review.waitForLoadState("domcontentloaded");
  await expect(review.getByRole("button", { name: "平铺" })).toHaveAttribute("aria-pressed", "true");
  await expect(review.getByRole("button", { name: "左右对照" })).toHaveAttribute("aria-pressed", "true");
  await expect(review.getByTestId("diff-split")).toBeVisible();
  await expect.poll(async () => Math.round((await nav.boundingBox())!.width)).toBe(Math.round(before + 120));

  await files.filter({ hasText: "PlayerInventory" }).click();
  const rider = review.getByTestId("diff-rider");
  const riderButton = review.getByRole("button", { name: "Rider 对比", exact: true });
  await riderButton.click();
  await expect(rider.locator(".gr-rider-bridge path").first()).toBeVisible();
  await expect(rider.locator("mark").first()).toBeVisible();
  await expect(rider.locator(".gr-rider-column.old").getByTestId("review-comment")).toContainText("Gold 字段");
  await expect(rider.locator(".gr-rider-column.new").getByTestId("review-comment")).toContainText("注释写清楚");
  await screenshot(app, "studio", "git-review-rider", review, "review");
  await review.evaluate(() => localStorage.setItem("amo.theme", "dark"));
  await review.reload();
  await expect(riderButton).toHaveAttribute("aria-pressed", "true");
  await expect(rider).toBeVisible();
  await expect(review.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(rider.locator(".gr-rider-bridge path").first()).toBeVisible();
  await screenshot(app, "studio", "git-review-rider-dark", review, "review");
});

test("switches comparison base branch from the Review header", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("branch-switch");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "core.autocrlf", "false");
  writeFileSync(join(dir, "base.txt"), "v1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "main base");

  git(dir, "checkout", "-q", "-b", "release/v1");
  writeFileSync(join(dir, "release-shared.txt"), "release work\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "release fork");

  git(dir, "checkout", "-q", "-b", "feature/merge-game");
  writeFileSync(join(dir, "merge.txt"), "feature work\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "merge game work");

  // Add another commit on release/v1 after feature forked so merge-base vs direct differ.
  git(dir, "checkout", "-q", "release/v1");
  writeFileSync(join(dir, "release-hotfix.txt"), "hotfix on release\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "release hotfix");
  git(dir, "checkout", "-q", "feature/merge-game");

  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  await studio.api("POST", "/api/tasks", {
    title: "切换对比分支",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "开始" },
  });
  await page.getByTestId("task-card").filter({ hasText: "切换对比分支" }).click();
  const opened = app.waitForEvent("window");
  await page.getByTestId("task-review").click();
  const review = await opened;
  await review.waitForLoadState("domcontentloaded");

  // Switch to 本分支全部: defaults to comparing against main (shows both release-shared.txt and merge.txt).
  await review.getByRole("group", { name: "对比范围" }).getByRole("button", { name: "本分支全部" }).click();
  await expect(review.getByTestId("review-base-picker")).toContainText("对比 main");
  await expect(review.getByTestId("review-file")).toHaveText([/merge\.txt/, /release-shared\.txt/]);

  // Open the base branch picker from the header button and switch to release/v1 (merge-base).
  await review.getByTestId("review-base-picker").click();
  const picker = review.getByTestId("base-branch-picker");
  await expect(picker).toBeVisible();
  await expect(picker.getByTestId("branch-row").first()).toBeVisible();
  await screenshot(app, "studio", "review-base-branch-picker", review, "review");
  await picker.getByLabel("搜索分支").fill("release");
  await picker.getByTestId("branch-row").filter({ hasText: "release/v1" }).click();
  await expect(picker).toHaveCount(0);
  await expect(review.getByTestId("review-base-picker")).toContainText("对比 release/v1（基点");
  await expect(review.getByTestId("review-file")).toHaveText([/merge\.txt/]);
  await screenshot(app, "studio", "review-base-branch-switched", review, "review");

  // Switch to direct mode against release/v1: release-hotfix.txt also shows up.
  await review.locator("body").press("b");
  await expect(picker).toBeVisible();
  await picker.getByTestId("branch-mode-direct").click();
  await picker.getByTestId("branch-row").filter({ hasText: "release/v1" }).click();
  await expect(review.getByTestId("review-base-picker")).toContainText("直接对比 release/v1");
  await expect(review.getByTestId("review-file")).toHaveText([/merge\.txt/, /release-hotfix\.txt/]);

  // Reset back to default (main).
  await review.getByTestId("review-base-picker").click();
  await picker.getByTestId("branch-reset-default").click();
  await expect(review.getByTestId("review-base-picker")).toContainText("对比 main");
  await expect(review.getByTestId("review-file")).toHaveText([/merge\.txt/, /release-shared\.txt/]);
});
