import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test("chat previews local PNG and animated GIF with file fallback", async () => {
  let text = "";
  studio = await launchStudio({ mockScript: () => ({ kind: "text", text }) });
  const { page, app } = studio;
  const dir = studio.workspace("alpha");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 96;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#133450";
    context.fillRect(0, 0, 320, 96);
    context.fillStyle = "#50e9c7";
    context.font = "22px sans-serif";
    context.fillText("静态预览   320 × 96", 24, 56);
    return canvas.toDataURL().split(",")[1]!;
  });
  writeFileSync(join(dir, "静态 (1).png"), png, "base64");
  // Two frames with a dot switching sides.
  writeFileSync(join(dir, "motion.gif"), "R0lGODlhkAAoAIEAAFDpxxM0UAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAMgAAACwAAAAAkAAoAAAIugADCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLly0ByJwJAKZNkzRzyrzJ06POnzt7CrUItOjQoxGLKkXKdKHSp02jGny6VKpVqlCtRsVaVStSrlm9DgXbVWxPskbNCkULVO1atjrdnoWbUy5PunXt3sQbVK9NvjX97qUr+C7hwoPRIp4LdvFbrI6Pho0sOS7ly5gza97MubPnz6BDi/4YEAAh+QQBMgACACwMAAgAdwAZAIFQ6ccTNFAAAAAAAAAI1AAFCBw4MIDBgwEIKlzIsKHDhxAjShQIoKJFABMFItxoMKPHjyA/XhxZMSLHkx1DqlwJkqTLkg1RymRJs2bDlzgZytxps2dNnEAV7hzqs2hLoEELDp1ptKlEpEkFLCXqtCpDqEg1TmVqtStFrDm3UvVaFSxSsTzJljWLEy1XtUbZtnV7Eq5TuS/p1rUbFy9JvRz59vV7EfBGwUUJj5RqOCHixIoxMjb8GLJipXorD8ZLkLJmn5c70/282axOtKSbynUoNvVdsCbTul6bM+Pe2V5dOgwIADs=", "base64");
  writeFileSync(join(dir, "broken.png"), "invalid");
  text = `**单次命中**\n\n![静态](<${join(dir, "静态 (1).png")}>)\n\n**连续命中**\n\n![动态](motion.gif)\n\n[查看完整 GIF](motion.gif) · ![损坏图片](broken.png)`;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  await studio.api("POST", "/api/tasks", { title: "图片预览", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text: "看看样子" } });
  await page.getByTestId("task-card").first().click();
  const reply = page.getByTestId("msg-agent").last();
  await expect.poll(() => reply.getByTestId("md-image").evaluateAll(nodes => nodes.map(node => {
    const image = node as HTMLImageElement;
    return [image.alt, image.naturalWidth, image.naturalHeight];
  })), { timeout: 30_000 }).toEqual([["静态", 320, 96], ["动态", 144, 40]]);
  await expect(reply.locator("a.md-link")).toHaveText(["查看完整 GIF", "损坏图片"]);
  await screenshot(app, "studio", "chat-local-images", page);
  const animation = reply.getByAltText("动态");
  const frame = await animation.screenshot();
  await expect.poll(async () => frame.equals(await animation.screenshot())).toBe(false);
  const opened = app.waitForEvent("window");
  await reply.getByAltText("静态").click();
  await expect((await opened).getByTestId("file-image-zoom")).toBeVisible();
});

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("long identifiers wrap inside a Markdown table at narrow window widths", async () => {
  const resource = "_Resources/Prefabs/UGUI/_Common/Item/CommonItemGrid_AssemblyLine.prefab/Generated/CommonItemGrid_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_AssemblyLine_Variant.prefab";
  const reuse = "Common_Prefab_CommonItem_CommonItem_CommonItem_CommonItem_CommonItem_CommonItem_CommonItem_Shared.prefab";
  const text = [
    "| 新增 | 复用公用 |",
    "| --- | --- |",
    `| \`${resource}\` | \`${reuse}\` |`,
    "| 黄色闪电、大奖底板、进度条及倒计时素材 | `TipsBtn`、通用倒计时组件 |",
  ].join("\n");
  studio = await launchStudio({ mockScript: () => ({ kind: "text", text }) });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api("POST", "/api/tasks", {
    title: "窄窗口表格适配",
    workspaceId: workspace.id,
    firstSession: { profileId: "codex-mock", text: "展示资源清单" },
  });
  await page.getByTestId("task-card").first().click();
  const reply = page.getByTestId("msg-agent").last();
  const table = reply.locator("table.md-table");
  await expect(table).toBeVisible({ timeout: 30_000 });
  await expect(table.locator("th")).toHaveText(["新增", "复用公用"]);
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 740);
  }, page.url());
  const wrap = table.locator("xpath=..");
  await expect.poll(() => wrap.evaluate((el) => el.clientWidth)).toBeGreaterThan(0);
  await expect.poll(() => wrap.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(table.locator("code").first()).toBeVisible();
  await expect(table.locator("code").last()).toBeVisible();
  expect(await table.evaluate((el) => el.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);
  const transcript = page.locator(".thread-inner");
  const narrowContentWidth = await transcript.evaluate((el) => el.clientWidth);
  await screenshot(app, "studio", "markdown-table-narrow", page);
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(1440, 900);
  }, page.url());
  await expect.poll(() => transcript.evaluate((el) => el.clientWidth)).toBeGreaterThan(narrowContentWidth + 100);
  expect(await transcript.evaluate((el) => el.clientWidth)).toBeLessThanOrEqual(1120);
  await screenshot(app, "studio", "markdown-table-wide", page);
});

