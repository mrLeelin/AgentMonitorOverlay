import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { removeTempDir } from "@amo-studio/testkit";
import { programLaunch } from "../support/packed.js";
import { screenshot, studioBuild, studioRoot } from "../support/studio.js";

// AMO Reviewer on its own (2026-10-23): Git Review and the viewer for any tool, without AMO Studio. Started with a
// folder it opens its changes; amo-review --reviewer opens a file in it; comments are copied (复制注释); no bookmarks.

const MAIN = join(studioBuild, "packages", "reviewer", "dist", "main.js");
const CLI = join(studioRoot, "scripts", "amo-review.mjs");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO Test", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();

function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC_|AMO_)/.test(k)) env[k] = v;
  return { ...env, AMO_REVIEWER_TEST: "1", AMO_REVIEWER_HOME: home };
}

let app: ElectronApplication | undefined;
let root = "";

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  if (root) removeTempDir(root);
});

async function windowAt(a: ElectronApplication, part: string): Promise<Page> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const w = a.windows().find((p) => p.url().includes(part));
    if (w) {
      await w.waitForLoadState("domcontentloaded");
      return w;
    }
    if (Date.now() > deadline) throw new Error(`no window at ${part}`);
    await a.waitForEvent("window", { timeout: 2000 }).catch(() => undefined);
  }
}

/** The head is the window's title bar: it drags the window and ends with 置顶 (问题 #3) / 最小化 / 最大化 / 关闭 at the top right. */
async function expectTitleBar(win: Page, head: string) {
  const bar = win.locator(head);
  expect(await bar.evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region"))).toBe("drag");
  const controls = bar.getByTestId("win-controls");
  await expect(controls.getByRole("button").first()).toHaveAttribute("data-testid", "win-pin");
  for (const name of ["置顶", "最小化", "最大化", "关闭"]) await expect(controls.getByRole("button", { name, exact: true })).toBeVisible();
  const box = (await controls.boundingBox())!;
  expect(Math.round(box.x + box.width)).toBe(await win.evaluate(() => document.documentElement.clientWidth));
  expect(Math.round(box.y)).toBe(0);
}

test("a local video opens and plays directly in standalone Reviewer", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const name = "clip.mov";
  copyFileSync(join(studioRoot, "e2e", "fixtures", "viewer-video.mov"), join(root, name));
  const launched = programLaunch("reviewer", MAIN);
  app = await _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, root, "--mode", "file", "--file", name], env: cleanEnv(join(root, "home")) });
  const viewer = await windowAt(app, "reviewer.html#viewer");
  const video = viewer.getByTestId("file-preview-video");
  await expect(viewer.getByTestId("viewer-name")).toHaveText(name);
  await expect(video).toHaveJSProperty("videoWidth", 160);
  await video.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(0.1);
});

test("Git Review previews untracked and modified images inline", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const repo = join(root, "game");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const icon = (pkg: string) => join(studioRoot, "packages", pkg, "assets", "icon.png");
  copyFileSync(icon("app"), join(repo, "old.png"));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  copyFileSync(icon("reviewer"), join(repo, "old.png"));
  copyFileSync(icon("reviewer"), join(repo, "new.png"));
  const launched = programLaunch("reviewer", MAIN);
  app = await _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, repo], env: { ...cleanEnv(join(root, "home")), AMO_LOCAL_HOME: join(root, "local") } });
  const review = await windowAt(app, "reviewer.html#review");
  const images = review.locator(".gr-images img");
  for (const [name, count] of [["new.png", 1], ["old.png", 2]] as const) {
    await review.getByTestId("review-file").filter({ hasText: name }).click();
    await expect(images).toHaveCount(count);
    await expect.poll(() => images.evaluateAll(nodes => nodes.every(node => (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
    await screenshot(app, "reviewer", "inline-" + count, review, "review");
  }
});

test("独立 Reviewer 复制 HTML 提问时仅附候选来源，不增加修改要求", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const folder = join(root,"report");
  mkdirSync(folder);
  writeFileSync(join(folder,"summary.html"), '<!doctype html><meta charset="utf-8"><p>本月使用率 72%</p>');
  writeFileSync(join(folder,"summary.md"), "一份同名草稿");
  const launched = programLaunch("reviewer", MAIN);
  app = await _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, folder, "--mode", "file", "--file", "summary.html"],
    env: { ...cleanEnv(join(root,"home")), AMO_LOCAL_HOME:join(root,"local") } });
  const viewer = await windowAt(app, "reviewer.html#viewer");
  await expect(viewer.getByTestId("passage-source")).toHaveText("候选来源 summary.md");
  await viewer.frameLocator('[data-testid="viewer-html"]').locator("p").click({button:"right"});
  await viewer.getByTestId("point-menu").getByRole("menuitem",{name:/在这里批注/}).click();
  const draft = viewer.getByTestId("passage-draft").locator("textarea");
  const question = "这个数字怎么来的？";
  await draft.fill(question);
  await draft.press("Control+Enter");
  await expect(viewer.getByTestId("passage-note")).toContainText(question);
  await screenshot(app,"reviewer","source-candidate",viewer,"viewer");
  await viewer.getByTestId("review-copy").click();
  const copied = () => app!.evaluate(() => (globalThis as { __reviewerCopied?: string[] }).__reviewerCopied?.at(-1) ?? "");
  await expect.poll(copied).toContain(question);
  const text = await copied();
  expect(text).toContain("候选来源（生成关系未核实） `summary.md`");
  expect(text).not.toMatch(/请改|重新生成|这份 HTML 由/);
});

