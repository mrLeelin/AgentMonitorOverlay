import { expect, test } from "@playwright/test";
import type { CanvasDoc, Session, StudioBot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { legacyWatch } from "../support/legacy-watch.js";

async function prepare(studio: Studio) {
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "薄荷", purpose: "复核", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("watch") });
  const panel = studio.page.getByTestId("bot-action");
  return { bot, project, panel };
}

test("27 and 28 watch local additions and show real participation without auto-dispatch", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const { project, bot, panel } = await prepare(studio);
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "发布检查", workspaceIds: [project.id] });
    const nav = page.getByTestId("scope-topic-" + topic.title);
    await legacyWatch(studio, bot.id, "topic", topic.id);
    await expect(panel).toBeHidden();
    await nav.click();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    const strip = page.getByTestId("bot-watch-strip");
    await expect(strip).toContainText("薄荷 · 专题提醒");
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "校对更新说明", workspaceId: project.id, topicId: topic.id });
    await expect(page.getByTestId("bot-watch-alert")).toContainText(task.title);
    await expect(strip).toContainText("1 项");
    const track = page.getByTestId("bot-watch-detail");
    await strip.getByRole("button", { name: /工作轨迹/ }).click();
    await expect(track).toContainText("未参与");
    await track.getByRole("button", { name: "安排任务" }).click();
    await panel.getByRole("button", { name: "添加协作", exact: true }).click();
    await panel.getByRole("button", { name: /确认加入/ }).click();
    await expect(panel).toContainText("已加入 1 项");
    await panel.getByRole("button", { name: "完成", exact: true }).click();
    await strip.getByRole("button", { name: /工作轨迹/ }).click();
    await track.getByRole("button", { name: /与我有关/ }).click();
    await expect(track).toContainText("协作");
    await screenshot(app, "studio", "bot-watch-track", page);
    await track.getByRole("button", { name: "关闭专题提醒" }).click();
    await expect(strip).toBeHidden();
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("28 traces related visible cards at their live zoom without modifying the canvas", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const { project, bot } = await prepare(studio);
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "视觉验收", workspaceIds: [project.id] });
    const canvas = "/api/topics/" + topic.id + "/canvas";
    for (const title of ["首页布局", "浮窗边界", "字号校对"]) {
      const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title, workspaceId: project.id, topicId: topic.id });
      await studio.api("PUT", "/api/tasks/" + task.id + "/canvas", { onCanvas: true });
      if (title !== "字号校对") await studio.api("PATCH", "/api/tasks/" + task.id + "/capabilities", { add: bot.id });
    }
    const doc = await studio.api<CanvasDoc>("GET", canvas);
    await studio.api("PUT", canvas, { ...doc, nodes: doc.nodes.map((node, i) => ({ ...node, pos: { x: 80 + (i % 2) * 350, y: 140 + i * 130 } })) });
    const before = await studio.api<CanvasDoc>("GET", canvas);
    const nav = page.getByTestId("scope-topic-" + topic.title);
    await legacyWatch(studio, bot.id, "topic", topic.id);
    await nav.click();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    const trace = page.getByTestId("bot-watch-trace");
    await expect(page.getByTestId("canvas-card")).toHaveCount(3);
    await trace.click();
    const world = page.getByTestId("canvas-world");
    await expect(world.locator(".bot-watch-pin")).toHaveCount(2);
    await expect(world.locator(".bot-watch-face")).toBeVisible();
    await page.getByRole("button", { name: "缩小", exact: true }).click();
    await expect(world.locator(".bot-watch-stage")).toHaveCSS("pointer-events", "none");
    await screenshot(app, "studio", "bot-watch-trace", page);
    await trace.click();
    await expect(world.locator(".bot-watch-stage")).toHaveCount(0);
    expect(await studio.api("GET", canvas)).toEqual(before);
  } finally { await studio.close(); }
});

test("29 a late listener response cannot change the recipient of a newer draft", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: "第一位看到的测试回复" }) });
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  try {
    const { page } = studio;
    const { project, bot, panel } = await prepare(studio);
    const second = await studio.api<StudioBot>("POST", "/api/bots", { name: "小紫", purpose: "排版", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "窗口测试", workspaceId: project.id });
    const chat = await studio.api<Session>("POST", "/api/tasks/" + task.id + "/sessions", { profileId: "codex-mock" });
    await page.getByTestId("task-card").filter({ hasText: task.title }).first().click();
    await legacyWatch(studio, bot.id, "session", chat.id);
    const listener = page.getByTestId("bot-listener");
    await studio.api("POST", "/api/sessions/" + chat.id + "/messages", { text: "检查工具栏" });
    await expect(page.getByTestId("bot-listen-alert")).toContainText("会话提醒", { timeout: 30_000 });
    const line = page.locator(".msg-agent p").first();
    await expect(line).toContainText("第一位");
    await page.route("**/api/sessions/" + chat.id + "/items**", async route => {
      const response = await route.fetch();
      await delayed;
      await route.fulfill({ response });
    });
    await listener.getByRole("button", { name: "请它点评" }).click();
    await expect(listener).toContainText("读取中");
    await page.getByTestId("bots-nav").getByRole("button", { name: second.name, exact: true }).hover();
    await page.mouse.down(); await line.hover(); await page.mouse.up();
    await panel.locator(".bot-brief-doc summary").click();
    const ref = panel.getByLabel("引用内容 1");
    await ref.fill("仅供小紫的草稿");
    release();
    await expect(listener).toContainText("请它点评");
    await expect(panel.locator(".bot-brief-people")).toHaveText(second.name);
    await expect(ref).toHaveValue("仅供小紫的草稿");
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { release(); await studio.close(); }
});

test("29 listens to status only and opens a review draft on request", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: "建议调整图标间距。" }) });
  try {
    const { page, app } = studio;
    const { project, bot, panel } = await prepare(studio);
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "界面讨论", workspaceId: project.id });
    const chat = await studio.api<Session>("POST", "/api/tasks/" + task.id + "/sessions", { profileId: "codex-mock" });
    await page.getByTestId("task-card").filter({ hasText: task.title }).first().click();
    await legacyWatch(studio, bot.id, "session", chat.id);
    const listener = page.getByTestId("bot-listener");
    await expect(listener).toContainText("薄荷 · 会话提醒");
    await studio.api("POST", "/api/sessions/" + chat.id + "/messages", { text: "检查工具栏。" });
    await expect(page.getByTestId("bot-listen-alert")).toContainText("会话提醒", { timeout: 30_000 });
    await screenshot(app, "studio", "bot-watch-listen", page);
    await listener.getByRole("button", { name: "请它点评" }).click();
    await expect(panel).toContainText("旁听摘录");
    await panel.locator(".bot-brief-doc summary").click();
    await expect(panel.getByLabel("引用内容 1")).toHaveValue("建议调整图标间距。");
    await page.keyboard.press("Escape");
    await listener.getByRole("button", { name: "关闭会话提醒" }).click();
    await expect(listener).toBeHidden();
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});
