import { expect, test } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import { firstSession, snapshot, submitMessage } from "../support/bot-lead-local.js";
import type { StudioSettings, Workspace, Session, Topic, Task } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

test("session and Bot defaults are independent of the selected workspace", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const settings = () => studio.api<StudioSettings>("GET", "/api/settings");
    const start = async (name: string) => {
      const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) });
      return (await studio.api<{ session: Session }>("POST", "/api/tasks", { title: name, workspaceId: ws.id,
        firstSession: { profileId: "codex-mock", text: "查看文件" } })).session;
    };
    expect((await settings()).executionPolicy).toMatchObject({ defaultMode: "full", projects: [] });
    const first = await start("One");
    expect(first.options.permission).toBe("full-auto");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "对话与快捷键");
    const modes = dialog.getByRole("radiogroup", { name: "默认执行权限" });
    await expect(modes.getByRole("radio")).toHaveCount(3);
    await modes.getByRole("radio", { name: "需要审批" }).click();
    await expect.poll(async () => (await settings()).executionPolicy?.defaultMode).toBe("standard");
    await expect(modes.getByRole("radio", { name: "需要审批" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16000 });
    await screenshot(studio.app, "studio", "owner-permissions", page);
    expect((await start("Two")).options.permission).toBe("workspace-write");
    const state = await studio.api<{ sessions: Session[] }>("GET", "/api/state");
    expect(state.sessions.find(s => s.id === first.id)?.options.permission).toBe("full-auto");
  } finally { await studio.close(); }
});

test("a new task uses compact permissions", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await expect(page.getByTestId("effort")).toBeVisible();
    await page.getByTestId("draft-execution-choice").click();
    const options = page.getByRole("radiogroup", { name: "新任务执行权限" });
    await expect(options.getByRole("radio")).toHaveCount(3);
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await screenshot(studio.app, "studio/permission-segments", "draft", page);
    await options.getByRole("radio", { name: "只读" }).click();
    await expect(page.getByTestId("draft-execution-choice")).toContainText("只读");
    await page.keyboard.press("Control+N");
    const quick = page.getByTestId("quick-execution");
    await quick.click();
    await expect(page.getByRole("radiogroup", { name: "快速新任务执行权限" }).getByRole("radio")).toHaveCount(3);
    await screenshot(studio.app, "studio/permission-segments", "quick", page);
  } finally { await studio.close(); }
});

test("a session can narrow its own access without changing the default", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Session") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "会话权限", workspaceIds: [ws.id] });
    const { session } = await studio.api<{session: Session}>("POST", "/api/tasks", {
      title: "检查改动", workspaceId: ws.id, topicId: topic.id, firstSession: { profileId: "codex-mock", text: "整理变更" },
    });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status).toBe("idle");
    await page.getByTestId("scope-topic-" + topic.title).click();
    await page.getByTestId("task-card").filter({ hasText: "检查改动" }).click();
    const button = page.getByTestId("switch-permission");
    await expect(button).toContainText("完全访问");
    await button.click();
    const choices = page.getByRole("radiogroup", { name: "本会话执行权限" });
    await expect(choices.getByRole("radio")).toHaveCount(3);
    await choices.getByRole("radio", { name: "只读" }).click();
    await expect(button).toContainText("只读");
    expect((await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy?.defaultMode).toBe("full");
    await button.click();
    await expect(choices).toBeVisible();
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await screenshot(studio.app, "studio/permission-segments", "session", page);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "新会话", exact: true }).first().click();
    await page.getByTestId("new-session-permission").click();
    const opening = page.getByRole("radiogroup", { name: "新会话执行权限" });
    await expect(opening.getByRole("radio")).toHaveCount(3);
    await screenshot(studio.app, "studio/permission-segments", "new-session", page);
    await opening.getByRole("radio", { name: "只读" }).click();
    await expect(page.getByTestId("new-session-permission")).toContainText("只读");
  } finally { await studio.close(); }
});

