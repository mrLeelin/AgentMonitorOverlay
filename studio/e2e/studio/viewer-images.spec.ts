import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import type { Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 看大图 + 返回 (2026-11-06): the user clicked a screenshot linked from an HTML report and the viewer replaced the page
// with the picture, with no way back. Now a picture shows enlarged over the page (Esc / × / a click beside it closes
// it), and the viewer window keeps the files it showed for ← (Alt+←), the page back where it was scrolled.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

/** A picture the page has inlined: 2×2 red pixels. */
const DATA_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==";

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>报告</title></head>
<body>
<h1>报告</h1>
<p><a id="shot" href="../shots/board.png"><img src="${DATA_PNG}" width="120" alt="看板截图"></a></p>
<p><a id="text-shot" href="../shots/board.png?v=2">看截图</a></p>
<p><img id="inline" src="${DATA_PNG}" width="60" alt="内嵌的图"></p>
<div style="height: 2400px"></div>
<p id="low"><a id="src" href="../plans/report.md">源文件</a></p>
<div style="height: 1200px"></div>
</body></html>
`;

const MD = "# 源文件\n\n![看板](../shots/board.png)\n\n[回到报告](../out/report.html)\n";

async function writeBoardImage(page: Page, path: string) {
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 1200;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#182a3a";
    context.fillRect(0, 0, 1600, 1200);
    context.fillStyle = "#225579";
    context.fillRect(100, 100, 650, 1000);
    context.fillStyle = "#346854";
    context.fillRect(850, 100, 650, 1000);
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  writeFileSync(path, png, "base64");
}

async function openViewer(app: ElectronApplication, page: Page, target: Record<string, unknown>): Promise<Page> {
  const opened = app.waitForEvent("window");
  await page.evaluate((t) => (window as unknown as { amo: { openViewer(t: unknown): Promise<void> } }).amo.openViewer(t), target);
  const win = await opened;
  await win.waitForLoadState("domcontentloaded");
  return win;
}

test("Markdown line links render exported tables and local pictures", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("design");
  const path = join(dir, "设计.md");
  await writeBoardImage(page, join(dir, "board.png"));
  const intro = "<!-- Source: design.docx -->\n\n# 设计说明\n\n" + "正文。\n\n".repeat(80);
  writeFileSync(path, intro + `## 版本记录\n\n<table>\n<tr><td>版本</td><td>内容</td></tr>\n<tr><td>1.0</td><td onclick="alert(1)">初版<script>ignored</script></td></tr>\n</table>\n\n<table><tr><td><img src="board.png" alt="看板"></td></tr></table>`);
  const viewer = await openViewer(app, page, { path, line: intro.split("\n").length });
  const md = viewer.getByTestId("viewer-md");
  await expect(md.locator(".md-h2")).toBeInViewport();
  await expect(md.locator("td").nth(3)).toHaveText("初版");
  await expect(md.locator("script, [onclick]")).toHaveCount(0);
  await expect(md).not.toContainText("Source:");
  await expect(md.getByTestId("md-image")).toHaveJSProperty("complete", true);
  await expect(md.getByTestId("md-image")).not.toHaveJSProperty("naturalWidth", 0);
  await md.locator(".md-h2").evaluate((el) => el.scrollIntoView());
  await screenshot(app, "viewer", "markdown-export", viewer, "viewer");
});

