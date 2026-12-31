import { expect, test, type Locator } from "@playwright/test";
import { launchStudio, screenshot } from "../support/studio.js";
import type { Task, Topic } from "@amo-studio/protocol";

async function drag(grip: Locator, dx: number, dy: number, start = .5) {
  const mouse = grip.page().mouse;
  const box = (await grip.boundingBox())!;
  const x = box.x + box.width * start, y = box.y + box.height / 2;
  await mouse.move(x, y);
  await mouse.down();
  await mouse.move(x + dx, y + dy, { steps: 8 });
  await mouse.up();
}

async function move(panel: Locator, grip: Locator, dx: number, dy: number, start?: number) {
  await expect(grip).toBeVisible();
  await panel.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const before = (await panel.boundingBox())!;
  await drag(grip, dx, dy, start);
  const moved = { ...before, x: before.x + dx, y: before.y + dy };
  expect(await panel.boundingBox()).toEqual(moved);
  return moved;
}

test("指挥舱缩放时对边固定，移动后重开保留，双击标题复位", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "发布检查" });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "检查项目 Unity 版本", topicId: topic.id, lead: true, leadMode: "local" });
    await studio.api("POST", "/api/tasks", { title: "核对 ProjectVersion.txt 的 Unity 版本", column: "done", managerTaskId: task.id, topicId: topic.id });
    const command = page.getByRole("button", { name: "打开指挥舱" });
    const box = page.locator(".lead-cmd-modal");
    const title = box.locator(".lead-cmd-title");
    await command.click();
    await expect(box.getByTestId("lead-exec-card")).toHaveCount(1);
    await screenshot(app, "studio", "lead-frame-default", page);
    const start = (await box.boundingBox())!;
    await page.mouse.move(start.x + start.width - 7, start.y + start.height - 7);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width - 507, start.y + start.height - 247, { steps: 12 });
    await page.mouse.up();
    await screenshot(app, "studio", "lead-frame-smaller", page);
    expect(await box.boundingBox()).toEqual({ ...start, width: start.width - 500, height: start.height - 240 });
    const moved = await move(box, title, 150, 85);
    await screenshot(app, "studio", "lead-frame-moved", page);
    expect(await box.locator(".lead-v3-nav").evaluate(el => getComputedStyle(el).flexDirection)).toBe("row");
    const search = box.getByTestId("lead-cmd-search");
    await search.fill("ProjectVersion");
    await box.getByTestId("lead-view-v8").click();
    await expect(box.getByTestId("lead-lane-done")).toContainText("1 张");
    await box.getByTestId("lead-view-v3").click();
    await expect(search).toHaveValue("ProjectVersion");
    expect(await box.boundingBox()).toEqual(moved);
    await box.getByTestId("lead-cmd-close").click();
    await expect(box).toHaveCount(0);
    await command.click();
    await expect(title).toBeVisible();
    await box.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    expect(await box.boundingBox()).toEqual(moved);
    for (const edge of ["n", "w", "s", "e", "nw", "ne", "se", "sw"]) {
      const before = (await box.boundingBox())!;
      await drag(box.locator(`[data-edge="${edge}"]`), 16, 12);
      const dx = edge.includes("w") ? 16 : 0, dy = edge.includes("n") ? 12 : 0;
      expect(await box.boundingBox(), edge).toEqual({
        x: before.x + dx, y: before.y + dy,
        width: before.width - dx + (edge.includes("e") ? 16 : 0),
        height: before.height - dy + (edge.includes("s") ? 12 : 0),
      });
    }
    const grip = box.getByRole("button", { name: "调整指挥舱大小" });
    const resized = (await box.boundingBox())!;
    await grip.press("ArrowLeft");
    expect(await box.boundingBox()).toEqual({ ...resized, width: resized.width - 12 });
    await drag(grip, -420, -260);
    await expect(box).toBeInViewport({ ratio: 1 });
    expect(await box.locator(".lead-cmd-toolbar").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(box.getByTestId("lead-exec-card")).toBeInViewport({ ratio: .99 });
    await screenshot(app, "studio", "lead-frame-min", page);
    await drag(title, -480, -340);
    await expect(box).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("board-selection-box")).toHaveCount(0);
    await title.dblclick();
    expect(await box.boundingBox()).toEqual(start);
    const win = await app.browserWindow(page);
    await win.evaluate(w => w.webContents.setZoomFactor(1.5));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(start.width);
    await expect(box).toBeInViewport({ ratio: .999 });
    await screenshot(app, "studio", "lead-frame-zoom", page);
    await win.evaluate(w => w.webContents.setZoomFactor(1));
    await expect.poll(() => box.boundingBox()).toEqual(start);
    await page.keyboard.press("Escape");
    await expect(box).toHaveCount(0);
    await studio.api("POST", "/api/tasks", { title: "复核安装路径", column: "doing", managerTaskId: task.id, topicId: topic.id });
    await page.reload();
    await command.click();
    await expect(box.getByTestId("lead-exec-card")).toHaveCount(2);
    await expect(box.getByTestId("lead-filter-doing")).toHaveText("进行中 (1)");
    await expect(box.getByTestId("lead-filter-done")).toHaveText("已完成 (1)");
    await expect(box.getByTestId("lead-exec-card").first()).toContainText("复核安装路径");
    await box.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    expect(await box.boundingBox()).toEqual(start);
    await box.getByTestId("lead-view-v8").click();
    await drag(grip, -500, -240);
    await expect(box.getByTestId("lead-lane-doing")).toContainText("1 张");
    await expect(box.getByTestId("lead-lane-done")).toContainText("1 张");
    await screenshot(app, "studio", "lead-frame-lanes", page);
    await grip.press("Enter");
    expect(await box.boundingBox()).toEqual(start);
  } finally {
    await studio.close();
  }
});

