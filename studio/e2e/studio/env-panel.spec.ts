import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 2026-11-18（用户定）：任务页侧栏最上面的「环境与上下文」——项目、上下文分项（Claude）、说明文件和 MCP；
// 其他模型只有总量，写明没有分项。折叠后记住。

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

async function taskWith(s: Studio, folder: string, title: string, profileId: string, text: string): Promise<Session> {
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace(folder) });
  const { session } = await s.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title, workspaceId: ws.id, firstSession: { profileId, text } });
  await expect.poll(async () => (await s.api<StateSnapshot>("GET", "/api/state")).sessions.find((x) => x.id === session.id)?.status, { timeout: 60_000 }).toBe("idle");
  return session;
}

test("the task sidebar shows the environment, the context by category and the session's MCP (2026-11-18)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  // Both tabs should keep the width the person dragged the panel to.
  await page.evaluate(() => localStorage.setItem("amo.taskSidebarWidth", "300"));
  writeFileSync(join(studio.workspace("alpha"), "CLAUDE.md"), "# 项目说明\n回答用中文。\n");
  await taskWith(studio, "alpha", "环境面板", "claude-mock", "读一下项目");
  await page.getByTestId("task-card").filter({ hasText: "环境面板" }).click();

  const panel = page.getByTestId("env-panel");
  const environment = page.getByTestId("sidebar-environment");
  const activity = page.getByTestId("sidebar-activity");
  const note = page.getByLabel("记一笔进度");
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await expect(environment).toHaveAttribute("aria-pressed", "true");
  await expect(note).toBeHidden();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading")).toHaveText(["环境与上下文", "运行位置", "上下文", "MCP"]);
  await expect(panel.getByTestId("env-facts")).toContainText("alpha");
  await expect(panel.getByTestId("env-context-total")).toContainText("已用", { timeout: 30_000 });
  await expect(panel.getByTestId("env-categories")).toBeVisible();
  await expect(panel.getByTestId("env-cat-messages")).toBeVisible();
  const files = panel.getByTestId("env-memory-files");
  await expect(files).toContainText("说明文件 ");
  await files.locator("summary").click();
  await expect(files).toContainText("CLAUDE.md");
  await expect(panel.getByTestId("env-mcp")).toBeVisible();
  expect((await sidebar.boundingBox())?.width).toBe(300);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(studio.app, "studio", "task-env-panel", page);

  await activity.click();
  await expect(activity).toHaveAttribute("aria-pressed", "true");
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name: "批注", exact: true })).toBeVisible();
  expect((await sidebar.boundingBox())?.width).toBe(300);
  await note.fill("已核对上下文");
  await environment.click();
  await expect(files.locator("summary")).toBeVisible();
  await expect(files).toHaveAttribute("open", "");
  await activity.click();
  await expect(note).toHaveValue("已核对上下文");
  await note.press("Enter");
  await expect(page.getByTestId("task-note")).toContainText("已核对上下文");
  await note.blur();
  await screenshot(studio.app, "studio", "task-sidebar-activity-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(studio.app, "studio", "task-sidebar-activity-light", page);
  await environment.click();
  await screenshot(studio.app, "studio", "task-sidebar-environment-light", page);

  // 折叠后记住。
  await panel.getByTestId("env-fold").press("Enter");
  await expect(panel.getByTestId("env-context")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("amo.envPanelFolded"))).toBe("1");
  await panel.getByTestId("env-fold").click();
  await expect(panel.getByTestId("env-context")).toBeVisible();
});

