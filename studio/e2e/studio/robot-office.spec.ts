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
    // Exercise paired games outside the lunch rotation, regardless of the runner's time zone.
    await page.clock.setFixedTime(new Date(2026,11,31,10));
    const bots: StudioBot[] = [];
    for (const [name, purpose, avatar] of [
      ["晴天", "检查飞行界面", "F1"], ["小麦", "# 场景美术\n\n负责场景表现。\n\n## 交付\n\n- 检查光照\n- 核对配色", "A1"], ["阿澈", "原画设计", "D1"],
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
    await expect(card.getByRole("button", { name: /^(安装|卸载)$/ })).toHaveCount(0);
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
    await expect(office).not.toContainText(/溜达摸会儿鱼|会议室短会|团队规模/);
    await expect(office.getByRole("button", { name: /^(6|12|24|36)\s*人(\s*·\s*开\s*2F)?$/ })).toHaveCount(0);
    await expect(button("进入 美术创作群")).toBeVisible();
    await expect(button("进入 玩法研发群")).toBeVisible();
    // Check the DOM, including any hidden nameplates when the view is zoomed out.
    for (const bot of bots) await expect(office.locator(`button[aria-label="查看工位 ${bot.name}"]`)).toHaveCount(1);
    await capture("overview");
    const bounds = await canvas.boundingBox();
    const center = { x: bounds!.x+bounds!.width*.18, y: bounds!.y+bounds!.height*.71 };
    const pin = button("进入 玩法研发群");
    const pinX = () => pin.evaluate(el => el.getBoundingClientRect().x);
    for (const button of ["left","right"] as const) {
      const start = await pinX();
      expect(await canvas.evaluate((el,p)=>document.elementFromPoint(p.x,p.y)===el,center)).toBe(true);
      await page.mouse.move(center.x, center.y);
      await page.mouse.down({ button });
      await page.mouse.move(center.x+100, center.y+24);
      await page.mouse.up({ button });
      await expect.poll(async () => Math.abs(await pinX()-start),{message:button+" drag"}).toBeGreaterThan(5);
      await page.waitForTimeout(1600);
      await capture(button+"-drag");
    }
    await page.mouse.wheel(0,-120);
    await button("黄昏灯光").click();
    await expect(button("黄昏灯光")).toHaveAttribute("aria-pressed","true");
    await page.waitForTimeout(1500);
    await capture("sunset");
    await button("白天灯光").click();
    await button("复位视角").click();

    const at = (place:string) => office.locator(`[data-place="${place}"]`);
    await expect(at("sofa")).toHaveCount(2,{timeout:18000});
    await expect(at("arcade")).toHaveCount(1);
    await expect(at("desk")).toHaveCount(3);
    await expect(at("sofa").locator("small")).toHaveText(["空闲","空闲"]);
    await capture("leisure");
    await button("回工位").click();
    await expect(at("desk")).toHaveCount(bots.length,{timeout:14000});
    await capture("back-at-desks");

    await api("PATCH", "/api/bot-groups/" + art.id, { name: "视觉设计群" });
    await expect(button("进入 美术创作群")).toHaveCount(0);
    await button("进入 视觉设计群").click();
    await expect(button("查看工位 小麦")).toBeVisible();
    await page.waitForTimeout(1300);
    await capture("room");
    await button("查看工位 小麦").click();
    const station = office.getByRole("dialog", { name: "机器人工位" });
    const read = station.getByRole("button", { name: "阅读完整职责" });
    await expect(station.locator(".ro-purpose p")).toHaveText("负责场景表现。");
    await capture("station");
    await read.click();
    const reader = page.getByRole("dialog", { name: "职责说明" });
    await expect(reader.locator(".md-h")).toHaveText(["场景美术", "交付"]);
    await expect(reader.getByRole("listitem")).toHaveText(["检查光照", "核对配色"]);
    await page.keyboard.press("Escape");
    await expect(reader).toHaveCount(0);
    await expect(read).toBeFocused();
    await page.keyboard.press("Escape");
    await button("全景").click();
    await button("团队与工位").click();
    await capture("groups");
    await page.keyboard.press("Escape");
    await button("跟拍").click();
    await page.waitForTimeout(1300);
    await capture("follow");
    await button("回工位").click();
    await expect(at("desk")).toHaveCount(bots.length,{timeout:14000});
    await button("漫游").click();
    const locked = () => canvas.evaluate(el=>document.pointerLockElement===el);
    await expect(canvas).toHaveCSS("cursor","none");
    await expect(button("漫游")).toHaveCSS("cursor","none");
    const dot=office.locator(".ro-aim");
    await expect(dot).toBeVisible();
    const rect=await dot.boundingBox();
    expect(rect!.x+rect!.width/2).toBeCloseTo(bounds!.x+bounds!.width/2);
    expect(rect!.y+rect!.height/2).toBeCloseTo(bounds!.y+bounds!.height/2);
    const target = office.locator(".ro-tag.nearest");
    await expect(office.locator(".ro-tag:visible").first()).toBeVisible();
    await expect(target).toHaveCount(0);
    await page.keyboard.press("e");
    await expect(office.getByRole("dialog")).toHaveCount(0);
    const name = await office.locator(".ro-tag:visible").evaluateAll(nodes=>nodes.sort((a,b)=>a.getBoundingClientRect().x-b.getBoundingClientRect().x)[0]!.getAttribute("aria-label"));
    const marker = button(name!);
    const position = () => marker.evaluate(el=>{const {x,y}=el.getBoundingClientRect();return {x,y}});
    const start = await position();
    await capture("walk");
    const mouse = await button("漫游").boundingBox();
    const x = mouse!.x+mouse!.width/2, y = mouse!.y+mouse!.height/2;
    await page.mouse.move(x+45,y-22,{steps:4});
    await expect.poll(async ()=>(await position()).x).toBeLessThan(start.x-20);
    await expect.poll(async ()=>(await position()).y).toBeGreaterThan(start.y+10);
    await capture("walk-right-up");
    await page.mouse.move(x+86,y-22,{steps:4});
    // The divider obscures the face here. Only the exposed helmet should pick.
    await expect.poll(async ()=>(await position()).x).toBeLessThan(start.x-300);
    await expect(target).toHaveCount(0);
    await page.keyboard.press("e");
    await expect(office.getByRole("dialog")).toHaveCount(0);
    await page.mouse.move(x+86,y-25);
    await expect(target).toHaveAttribute("aria-label",name!);
    await capture("walk-aim");
    const person = await marker.locator("strong").innerText();
    for (const key of ["click","e"]) {
      if(key==="click")await page.mouse.click(x+86,y-25);
      else await page.keyboard.press(key);
      await expect(office.locator(".ro-panel h2")).toContainText(person);
      await expect(dot).toBeHidden();
      await expect(canvas).not.toHaveCSS("cursor","none");
      if(key==="click")await capture("walk-selected");
      await page.keyboard.press("Escape");
      await expect(dot).toBeVisible();
      await expect(target).toHaveAttribute("aria-label",name!);
    }
    await page.mouse.move(x,y,{steps:4});
    await expect.poll(async ()=>Math.abs((await position()).x-start.x)).toBeLessThan(15);
    await expect.poll(async ()=>Math.abs((await position()).y-start.y)).toBeLessThan(15);
    await page.keyboard.down("w");
    await page.waitForTimeout(160);
    await page.keyboard.up("w");
    await capture("walk-forward");
    await page.keyboard.press("Escape");
    await expect.poll(locked).toBe(false);
    await expect(dot).toHaveCount(0);
    await expect(canvas).not.toHaveCSS("cursor","none");
    await expect(button("全景")).toHaveAttribute("aria-pressed","true");
    const back = button("返回团队总览");
    await expect(back).toHaveText("返回");
    await back.click();
    await expect(office).toHaveCount(0);
    await expect(dashboard).toBeVisible();
    await capture("returned");

    await resize(1080, 720);
    await entry.click();
    await expect(canvas).toHaveAttribute("data-engine", /three/i, { timeout: 20_000 });
    await expect(button("进入 视觉设计群")).toBeVisible();
    await expect(back).toBeVisible();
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
    await button("团队与工位").click();
    await office.locator(".ro-member").filter({hasText:"晴天"}).click();
    await expect(station.locator(".ro-purpose p")).toHaveText("检查飞行界面");
    await expect(read).toHaveCount(0);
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
    await group("交付组", 1, 2);
    await group("验证组", 3, 4);
    await button("下一层").click();
    await expect(button("上一层")).toBeEnabled();
    await expect(office.locator("[data-room]")).toHaveCount(1);
    await expect(canvas).toHaveAttribute("data-engine", /three/i);
    await capture("upstairs");
    await button("上一层").click();
    await expect(office.locator("[data-room]")).toHaveCount(4);
    await button("团队与工位").click();
    await button("停用办公室插件").click();
    await expect(entry).toHaveCount(0);
    await expect(dashboard).toBeVisible();
  } finally {
    await studio.close();
  }
});
