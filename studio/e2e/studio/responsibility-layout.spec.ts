import { expect, test, type Locator } from "@playwright/test";
import type { ResponsibilityView, Session, StudioBot } from "@amo-studio/protocol";
import { firstSession, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("responsibility map, report and timeline follow the selected job and preserve window geometry", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { app, page } = studio;
  try {
    const ws = await project(studio, "SuperCards");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "项目助手", avatar: "mascot:K2", purpose: "整理项目说明", memory: "", profileId: "codex-mock", model: "mock-model",
      effort: "high", workspaceId: ws.id, enabled: true,
    });
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const start = async (title: string, operationId: string) => {
      const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start", {
        operationId, workspaceId: ws.id, sessionId: home.id, title, text: "在 SuperCards 项目里整理" + title + "，仅读取文件。",
      });
      const session = await firstSession(studio, taskId);
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status, { timeout: 30000 }).toBe("idle");
      return session;
    };
    await start("卡牌系统功能清单", "cards");
    const session = await start("项目目录结构说明", "dirs");
    const report = { summary: "已核对目录清单。", verification: "逐个核对目录用途和代码入口。",
      deliveryBody: "从 `src/main.ts` 开始阅读，可以跟踪初始化和场景切换。\n\n| 目录 | 用途 |\n|---|---|\n| `src/` | 项目源码 |\n| `assets/` | 静态资源 |\n| `docs/` | 项目文档 |\n| `tests/` | 测试用例 |",
      acceptanceChecks: [{ criterion: "目录清单", status: "verified", detail: "目录及用途已核对" }] };
    await submitMessage(studio, session.id, "[[mcp: task_submit_result " + JSON.stringify(report) + "]]");
    await resultIn(studio, session.taskId!, "delivered", 30000);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const dialog = page.getByTestId("responsibility-dialog");
    const open = async () => {
      await page.getByTestId("responsibility-open").click();
      await expect(dialog.getByTestId("responsibility-root")).toHaveCount(2);
    };
    const pick = (title: string) => dialog.getByTestId("responsibility-root").filter({ hasText: title }).locator(".rc-branch-item").click();
    const drag = async (locator: Locator, dx: number, dy: number) => {
      const b = (await locator.boundingBox())!;
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 6 });
      await page.mouse.up();
    };
    const width = (loc: Locator) => loc.evaluate(el => el.clientWidth);
    const height = (loc: Locator) => loc.evaluate(el => el.clientHeight);
    await open();
    await pick("项目目录结构说明");
    const body = dialog.getByTestId("responsibility-preview-body");
    const events = dialog.locator(".rc-journey");
    const graph = dialog.locator(".rc-diagram");
    const top = dialog.getByRole("button", { name: "上方关系图" });
    const left = dialog.getByRole("button", { name: "左侧分工树" });
    const sideTree = dialog.locator(".rc-sidebar");
    await expect(dialog.getByLabel("调整布局")).toHaveCount(0);
    await expect(top).toHaveAttribute("aria-pressed", "true");
    await expect(body).toContainText("静态资源");
    await expect(events).toContainText("提交第 1 版");
    await expect(events.locator(".task-model-effort")).toBeVisible();
    await page.mouse.move(0, 0);
    for (const theme of ["dark", "light"]) {
      await page.evaluate(t => document.documentElement.setAttribute("data-theme", t), theme);
      await screenshot(app, "studio", "responsibility-fusion/" + theme, page);
    }
    const card = dialog.getByTestId("responsibility-root").filter({ hasText: "项目目录结构说明" });
    await page.evaluate(() => {
      localStorage.setItem("amo.skin.custom", JSON.stringify([{ id:"delivery-carbon", name:"自定义炭灰", mode:"dark",
        base:"carbon", brand:"#2dd4bf", brightness:109, radius:16, panelStyle:"glass", borderLevel:"standard" }]));
      localStorage.setItem("amo.skin.active","delivery-carbon");
      window.dispatchEvent(new StorageEvent("storage", {key:"amo.skin.active"}));
    });
    await expect(page.locator("html")).toHaveAttribute("data-skin","delivery-carbon");
    await expect.poll(() => dialog.evaluate(el => {
      const styles = getComputedStyle(el);
      return ["--rc-accent","--rc-side","--rc-paper"].map(prop => styles.getPropertyValue(prop).trim()).join("|") ===
        ["--primary","--bg-nav","--panel"].map(prop => styles.getPropertyValue(prop).trim()).join("|");
    })).toBe(true);
    await screenshot(app,"studio","responsibility-fusion/carbon",page);
    const before = (await card.boundingBox())!;
    const anchor = (b: typeof before) => ({ x: b.x + b.width / 3, y: b.y + b.height / 2 });
    const point = anchor(before);
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await card.boundingBox())!.width).toBeGreaterThan(before.width * 1.1);
    const after = anchor((await card.boundingBox())!);
    expect(Math.abs(point.x - after.x)).toBeLessThan(2);
    expect(Math.abs(point.y - after.y)).toBeLessThan(2);
    await screenshot(app, "studio", "responsibility-fusion/zoom", page);
    await page.mouse.wheel(0, 220);
    await expect.poll(async () => (await card.boundingBox())!.width).toBeLessThan(before.width);
    await dialog.getByRole("button", { name: "恢复原始比例" }).click();
    await expect.poll(async () => Math.round((await card.boundingBox())!.width)).toBe(Math.round(before.width));
    const w = await width(dialog), h = await height(dialog);
    await drag(dialog.locator('[data-edge="se"]'), -80, -32);
    await expect.poll(() => width(dialog)).toBe(w - 80);
    await expect.poll(() => height(dialog)).toBe(h - 32);
    const gh = await height(graph), side = await width(events);
    await drag(dialog.getByRole("separator", { name: "关系图高度" }), 0, 18);
    await expect.poll(() => height(graph)).toBe(gh + 18);
    await drag(dialog.getByRole("separator", { name: "时间线宽度" }), -26, 0);
    await expect.poll(() => width(events)).toBe(side + 26);
    const follow = dialog.locator(".rc-follow summary");
    const draft = dialog.getByLabel("追加要求", { exact: true });
    await follow.click();
    await draft.fill("补充构建目录的用途");
    await left.click();
    await expect(sideTree).toBeVisible();
    await expect(card).toHaveAttribute("data-selected", "true");
    await expect(draft).toHaveValue("补充构建目录的用途");
    await expect(body).toContainText("项目源码");
    const treeWidth = await width(sideTree);
    await drag(dialog.getByRole("separator", { name: "分工树宽度" }), -48, 0);
    await expect.poll(() => width(sideTree)).toBe(treeWidth - 48);
    await follow.click();
    await page.mouse.move(0, 0);
    await screenshot(app, "studio", "responsibility-fusion/side-light", page);
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await screenshot(app, "studio", "responsibility-fusion/side-dark", page);
    await pick("卡牌系统功能清单");
    await expect(body).toHaveCount(0);
    await expect(events).not.toContainText("提交第 1 版");
    await follow.click();
    await expect(draft).toHaveValue("");
    await dialog.getByRole("button", { name: "关闭责任链" }).click();
    await open();
    await expect(left).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => width(sideTree)).toBe(treeWidth - 48);
    await top.click();
    await dialog.getByRole("button", { name: "收起关系图" }).click();
    await pick("项目目录结构说明");
    await expect(body).toContainText("静态资源");
    await follow.click();
    await expect(draft).toHaveValue("");
    await dialog.getByRole("button", { name: "展开关系图" }).click();
    await dialog.getByRole("button", { name: "关闭责任链" }).click();
    await open();
    await pick("项目目录结构说明");
    await expect(draft).toHaveValue("");
    await expect.poll(() => width(dialog)).toBe(w - 80);
    await expect.poll(() => height(graph)).toBe(gh + 18);
    await expect.poll(() => width(events)).toBe(side + 26);
    await dialog.getByRole("button", { name: "最大化" }).click();
    await expect.poll(() => width(dialog)).toBeGreaterThan(w - 80);
    await dialog.getByRole("button", { name: "还原窗口" }).click();
    await drag(dialog.locator('[data-edge="e"]'), -550, 0);
    await left.click();
    await expect(sideTree).toBeVisible();
    await pick("项目目录结构说明");
    await expect(sideTree).toBeHidden();
    await top.click();
    await dialog.getByRole("button", { name: "流转时间线" }).click();
    await expect(events).toBeVisible();
    await screenshot(app, "studio", "responsibility-fusion/compact", page);
    await dialog.getByRole("button", { name: "交付速览" }).click();
    await expect(body).toBeVisible();
    await dialog.locator('[data-edge="se"]').dblclick();
    await expect.poll(() => width(dialog)).toBe(w);
  } finally { await studio.close(); }
});

