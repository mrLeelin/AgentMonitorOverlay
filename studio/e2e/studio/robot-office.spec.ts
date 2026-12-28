import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, StudioBot } from "@amo-studio/protocol";
import { workbench } from "../support/bot-lead-local.js";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("3D 办公室按需启用，重叠群成员只有一个主工位，停用后回到团队总览", async () => {
  test.setTimeout(120_000);
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "飞行界面已核对。", waitMs: 15_000 }) });
  const { app, page, api } = studio;
  try {
    const capture = (name: string) => screenshot(app, "studio/robot-office-live", name, page);
    const resize = (width: number, height: number) => app.evaluate(({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === size.url)!.setSize(size.width, size.height);
    }, { url: page.url(), width, height });
    await resize(1440, 900);
    const bots: StudioBot[] = [];
    for (const [name, purpose, avatar] of [
      ["晴天", "检查飞行界面", "F1"], ["小麦", "场景美术", "A1"], ["阿澈", "原画设计", "D1"],
      ["枫叶", "玩法开发", "H1"], ["小鹿", "协调项目进展", "B1"], ["栗子", "核对交付证据", "P3"],
    ] as const) {
      bots.push(await api<StudioBot>("POST", "/api/bots", {
        name, purpose, avatar: "mascot:" + avatar, memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
      }));
    }
    const group = (name: string, ...indices: number[]) => api<BotGroup>("POST", "/api/bot-groups", {
      name, memberIds: indices.map(i => bots[i]!.id),
    });
    const art = await group("美术创作群", 0, 1, 2);
    await group("玩法研发群", 0, 3, 4);
    const dashboard = page.getByTestId("team-dashboard");
    const entry = page.getByRole("button", { name: "打开 3D 办公室", exact: true });
    const office = page.getByTestId("robot-office");
    const canvas = office.locator("canvas.world");
    const button = (name: string) => office.getByRole("button", { name, exact: true });
    await workbench(page);
    await expect(dashboard.locator(".team-person")).toHaveCount(bots.length);
    await expect(entry).toHaveCount(0);
    await page.getByRole("button", { name: "返回看板", exact: true }).click();

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "内部插件");
    const card = dialog.getByTestId("internal-plugin-robot-office");
    const state = card.getByTestId("internal-plugin-state");
    await expect(state).toHaveText("未安装");
    await card.getByRole("button", { name: "安装", exact: true }).click();
    await expect(state).toHaveText("已停用");
    await card.getByRole("button", { name: "启用", exact: true }).click();
    await expect(state).toHaveText(/运行中|已启用/);
    await capture("plugin");
    await dialog.getByRole("button", { name: "关闭设置" }).click();
    await workbench(page);
    await expect(entry).toBeVisible();
    await expect(office).toHaveCount(0);
    await entry.click();
    await expect(canvas).toHaveAttribute("data-engine", /three/i, { timeout: 20_000 });
    await expect(button("进入 美术创作群")).toBeVisible();
    await expect(button("进入 玩法研发群")).toBeVisible();
    // Check the DOM, including any hidden nameplates when the view is zoomed out.
    for (const bot of bots) await expect(office.locator(`button[aria-label="查看工位 ${bot.name}"]`)).toHaveCount(1);
    await capture("overview");

    await api("PATCH", "/api/bot-groups/" + art.id, { name: "视觉设计群" });
    await expect(button("进入 美术创作群")).toHaveCount(0);
    await button("进入 视觉设计群").click();
    await expect(button("查看工位 小麦")).toBeVisible();
    await capture("room");
    await button("查看工位 小麦").click();
    await capture("station");
    await page.keyboard.press("Escape");
    await button("全景").click();
    await button("群组与工位").click();
    await capture("groups");
    await page.keyboard.press("Escape");
    await button("跟拍").click();
    await capture("follow");
    await button("漫游").click();
    await page.keyboard.press("w");
    await capture("walk");
    await button("返回团队总览").click();
    await expect(office).toHaveCount(0);
    await expect(dashboard).toBeVisible();

    await resize(1080, 720);
    await entry.click();
    await expect(canvas).toHaveAttribute("data-engine", /three/i, { timeout: 20_000 });
    await expect(button("进入 视觉设计群")).toBeVisible();
    await capture("compact");
    // Exercise the real group dispatcher, with both answers held by the isolated model server.
    const posts = "/api/bot-groups/" + art.id + "/posts";
    await api("POST", posts, { id: "office-review", text: "请分别核对飞行界面。", targetIds: [bots[0]!.id, bots[1]!.id] });
    const replies = async () => (await api<BotGroupPost[]>("GET", posts)).find(p => p.id === "office-review")?.replies ?? [];
    await expect.poll(async () => (await replies()).map(r => r.status), { timeout: 25_000 }).toEqual(["running", "running"]);
    await expect(office.locator('[data-place="meeting"]')).toHaveCount(2,{timeout:12_000});
    await capture("discussion");
    const context = await canvas.evaluateHandle(el => (el as HTMLCanvasElement).getContext("webgl2")!);
    expect(await context.evaluate(gl => gl.isContextLost())).toBe(false);
    // An activation change from another window must unmount this view even while it is open.
    await api("PUT", "/api/internal-plugins/robot-office", { action: "disable" });
    await expect(office).toHaveCount(0);
    await expect(entry).toHaveCount(0);
    await expect.poll(() => context.evaluate(gl => gl.isContextLost())).toBe(true);
    await context.dispose();
    await expect(dashboard.locator(".team-person")).toHaveCount(bots.length);
    await capture("disabled");
    await expect.poll(async () => (await replies()).map(r => r.status), { timeout: 45_000 }).toEqual(["completed", "completed"]);
    await api("PUT", "/api/internal-plugins/robot-office", { action: "enable" });
    await expect(entry).toBeVisible();
    await expect(office).toHaveCount(0);
    await entry.click();
    await expect(canvas).toHaveAttribute("data-engine", /three/i, { timeout: 20_000 });
    await expect(button("进入 视觉设计群")).toBeVisible();
    await expect(office.locator('button[aria-label="查看工位 晴天"]')).toHaveCount(1);
    await button("群组与工位").click();
    await office.locator(".ro-member").filter({hasText:"晴天"}).click();
    const choice = office.locator(".ro-choices button[aria-pressed=false]");
    const changed = await choice.innerText();
    await choice.click();
    await expect(button(changed)).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await button("进入 "+changed).click();
    await expect(button("查看工位 晴天")).toBeVisible();
    await button("夜间灯光").click();
    await expect(office).toHaveAttribute("data-night","true");
    await capture("night");
    await canvas.evaluate(el => (el as HTMLCanvasElement).getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext());
    await expect(office.getByText("三维视图不可用，可从列表查看工位")).toBeVisible();
    await button("重试").click();
    await expect(canvas).toHaveAttribute("data-engine", /three/i);
    await button("群组与工位").click();
    await button("停用办公室插件").click();
    await expect(entry).toHaveCount(0);
    await expect(dashboard).toBeVisible();
  } finally {
    await studio.close();
  }
});
