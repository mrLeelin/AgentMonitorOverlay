import { test, expect } from "@playwright/test";
import type { BotGroup, BotGroupPost } from "@amo-studio/protocol";
import { createBot, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("group coordination collects advice, checks it and waits for the person to choose a lead", async () => {
  const studio = await launchStudio({ mockScript: req => {
    const text = req.lastUserText;
    if (!text.includes("已有意见")) return { kind: "text", text: "已接收工作。" };
    const count = text.match(/"name":/g)?.length ?? 0;
    return { kind: "text", text: count >= 3 ? "建议方式：接力\n\n建议保留常用操作，收起低频按钮。先验证窄窗口与键盘导航，再交付。" :
      count === 2 ? "补充键盘导航和窄窗口验收。" : text.includes("设计师") ? "将低频操作收进更多菜单。" : "保留复制和分支操作。" };
  } });
  const { page, app } = studio;
  try {
    const w = await project(studio, "聊天界面");
    const a = await createBot(studio, w, "设计师"), b = await createBot(studio, w, "检查员");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name:"工作台小组", memberIds:[a.id,b.id] });
    await page.getByTestId("bot-groups-nav").getByRole("button", { name:group.name, exact:true }).click();
    const room = page.getByRole("region", { name: "Bot 群组" });
    const input = room.getByRole("textbox", { name:"群组消息" });
    await input.fill("优化聊天界面，讨论好方案再动手。");
    await expect(room.getByText(/最多 4 次回复/)).toBeVisible();
    const method = room.getByLabel("本次协作方式");
    await method.selectOption("plain");
    await expect(room.getByText(/最多 4 次回复/)).toBeHidden();
    await method.selectOption("auto");
    await input.press("Enter");
    const panel = room.getByRole("region", { name:"群聊协作进度" });
    await expect(panel).toContainText("方案已汇总", { timeout: 30000 });
    await expect(panel).toContainText("建议保留常用操作");
    await expect(panel.locator("header strong")).toHaveText("接力");
    await expect(panel.getByText("交叉补充")).toBeHidden();
    await panel.locator("summary").click();
    await expect(panel.getByText("交叉补充")).toBeVisible();
    await screenshot(app, "studio", "group-coordination-discuss", page);
    await panel.locator("summary").click();
    const posts = await studio.api<BotGroupPost[]>("GET", "/api/bot-groups/" + group.id + "/posts");
    expect(posts.map(p => p.coordination?.stage)).toEqual(["summary","review","input"]);
    expect(posts.flatMap(p => p.replies)).toHaveLength(4);
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
    await panel.getByRole("button", { name:"继续讨论" }).click();
    await expect(input).toContainText("建议保留常用操作");
    await expect(method).toHaveValue("discuss");
    await panel.getByRole("button", { name:"预览交办" }).click();
    const dialog = page.getByRole("dialog", { name:"按这个方案开工" });
    await expect(dialog.getByLabel("主控分工方式")).toHaveValue("relay");
    await dialog.getByRole("button", { name:"用我的原话填写要求" }).click();
    await expect(dialog.getByLabel("本次要求")).toHaveValue("优化聊天界面，讨论好方案再动手。");
    await dialog.getByLabel("主控分工方式").selectOption("collaborate");
    await expect(dialog.getByText(/主控可并行安排/)).toBeVisible();
    await dialog.getByLabel("主控分工方式").selectOption("relay");
    await dialog.getByLabel("本次要求").fill("先调整消息布局，再让检查员验证键盘导航。");
    await dialog.getByRole("button", { name:/设计师/ }).first().click();
    await dialog.getByRole("button", { name:"预览交办" }).click();
    const preview = page.getByRole("dialog", { name:"核对交办内容" });
    await expect(preview.locator("pre")).toContainText("【接力】");
    await expect(preview.locator("pre")).toContainText("建议保留常用操作");
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
    await screenshot(app, "studio", "group-coordination-preview", page);
    await preview.getByRole("button", { name:"确认建卡并带队" }).click();
    await expect(room.locator(".bot-group-timeline .gw-card")).toHaveCount(1);
    await expect(panel.getByRole("button", { name:"预览交办" })).toHaveCount(0);
    await expect(input).toContainText("建议保留常用操作");
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(1);
  } finally { await studio.close(); }
});
