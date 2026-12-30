import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import type { StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { legacyWatch } from "../support/legacy-watch.js";

async function prepare(studio: Studio, dir: string) {
  const { page } = studio;
  const bot = await studio.api<{ id: string }>("POST", "/api/bots", { name: "薄荷", purpose: "复核", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: dir });
  const source = page.getByTestId("bots-nav").getByRole("button", { name: "薄荷", exact: true });
  const panel = page.getByTestId("bot-action");
  const hint = page.locator(".bot-drag-preview small").last();
  async function enter(text: string) {
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      title: "image.png", description: "任务卡独有说明", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text },
    });
    await page.getByTestId("task-card").filter({ hasText: task.title }).first().click();
    await expect(page.getByTestId("msg-user").first()).toBeVisible();
    return task;
  }
  async function hover(target: Locator, expected: string, position?: { x: number; y: number }) {
    await target.scrollIntoViewIfNeeded();
    await source.hover();
    await page.mouse.down();
    await target.hover({ position });
    await expect(hint).toContainText(expected);
    await expect(page.locator(".bot-flight-frame[data-bot-over]").first()).toBeVisible();
  }
  async function release() {
    await page.mouse.up();
    const summary = panel.locator(".bot-brief-doc summary");
    await expect(summary).toHaveCount(1);
    await summary.click();
    const text = await panel.getByLabel("引用内容 1").inputValue();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    return text;
  }
  async function drop(target: Locator, expected: string) {
    await hover(target, expected);
    return release();
  }
  return { enter, hover, release, drop, ws, panel, source, hint, bot };
}