test("task permissions set the ceiling independently of the composer", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await page.evaluate(() => { localStorage.setItem("amo.taskSidebarWidth", "435"); document.documentElement.dataset.theme = "dark"; });
  await taskWith(studio, "alpha", "检查项目资源", "codex-mock", "检查项目资源");
  await page.getByTestId("task-card").filter({ hasText: "检查项目资源" }).click();
  await expect(page.getByTestId("env-mcp-count")).toHaveText("0");
  const bar = page.getByTestId("switch-permission");
  await expect(bar).toHaveText("完全访问");
  const block = page.getByTestId("task-permissions");
  const summary = block.getByTestId("task-execution-summary");
  const read = block.getByTestId("task-exec-choice-read-only");
  const full = block.getByTestId("task-exec-choice-full");
  const save = block.getByTestId("task-exec-save");
  await expect(block.getByRole("heading")).toHaveText("任务权限");
  await expect(block.getByRole("radio")).toHaveCount(3);
  await expect(page.getByTestId("task-execution-setting-open")).toHaveCount(0);
  await expect(block.getByTestId("task-exec-session-only")).toHaveCount(0);
  await expect(save).toHaveCount(0);
  await expect(summary).toHaveText("按执行者设置");
  await expect(block.locator("input:checked")).toHaveCount(0);
  await screenshot(app, "studio", "env-permission-direct", page);
  await read.check();
  await expect(save).toBeEnabled();
  await expect(bar).toHaveText("完全访问");
  await save.click();
  await expect(summary).toHaveText("只读");
  await expect(summary.locator("svg.lucide-eye")).toHaveCount(1);
  await expect(block.getByTestId("session-execution-limit")).toHaveCount(0);
  await expect(read).toBeChecked();
  await expect(bar).toContainText("只读");
  await bar.click();
  const sessionModes = page.getByRole("radiogroup", { name: "本会话执行权限" });
  await expect(sessionModes.getByRole("radio", { name: "只读" })).toBeChecked();
  for (const name of ["需要审批", "完全访问"]) await expect(sessionModes.getByRole("radio", { name })).toBeDisabled();
  await screenshot(app, "studio", "env-permission-readonly", page);
  await page.keyboard.press("Escape");
  await full.check();
  await save.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("只读 → 完全访问");
  await page.keyboard.press("Escape");
  await expect(read).toBeChecked();
  await expect(bar).toContainText("只读");
  await full.check();
  await save.click();
  await confirm.getByTestId("confirm-action").click();
  await expect(summary).toContainText("完全访问");
  await expect(summary.locator("svg.lucide-shield-alert")).toHaveCount(1);
  await expect(full).toBeChecked();
  await expect(bar).toContainText("完全访问");
  await bar.click();
  await sessionModes.getByRole("radio", { name: "需要审批" }).click();
  await expect(bar).toContainText("需要审批");
  await expect(full).toBeChecked();
  await expect(block.getByTestId("session-execution-limit")).toContainText("需要审批");
  await screenshot(app, "studio", "env-permission-session", page);
  await block.getByRole("button", { name: "本会话恢复跟随任务" }).click();
  await confirm.getByTestId("confirm-action").click();
  await expect(bar).toContainText("完全访问");
  await page.reload();
  await expect(page.getByTestId("task-permissions").getByTestId("task-exec-choice-full")).toBeChecked();
  await expect(bar).toContainText("完全访问");
  await screenshot(app, "studio", "env-permission-full", page);
});

test("a model without a breakdown shows the total and says so (2026-11-18)", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await taskWith(studio, "beta", "只有总量", "codex-mock", "你好");
  await page.getByTestId("task-card").filter({ hasText: "只有总量" }).click();
  const panel = page.getByTestId("env-panel");
  await expect(panel.getByTestId("env-context-note")).toContainText("不提供分项", { timeout: 30_000 });
  await expect(panel.getByTestId("env-categories")).toHaveCount(0);
  await expect(panel.getByTestId("env-context-bar")).toBeVisible();
  await expect(page.getByTestId("session-options")).not.toContainText("MCP");
  await expect(panel.getByTestId("env-mcp-count")).toHaveText("0");
  await expect(panel.getByTestId("env-mcp")).toContainText("没有启用外部 MCP。");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(1000, 760); }, page.url());
  await screenshot(app, "studio", "task-env-panel-light-narrow", page);
  expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await panel.getByRole("button", { name: "查看详情" }).click();
  await expect(panel.getByTestId("mcp-tray")).toContainText("没有配置外部 MCP。");
  await expect(panel.getByRole("checkbox")).toHaveCount(0);
  await expect(panel.getByTestId("mcp-manage")).toBeVisible();
  expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

// 重连（2026-11-18，Claude）：一开始连不上的 MCP 修好后，点「重连」就连上，不用重开会话。
const FLAKY = `
if (require("fs").existsSync(process.argv[2])) process.exit(1);
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "flaky", version: "1" } } : { tools: [] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  }
});
`;

test("a Claude session's MCP that could not connect reconnects from the panel (2026-11-18)", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const folder = studio.workspace("gamma");
  const script = join(folder, "..", "flaky-mcp.cjs");
  const flag = join(folder, "..", "flaky-broken.flag");
  writeFileSync(script, FLAKY);
  writeFileSync(flag, "");
  await studio.api("POST", "/api/mcp/servers", { name: "flaky", spec: { type: "stdio", command: process.execPath, args: [script, flag] }, on: true });
  await taskWith(studio, "gamma", "重连 MCP", "claude-mock", "你好");
  await page.getByTestId("task-card").filter({ hasText: "重连 MCP" }).click();

  const panel = page.getByTestId("env-panel");
  const row = panel.getByTestId("env-mcp-flaky");
  await expect(async () => {
    await panel.getByTestId("env-refresh").click();
    await expect(row).toContainText("连不上", { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await screenshot(studio.app, "studio", "task-env-mcp-failed", page);

  rmSync(flag);
  await panel.getByTestId("env-mcp-reconnect-flaky").click();
  await expect(row).toContainText("已连接", { timeout: 30_000 });
  await expect(panel.getByTestId("env-mcp-reconnect-flaky")).toHaveCount(0);
});