test("the wheel zooms a directly opened image in and out", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const path = join(studio.workspace("design"), "board.png");
  await writeBoardImage(page, path);

  const viewer = await openViewer(app, page, { path });
  await expect(viewer.getByTestId("viewer-name")).toHaveText("board.png");
  const preview = viewer.getByTestId("file-image-zoom");
  const image = viewer.getByTestId("file-preview-image");
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(100);
  const width = () => image.evaluate((el) => el.getBoundingClientRect().width);
  const fitButton = preview.getByRole("button", { name: "适应窗口" });
  await image.hover();
  const fitted = await width();
  await expect(fitButton).toBeDisabled();
  await preview.getByTestId("image-zoom-copy").click();
  const copied = () => app.evaluate(() => (globalThis as { __amoCopiedMessage?: { png?: string } }).__amoCopiedMessage?.png);
  await expect.poll(copied).toMatch(/^iVBORw0KGgo/);
  const original = Buffer.from((await copied())!, "base64");
  expect(original.subarray(1, 4).toString()).toBe("PNG");
  expect([original.readUInt32BE(16), original.readUInt32BE(20)]).toEqual([1600, 1200]);
  await screenshot(app, "studio", "viewer-file-image-fit", viewer, "viewer");

  // After 复制 the pointer rests on the button bar; the wheel zooms only over the image stage.
  const stage = preview.locator(".iz-stage");
  await image.hover();
  await expect.poll(() => stage.evaluate((el) => el.matches(":hover"))).toBe(true);
  await viewer.mouse.wheel(0, -120);
  await expect.poll(width).toBeGreaterThan(fitted);
  const enlarged = await width();
  await viewer.mouse.wheel(0, 120);
  await expect.poll(width).toBeLessThan(enlarged);

  await preview.getByRole("button", { name: "原始大小" }).click();
  await expect.poll(width).toBe(1600);
  const box = (await stage.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const imageLeft = () => image.evaluate((el) => el.getBoundingClientRect().left);
  const beforeDrag = await imageLeft();
  await viewer.mouse.move(x, y);
  await viewer.mouse.down();
  await viewer.mouse.move(x + 90, y, { steps: 4 });
  await viewer.mouse.up();
  await expect.poll(imageLeft).toBeGreaterThan(beforeDrag + 50);
  await screenshot(app, "studio", "viewer-file-image-zoom", viewer, "viewer");

  await fitButton.click();
  await expect.poll(width).toBeCloseTo(fitted);
  await expect(fitButton).toBeDisabled();
});

test("a picture of a rendered page shows enlarged over it, and ← brings the page back where it was", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("design");
  for (const d of ["plans", "out", "shots"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "out", "report.html"), HTML);
  writeFileSync(join(dir, "plans", "report.md"), MD);
  await writeBoardImage(page, join(dir, "shots", "board.png"));
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });

  const viewer = await openViewer(app, page, { path: join(dir, "out", "report.html"), workspaceId: ws.id });
  await expect(viewer.getByTestId("viewer-rendered")).toHaveAttribute("data-kind", "html");
  const inFrame = viewer.frameLocator('[data-testid="viewer-html"]');
  await expect(viewer.getByTestId("viewer-back")).toHaveCount(0);

  // A picture linked from the page: over the page, the file loaded through the Host; the page stays.
  await inFrame.locator("#shot").click();
  const zoom = viewer.getByTestId("image-zoom");
  await expect(zoom).toBeVisible();
  await expect(zoom).toContainText("board.png");
  await expect.poll(() => viewer.getByTestId("image-zoom-img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(100);
  await expect(viewer.getByTestId("image-zoom-open")).toBeVisible();
  await expect(viewer.getByTestId("image-zoom-reveal")).toBeVisible();
  await expect(viewer.getByTestId("viewer-name")).toHaveText("report.html");
  await screenshot(app, "studio", "viewer-image-zoom", viewer, "viewer");
  // The wheel zooms in; 适应窗口 fits it again.
  await zoom.hover();
  await viewer.mouse.wheel(0, -300);
  await expect(zoom.getByRole("button", { name: "适应窗口" })).toBeVisible();
  await viewer.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);
  await expect(viewer.getByTestId("viewer-name")).toHaveText("report.html");

  // A text link to a picture (with a query) zooms too; × closes it.
  await inFrame.locator("#text-shot").click();
  await expect(zoom).toContainText("board.png");
  await viewer.getByTestId("image-zoom-close").click();
  await expect(zoom).toHaveCount(0);

  // A picture that is no link: what the page loaded (inlined), without the file's buttons; a click beside it closes it.
  await inFrame.locator("#inline").click();
  await zoom.getByTestId("image-zoom-copy").click();
  await expect.poll(async () => {
    const png = Buffer.from((await app.evaluate(() => (globalThis as { __amoCopiedMessage?: { png?: string } }).__amoCopiedMessage?.png)) ?? "", "base64");
    return png.length >= 24 ? [png.readUInt32BE(16), png.readUInt32BE(20)] : [];
  }).toEqual([2, 2]);
  await expect(zoom).toContainText("内嵌的图");
  await expect(viewer.getByTestId("image-zoom-open")).toHaveCount(0);
  await zoom.click({ position: { x: 10, y: 200 } });
  await expect(zoom).toHaveCount(0);

  // A link to a file still opens it in the viewer, and ← comes back to the page, scrolled where it was left.
  await inFrame.locator("#low").scrollIntoViewIfNeeded();
  const left = await inFrame.locator("body").evaluate(() => scrollY);
  expect(left).toBeGreaterThan(1500);
  await inFrame.locator("#src").click();
  await expect(viewer.getByTestId("viewer-name")).toHaveText("report.md");
  await expect(viewer.getByTestId("viewer-back")).toBeVisible();

  // In Markdown: a picture zooms over it as well.
  await viewer.getByTestId("md-image").click();
  await expect(zoom).toContainText("board.png");
  await viewer.keyboard.press("Escape");
  await expect(zoom).toHaveCount(0);

  await viewer.getByTestId("viewer-back").click();
  await expect(viewer.getByTestId("viewer-name")).toHaveText("report.html");
  await expect.poll(() => inFrame.locator("body").evaluate(() => scrollY)).toBeGreaterThan(left - 50);
  await expect(viewer.getByTestId("viewer-back")).toHaveCount(0);

  // 在查看器中打开 shows the picture alone; Alt+← comes back to the page.
  await inFrame.locator("#text-shot").click();
  await viewer.getByTestId("image-zoom-open").click();
  await expect(viewer.getByTestId("viewer-name")).toHaveText("board.png");
  await viewer.keyboard.press("Alt+ArrowLeft");
  await expect(viewer.getByTestId("viewer-name")).toHaveText("report.html");
  await viewer.close();
});

