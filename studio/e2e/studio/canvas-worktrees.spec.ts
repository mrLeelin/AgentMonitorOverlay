import { expect, test } from "@playwright/test";
import type { CanvasDoc, StudioBot, Task, Topic, TopicWorktree, Workspace } from "@amo-studio/protocol";
import { appointment } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("专题画布按工作树显示负责机器人并定位", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "已核对" }) });
  try {
    const { app, page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("JellybeanUnity") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "自动交付测试", workspaceIds: [ws.id] });
    const bots: StudioBot[] = [];
    for (const [name, avatar] of [["魅魔工程Ceo", "B1"], ["同步Figma界面", "A1"], ["Git小管理", "G1"], ["AmoStudio美化大师", "D1"], ["框架审核员", "H1"]]) {
      bots.push(await studio.api<StudioBot>("POST", "/api/bots", { name, avatar: "mascot:" + avatar, purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true }));
    }
    const ids: string[] = [];
    const add = async (title: string, bot: number, x: number, y: number, managerTaskId?: string) => {
      const id = managerTaskId ? (await studio.api<{ task: Task }>("POST", "/api/tasks/execute-with-bot", {
        workspaceId: ws.id, topicId: topic.id, title, managerTaskId, executorBotId: bots[bot]!.id, firstSession: { profileId: "codex-mock", text: "核对界面" },
      })).task.id : (await appointment(studio, { operationId: "canvas-trees-" + bot, source: { kind: "manual" }, intent: "create", useWorktree: false,
        title, workspaceId: ws.id, topic: { topicId: topic.id }, botId: bots[bot]!.id, start: false })).receipt.taskId;
      ids.push(id);
      await studio.api("PUT", `/api/tasks/${id}/canvas`, { onCanvas: true });
      positions.set(id, { x, y });
      return id;
    };
    const positions = new Map<string, { x: number; y: number }>();
    const a = await add("自动交付测试", 0, 182, 270);
    await add("主界面注释与离线测试", 3, 55, 510, a);
    await add("复核主界面交互", 4, 310, 510, a);
    const b = await add("背包界面优化", 2, 722, 270);
    await add("同步背包布局", 1, 595, 510, b);
    await add("核对资源引用", 4, 850, 510, b);
    const doc = await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
    await studio.api("PUT", `/api/topics/${topic.id}/canvas`, {
      ...doc, nodes: doc.nodes.map(n => n.kind === "task" ? { ...n, pos: positions.get(n.taskId)! } : n),
    });
    await page.getByTestId("scope-topic-" + topic.title).click();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    await expect(page.getByTestId("canvas-card")).toHaveCount(6);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByTestId("canvas-sidebar-toggle").click();
    const toggle = page.getByTestId("canvas-tree-toggle"), panel = page.getByTestId("canvas-trees");
    const world = page.getByTestId("canvas-world");
    const path = `/api/topics/${topic.id}/worktrees`;
    // The real Host has a non-Git project. Simulate checkout registrations at the HTTP boundary only.
    const original = await studio.api<TopicWorktree[]>("GET", path);
    expect(original).toHaveLength(1);
    expect(original[0]?.kind).toBe("project");
    expect(original[0]?.taskIds.slice().sort()).toEqual([...ids].sort());
    await expect(toggle).toHaveText("工作树 0");
    await toggle.click();
    await expect(panel).toContainText("0 棵工作树 · 5 个机器人 · 6 个任务");
    await expect(panel.getByText("原目录", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    const first: TopicWorktree = { id: "first", workspaceId: ws.id, kind: "tree", taskIds: ids.slice(0, 3), branch: "amo/main-view", path: "E:/Preview/MainView", mode: "sparse", head: "0123456789abcdef" };
    const second: TopicWorktree = { id: "second", workspaceId: ws.id, kind: "tree", taskIds: ids.slice(3), branch: "amo/inventory", path: "E:/Preview/Inventory", mode: "full", head: "fedcba9876543210" };
    let fixture = [first, second];
    await page.route("**" + path + "**", route => route.fulfill({ json: fixture.map(row => new URL(route.request().url()).searchParams.get("detail") === row.id ?
      { ...row, changes: { total: 1, conflicts: 0, files: ["Assets/UI/MainView.cs"] } } : row) }));
    await toggle.click();
    await expect(panel).toContainText("2 棵工作树 · 5 个机器人 · 6 个任务");
    await expect(toggle).toHaveText("工作树 2");
    const rows = panel.locator("section");
    const verify = async (index: number, members: number[], branch: string) => {
      const row = rows.nth(index);
      await expect(row.locator(".canvas-tree-name")).toContainText(branch);
      await expect(row.locator(".canvas-tree-member")).toHaveCount(members.length);
      for (const bot of members) {
        const member = row.locator(".canvas-tree-member").filter({ hasText: bots[bot]!.name });
        await expect(member).toHaveCount(1);
        await expect(member.locator("img")).toHaveAttribute("src", new RegExp(bots[bot]!.avatar!.slice(7) + "[.-]"));
        await expect(member.locator("small")).toHaveText(bot === 0 || bot === 2 ? "待办" : "空闲");
      }
    };
    await verify(0, [0, 3, 4], first.branch!);
    await verify(1, [2, 1, 4], second.branch!);
    await page.mouse.move(10, 10);
    const bottom = await panel.evaluate(el => el.getBoundingClientRect().bottom);
    expect(await world.locator(".canvas-tree-tag").first().evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThan(bottom);
    await screenshot(app, "studio", "canvas-worktrees-open", page);
    await toggle.click();
    const home = await world.getAttribute("style");
    const tags = world.locator(".canvas-tree-tag");
    await expect(tags).toHaveCount(2);
    await expect(tags.first()).toContainText("工作树 01· 3 个机器人");
    await screenshot(app, "studio", "canvas-worktrees-closed", page);
    await tags.first().click();
    await expect(panel).toContainText("Assets/UI/MainView.cs");
    await page.keyboard.press("Escape");
    await world.locator(".canvas-card").filter({ hasText: "自动交付测试" }).locator(".canvas-fold").click();
    await expect(world.locator(".canvas-card")).toHaveCount(4);
    await toggle.click();
    await rows.first().locator(".canvas-tree-name").hover();
    await expect(world.locator(".canvas-card.nebula-focused")).toHaveCount(3);
    await rows.first().locator(".canvas-tree-name").click();
    await expect(panel).toBeHidden();
    await expect(world.locator(".canvas-card.nebula-dimmed")).toHaveCount(3);
    await expect(world).not.toHaveAttribute("style", home!);
    await screenshot(app, "studio", "canvas-worktrees-focus", page);
    await page.keyboard.press("Escape");
    await expect(world).toHaveAttribute("style", home!);
    await expect(world.locator(".canvas-card")).toHaveCount(4);
    await world.locator(".canvas-card").filter({ hasText: "自动交付测试" }).locator(".canvas-fold").click();
    await expect(world.locator(".canvas-card")).toHaveCount(6);
    await toggle.click();
    await rows.last().locator(".canvas-tree-member").filter({ hasText: bots[4]!.name }).locator("img").click();
    await expect(world.locator(".canvas-card.nebula-focused")).toHaveCount(1);
    await expect(world.locator(".canvas-card.nebula-focused")).toContainText("核对资源引用");
    await screenshot(app, "studio", "canvas-worktrees-bot", page);
    await page.keyboard.press("Escape");
    await toggle.click();
    await panel.getByRole("button", { name: "工作树 01详情" }).click();
    await expect(panel).toContainText("Assets/UI/MainView.cs");
    await expect(panel).toContainText("按需检出");
    await expect(panel).toContainText("1 个文件有改动 · 0 个冲突");
    await screenshot(app, "studio", "canvas-worktrees-detail", page);
    await panel.getByRole("button", { name: "返回工作树总览" }).click();
    fixture = [second];
    await panel.getByRole("button", { name: "刷新工作树" }).click();
    await expect(panel).toContainText("1 棵工作树 · 3 个机器人 · 3 个任务");
    await expect(toggle).toHaveText("工作树 1");
    await verify(0, [2, 1, 4], second.branch!);
    await expect(tags).toHaveCount(1);
    await toggle.click();
    await expect(panel).toBeHidden();
    await toggle.click();
    await verify(0, [2, 1, 4], second.branch!);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "canvas-worktrees-light", page);
    await page.getByTestId("canvas-sidebar-toggle").click();
    await toggle.click();
    await expect(panel).toBeVisible();
    await screenshot(app, "studio", "canvas-worktrees-narrow", page);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.unroute("**" + path + "**");
    await page.route("**" + path + "**", route => route.fulfill({ status: 503, json: { error: { message: "不可用" } } }));
    await toggle.click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(toggle).toHaveText("工作树 !");
    await expect(tags).toHaveCount(0);
    await page.unroute("**" + path + "**");
    await panel.getByRole("button", { name: "刷新工作树" }).click();
    await expect(toggle).toHaveText("工作树 0");
    await expect(rows.first()).toContainText("原目录");
  } finally { await studio.close(); }
});
