import { test, expect } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { CheckBoard, StudioBot, Workspace, WorkCheck } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { resultIn } from "../support/bot-lead-local.js";
import { submitLegacyCommission } from "../support/legacy-commission.js";

test("工作卡与 Focus 合并同一版检查，补证据与已读不替代验收，摘要可单独关闭", async () => {
  let reviews=0;
  const studio = await launchStudio({mockScript:req=>{
    if (!req.lastUserText.includes('"截图核对":true')) return defaultScript(req);
    reviews++;
    return {kind:"text",text:JSON.stringify({action:"check",items:[{criterion:"背包界面深色",images:[],width:320,height:350,observed:false,detail:"本版缺少暗色状态的原图。"}]})};
  }});
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小陈", purpose: "核对交付", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    const payload = { summary: "背包界面已调整", verification: "已运行布局测试", acceptanceChecks: [
      { criterion: "旧存档兼容", status: "verified", detail: "3 份旧存档通过" },
      { criterion: "背包界面 320×350 深色", status: "unverified", detail: "待补充截图" },
      { criterion: "打开动画", status: "failed", detail: "第二次打开卡顿" },
    ] };
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bots/" + bot.id + "/work/start", {
      workspaceId: project.id, title: "背包界面联调", text: "联调背包界面。", operationId: "check-test",
    });
    await submitLegacyCommission(studio, taskId, payload);
    const result = await resultIn(studio, taskId, "submitted", 30000);
    // The work card exposes check management only for an existing rule.
    const scope = { botId: bot.id, taskId };
    const initial = await studio.api<CheckBoard>("POST", "/api/bot-checks/board", scope);
    await studio.api("POST", "/api/bot-checks/change", { ...scope, revision: initial.revision, action: "rule",
      rule: { mode: "analyze", enabled: true, trigger: "delivery" } });
    await page.getByTestId("bot-tab-home").click();
    const work = page.getByRole("region", { name: "机器人工作清单" });
    // Wait for the asynchronous first check to refresh the row before opening its details.
    await expect(work.getByText("1 项需核对", { exact: true })).toBeVisible();
    await work.getByText("背包界面联调", { exact: true }).first().click();
    await work.getByText("自动工作与检查记录").click();
    await work.getByRole("button", { name: "检查与授权" }).click();
    const panel = page.locator(".wc-panel");
    const enable = panel.getByRole("button", { name: "启用规则" });
    await expect(panel.getByText("3 份旧存档通过")).toBeVisible();
    await panel.getByLabel("触发条件").selectOption("screen");
    await panel.getByLabel("允许动作").selectOption("execute");
    await expect(enable).toBeDisabled();
    await panel.getByLabel("授权工作内容").fill("核对版本");
    await panel.getByLabel(/执行上述工作/).check();
    await expect(enable).toBeEnabled();
    await panel.getByLabel(/允许在独立工作树/).check();
    await expect(enable).toBeDisabled();
    await screenshot(app, "studio", "bot-checks-scope", page);
    await panel.getByLabel("允许动作").selectOption("analyze");
    await expect(panel).toContainText("只读核对任务要求");
    await enable.click();
    await expect(panel.locator("article")).toHaveCount(2);
    await expect(panel).toContainText("本版缺少暗色状态的原图");
    expect(reviews).toBe(1);
    await expect(panel).toContainText("仍需处理 · 1");
    await screenshot(app, "studio", "bot-checks-rules", page);
    await panel.getByText("补图或说明未测原因").click();
    await panel.getByLabel("未测原因").fill("待暗色设备就绪");
    await panel.getByText("记录原因").click();
    await expect(panel).toContainText("未测原因 · 待暗色设备就绪");
    const png = await page.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 320; c.height = 350;
      const g = c.getContext("2d")!; g.fillStyle = "#132231"; g.fillRect(0, 0, 320, 350);
      g.fillStyle = "#95e6d8"; g.font = "22px sans-serif"; g.fillText("背包 · 深色", 30, 40);
      return c.toDataURL().split(",")[1]!;
    });
    await panel.getByLabel("补充截图").setInputFiles({ name: "深色.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect(panel).toContainText("补图待人工核对 · 320×350");
    await panel.getByText("提醒已读").first().click();
    await expect(panel.getByText("提醒已读")).toHaveCount(1);
    await panel.getByText("关闭", { exact: true }).click();
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opening = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opening;
    await expect(focus.getByTestId("focus-check-group")).toContainText("界面改动缺截图");
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1");
    await screenshot(app, "studio", "bot-checks-focus", focus, "focus");
    await expect(work.getByText(/2 条规则/)).toBeVisible();
    await work.getByRole("button", { name: /提醒与自动工作/ }).click();
    await expect(work.getByRole("button", { name: "检查与授权" })).toHaveCount(1);
    await expect(work).toContainText("新版本交付 · 自动分析");
    await expect(work).toContainText("界面改动缺截图 · 自动分析");
    await work.getByText("每日摘要").click();
    await panel.getByRole("checkbox").click();
    await expect(panel.getByRole("checkbox")).toBeChecked();
    await expect(panel).toContainText("仍需处理 · 1");
    await screenshot(app, "studio", "bot-checks-daily", page);
    await panel.getByRole("checkbox").click();
    await expect(panel.getByRole("checkbox")).not.toBeChecked();
    await expect(panel.locator("article")).toHaveCount(0);
    await panel.getByText("关闭", { exact: true }).click();
    expect(await studio.api<WorkCheck[]>("GET", "/api/bot-checks")).toHaveLength(2);
    await studio.api("POST", "/api/tasks/" + taskId + "/workflow/user-review", { resultId: result.id, accept: false, review: "修正第二次打开卡顿" });
    await expect.poll(async () => (await studio.api<WorkCheck[]>("GET", "/api/bot-checks")).length).toBe(0);
    const board = await studio.api<CheckBoard>("POST", "/api/bot-checks/board", { botId: bot.id, taskId });
    expect(board.events.every(e => e.resolvedAt)).toBe(true);
    await expect(focus.getByTestId("focus-lead-review")).toHaveCount(0);
  } finally { await studio.close(); }
});