// 页面旁边的文件 (2026-11-06; the user: DSH's pages keep their CSS beside them): a page's stylesheet, script, pictures
// (also from a folder up, in the project) load through the Host; a file outside the project does not.
test("an HTML page's stylesheet, script and pictures beside it load in the viewer", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  const dir = studio.workspace("design");
  for (const d of ["out", "shots"]) mkdirSync(join(dir, d), { recursive: true });
  const outside = join(dir, "..", "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "evil.css"), "body { background: rgb(255, 0, 0); }");
  await writeBoardImage(page, join(dir, "shots", "board.png"));
  writeFileSync(join(dir, "out", "style.css"), "h1 { color: rgb(1, 2, 3); } .card { background-image: url(../shots/board.png); width: 40px; height: 40px; }");
  writeFileSync(join(dir, "out", "app.js"), "document.addEventListener('DOMContentLoaded', () => { document.getElementById('js').textContent = '脚本已加载'; });");
  writeFileSync(
    join(dir, "out", "page.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>页面</title><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="../../outside/evil.css"><script src="app.js"></script></head>
<body><h1>旁边的样式</h1><p id="js">脚本没加载</p><div class="card"></div><img id="pic" src="../shots/board.png" width="200"><p><a id="sec" href="#end">到结尾</a></p><div style="height:2000px"></div><p id="end">结尾</p></body></html>`,
  );
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });

  const viewer = await openViewer(app, page, { path: join(dir, "out", "page.html"), workspaceId: ws.id });
  const inFrame = viewer.frameLocator('[data-testid="viewer-html"]');
  await expect(inFrame.locator("h1")).toHaveText("旁边的样式");
  await expect.poll(() => inFrame.locator("h1").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(1, 2, 3)");
  await expect(inFrame.locator("#js")).toHaveText("脚本已加载");
  await expect.poll(() => inFrame.locator("#pic").evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(100);
  expect(await inFrame.locator(".card").evaluate((el) => getComputedStyle(el).backgroundImage)).toContain("/api/fs/page/");
  // Outside the project: not served, the page's own background stays.
  expect(await inFrame.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe("rgb(255, 0, 0)");
  // An in-page anchor still moves within the page (the <base> does not send it away).
  await inFrame.locator("#sec").click();
  await expect.poll(() => inFrame.locator("body").evaluate(() => scrollY)).toBeGreaterThan(1000);
  await expect(viewer.getByTestId("viewer-name")).toHaveText("page.html");
  // The picture loaded beside the page zooms as its file (with its buttons).
  await inFrame.locator("#pic").click();
  await expect(viewer.getByTestId("image-zoom")).toContainText("board.png");
  await expect(viewer.getByTestId("image-zoom-reveal")).toBeVisible();
  await inFrame.locator("body").evaluate(() => scrollTo(0, 0));
  await viewer.keyboard.press("Escape");
  await screenshot(app, "studio", "viewer-page-assets", viewer, "viewer");
  await viewer.close();
});
