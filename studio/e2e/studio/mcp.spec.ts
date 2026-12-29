import { expect, test } from "@playwright/test";
import type { CanvasDoc, Session, Task, Workspace, Topic } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// Managed sessions get the AMO MCP automatically: a Codex session (over HTTP with an MCP-only token) and a Claude
// session (in-process) each read the canvas and quote it in their reply. Mock models only.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("a Claude lead shows its live built-in MCP without the project's optional servers", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-mcp") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "主控工具边界", workspaceIds: [ws.id] });
  await studio.api("POST", "/api/mcp/servers", { name: "optional-tool", spec: { type: "stdio", command: "optional-absent-fixture" }, on: false });
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "核对当前任务", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
    firstSession: { profileId: "claude-mock", text: "[[mcp: task_get {}]]" },
  });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-MCP:", { timeout: 60_000 });
  await expect.poll(() => studio!.api("GET", `/api/sessions/${session.id}/mcp`)).toMatchObject({
    live: true, amoOnly: true, perSession: false, entries: [], amoStatus: { status: "connected" },
  });
  await expect(page.getByTestId("session-options")).not.toContainText("MCP");
  await page.getByTestId("env-refresh").click();
  await expect(page.getByTestId("env-mcp-amo")).toContainText("✓ 已连接");
  await expect(page.getByTestId("env-mcp-count")).toHaveCount(0);
  await page.getByTestId("env-mcp-toggle").click();
  await expect(page.getByTestId("mcp-built-in")).toContainText("已连接");
  await expect(page.getByTestId("mcp-tray")).not.toContainText("optional-tool");
  await expect(page.getByTestId("mcp-tray").getByRole("checkbox")).toHaveCount(0);
  await screenshot(app, "studio", "lead-mcp-built-in", page);
});

test("Codex and Claude sessions read the canvas through the AMO MCP", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "画布" });
  const canvas = await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  await studio.api("PUT", `/api/topics/${topic.id}/canvas`, { ...canvas, groups: [{ id: "g1", title: "掉落表", workspaceId: ws.id, rect: { x: 0, y: 0, w: 400, h: 300 } }] });

  for (const [profileId, title] of [
    ["codex-mock", "Codex 读画布"],
    ["claude-mock", "Claude 读画布"],
  ] as const) {
    await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title,
      workspaceId: ws.id, topicId: topic.id,
      firstSession: { profileId, text: "[[mcp: canvas_read]]" },
    });
    const back = page.getByRole("button", { name: "返回看板" });
    if (await back.isVisible()) await back.click();
    await page.getByTestId("task-card").filter({ hasText: title }).click();
    try {
      await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-MCP:", { timeout: 60_000 });
    } catch (err) {
      const tools = profileId === "codex-mock" ? studio.mock!.requests.at(-1)?.tools : studio.claudeMock!.requests.at(-1)?.tools;
      console.log(`${profileId} offered tools:`, JSON.stringify(tools));
      throw err;
    }
    await expect(page.getByTestId("msg-agent").last()).toContainText("分组「掉落表」（工作区 alpha）");
  }
  await screenshot(studio.app, "stage-4", "S4-07-mcp-canvas", page);
});

test("Codex and Claude sessions record progress on their own task through the AMO MCP", async () => {
  studio = await launchStudio();
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "画布" });
  for (const [profileId, title] of [
    ["codex-mock", "Codex 记进度"],
    ["claude-mock", "Claude 记进度"],
  ] as const) {
    const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title,
      workspaceId: ws.id, topicId: topic.id,
      firstSession: { profileId, text: `[[mcp: task_note_add {"text":"${title}：导入已改完"}]]` },
    });
    // Writing to its own task needs no approval; the note carries the session that wrote it.
    await expect
      .poll(async () => (await studio!.api<Array<{ sessionId: string | null; text: string }>>("GET", `/api/tasks/${task.id}/notes`)).map((n) => [n.sessionId, n.text]), { timeout: 60_000 })
      .toEqual([[session.id, `${title}：导入已改完`]]);
    const items = await studio.api<Array<{ type: string }>>("GET", `/api/sessions/${session.id}/items`);
    expect(items.some((i) => i.type === "approval")).toBe(false);
  }
});