test("renders tables, nested lists, code with copy, and opens links outside the app", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "渲染检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[markdown]]" },
  });
  await page.getByTestId("task-card").first().click();

  const reply = page.getByTestId("msg-agent").last();
  await expect(reply.locator("table.md-table")).toBeVisible({ timeout: 30_000 });
  await expect(reply.locator("table.md-table th")).toHaveText(["表", "概率和"]);
  await expect(reply.locator("table.md-table tbody tr")).toHaveCount(2);
  await expect(reply.locator("ol.md-list > li")).toHaveCount(2);
  await expect(reply.locator("ol.md-list > li").first().locator("ul.md-list > li")).toHaveCount(2);
  // 2026-10-30: a blank line and an indented paragraph inside item 1 keep one list (it came out as 1, 1 before).
  await expect(reply.locator("ol.md-list > li").first().locator(".md-li-after")).toHaveText("改完先自己核一遍。");
  await expect(reply.locator("ol.md-list > li").nth(1)).toContainText("再跑一次");
  await expect(reply.locator(".md-code-head")).toContainText("csharp");
  await expect(reply.locator(".md-pre")).toHaveText("DropTable.Normalize(table);");

  // Every rendered block carries its range in the reply's markdown source.
  const ranges = await reply.locator("[data-src-start]").evaluateAll((els) => els.map((e) => [Number(e.getAttribute("data-src-start")), Number(e.getAttribute("data-src-end"))]));
  expect(ranges.length).toBeGreaterThanOrEqual(5);
  for (let i = 1; i < ranges.length; i++) expect(ranges[i]![0]).toBeGreaterThan(ranges[i - 1]![1]!);

  await reply.getByRole("button", { name: "复制" }).click();
  await expect(reply.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied)).toEqual(["DropTable.Normalize(table);"]);

  const userCopy = page.getByTestId("msg-user").first().getByRole("button", { name: "复制消息" });
  await userCopy.focus();
  await expect(userCopy).toHaveCSS("opacity", "1");
  await userCopy.press("Enter");
  await expect(page.getByTestId("msg-user").first().getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied)).toEqual(["DropTable.Normalize(table);", "[[markdown]]"]);

  await page.getByRole("button", { name: "复制回复" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied?.[2])).toContain("DropTable.Normalize(table);");

  // Test mode records the URL instead of opening the system browser.
  await reply.getByRole("link", { name: "掉落表规范" }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls ?? [])).toEqual(["https://example.com/drop-tables"]);
  await screenshot(app, "stage-2", "S2-01-markdown", page);
});