test("the workstation and model settings share one permission, without a chat sidebar selector", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await studio.api("POST", "/api/bots", { name: "交付助手", purpose: "测试权限", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: "交付助手", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "交付助手 的 Bot 侧栏" });
    await expect(panel.locator(".permission-segments")).toHaveCount(0);
    await page.getByTestId("thread-head").getByRole("button", { name: "打开交付助手的机器人工位" }).click();
    const station = page.getByTestId("bot-action");
    const button = (name: string) => station.getByRole("button", { name, exact: true });
    await button("最大化").click();
    await button("设置").click();
    await button("消息权限").click();
    const workspace = station.getByRole("region", { name: "访问与协作" }).getByRole("radiogroup", { name: "机器人执行权限" });
    await expect(workspace.getByRole("radio")).toHaveCount(3);
    await expect(workspace.getByRole("radio", { name: "完全访问" })).toHaveAttribute("aria-checked", "true");
    await workspace.getByRole("radio", { name: "需要审批" }).click();
    await expect.poll(async () => (await studio.api<{ executionMode?: string }[]>("GET", "/api/bots"))[0]?.executionMode).toBe("standard");
    await screenshot(studio.app, "studio/permission-segments", "workstation", page);
    await button("机器人配置").click();
    await button("模型").first().click();
    const select = page.getByRole("radiogroup", { name: "机器人执行权限", exact: true });
    await expect(select.getByRole("radio")).toHaveCount(3);
    await expect(select.getByRole("radio", { name: "需要审批" })).toHaveAttribute("aria-checked", "true");
    await select.getByRole("radio", { name: "只读" }).click();
    await expect(select.getByRole("radio", { name: "只读" })).toHaveAttribute("aria-checked", "true");
    await expect.poll(async () => (await studio.api<{ executionMode?: string }[]>("GET", "/api/bots"))[0]?.executionMode).toBe("read-only");
    await screenshot(studio.app, "studio/permission-segments", "bot", page);
    await page.getByRole("button", { name: "完成", exact: true }).last().click();
    await button("消息权限").click();
    await expect(workspace.getByRole("radio", { name: "只读" })).toHaveAttribute("aria-checked", "true");
    await button("还原").click();
    for (const [width, height] of [[960, 640], [580, 760]] as const) {
      await station.evaluate((el, [w, h]) => { el.style.width = w + "px"; el.style.height = h + "px"; }, [width, height]);
      await expect.poll(() => station.locator(".lab-content").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(workspace.getByRole("radio", { name: "完全访问" })).toBeInViewport();
      if (width >= 840) await expect.poll(() => station.locator(".lab-content").evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
      await screenshot(studio.app, "studio/permission-segments", "workstation-" + width, page);
    }
  } finally { await studio.close(); }
});