test("独立 Reviewer 的组合选稿保留本地批注且不会误报送达", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const name = "image.png";
  copyFileSync(join(studioRoot, "packages", "reviewer", "assets", "icon.png"), join(root, name));
  const launched = programLaunch("reviewer", MAIN);
  const start = () => _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, root, "--mode", "file", "--file", name], env: cleanEnv(join(root, "home")) });
  app = await start();
  const viewer = await windowAt(app, "reviewer.html#viewer");
  await viewer.getByText("组合选稿", { exact: true }).click();
  const modal = viewer.locator(".rb-visual");
  await modal.getByText("加入当前图片").click();
  const photo = modal.locator(".rb-photo").first();
  await expect(photo).toBeVisible();
  const box = (await photo.boundingBox())!;
  await viewer.mouse.move(box.x + 4, box.y + 4);
  await viewer.mouse.down();
  await viewer.mouse.move(box.x + Math.min(115, box.width - 1), box.y + Math.min(90, box.height - 1));
  await viewer.mouse.up();
  await modal.getByLabel("区域批注").fill("保持图标");
  await modal.getByLabel("期待结果").fill("保留现有比例");
  await modal.getByText("保存批注").click();
  await expect(modal.locator("article")).toContainText("保持图标");
  await app.close();
  for (const file of ["host.json", "host.lock", "mcp-token"]) expect(existsSync(join(root, "home", "data", file)), file).toBe(false);
  app = await start();
  const again = await windowAt(app, "reviewer.html#viewer");
  await again.getByText("组合选稿", { exact: true }).click();
  await expect(again.locator(".rb-visual article")).toContainText("保留现有比例");
  await expect(again.locator(".rb-visual footer")).toContainText("未发送");
  await expect(again.getByText("预览退回")).toHaveCount(0);
  await screenshot(app, "reviewer", "review-board-local", again, "viewer");
});

test("standalone Reviewer copies an image at its original size", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const name = "image.png";
  writeFileSync(join(root, name), "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==", "base64");
  const launched = programLaunch("reviewer", MAIN);
  app = await _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, root, "--mode", "file", "--file", name], env: cleanEnv(join(root, "home")) });
  const viewer = await windowAt(app, "reviewer.html#viewer");
  await viewer.getByTestId("image-zoom-copy").click();
  const copied = () => app!.evaluate(() => (globalThis as { __reviewerCopiedImage?: string }).__reviewerCopiedImage);
  await expect.poll(copied).toMatch(/^iVBORw0KGgo/);
  const png = Buffer.from((await copied())!, "base64");
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2, 2]);
});