test("bot_create asks before saving and updates the live Bot list", async () => {
  studio = await launchStudio();
  const { page, api, app } = studio;
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const bots = () => api<Array<{ id: string; name: string }>>("GET", "/api/bots");
  for (const [profileId, name, purpose, permission] of [
    ["codex-mock", "项目校对员", "核对说明", "read-only"],
    ["claude-mock", "项目记录员", "整理反馈", "plan"],
  ] as const) {
    const title = "添加" + name;
    const before = await bots();
    await api("POST", "/api/tasks", {
      title, workspaceId: ws.id,
      firstSession: { profileId, options: { permission: profileId === "codex-mock" ? "workspace-write" : "default" }, text: `[[mcp: bot_create ${JSON.stringify({ name, purpose, currentProject: true })}]]` },
    });
    const back = page.getByRole("button", { name: "返回看板" });
    if (await back.isVisible()) await back.click();
    await page.getByTestId("task-card").filter({ hasText: title }).click();
    const card = page.getByTestId("approval").last();
    await expect(card).toHaveAttribute("data-state", "pending", { timeout: 60_000 });
    await expect(card).toContainText("bot_create");
    expect(await bots()).toEqual(before);
    await screenshot(app, "studio", "bot-create-approve-" + profileId, page);
    let dropped = 0;
    if (before.length) await page.route("**/api/bots", route => {
      if (route.request().method() !== "GET") return route.continue();
      dropped++;
      return route.abort();
    }, { times: 1 });
    await card.getByRole("button", { name: "批准" }).click();
    const reply = page.getByTestId("msg-agent").last();
    await expect(reply).toContainText("created", { timeout: 60_000 });
    const saved = await bots();
    expect(saved).toHaveLength(before.length + 1);
    const bot = saved.find(b => b.name === name)!;
    expect(bot).toMatchObject({ name, purpose, profileId, permission, workspaceId: ws.id, enabled: true, homeSessionId: null });
    await expect(reply).toContainText(bot.id);
    await expect(page.getByTestId("bots-nav").getByRole("button", { name, exact: true })).toBeVisible();
    expect(dropped).toBe(before.length ? 1 : 0);
    await screenshot(app, "studio", "bot-create-receipt-" + profileId, page);
  }
});

test("bot folders migrate once and follow approved MCP changes in the live sidebar", async () => {
  studio = await launchStudio();
  const { page, api, app } = studio;
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const project = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Deck") });
  const bot = await api<{ id: string }>("POST", "/api/bots", {
    name: "关卡策划", purpose: "检查关卡", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true,
  });
  await page.evaluate(id => localStorage.setItem("amo.bots.folders", JSON.stringify([
    { id: "old", name: "关卡", color: "#123456", botIds: [id], collapsed: true },
  ])), bot.id);
  await page.reload();
  const nav = page.getByTestId("bots-nav");
  const old = nav.getByRole("button", { name: /关卡\s*1/ });
  await expect(old).toHaveAttribute("aria-expanded", "false");
  await old.click();
  await expect(nav.getByRole("button", { name: "关卡策划", exact: true })).toBeVisible();
  await screenshot(app, "studio", "bot-folder-imported", page);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("amo.bots.folders"))).toBeNull();
  for (const [tool, args, status] of [
    ["bot_create", { name: "卡牌策划", purpose: "核对卡牌", project: project.name, workProjects: [project.id], permission: "read-only" }, "created"],
    ["bot_folder_create", { name: "卡牌组" }, "created"],
    ["bot_folder_move", { bot: "卡牌策划", folder: "卡牌组" }, "moved"],
  ] as const) {
    const title = "验证 " + tool;
    await api("POST", "/api/tasks", { title, workspaceId: ws.id, firstSession: {
      profileId: "codex-mock", options: { permission: "workspace-write" }, text: `[[mcp: ${tool} ${JSON.stringify(args)}]]`,
    } });
    const back = page.getByRole("button", { name: "返回看板" });
    if (await back.isVisible()) await back.click();
    await page.getByTestId("task-card").filter({ hasText: title }).click();
    const card = page.getByTestId("approval").last();
    await expect(card).toContainText(tool, { timeout: 20_000 });
    await card.getByRole("button", { name: "批准" }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText(status);
  }
  const group = nav.locator(".bot-nav-folder").filter({ hasText: "卡牌组" });
  await expect(group.getByRole("button", { name: "卡牌策划", exact: true })).toBeVisible();
  await screenshot(app, "studio", "bot-folder-mcp", page);
  await group.getByRole("button", { name: /卡牌组/ }).click();
  await expect(group.getByRole("button", { name: "卡牌策划", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(group.getByRole("button", { name: /卡牌组/ })).toHaveAttribute("aria-expanded", "false");
  await expect(old).toHaveAttribute("aria-expanded", "true");
  await screenshot(app, "studio", "bot-folder-reopened", page);
});

test("canvas changes from Codex and Claude sessions wait for the person's approval", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "画布" });
  const groups = async () => (await studio!.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`)).groups.map((g) => g.title);
  for (const [profileId, title] of [
    ["codex-mock", "Codex 建的组"],
    ["claude-mock", "Claude 建的组"],
  ] as const) {
    await studio.api("POST", "/api/tasks", {
      title,
      workspaceId: ws.id, topicId: topic.id,
      firstSession: { profileId, text: `[[mcp: canvas_group_create {"title":"${title}"}]]` },
    });
    const back = page.getByRole("button", { name: "返回看板" });
    if (await back.isVisible()) await back.click();
    await page.getByTestId("task-card").filter({ hasText: title }).click();
    // Codex asks through an MCP elicitation, Claude through canUseTool: both become the same approval card.
    const card = page.getByTestId("approval").last();
    await expect(card).toHaveAttribute("data-state", "pending", { timeout: 60_000 });
    await expect(card).toContainText("canvas_group_create");
    expect(await groups()).not.toContain(title);
    await card.getByRole("button", { name: "批准" }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-MCP:", { timeout: 60_000 });
    expect(await groups()).toContain(title);
  }
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.locator(".group-title", { hasText: "Claude 建的组" })).toBeVisible();
  await expect(page.locator(".group-title", { hasText: "Codex 建的组" })).toBeVisible();
  await screenshot(studio.app, "stage-5", "S5-05-canvas-writes", page);
});
