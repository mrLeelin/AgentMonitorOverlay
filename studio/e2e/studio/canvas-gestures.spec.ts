import { expect, test } from "@playwright/test";
import type { CanvasDoc, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, settlePaint, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function setup(twoTasks = false) {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("gestures") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "卡片点击与拖动" });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "直接拖动任务", workspaceId: ws.id, topicId: topic.id });
  const { task: second } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: twoTasks ? "一起拖动的任务" : "被引用的任务", workspaceId: ws.id, ...(twoTasks ? { topicId: topic.id } : {}) });
  const canvas = () => studio!.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  const empty = await canvas();
  await studio.api("PUT", `/api/topics/${topic.id}/canvas`, { ...empty, nodes: [
    { id: "task", kind: "task", taskId: task.id, groupId: null, pos: { x: 80, y: 110 } },
    { id: "note", kind: "note", text: "直接拖动便签", groupId: null, pos: { x: 450, y: 110 } },
    { id: twoTasks ? "second" : "ref", kind: twoTasks ? "task" : "ref", taskId: second.id, groupId: null, pos: { x: 80, y: 350 } },
    { id: "item", kind: "item", num: 1, title: "直接拖动审阅卡", body: "区分点击与移动", refs: [], status: "todo", sessionId: null, groupId: null, pos: { x: 450, y: 350 } },
  ] });
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await page.getByRole("button", { name: "复位" }).click();
  await page.getByTestId("canvas-sidebar-toggle").click();
  // The viewport keeps widening while the sidebar animates closed. Measure the edge after it settles.
  await expect(page.locator(".canvas-side-slot")).toHaveCSS("width", "0px");
  await expect(page.locator("[data-node-id]")).toHaveCount(4);
  return { page, canvas };
}

test("a new task is centred on the original canvas right-click after pan and zoom", async () => {
  const { page, canvas } = await setup();
  const viewport = (await page.getByTestId("canvas-viewport").boundingBox())!;
  await page.getByRole("button", { name: "缩小", exact: true }).click();
  const x = Math.round(viewport.x + viewport.width * 0.82), y = Math.round(viewport.y + viewport.height * 0.5);
  await page.mouse.move(x + 90, y - 35);
  await page.mouse.down({ button: "middle" });
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up({ button: "middle" });
  await page.mouse.click(x, y, { button: "right" });
  await page.getByRole("menuitem", { name: "在专题里新建任务" }).click();
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  await page.getByLabel("第一句话").fill("在右键位置新建任务");
  await page.getByRole("button", { name: "开始", exact: true }).click();
  await expect(page.getByTestId("task-title")).toHaveText("在右键位置新建任务");
  await page.getByRole("button", { name: "返回画布" }).click();
  const card = page.getByTestId("canvas-card").filter({ hasText: "在右键位置新建任务" });
  await expect(card).toBeVisible();
  const box = (await card.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - x)).toBeLessThan(1);
  expect(Math.abs(box.y + box.height / 2 - y)).toBeLessThan(1);
  expect((await canvas()).nodes).toHaveLength(5);
  await screenshot(studio!.app, "studio", "canvas-task-at-click", page);
});

test("a task filed from a group remembers its point until work starts", async () => {
  const { page, canvas } = await setup();
  const doc = await canvas();
  await studio!.api("PUT", "/api/topics/" + doc.id + "/canvas", { ...doc, groups: [
    { id: "picked-group", title: "新任务分组", workspaceId: null, rect: { x: 100, y: 500, w: 400, h: 190 } },
  ] });
  const group = page.getByTestId("canvas-group");
  await expect(group).toBeVisible();
  const bounds = (await group.boundingBox())!;
  const x = Math.round(bounds.x + 185), y = Math.round(bounds.y + 90);
  await page.mouse.click(x, y, { button: "right" });
  await page.getByRole("menuitem", { name: "在专题里新建任务" }).click();
  await page.getByLabel("第一句话").fill("分组内的待办任务");
  await page.getByRole("button", { name: "放进待办", exact: true }).click();
  await expect(group).toBeVisible();
  expect((await canvas()).nodes).toHaveLength(4);
  const state = await studio!.api<{ tasks: Task[] }>("GET", "/api/state");
  const filed = state.tasks.find((t) => t.title === "分组内的待办任务")!;
  await studio!.api("PATCH", "/api/tasks/" + filed.id, { column: "doing" });
  const card = page.getByTestId("canvas-card").filter({ hasText: filed.title });
  await expect(card).toHaveAttribute("data-group-id", "picked-group");
  const box = (await card.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - x)).toBeLessThan(1);
  expect(Math.abs(box.y + box.height / 2 - y)).toBeLessThan(1);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await screenshot(studio!.app, "studio", "canvas-group-filed-at-click", page);
});