test("started with a folder it reviews its changes; comments are copied; amo-review --reviewer opens a file; no bookmarks", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-e2e-"));
  const home = join(root, "home");
  const repo = join(root, "game");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "drop.lua"), "local rate = 0.1\nreturn rate\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  writeFileSync(join(repo, "drop.lua"), "local rate = 0.25\nreturn rate\n");

  const launched = programLaunch("reviewer", MAIN);
  app = await _electron.launch({ executablePath: launched.executablePath, args: [...launched.args, repo], env: { ...cleanEnv(home), AMO_LOCAL_HOME: join(root, "local") } });
  const review = await windowAt(app, "reviewer.html#review");
  await expect(review.getByTestId("review-file")).toHaveCount(1);
  await expect(review.getByTestId("review-file-head")).toContainText("drop.lua");
  await review.getByRole("button", { name: "版本更新", exact: true }).click();
  const updater = review.getByRole("dialog", { name: "Reviewer 版本更新" });
  await expect(updater.getByTestId("version-reviewer")).toBeVisible();
  await screenshot(app, "reviewer", "standalone-update", review, "review");
  await updater.getByRole("button", { name: "关闭", exact: true }).click();
  // Bookmarks are Studio's: none here.
  await expect(review.getByRole("button", { name: /书签/ })).toHaveCount(0);
  await expect(review.getByRole("button", { name: "按任务预演" })).toHaveCount(0);
  await expect(review.getByRole("button", { name: "组合选稿" })).toBeVisible();

  await review.getByRole("button", { name: "Rider 对比", exact: true }).click();
  const rider = review.getByTestId("diff-rider");
  await expect(rider.getByTestId("rider-line-old").filter({ hasText: "local rate" }).locator("mark")).toHaveText("1");
  await expect(rider.getByTestId("rider-line-new").filter({ hasText: "local rate" }).locator("mark")).toHaveText("25");
  await review.getByRole("button", { name: "单栏", exact: true }).click();

  // A comment, then 复制注释: the text on the clipboard (recorded in tests), the draft gone.
  await review.locator('[data-line="new:1"]').getByTestId("add-comment").click();
  await review.getByTestId("comment-draft").locator("textarea").fill("0.25 太高");
  await review.getByTestId("comment-draft").locator("textarea").press("Control+Enter");
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 1 条");
  await screenshot(app, "reviewer", "R1-review", review, "review");
  // No system title bar (2026-10-29): the head drags the window and ends with its own window buttons.
  await expectTitleBar(review, ".gr-head");
  await screenshot(app, "reviewer", "titlebar-review-light", review, "review");
  await review.getByTestId("review-copy").click();
  await expect.poll(() => app!.evaluate(() => (globalThis as { __reviewerCopied?: string[] }).__reviewerCopied?.at(-1) ?? "")).toContain("0.25 太高");
  await expect(review.getByTestId("review-draft-count")).toHaveText("草稿批注 0 条");

  // The command line opens a file of the folder in the viewer of the program that runs.
  const out = await promisify(execFile)(process.execPath, [CLI, repo, "--reviewer", "--mode", "file", "--file", "drop.lua", "--line", "2"], { env: cleanEnv(home), encoding: "utf8", windowsHide: true });
  expect(out.stdout).toContain("已请求 AMO Reviewer 打开 Review");
  const viewer = await windowAt(app, "reviewer.html#viewer");
  await expect(viewer.getByTestId("viewer-code").locator('[data-line="new:2"]')).toContainText("return rate");
  await expect(viewer.getByRole("button", { name: /书签/ })).toHaveCount(0);
  await screenshot(app, "reviewer", "R2-viewer", viewer, "viewer");
  await expectTitleBar(viewer, ".vw-head");
  await screenshot(app, "reviewer", "titlebar-viewer-light", viewer, "viewer");

  // 主题 (2026-10-29): the program's own, one button in Git Review's head (浅色 → 深色 → 跟随系统); every window follows
  // (Playwright's pretend-light system switched off, so the pages see the one the program sets).
  const theme = review.getByTestId("review-theme");
  await expect(theme).toHaveText("浅色");
  await viewer.emulateMedia({ colorScheme: null });
  const viewerBg = () => viewer.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const lightBg = await viewerBg();
  await theme.click();
  await expect(theme).toHaveText("深色");
  await expect.poll(() => app!.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("dark");
  await expect.poll(viewerBg).not.toBe(lightBg);
  expect(JSON.parse(readFileSync(join(home, "theme.json"), "utf8"))).toEqual({ theme: "dark" });
  await expectTitleBar(viewer, ".vw-head");
  await screenshot(app, "reviewer", "R3-viewer-dark", viewer, "viewer");
  await screenshot(app, "reviewer", "titlebar-viewer-dark", viewer, "viewer");
  await review.emulateMedia({ colorScheme: null });
  await expect.poll(() => review.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(await viewerBg());
  await expectTitleBar(review, ".gr-head");
  await screenshot(app, "reviewer", "titlebar-review-dark", review, "review");
  await theme.click();
  await expect(theme).toHaveText("跟随系统");
  await theme.click();
  await expect(theme).toHaveText("浅色");

  // The viewer's × closes that window; Git Review stays.
  const closed = viewer.waitForEvent("close");
  await viewer.getByTestId("win-controls").getByRole("button", { name: "关闭" }).click();
  await closed;
  await expect(review.getByTestId("win-controls")).toBeVisible();
});