test("drag nested forms and the folder picker without moving the underlying dialog or losing text", async () => {
  const studio = await launchStudio({ mockModel: false });
  try {
    const { page, app } = studio;
    await page.getByTestId("new-topic").click();
    const topic = page.getByRole("dialog", { name: "新建专题" });
    const field = topic.getByRole("textbox", { name: "专题名称" });
    await field.fill("界面检查");
    const position = await move(topic, topic.locator(".create-dialog-head"), -160, 50);
    await drag(field, -40, 0);
    expect(await topic.boundingBox()).toEqual(position);
    await expect(field).toHaveValue("界面检查");
    await topic.getByRole("button", { name: "+ 添加项目" }).click();
    const project = page.getByRole("dialog", { name: "新建项目" });
    const middle = await move(project, project.locator(".create-dialog-head"), 170, -40);
    await project.getByRole("button", { name: "关联电脑上的文件夹" }).click();
    const picker = page.getByRole("dialog", { name: "选择文件夹" });
    await move(picker, picker.locator(".modal-title"), -80, 80);
    expect(await project.boundingBox()).toEqual(middle);
    expect(await topic.boundingBox()).toEqual(position);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(project).toHaveCount(0);
    await expect(field).toHaveValue("界面检查");
    await drag(topic.getByLabel("调整新建专题弹窗大小"), 30, 25);
    const resized = (await topic.boundingBox())!;
    expect(resized.width).toBe(Math.round(position.width + 60));
    expect(resized.height).toBe(Math.round(position.height + 50));
    await screenshot(app, "studio", "dialog-topic-resized", page);
    await page.keyboard.press("Escape");
    await expect(topic).toHaveCount(0);
    await page.getByTestId("new-topic").click();
    await expect(topic).toBeVisible();
    await topic.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    await screenshot(app, "studio", "dialog-topic-reopened", page);
    expect(await topic.boundingBox()).toEqual(resized);
    await topic.getByRole("button", { name: "+ 添加项目" }).click();
    await expect(project).toBeVisible();
    await expect.poll(() => project.boundingBox()).toEqual(middle);
    await page.keyboard.press("Escape");
    await topic.locator(".create-dialog-head").dblclick();
    const centered = { ...resized, x: resized.x + 160, y: resized.y - 50 };
    expect(await topic.boundingBox()).toEqual(centered);
    await page.keyboard.press("Escape");
    await page.getByTestId("new-topic").click();
    await expect.poll(() => topic.boundingBox()).toEqual(centered);
  } finally { await studio.close(); }
});

test("settings stays reachable on window resize and the native drawing dialog keeps its controls", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await move(settings, settings.locator(".settings-sidebar-title-row"), 160, 55);
    const search = settings.getByLabel("搜索设置", { exact: true });
    await search.fill("外观");
    const moved = await move(settings, settings.locator(".settings-page-head"), -25, -20);
    await expect(search).toHaveValue("外观");
    await drag(settings.getByTestId("settings-grip"), 24, -30);
    const placed = (await settings.boundingBox())!;
    expect(placed.width).toBe(Math.round(moved.width + 48));
    expect(placed.height).toBe(Math.round(moved.height - 30));
    await screenshot(app, "studio", "dialog-settings-placed", page);
    const window = await app.browserWindow(page);
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await window.evaluate(win => win.setSize(1000, 720));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(1100);
    await expect(settings).toBeInViewport({ ratio: .999 });
    await screenshot(app, "studio", "dialog-settings-narrow", page);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    // Electron 的外框尺寸在 Windows 下可能包含隐藏边框。用相同的内容区比较恢复结果。
    await window.evaluate((win, size) => win.setContentSize(size.width, size.height), viewport);
    await page.setViewportSize(viewport);
    await page.reload();
    expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(viewport);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect.poll(() => settings.boundingBox()).toEqual(placed);
    await screenshot(app, "studio", "dialog-settings-reloaded", page);
    await settings.getByRole("button", { name: "关闭设置" }).click();
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /绘图/ }).click();
    const sketch = page.getByRole("dialog", { name: "绘图", exact: true });
    const position = await move(sketch, sketch.locator(".sketch-header"), -110, 8, .18);
    await drag(sketch.locator(".sketch-board canvas").first(), 50, 20);
    expect(await sketch.boundingBox()).toEqual(position);
    await expect(sketch.getByRole("button", { name: /撤销/ })).toBeEnabled();
    await screenshot(app, "studio", "dialog-sketch-moved", page);
    await sketch.getByRole("button", { name: "关闭绘图" }).click();
    await expect(sketch).toHaveCount(0);
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /绘图/ }).click();
    await expect.poll(() => sketch.boundingBox()).toEqual(position);
  } finally { await studio.close(); }
});