test("lead dispatches automatically, only a development card offers direct execution controls", async () => {
  const studio = await launchStudio({ mockScript: req => {
    if (req.afterToolOutput || !req.lastUserText.includes("[[card-check]]")) return defaultScript(req);
    const exec = req.tools.includes("exec_command");
    const command = "cmd /c echo card-check";
    return { kind: "function_call", name: exec ? "exec_command" : "shell_command", arguments: {
      ...(exec ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "验证本卡审批",
    } };
  } });
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Team") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "登录功能", workspaceIds: [ws.id] });
    const title = "组织登录页面开发";
    const plan = { summary: "修复与验收", tasks: [{ title: "修复登录按钮", permission: "workspace-write", firstMessage: "修复登录按钮" }, { title: "独立复核", permission: "read-only", firstMessage: "复核改动" }] };
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title, workspaceId: ws.id, topicId: topic.id, lead: true,
      leadMode: "local", leadWorktree: false, firstSession: { profileId: "codex-mock", text: "[[mcp: task_plan_propose " + JSON.stringify(plan) + "]]" } });
    await expect.poll(async () => (await snapshot(studio)).tasks.filter(t => t.managerTaskId === task.id).length, { timeout: 20000 }).toBe(2);
    const open = async (name: string) => {
      await page.getByTestId("scope-topic-" + topic.title).click();
      if (name !== title) await page.getByTestId("board-fold-leads").uncheck();
      await page.getByTestId("task-card").filter({ hasText: name }).last().click();
      const label = page.getByTestId("switch-permission");
      await page.getByTestId("sidebar-environment").click();
      await expect(page.getByTestId("execution-open")).toHaveCount(0);
      await expect(page.getByTestId("task-execution-setting-open")).toHaveCount(0);
      return label;
    };
    const lead = await open(title);
    await expect(lead).toContainText("主控 · 协调与验收");
    await expect(lead).toHaveJSProperty("tagName", "SPAN");
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16000 });
    await screenshot(studio.app, "studio/permission-segments", "coordinator", page);
    const worker = await open("修复登录按钮");
    await expect(worker).toHaveJSProperty("tagName", "BUTTON");
    await expect(worker).toContainText("完全访问");
    await worker.click();
    const picker = page.getByRole("radiogroup", { name: "本卡执行权限" });
    await expect(picker.getByRole("radio")).toHaveCount(3);
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await expect(page.getByTestId("execution-dialog")).toHaveCount(0);
    await screenshot(studio.app, "studio/permission-segments", "worker", page);
    await picker.getByRole("radio", { name: "只读" }).click();
    await expect(worker).toContainText("只读");
    await worker.click();
    await picker.getByRole("radio", { name: "需要审批" }).click();
    await expect(worker).toContainText("需要审批");
    const child = (await snapshot(studio)).tasks.find(t => t.managerTaskId === task.id && t.title === "修复登录按钮")!;
    const session = await firstSession(studio, child.id);
    await submitMessage(studio, session.id, "[[card-check]]");
    const approval = page.getByTestId("approval");
    await expect(approval).toHaveAttribute("data-state", "pending", { timeout: 25000 });
    await worker.click();
    await expect(page.locator(".permission-hint")).toContainText("下轮生效");
    await screenshot(studio.app, "studio/permission-segments", "worker-active", page);
    await picker.getByRole("radio", { name: "完全访问" }).click();
    await expect(page.getByTestId("session-execution-difference")).toHaveText("下轮 · 完全访问");
    await expect(worker).toContainText("本轮 · 需要审批");
    await expect(approval).toHaveAttribute("data-state", "pending");
    await screenshot(studio.app, "studio/permission-segments", "worker-next", page);
    await approval.getByRole("button", { name: "拒绝" }).click();
    await expect(approval).toHaveAttribute("data-state", "declined");
    await expect(worker).toHaveText("完全访问", { timeout: 15000 });
    await expect(page.getByTestId("session-execution-difference")).toHaveCount(0);
    const review = await open("独立复核");
    await expect(review).toContainText("只读");
    await expect(review).toHaveJSProperty("tagName", "SPAN");
    await review.click();
    await expect(page.locator(".permission-popup:popover-open")).toHaveCount(0);
    await screenshot(studio.app, "studio/permission-segments", "review", page);
  } finally { await studio.close(); }
});

test("coordinator requests Chrome verification through the confirmation card", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("LeadReview") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "交付验收", workspaceIds: [ws.id] });
    const { task } = await studio.api<{task: {id: string}}>("POST", "/api/tasks", {
      title: "检查产品页面", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: "整理验收标准" },
    });
    const lead = await firstSession(studio, task.id);
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === lead.id)?.status).toBe("idle");
    await page.getByTestId("scope-topic-" + topic.title).click();
    await page.getByTestId("task-card").filter({ hasText: "检查产品页面" }).click();
    const role = page.getByTestId("switch-permission");
    await expect(role).toContainText("主控 · 协调与验收");
    await role.click();
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await expect(page.locator(".permission-popup:popover-open")).toHaveCount(0);
    await page.getByTestId("sidebar-environment").click();
    await expect(page.getByTestId("task-execution-setting-open")).toHaveCount(0);
    await expect(page.getByTestId("execution-open")).toHaveCount(0);
    await submitMessage(studio, lead.id, '[[mcp: lead_operation {"action":"browser","url":"https://example.com/"}]]');
    const card = page.getByLabel("主控操作申请");
    await expect(card).toContainText("待你确认", { timeout: 16000 });
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16000 });
    await screenshot(studio.app, "studio", "lead-operation", page);
    await card.getByRole("button", { name: "拒绝" }).click();
    await expect(card).toContainText("已拒绝");
  } finally { await studio.close(); }
});