test("03 · 只引用指针下的网页、协议和 AMO 对象，预览不带签名", async () => {
  const markdown = "不要带上周围正文。\n\n[猩球办公机器人协议](https://name:private@docs.example/robot?token=private#private) 和 [主页](https://docs.example/home?session=private)。";
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: markdown }) });
  try {
    const { page } = studio;
    const { enter, ws, hover, release, drop } = await prepare(studio, studio.workspace("links"));
    await enter(`核对 @示例项目 和 https://docs.example/sent?token=private\n\n提到的项目：\n- @示例项目：AMO 项目 ${ws.id}，文件夹 private`);
    const reply = page.locator(".msg-agent[data-bot-surface]").first();
    const doc = reply.locator("a.md-link").filter({ hasText: "猩球办公机器人协议" });
    await expect(doc).toHaveAttribute("data-bot-surface", "", { timeout: 45_000 });
    await hover(doc, "引用文档");
    await expect.poll(async () => {
      const target = (await doc.boundingBox())!;
      const box = (await page.locator(".bot-flight-frame[data-bot-over]").first().boundingBox())!;
      return Math.abs(target.width - box.width) + Math.abs(target.x - box.x);
    }).toBeLessThan(2);
    await screenshot(studio.app, "studio", "bot-targets-document", page);
    expect(await release()).toBe("猩球办公机器人协议\nhttps://docs.example/robot");
    expect(await drop(reply.getByText("主页", { exact: true }), "引用网页")).toBe("主页\nhttps://docs.example/home");
    expect(await drop(page.getByTestId("msg-mention"), "引用项目")).toBe("@示例项目\nAMO 项目 " + ws.id);
    expect(await drop(page.locator(".msg-user .msg-url"), "引用网页")).toBe("docs.example\nhttps://docs.example/sent");
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("04–05 · 整组和单文件独立，任务右栏只预览，不归档或改状态", async () => {
  const input = "*** Begin Patch\n*** Add File: alpha.md\n+第一处\n*** Add File: beta.md\n+第二处\n*** End Patch";
  const studio = await launchStudio({ taskSidebar: true, transcriptView: "standard", mockScript: req => req.afterToolOutput
    ? { kind: "text", text: "已记录。" } : { kind: "custom_tool_call", name: "apply_patch", input } });
  try {
    const { page } = studio;
    const dir = studio.workspace("target-review");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, "working.txt"), "只属于工作区");
    const { enter, drop, hover, release, hint } = await prepare(studio, dir);
    const task = await enter("写两处记录");
    const rows = page.getByTestId("turn-change");
    await expect.poll(async () => {
      const approval = page.getByTestId("approval").getByRole("button", { name: "批准" }).first();
      if (await approval.isVisible()) await approval.click();
      return rows.count();
    }, { timeout: 45_000 }).toBe(2);
    // The file rows appear before the Host has moved a completed task to Review.
    // Start measuring only after that transition, and catch writes even if later reverted.
    const state = async () => (await studio.api<StateSnapshot>("GET", "/api/state")).tasks.find(t => t.id === task.id)!;
    await expect.poll(async () => (await state()).column, { timeout: 15_000 }).toBe("review");
    const writes: string[] = [];
    page.on("request", r => {
      const path = new URL(r.url()).pathname;
      if (path.startsWith("/api/tasks/") && !["GET", "HEAD", "OPTIONS"].includes(r.method())) writes.push(r.method() + " " + path);
    });
    const before = await state();
    const card = page.getByTestId("turn-changes");
    await hover(card.locator(".tc-title"), "本轮改动 · 2 个文件");
    await rows.first().hover();
    await expect(hint).toContainText("检查这处改动");
    await page.getByTestId("turn-changes-review").hover();
    await expect(hint).toContainText("本轮改动 · 2 个文件");
    await screenshot(studio.app, "studio", "bot-targets-changes", page);
    const group = await release();
    expect(group).toContain("第一处");
    expect(group).toContain("第二处");
    expect(group).not.toContain("working.txt");
    expect(await drop(card.locator(".tc-stat"), "本轮改动")).toBe(group);
    expect(await drop(card.getByRole("button", { name: "最近提交" }), "本轮改动")).toBe(group);
    expect(await drop(rows.filter({ hasText: "alpha.md" }), "检查这处改动")).not.toContain("第二处");
    const hub = page.getByRole("region", { name: "任务信息与操作" });
    const part = (name: string) => hub.getByTestId("task-" + name);
    expect(await drop(part("status"), "引用状态")).toContain("当前状态");
    expect(await drop(part("id"), "任务编号")).toContain(task.id);
    expect(await drop(part("title"), "任务名")).toContain("任务卡独有说明");
    expect(await drop(part("project"), "引用项目")).toContain(task.workspaceId);
    expect(await drop(part("branch"), "引用分支")).toContain("main");
    expect(await drop(part("review"), "未提交改动清单")).toContain("working.txt");
    expect(await drop(part("session-changes"), "会话改动")).toContain("第二处");
    expect(await drop(part("marks"), "书签位置")).toContain("书签 · 0 项");
    expect(await drop(part("management-toggle"), "主控归属")).toContain("未分配");
    expect(await drop(part("context-toggle"), "共同需求状态")).toContain("未绑定");
    await hover(part("archive"), "不会归档");
    await screenshot(studio.app, "studio", "bot-targets-archive", page);
    expect(await release()).toContain("尚未归档");
    await hover(hub, "安排任务", { x: 6, y: 6 });
    expect(await release()).toContain("任务卡独有说明");
    const after = await state();
    expect(writes).toEqual([]);
    expect([after.archivedAt, after.column, after.managerTaskId]).toEqual([before.archivedAt, before.column, before.managerTaskId]);
    await expect(page.getByTestId("status-menu")).toBeHidden();
    await expect(page.getByTestId("task-context")).toBeHidden();
    expect(studio.app.windows().filter(w => /#(review|marks)/.test(w.url()))).toHaveLength(0);
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("08 · 专题驻守说明触发条件并可在画布直接停止", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { ws, source, panel, bot } = await prepare(studio, studio.workspace("watch-target"));
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "驻守说明", workspaceIds: [ws.id] });
    const nav = page.getByTestId("scope-topic-" + topic.title);
    await source.dragTo(nav);
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("bot-watch-pick")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await legacyWatch(studio, bot.id, "topic", topic.id);
    await nav.click();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    const strip = page.getByTestId("bot-watch-strip");
    await expect(strip.locator(".bot-watch-token").first()).toHaveAttribute("title", /新增本地任务.*待批准、等你回答、待审阅.*不会自动接单/);
    await screenshot(studio.app, "studio", "bot-targets-watch", page);
    await strip.getByRole("button", { name: "关闭专题提醒" }).click();
    await expect(strip).toBeHidden();
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});