test("a wide responsibility diagram fits all branches and can be panned without losing the selection", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio;
    const ws = await project(studio, "工作台布局");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "项目助手", avatar: "mascot:K2", purpose: "整理进度", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    await studio.api("POST", "/api/bots/" + bot.id + "/home", {});
    const contact = { kind: "bot" as const, id: bot.id, bot, label: bot.name };
    const now = new Date().toISOString();
    const data: ResponsibilityView = {
      chains: Array.from({ length: 5 }, (_, i) => ({
        rootId: "work-" + i, origin: contact, contact, actions: [],
        nodes: [{ id: "work-" + i, title: "核对第 " + (i + 1) + " 组目录与项目入口", project: ws.name, lead: false, bot,
          column: "doing", updatedAt: now, pending: 0, status: "进行中" }],
      })),
      interactions: Array.from({ length: 7 }, (_, i) => ({ id: "ask-" + i, sender: bot, createdAt: now, recipient: {
        id: "peer-" + i, avatar: "mascot:A1", name: "协作助手 " + (i + 1),
      }, text: "请核对入口说明", ...(i === 0 ? { status: "已回答", requestState: "completed" as const, result: "已核对" } :
        i === 1 ? { status: "未送达", requestState: "failed" as const } : { status: "已回复" }) })),
    };
    await page.route("**/api/responsibility/bot/" + bot.id + "?*", route => route.fulfill({ json: data }));
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByTestId("responsibility-open").click();
    const dialog = page.getByTestId("responsibility-dialog");
    const selected = dialog.locator('.rc-branch-row[data-selected="true"]');
    await expect(selected).toBeInViewport({ ratio: .99 });
    await expect(dialog.getByTestId("responsibility-request")).toHaveCount(7);
    const tags=dialog.getByTestId("responsibility-request").locator(".rc-branch-status");
    await expect(tags.filter({hasText:"已回答"})).toHaveAttribute("data-tone","done");
    await expect(tags.filter({hasText:"未送达"})).toHaveAttribute("data-tone","warn");
    await expect(tags.filter({hasText:"已回复"}).first()).toHaveAttribute("data-tone","normal");
    await expect(tags.filter({hasText:"已回复"}).locator("svg")).toHaveCount(0);
    const map = (await dialog.locator(".rc-map-viewport").boundingBox())!;
    const x = (await selected.boundingBox())!.x;
    await page.mouse.move(map.x + map.width / 2, map.y + 5);
    await page.mouse.down();
    await page.mouse.move(map.x + map.width / 2 + 85, map.y + 5, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await selected.boundingBox())!.x - x)).toBe(85);
    await dialog.getByRole("button", { name: "显示完整关系图" }).click();
    await expect(dialog.getByTestId("responsibility-request").first()).toBeInViewport({ ratio: .99 });
    await expect(dialog.getByTestId("responsibility-root").last()).toBeInViewport({ ratio: .99 });
    await screenshot(app, "studio", "responsibility-fusion/overview", page);
    await dialog.getByRole("button", { name: "左侧分工树" }).click();
    await expect(selected).toBeInViewport({ ratio: .99 });
    const tree = dialog.locator(".rc-sidebar");
    await expect.poll(() => tree.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const before = await tree.evaluate(el => el.scrollTop);
    await tree.hover();
    await page.mouse.wheel(0, before ? -100 : 100);
    await expect.poll(() => tree.evaluate(el => el.scrollTop)).not.toBe(before);
    await screenshot(app, "studio", "responsibility-fusion/wide-tree", page);
  } finally { await studio.close(); }
});