test("opens a web link inside a bold sentence in an agent reply", async () => {
  const url = "https://example.org/oauth/v1/device/verify?flow_id=sample_flow&user_code=TEST-1234";
  const text = `参考文档：[策划案.md](design.md)\n\n我找到了[飞书策划原稿](https://example.org/doc)，目前缺少文档只读权限。\n\n**麻烦点一下[飞书只读授权](${url})，授权后告诉我。** 我再去看原始视频。\n\n目前还没有修改代码和资源。`;
  studio = await launchStudio({ transcriptView: "compact", mockScript: () => ({ kind: "text", text }) });
  const { page, app } = studio;
  const path = studio.workspace("alpha");
  writeFileSync(join(path, "design.md"), "# 策划案");
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path });
  await studio.api("POST", "/api/tasks", {
    title: "文档权限检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "帮我看一下策划文档里的视频。" },
  });
  await page.getByTestId("task-card").first().click();
  const reply = page.getByTestId("msg-agent").last();
  await expect(reply.getByRole("link", { name: "飞书策划原稿" })).toBeVisible({ timeout: 30_000 });
  const link = reply.locator("strong").getByRole("link", { name: "飞书只读授权" });
  await expect(link).toHaveAttribute("href", url);
  // Previously received replies must work after a UI refresh, without asking the agent to send another link.
  await page.reload();
  await expect(reply.getByRole("link", { name: "飞书策划原稿" }).locator("svg:first-child")).toBeVisible({ timeout: 30_000 });
  await expect(link.locator("svg:first-child")).toBeVisible();
  const file = reply.getByTestId("file-link");
  await expect(file).toBeVisible();
  const normalLink = reply.getByRole("link", { name: "飞书策划原稿" });
  const color = await normalLink.evaluate(el => getComputedStyle(el).color);
  await expect(link).toHaveAttribute("data-ref-kind", "url");
  await expect(file).toHaveAttribute("data-ref-kind", "file");
  await expect(link).toHaveCSS("color", color);
  await expect(link.locator("svg")).toHaveCSS("color", await normalLink.locator("svg").evaluate(el => getComputedStyle(el).color));
  await expect(reply).not.toContainText("flow_id=");
  await screenshot(app, "studio", "chat-bold-web-link", page);
  await link.click();
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls ?? [])).toEqual([url]);
});

test("Ctrl+F finds text in the conversation", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "查找检查",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[markdown]]" },
  });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last().locator("table.md-table")).toBeVisible({ timeout: 30_000 });

  await page.keyboard.press("Control+f");
  const bar = page.getByTestId("find-bar");
  await expect(bar).toBeVisible();
  await expect(page.getByTestId("find-input")).toBeFocused();
  await page.getByTestId("find-input").fill("droptable");
  await expect(page.getByTestId("find-count")).toHaveText(/^第 1 \/ 共 \d+ 个$/);
  const total = Number((await page.getByTestId("find-count").textContent())!.match(/共 (\d+)/)![1]);
  expect(total).toBeGreaterThanOrEqual(1);
  await page.getByTestId("find-case").click();
  await expect(page.getByTestId("find-count")).toHaveText("无结果");
  await page.getByTestId("find-input").fill("DropTable");
  await expect(page.getByTestId("find-count")).toHaveText(`第 1 / 共 ${total} 个`);
  await screenshot(app, "stage-18", "S18-session-find", page);
  await page.getByTestId("find-input").press("Escape");
  await expect(bar).toHaveCount(0);
});

test("plain file, folder and existing Git commit links in replies", async () => {
  let text = "";
  studio = await launchStudio({ mockScript: () => ({ kind: "text", text }) });
  const { page, app } = studio;
  const path = studio.workspace("links");
  mkdirSync(join(path, "docs", "guide"), { recursive: true });
  writeFileSync(join(path, "docs", "guide", "readme.md"), "hello");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "docs");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "sample");
  const sha = git("rev-parse", "HEAD");
  text = "文档 docs/guide/readme.md:1，目录 docs/guide/，提交 " + sha + "，无效 12abcde45678。";
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path });
  await studio.api("POST", "/api/tasks", { title: "文件链接", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "查看路径" } });
  await page.getByTestId("task-card").first().click();
  const reply = page.getByTestId("msg-agent").last();
  await expect(reply.getByTestId("file-link")).toHaveCount(2);
  await expect(reply.locator('[data-ref-kind="folder"]')).toContainText("docs/guide/");
  await expect(reply.getByTitle("在 Reviewer 中查看提交")).toHaveText(sha);
  await screenshot(app, "studio", "chat-plain-mentions", page);
});
