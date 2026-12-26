import { expect, test } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { Session, SessionItem, StudioBot, TokenStats, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";
import { items, submitMessage } from "../support/bot-lead-local.js";

test("peer question and answer use scoped range reads through the installed MCP tools", async () => {
  const question = "只核对最后一项。" + "背景".repeat(3500) + "订单九";
  const answer = "仅给出核对结果。" + "依据".repeat(4000) + "仍未验收";
  let peer = "";
  const delivered: string[] = [];
  const studio = await launchStudio({ mockScript: req => {
    const text = req.lastUserText;
    const call = (name: string, args: object) => defaultScript({ ...req, lastUserText: `[[mcp: ${name} ${JSON.stringify(args)}]]` });
    if (text.includes("联系复核搭档") && !req.afterToolOutput) return call("bot_contact", { botId: peer, text: question });
    const received = text.includes("【Bot 协作提问】"), reported = text.includes("【Bot 回信】");
    if (received || reported) {
      if (!req.afterToolOutput) {
        delivered.push(text);
        const itemId = /bot_read_message\(\{itemId:"([^"]+)"/.exec(text)?.[1];
        if (itemId) return call("bot_read_message", { itemId, offset: received ? question.length - 3 : answer.length - 4, limit: 4 });
      }
      const output = req.lastTool?.output ?? "";
      if (received && output.includes("订单九")) return { kind: "text", text: answer };
      if (reported && output.includes("仍未验收")) return { kind: "text", text: "已核对原始结论，仍需验收。" };
      return { kind: "text", text: "未读到指定内容。" };
    }
    return { kind: "text", text: "等待答复。" };
  } });
  try {
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "核查", memory: "", workspaceId: null, enabled: true, profileId: "codex-mock",
    });
    const sender = await create("发起搭档");
    peer = (await create("复核搭档")).id;
    const home = await studio.api<Session>("POST", `/api/bots/${sender.id}/home`, {});
    await submitMessage(studio, home.id, "联系复核搭档");
    await expect.poll(async () => (await items(studio, home.id)).filter(i => i.type === "agent").at(-1)?.markdown, { timeout: 25_000 }).toBe("已核对原始结论，仍需验收。");
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).not.toContain("订单九");
    expect(delivered[1]).not.toContain("仍未验收");
    const history: SessionItem[] = await items(studio, home.id);
    expect(history.filter(i => i.type === "turn")).toHaveLength(2);
    expect(history.find(i => i.type === "user" && i.botLetter?.kind === "reply")).toMatchObject({ botLetter: { text: answer } });
    const stats = (await studio.api<TokenStats>("GET", "/api/stats/tokens")).communication!;
    expect(stats.totals).toMatchObject({ delivered: 2, reads: 2, readChars: 7 });
    expect(stats.turns).toMatchObject({ linked: 2, metered: 2 });
    expect(stats.turns.input).toBeGreaterThan(0);
    expect(stats.totals.projectedChars).toBeLessThan(stats.totals.originalChars / 5);
    expect(stats.bots.map(b => b.botId).sort()).toEqual([peer, sender.id].sort());
    expect(JSON.stringify(stats)).not.toContain("仍未验收");
    const { page, app } = studio;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(dialog, "数据统计");
    await dialog.getByRole("button", { name: "协作消息", exact: true }).click();
    const usage = dialog.getByTestId("communication-stats");
    await expect(usage.getByRole("row")).toHaveCount(3);
    await expect(usage).toContainText("7 字符");
    await usage.getByRole("button", { name: "收件机器人" }).click();
    await expect(usage.locator(".bot-avatar")).toHaveCount(2);
    await expect(usage).toContainText("复核搭档");
    await screenshot(app, "studio", "communication-usage", page);
    await usage.getByRole("button", { name: "原文读取" }).click();
    await expect(usage.getByRole("row")).toHaveCount(3);
    await expect(usage).toContainText("bot-request:");
    await dialog.getByRole("button", { name: "最近一小时", exact: true }).click();
    await expect(dialog.getByTestId("stats-counted")).toContainText(" 至 ");
    await expect(usage).toContainText("bot-reply:");
    await screenshot(app, "studio", "communication-references", page);
  } finally { await studio.close(); }
});