test("holding two tasks at an edge pans under a stationary pointer, then saves only on release", async () => {
  const { page, canvas } = await setup(true);
  await page.getByRole("button", { name: "缩小", exact: true }).click();
  const viewport = (await page.getByTestId("canvas-viewport").boundingBox())!;
  const world = page.getByTestId("canvas-world");
  const task = page.locator('[data-node-id="task"]');
  const second = page.locator('[data-node-id="second"]');
  await task.click({ modifiers: ["Control"] });
  await second.click({ modifiers: ["Control"] });
  await expect(page.locator(".canvas-card.selected")).toHaveCount(2);
  const before = await canvas();
  const start = (await task.boundingBox())!;
  const origin = (await world.boundingBox())!;
  const x = Math.round(viewport.x + viewport.width * 0.6), y = Math.round(viewport.y + 8);
  await page.mouse.move(start.x + 50, start.y + 20);
  await page.mouse.down();
  await page.mouse.move(x, y);
  await expect.poll(async () => (await world.boundingBox())!.y).toBeGreaterThan(origin.y + 70);
  const pinned = (await task.boundingBox())!;
  expect(Math.abs(pinned.y + 20 - y)).toBeLessThan(2);
  expect(Math.abs(pinned.x + 50 - x)).toBeLessThan(2);
  expect(await canvas()).toEqual(before);
  const middle = Math.round(viewport.y + viewport.height / 3);
  await page.mouse.move(x, middle);
  await expect.poll(async () => Math.abs((await task.boundingBox())!.y + 20 - middle)).toBeLessThan(2);
  const stopped = (await world.boundingBox())!;
  await screenshot(studio!.app, "studio", "canvas-multiple-after-pan", page);
  expect(await world.boundingBox()).toEqual(stopped);
  await page.mouse.move(viewport.x + viewport.width - 6, middle);
  await expect.poll(async () => (await world.boundingBox())!.x).toBeLessThan(stopped.x - 60);
  await page.mouse.up();
  await expect.poll(async () => (await canvas()).version).toBe(before.version + 1);
  const saved = await canvas();
  const firstPos = saved.nodes.find((n) => n.id === "task")!.pos;
  expect(saved.nodes.find((n) => n.id === "second")!.pos).toEqual({ x: firstPos.x, y: firstPos.y + 240 });
  const released = (await world.boundingBox())!;
  expect(Math.abs((await task.boundingBox())!.x + 50 - (viewport.x + viewport.width - 6))).toBeLessThan(2);
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  await settlePaint(page);
  expect(await world.boundingBox()).toEqual(released);
  await page.reload();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(task).toHaveCSS("left", firstPos.x + "px");
  await expect(task).toHaveCSS("top", firstPos.y + "px");
});

test("cancel stops diagonal edge panning without committing the card move", async () => {
  const { page, canvas } = await setup();
  const viewport = (await page.getByTestId("canvas-viewport").boundingBox())!;
  const world = page.getByTestId("canvas-world");
  const task = page.locator('[data-node-id="task"]');
  const before = await canvas();
  for (const cancel of ["Escape", "blur"]) {
    await page.getByRole("button", { name: "复位" }).click();
    const origin = (await world.boundingBox())!;
    const start = (await task.boundingBox())!;
    await page.mouse.move(start.x + 50, start.y + 20);
    await page.mouse.down();
    await page.mouse.move(viewport.x + 5, viewport.y + viewport.height - 5);
    await expect.poll(async () => (await world.boundingBox())!.x).toBeGreaterThan(origin.x + 30);
    expect((await world.boundingBox())!.y).toBeLessThan(origin.y - 25);
    if (cancel === "Escape") await page.keyboard.press("Escape");
    else await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(task).toHaveCSS("left", "80px");
    const stopped = await world.boundingBox();
    await page.mouse.up();
    await settlePaint(page);
    expect(await world.boundingBox()).toEqual(stopped);
    expect(await canvas()).toEqual(before);
  }
});

