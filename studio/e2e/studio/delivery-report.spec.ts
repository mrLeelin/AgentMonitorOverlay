import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import orders from "../../packages/host/dist/plugins/packages/orders.js";
import { buildDeliveryReport } from "../../packages/host/dist/features/teamtasks/delivery-report.js";

const design = (name: string) => fileURLToPath(new URL("../../design/" + name, import.meta.url));
const order = { report: { title: "窗口操作检查", number: "#1" },
  summary: "预览窗口的打开与关闭", verification: "离线测试", limit: 1000, bound: { automatic: true, branch: "test" } };
const template = orders.handlers["orders.delivery"](order).html!;
const images = ["01-idle", "02-happy"].map(name => {
  const path = design("icon/mascot-blue/" + name + ".png"), bytes = readFileSync(path);
  return { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
});
const entries = ["打开 <窗口>", "关闭 & 返回"].map((label, i) => ({ label, sha256: images[i]!.sha256 }));
const group = { runId: "test", format: "png" as const, media: () => images[0]!,
  screenshots: { entries, started: 0, media: async (i: number) => images[i]!, beforeSend() {} } };

async function open(page: Page, info: TestInfo, image?: Parameters<typeof buildDeliveryReport>[3], source = template) {
  const { body } = await buildDeliveryReport(source, "result", undefined, image);
  const path = info.outputPath("report.html");
  await writeFile(path, await body.text());
  await page.context().setOffline(true);
  await page.goto(pathToFileURL(path).href);
}

for (const width of [1280, 375]) test("offline report guide, navigation and zoom at " + width, async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.setViewportSize({ width, height: 812 });
  await open(page, info, group);
  await page.getByRole("link", { name: "图片与动图" }).click();
  await expect(page).toHaveURL(/#evidence$/);
  await expect(page.locator("nav [aria-current]")).toHaveText("图片与动图2");
  await expect(page.locator(".card")).toHaveCount(2);
  await page.locator(".card").first().click();
  const viewer = page.getByRole("dialog", { name: "查看验收图片" });
  await expect(viewer.locator("h3")).toHaveText("步骤 1 · 打开 <窗口>");
  await expect(viewer.getByRole("button", { name: "上一步" })).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(viewer.locator("img")).toHaveAttribute("alt", "验收截图 2");
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.locator("h3")).toHaveText("步骤 1 · 打开 <窗口>");
  await expect(viewer).toBeVisible();
  await expect(viewer.locator(".step:visible")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(viewer.locator("h3:visible")).toHaveCSS("color", "rgb(255, 255, 255)");
  await viewer.getByText("原图大小").click();
  await expect(viewer.getByText("适应窗口")).toBeVisible();
  await viewer.getByText("下一步").click();
  await expect(viewer.getByText("下一步")).toBeDisabled();
  await expect(viewer.getByText("上一步")).toBeFocused();
  await expect(viewer.locator("img:visible")).toHaveAttribute("alt", "验收截图 2");
  await page.keyboard.press("Escape");
  const second = page.locator(".card").last();
  await expect(second).toBeFocused();
  await expect(second).toContainText("步骤 2 · 关闭 & 返回");
  await second.click();
  await viewer.getByText("上一步").click();
  await viewer.getByText("关闭", { exact: true }).click();
  await expect(page.locator(".card").first()).toBeFocused();
  await page.getByRole("searchbox").fill("关闭");
  await expect(page.locator(".card")).toHaveCount(1);
  await page.locator(".card").click();
  await expect(viewer.locator("img")).toHaveAttribute("alt", "验收截图 2");
  await expect(viewer.getByText("上一步")).toBeHidden();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(errors).toEqual([]);
});

test("GIF playback and seeking survive zoom and browser fallback", async ({ page }, info) => {
  const path = design("claude-runner-preview/preview.gif");
  const gif = { runId: "anim", format: "gif" as const, media: () => ({ path, size: readFileSync(path).length }) };
  await open(page, info, gif);
  const range = page.getByRole("slider"), canvas = page.locator("canvas");
  await page.getByRole("link", { name: "图片与动图" }).click();
  await page.getByText("播放动图").click();
  await expect(canvas).toBeVisible();
  await expect.poll(() => range.inputValue()).not.toBe("0");
  await page.getByText("暂停", { exact: true }).click();
  await range.press("Home");
  await page.getByText("下一帧").click();
  await expect(range).toHaveValue("1");
  await page.getByText("上一帧").click();
  await expect(range).toHaveValue("0");
  await range.press("End");
  await expect.poll(() => range.inputValue()).toBe(await range.getAttribute("max"));
  const last = await range.inputValue();
  await canvas.click();
  await expect(page.locator("dialog canvas")).toBeVisible();
  await expect(range).toHaveValue(last);
  await range.press("Home");
  await page.keyboard.press("Escape");
  await expect(page.locator("#evidence canvas")).toBeHidden();
  await page.getByRole("searchbox").fill("无匹配");
  await expect(page.locator(".card")).toHaveCount(0);
  await page.getByRole("searchbox").clear();
  await expect(page.locator(".card img")).toBeVisible();
  await page.locator(".card").click();
  await expect(canvas).toBeVisible();
  await expect(range).toHaveValue("0");
  await page.addInitScript(() => Object.defineProperty(window, "ImageDecoder", { value: undefined }));
  await page.reload();
  await page.locator(".card").click();
  await expect(page.locator("img[data-gif]")).toBeVisible();
  await expect(range).toBeHidden();
});

test("static report keeps all steps without scripts and attachment lists do not show an empty viewer", async ({ browser, page }, info) => {
  await open(page, info, group);
  const plain = await browser.newPage({ javaScriptEnabled: false });
  try {
    await plain.goto(page.url());
    await expect(plain.locator("#evidence img:visible")).toHaveCount(2);
  } finally { await plain.close(); }
  await open(page, info, { ...group, screenshots: { ...group.screenshots, media: async () => ({ path: "unused", size: 9 * 1024 * 1024 }) } });
  await page.getByRole("link", { name: "图片与动图" }).click();
  await expect(page.locator("#evidence")).toContainText("AMO-Unity-test-0001.png");
  await expect(page.locator("#evidence li")).toHaveCount(2);
  await expect(page.locator(".switcher")).toHaveCount(0);
  await open(page, info);
  await expect(page.locator("nav, .viewer")).toHaveCount(0);
});

test("all five sections use the supplied media, check numbers and original review indices", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  const entries = Array.from({ length: 7 }, (_, i) => ({ label: "画面 " + i, sha256: images[i % 2]!.sha256 }));
  const content = { summary: "验证窗口", highlights: ["重开窗口"], scope: "仅离线测试",
    pictures: [{ index: 1, title: "切换后", group: "结束" }],
    checks: [{ index: 1, operation: "点击按钮", expected: "切换画面", actual: "实测已切换" }],
    demo: [{ from: 0, to: 1, action: "切换", x: 0.4, y: 0.5, width: 0.2, height: 0.1 }] };
  const full = orders.handlers["orders.delivery"]({ ...order, publicReport: content,
    acceptanceChecks: [{ criterion: "切换", status: "verified", detail: "内部" }] }).html!;
  // This isolated browser fixture supplies only the verified snapshot slot. Git selection is covered in delivery-report.test.
  const json = JSON.stringify(Array.from({ length: 9 }, (_, i) => ({ file: "src/" + i + ".ts", change: i === 8 ? "add" : "update",
    patch: "@@ -0,0 +1 @@\n+change-" + i, plus: 1, minus: 0 })));
  const snapshot = '<section id="code" data-digest="' + createHash("sha256").update(json).digest("hex") +
    '"><div class="bar"><h1>代码改动</h1></div></section><script type="application/json" id="amo-review-v1">' + json + '</script>';
  await open(page, info, { ...group, screenshots: { ...group.screenshots, entries, media: async i => images[i % 2]! } },
    full.replace("<!--amo-snapshot-->", snapshot));
  await expect(page.locator("nav a")).toHaveCount(5);
  await page.getByText("试一试", { exact: false }).click();
  const demo = page.locator("#demo"), spot = demo.locator(".hotspot");
  await expect(demo.locator("img")).toHaveAttribute("src", "data:image/png;base64," + readFileSync(images[0]!.path).toString("base64"));
  await spot.click();
  await expect(demo).toContainText("演示完成");
  await expect(demo.locator("img")).toHaveAttribute("alt", "切换后");
  await demo.getByText("重置").click();
  await expect(spot).toBeVisible();
  await page.locator('nav a[href="#checks"]').click();
  await expect(page.getByText("实测已切换")).toBeVisible();
  await page.getByText("收起本页").click();
  await expect(page.getByText("实测已切换")).toBeHidden();
  await page.locator('nav a[href="#evidence"]').click();
  await expect(page.locator(".card")).toHaveCount(6);
  await page.locator(".card").last().click();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape");
  await expect(page.locator(".card")).toHaveCount(1);
  await expect(page.locator(".card")).toBeFocused();
  await page.locator(".filters:visible").getByText("结束").click();
  await expect(page.locator(".card")).toContainText("切换后");
  await page.locator('nav a[href="#code"]').click();
  const code = page.locator("#code");
  await expect(code.locator(".file")).toHaveCount(8);
  await code.getByText("下一页").click();
  await expect(code.locator(".file")).toHaveCount(1);
  await code.getByRole("searchbox").fill("change-8");
  await code.locator("summary").click();
  await expect(code.locator("mark")).toHaveText("change-8");
  await code.getByText("全屏查看").click();
  await expect(page.locator("dialog pre")).toContainText("change-8");
  await page.keyboard.press("Escape");
  // Exercise the embedded Reviewer handshake without launching a desktop program.
  const source = page.url();
  await page.goto("about:blank");
  await page.evaluate(() => addEventListener("message", e => {
    document.body.dataset.review = String(e.data.amoReport.index);
    window.frames[0]!.postMessage({ amoReportResult: { id: e.data.amoReport.id, ok: true } }, "*");
  }));
  await page.evaluate(url => { const frame = document.createElement("iframe"); frame.setAttribute("sandbox", "allow-scripts"); frame.srcdoc = url; document.body.append(frame); }, readFileSync(fileURLToPath(source), "utf8"));
  const embedded = page.frameLocator("iframe");
  await embedded.locator('nav a[href="#code"]').click();
  await embedded.getByRole("searchbox").fill("change-8");
  await embedded.locator("#code summary").click();
  await embedded.getByText("在 AMO 中查看").click();
  await expect(page.locator("body")).toHaveAttribute("data-review", "8");
  expect(errors).toEqual([]);
});
