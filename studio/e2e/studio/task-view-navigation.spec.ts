import { expect, test } from "@playwright/test";
import type { Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function setup() {
  studio = await launchStudio({ mockModel: false });
  const { app, page, workspace, api } = studio;
  for (const [project, title] of [["alpha", "界面设计"], ["beta", "关卡测试"]] as const) {
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: workspace(project) });
    const topic = await api<Topic>("POST", "/api/topics", { title });
    const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title: title + "任务", workspaceId: ws.id, topicId: topic.id });
    await api("PUT", `/api/tasks/${task.id}/canvas`, { onCanvas: true });
    if (project === "beta") await api("POST", "/api/tasks", { title: "独立任务", workspaceId: ws.id });
  }
  const open = async (name: string) => {
    await page.keyboard.press("Control+k");
    await page.getByTestId("search-input").fill(name);
    await page.getByTestId("search-row").filter({ hasText: name }).first().click();
    await expect(page.getByTestId("task-title")).toHaveText(name);
  };
  const shot = (name: string) => screenshot(app, "studio", "task-nav-" + name, page);
  return { page, app, open, shot };
}

test("跨项目搜索后顶栏看板显示当前任务，历史后退仍能回原项目", async () => {
  const { page, open, shot } = await setup();
  await page.getByTestId("scope-ws-alpha").click();
  await open("关卡测试任务");
  await expect(page.locator(".topbar .brand")).toContainText("beta");
  await expect(page.locator(".viewbar-chip").first()).toHaveText("beta");
  await expect(page.getByRole("button", { name: "画布", exact: true })).toBeEnabled();
  await shot("task");
  await page.getByRole("button", { name: "返回看板" }).click();
  await expect(page.getByTestId("task-card").first()).toBeVisible();
  await shot("board");
  await expect(page.getByTestId("scope-ws-beta")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("task-card").filter({ hasText: "关卡测试任务" })).toBeVisible();
  await page.getByTestId("nav-back").click();
  await expect(page.getByTestId("task-title")).toHaveText("关卡测试任务");
  await page.getByTestId("nav-back").click();
  await expect(page.getByTestId("scope-ws-alpha")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("task-card")).toContainText("界面设计任务");
  await page.getByTestId("nav-forward").click();
  await expect(page.getByTestId("task-title")).toHaveText("关卡测试任务");
  await expect(page.getByTestId("scope-ws-beta")).toHaveAttribute("aria-current", "true");
});

test("跨专题打开任务，切到画布后标题、卡片和看板属于同一专题", async () => {
  const { page, open, shot } = await setup();
  await page.getByTestId("scope-topic-界面设计").click();
  await open("关卡测试任务");
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toContainText("关卡测试任务");
  await shot("canvas");
  await expect(page.getByTestId("scope-topic-关卡测试")).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".topbar .brand")).toContainText("关卡测试");
  await page.reload();
  await expect(page.getByTestId("canvas-card")).toContainText("关卡测试任务");
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("scope-topic-关卡测试")).toHaveAttribute("aria-current", "true");
  await page.getByRole("button", { name: "看板", exact: true }).click();
  await expect(page.getByTestId("task-card")).toContainText("关卡测试任务");
});

test("无专题的任务不能跳到别的画布", async () => {
  const { page, app, open, shot } = await setup();
  await page.getByTestId("scope-topic-界面设计").click();
  await open("独立任务");
  const canvas = page.getByRole("button", { name: "画布", exact: true });
  await shot("standalone");
  await expect(canvas).toBeDisabled();
  await expect(canvas).toHaveAttribute("title", "任务未加入专题，暂无画布");
  await app.evaluate(({ BrowserWindow }, url) => {
    const win = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!;
    win.setSize(960, 800);
    win.webContents.setZoomFactor(1.25);
  }, page.url());
  await page.getByRole("button", { name: "切换视图" }).click();
  await expect(page.locator(".tb-view-menu").getByRole("button", { name: "画布" })).toBeDisabled();
  await shot("compact");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "返回看板" }).click();
  await expect(page.getByTestId("task-card").filter({ hasText: "独立任务" })).toBeVisible();
});

test("从画布跨专题搜索，任务的返回画布和看板都指向新专题", async () => {
  const { page, open } = await setup();
  await page.getByTestId("scope-topic-界面设计").click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toContainText("界面设计任务");
  await open("关卡测试任务");
  await page.getByRole("button", { name: "返回画布" }).click();
  await expect(page.getByTestId("canvas-card")).toContainText("关卡测试任务");
  await page.getByTestId("nav-back").click();
  await page.getByRole("button", { name: "看板", exact: true }).click();
  await expect(page.getByTestId("task-card")).toContainText("关卡测试任务");
});