test("two pixel task drag tracks the pointer before release", async () => {
  const { page, canvas } = await setup();
  const card = page.locator('[data-node-id="task"]');
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  const clip = { x: box.x - 12, y: box.y - 12, width: box.width + 24, height: box.height + 24 };
  await page.screenshot({ clip, path: "screenshots/studio/task-press.png" });
  await page.mouse.move(box.x + 52, box.y + 20);
  await expect.poll(async () => (await card.boundingBox())!.x, { timeout: 1000 }).toBe(box.x + 2);
  await page.screenshot({ clip, path: "screenshots/studio/task-drag.png" });
  await page.mouse.up();
  await expect.poll(async () => (await canvas()).nodes.find(n => n.id === "task")!.pos).toEqual({ x: 82, y: 110 });
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
});

test("unselected cards move on the first drag without opening details, including at changed zoom", async () => {
  const { page, canvas } = await setup();
  for (const id of ["task", "note", "ref", "item"]) {
    const card = page.locator(`[data-node-id="${id}"]`);
    const before = (await canvas()).nodes.find((n) => n.id === id)!.pos;
    const box = (await card.boundingBox())!;
    const from = { x: box.x + 50, y: box.y + 20 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
    await page.mouse.move(from.x + 60, from.y + 35, { steps: 5 });
    await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
    await page.mouse.up();
    await expect.poll(async () => (await canvas()).nodes.find((n) => n.id === id)!.pos).toEqual({ x: before.x + 60, y: before.y + 35 });
    await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
    await expect(page.getByTestId("canvas-viewport")).toBeVisible();
  }
  await page.getByRole("button", { name: "放大" }).click();
  const task = page.locator('[data-node-id="task"]');
  const before = (await canvas()).nodes.find((n) => n.id === "task")!.pos;
  const box = (await task.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + 56, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await canvas()).nodes.find((n) => n.id === "task")!.pos).toEqual({ x: before.x + 50, y: before.y + 30 });
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  await screenshot(studio!.app, "studio", "canvas-gestures-drag", page);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(studio!.app, "studio", "canvas-gestures-drag-dark", page);
  await page.reload();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(task).toHaveCSS("left", `${before.x + 50}px`);
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
});

test("a click opens details only on release; small jitter is a click and a later drag closes details", async () => {
  const { page, canvas } = await setup();
  const card = page.locator('[data-node-id="task"]');
  const before = await canvas();
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  await page.mouse.move(box.x + 51, box.y + 21);
  await page.mouse.up();
  await expect(page.getByTestId("canvas-detail")).toBeVisible();
  expect(await canvas()).toEqual(before);
  await screenshot(studio!.app, "studio", "canvas-gestures-click", page);
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 45, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  await expect.poll(async () => (await canvas()).nodes.find((n) => n.id === "task")!.pos).toEqual({ x: 120, y: 135 });
  await card.click();
  await expect(page.getByTestId("canvas-detail")).toBeVisible();
  await card.dblclick();
  await expect(page.getByTestId("task-title")).toHaveText("直接拖动任务");
});

test("fast drags persist and window blur cancels a preview without opening details", async () => {
  const { page, canvas } = await setup();
  const card = page.locator('[data-node-id="task"]');
  let box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 110, box.y + 50);
  await page.mouse.up();
  await expect.poll(async () => (await canvas()).nodes.find((n) => n.id === "task")!.pos).toEqual({ x: 140, y: 140 });
  const saved = await canvas();
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + 45);
  await expect(card).toHaveCSS("left", "180px");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await expect(card).toHaveCSS("left", "140px");
  expect(await canvas()).toEqual(saved);
  await expect(page.getByTestId("canvas-detail")).toHaveCount(0);
  await card.click();
  await expect(page.getByTestId("canvas-detail")).toBeVisible();
});