test("a delegated assistant gets a bounded assignment and the person can expand the intact original without a model read", async () => {
  const full = "只核对超时记录。\n## 日志\n" + Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 次 · 请求超时，等待 30 秒`).join("\n") +
    "\n\n## 验收\n保留原有配置，禁止提交。";
  const studio = await launchStudio({ mockScript: req => {
    if (req.lastUserText.startsWith("检查运行记录") && !req.afterToolOutput) {
      return defaultScript({ ...req, lastUserText: `[[mcp: session_start ${JSON.stringify({ text: full, title: "核对超时", model: "codex-mock" })}]]` });
    }
    return { kind: "text", text: "已核对收到的要求。" };
  } });
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("communication") });
    await studio.api("POST", "/api/tasks", { title: "检查运行记录", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "检查运行记录" } });
    await page.getByTestId("task-card").first().click();
    await page.locator('[data-testid="session-row"][title^="核对超时"]').click({ timeout: 30_000 });
    const original = page.getByTestId("message-original");
    await expect(original).toContainText("查看完整原文");
    await expect(page.getByTestId("thread")).toContainText("保留原有配置，禁止提交");
    await expect(original.locator("pre")).toHaveCount(0);
    await original.locator("summary").click();
    await expect(original.locator("pre")).toContainText(full);
    await screenshot(app, "studio", "communication-original", page);
    expect((await studio.api<TokenStats>("GET", "/api/stats/tokens")).communication?.totals.reads).toBe(0);
  } finally { await studio.close(); }
});

test("the installed review tool refuses a preview-only approval and returns a verdict after the last page", async () => {
  const plan = "检查两个入口。\n" + "验证步骤。".repeat(1450) + "保留失败记录。";
  let step = 0, preview = "", reply = "";
  const outputs: string[] = [];
  const studio = await launchStudio({ mockScript: req => {
    const call = (name: string, args: object) => defaultScript({ ...req, afterToolOutput: false, lastUserText: `[[mcp: ${name} ${JSON.stringify(args)}]]` });
    if (req.lastUserText.startsWith("安排计划审核") && !req.afterToolOutput) return call("session_start", { title: "拟定检查方案", model: "codex-mock", text: "提交长方案送审" });
    if (req.lastUserText.startsWith("【由本任务的会话") && !req.afterToolOutput) return call("plan_review", { action: "request", plan });
    if (req.lastUserText.startsWith("【下级计划送审】")) {
      const reviewId = /"reviewId":"([^"]+)"/.exec(req.lastUserText)?.[1];
      preview = req.lastUserText;
      if (req.afterToolOutput) outputs.push(req.lastTool?.output ?? "");
      switch (step++) {
        case 0: return call("plan_review", { action: "approve", reviewId });
        case 1: return call("plan_review", { action: "read", reviewId, offset: 0 });
        case 2: return call("plan_review", { action: "read", reviewId, offset: 6000 });
        case 3: return call("plan_review", { action: "approve", reviewId, feedback: "已核对末项" });
      }
    }
    if (req.lastUserText.startsWith("【上级计划答复】")) reply = req.lastUserText;
    return { kind: "text", text: "本轮结束。" };
  } });
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("review") });
    await studio.api("POST", "/api/tasks", { title: "审核计划", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "安排计划审核" } });
    await expect.poll(() => reply, { timeout: 30_000 }).toContain("已核对末项");
    expect(preview).not.toContain("保留失败记录");
    expect(outputs[0]).toContain("尚未完整读取");
    expect(outputs[1]).toContain("检查两个入口");
    expect(outputs[2]).toContain("保留失败记录");
    const stats = (await studio.api<TokenStats>("GET", "/api/stats/tokens")).communication!;
    expect(stats.kinds.find(k => k.kind === "plan")).toMatchObject({ delivered: 2, reads: 2, readChars: plan.length });
  } finally { await studio.close(); }
});
