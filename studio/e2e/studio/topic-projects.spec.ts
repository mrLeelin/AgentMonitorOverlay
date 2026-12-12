import { expect, test } from "@playwright/test";
import type { Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("shows the current topic's linked projects beside its title on the board and canvas", async () => {
  studio = await launchStudio();
  const { api, app, page, workspace } = studio;
  await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
  const client = await api<Workspace>("POST", "/api/workspaces", { path: workspace("client"), name: "JellybeanUnity" });
  const art = await api<Workspace>("POST", "/api/workspaces", { path: workspace("art"), name: "Psd导入Unity工具" });
  const ui = await api<Workspace>("POST", "/api/workspaces", { path: workspace("ui"), name: "UGUIAnimationStudio" });
  const topic = await api<Topic>("POST", "/api/topics", { title: "通用物品替换" });
  const other = await api<Topic>("POST", "/api/topics", { title: "另一个专题", workspaceIds: [ui.id] });
  const brand = page.locator(".topbar .brand");
  const chip = brand.getByRole("button", { name: /^关联项目/ });
  const popup = page.getByRole("region", { name: "专题关联项目" });
  const projectNames = popup.getByRole("listitem");

  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await expect(brand.getByText("暂无关联项目", { exact: true })).toBeVisible();
  await api("POST", "/api/tasks", { title: "公共空间任务", topicId: topic.id });
  await expect(brand.getByText("暂无关联项目", { exact: true })).toBeVisible();
  await api("PATCH", `/api/topics/${topic.id}`, { workspaceIds: [client.id, ui.id] });
  await api("POST", "/api/tasks", { title: "客户端任务", workspaceId: client.id, topicId: topic.id });
  const { task: artTask } = await api<{ task: Task }>("POST", "/api/tasks", { title: "美术工具任务", workspaceId: art.id, topicId: topic.id });
  await expect(chip).toHaveText("关联项目JellybeanUnity+2");

  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(1600, 820), page.url());
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "topic-projects-dark", page);
  await chip.focus();
  await page.keyboard.press("Enter");
  await expect(projectNames).toHaveText(["JellybeanUnity", "UGUIAnimationStudio", "Psd导入Unity工具"]);
  const chipBox = (await chip.boundingBox())!;
  const popupBox = (await popup.boundingBox())!;
  expect(Math.abs(popupBox.x - chipBox.x)).toBeLessThan(3);
  expect(popupBox.y).toBeGreaterThanOrEqual(chipBox.y + chipBox.height);
  await screenshot(app, "studio", "topic-projects-open-dark", page);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await expect(chip).toBeFocused();

  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(chip).toBeVisible();
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 600), page.url());
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await expect(chip).toBeHidden();
  await brand.locator(".tb-topic").click();
  await expect(projectNames).toHaveCount(3);
  const narrowBox = (await popup.boundingBox())!;
  expect(narrowBox.x + narrowBox.width).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  await screenshot(app, "studio", "topic-projects-canvas-light-narrow", page);
  await page.getByRole("button", { name: "深色模式", exact: true }).click();
  await expect(popup).toBeHidden();
  await page.getByRole("button", { name: "看板", exact: true }).click();

  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(1800, 820), page.url());
  await api("POST", `/api/tasks/${artTask.id}/archive`);
  await api("POST", `/api/workspaces/${ui.id}/archive`);
  await expect(chip).toHaveAccessibleName("关联项目（1 个）：JellybeanUnity");
  await expect(chip).toHaveText("关联项目JellybeanUnity");
  await chip.click();
  await expect(projectNames).toHaveText(["JellybeanUnity"]);
  await page.getByTestId(`scope-topic-${other.title}`).click();
  await expect(popup).toBeHidden();
  await expect(brand.getByText("暂无关联项目", { exact: true })).toBeVisible();
  await page.getByTestId("scope-all").click();
  await expect(brand.locator(".topic-projects-chip")).toHaveCount(0);
});

test("truncates long top bar names and shows the full names on hover", async () => {
  studio = await launchStudio();
  const { api, app, page, workspace } = studio;
  await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
  const longProject = "JellybeanUnityEditorUtilitiesForCollectionActivitiesAndItemReplacement";
  const longTopic = "#4 · 收集活动整个 UI 替换 MainTopBarView 设计稿 https://example.test/design/wcwftRK3r0q9abcd123efg";
  const project = await api<Workspace>("POST", "/api/workspaces", { path: workspace("client"), name: longProject });
  const topic = await api<Topic>("POST", "/api/topics", { title: longTopic, workspaceIds: [project.id] });
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 600), page.url());
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

  const topicName = page.locator(".topbar .brand-scope .topbar-name-text");
  const projectName = page.locator(".topbar .topic-projects-name .topbar-name-text");
  await expect.poll(() => page.locator(".topbar").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const tooltip = page.locator(".topbar-name-tip");
  for (const [label, fullName] of [[topicName, longTopic], [projectName, longProject]] as const) {
    if (fullName === longProject) await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(1920, 820), page.url());
    await expect.poll(() => label.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    await expect(label).toHaveCSS("text-overflow", "ellipsis");
    await label.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText(fullName);
    expect(await tooltip.evaluate((node) => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= window.innerWidth && node.scrollWidth <= node.clientWidth;
    })).toBe(true);
    if (fullName === longTopic) await screenshot(app, "studio", "topic-name-hover-dark-narrow", page);
    else await screenshot(app, "studio", "topic-project-name-hover-dark-wide", page);
  }

  await page.getByRole("button", { name: /^关联项目/ }).click();
  await expect(tooltip).toBeHidden();
  await expect(page.getByRole("region", { name: "专题关联项目" })).toContainText(longProject);
  await page.keyboard.press("Escape");

  await api("PATCH", `/api/topics/${topic.id}`, { title: "通用物品替换" });
  await api("PATCH", `/api/workspaces/${project.id}`, { name: "JellybeanUnity" });
  await expect(topicName).toHaveText("通用物品替换");
  await expect(projectName).toHaveText("JellybeanUnity");
  await expect.poll(() => topicName.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await topicName.hover();
  await expect(tooltip).toBeHidden();
});
