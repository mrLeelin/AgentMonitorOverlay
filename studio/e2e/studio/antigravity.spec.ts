import { fileURLToPath } from "node:url";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, SessionItem, SlashCommandList, StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { pickDraftProject } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { appointment, createBot, firstSession, project, submitMessage } from "../support/bot-lead-local.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("Gemini offers project skills in the first message and session composer", async () => {
  const agent = fileURLToPath(new URL("../../packages/testkit/scripts/mock-agy-acp.mjs", import.meta.url));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_AGY_AGENT: agent } });
  const { page, app } = studio;
  const project = studio.workspace("agy-skills");
  const folder = join(project, ".agents", "skills", "release-notes");
  mkdirSync(folder, { recursive: true });
  const skillFile = join(folder, "SKILL.md");
  writeFileSync(skillFile, "---\nname: release-notes\ndescription: 根据改动写发布说明\n---\n\n先按模块整理改动。\n");
  await studio.api<Workspace>("POST", "/api/workspaces", { path: project });
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "agy-skills");
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("tab", { name: "Antigravity", exact: true }).click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Antigravity", exact: true }).getByRole("button", { name: "Gemini 4 Neon", exact: true }).click();
  const draft = page.getByLabel("第一句话");
  const menu = page.getByTestId("slash-menu");
  await draft.pressSequentially("$");
  await expect(menu.getByRole("option", { name: /\$release-notes/ })).toBeVisible();
  await screenshot(app, "studio", "antigravity-draft-skills-light", page);
  await draft.press("Tab");
  await expect(draft).toHaveText("$release-notes ");
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).sessions).toHaveLength(0);

  await draft.pressSequentially("请写发布说明");
  await page.getByTestId("draft-start").click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-AGY 1", { timeout: 30_000 });
  const [session] = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions;
  expect(session?.runtime).toBe("antigravity");
  const deliveredPath = realpathSync(skillFile).replaceAll("\\", "/");
  await expect(page.getByTestId("msg-agent").last()).toContainText(deliveredPath);
  const { commands } = await studio.api<SlashCommandList>("GET", `/api/sessions/${session!.id}/commands`);
  expect(commands).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "plan", group: "custom" }),
    expect.objectContaining({ name: "release-notes", group: "skill", skillPath: realpathSync(skillFile) }),
  ]));

  const composer = page.getByLabel("输入消息");
  await composer.pressSequentially("$");
  await expect(menu.getByRole("option", { name: /\$release-notes/ })).toBeVisible();
  await expect(menu.getByRole("option")).toHaveCount(1);
  await screenshot(app, "studio", "antigravity-skills-light", page);
  await composer.press("Tab");
  await expect(composer).toHaveText("$release-notes ");
  const windowOpened = app.waitForEvent("window");
  await composer.getByRole("link", { name: "打开技能 release-notes" }).click();
  const viewer = await windowOpened;
  await expect(viewer.getByTestId("viewer-name")).toHaveText("SKILL.md");
  await expect(viewer.locator(".fp-md")).toContainText("先按模块整理改动。");
  await viewer.close();
  await composer.fill("请用 $release-notes 写发布说明");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-user").last()).toHaveText("请用 $release-notes 写发布说明");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-AGY 2");
  await expect(page.getByTestId("msg-agent").last()).toContainText(deliveredPath);
});

test("Antigravity settings, session conversation, and approval card work via ACP", async () => {
  const agent = fileURLToPath(new URL("../../packages/testkit/scripts/mock-agy-acp.mjs", import.meta.url));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_AGY_AGENT: agent } });
  const { page, app } = studio;

  // 1) 设置 → 模型与渠道 → Antigravity
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="antigravity"]').click();
  await expect(dialog.getByTestId("antigravity-section")).toContainText("本机 Antigravity CLI（agy）");
  await expect(dialog.getByTestId("channel-page")).toContainText("Gemini 4 Neon");
  await expect(dialog.getByTestId("auto-compact-antigravity")).toBeVisible();
  await dialog.getByTestId("model-pull-remote").click();
  await expect(dialog.getByTestId("channel-page")).toContainText("Gemini 4 Carbon");
  // Switching default / hiding models updates immediately from cached choices without refreshing the page.
  await dialog.getByRole("button", { name: "隐藏 Orchestrator (Neon)" }).click();
  await dialog.locator("summary").filter({ hasText: "已隐藏的型号" }).click();
  await expect(dialog.getByRole("button", { name: "显示 Orchestrator (Neon)" })).toBeVisible({ timeout: 3000 });
  const carbonRow = dialog.getByTestId("model-order-row").filter({ hasText: "Gemini 4 Carbon" });
  await carbonRow.getByRole("button", { name: "设为默认" }).click();
  await expect(carbonRow.getByRole("button", { name: "默认", exact: true })).toBeVisible({ timeout: 3000 });
  await dialog.getByRole("button", { name: "显示 Orchestrator (Neon)" }).click();
  await dialog.getByTestId("model-order-row").filter({ hasText: "Gemini 4 Neon" }).getByRole("button", { name: "设为默认" }).click();
  await screenshot(app, "studio", "antigravity-settings-light", page);

  // 1b) 设置 → 额度 中可见 Antigravity 订阅用量配置
  await selectSettingsPage(dialog, "额度");
  await expect(dialog.locator('[data-testid="quota-row"][data-id="antigravity"]')).toContainText("Antigravity");
  await page.keyboard.press("Escape");

  // 1c) 左下角「订阅额度」展开显示 Antigravity 的 Gemini 5 小时与每周额度
  await page.getByTestId("host-status").click();
  const agyUsage = page.getByTestId("usage-account").filter({ hasText: "Antigravity" });
  const agyWindows = agyUsage.getByTestId("usage-window");
  await expect(agyWindows.nth(0)).toContainText("Gemini 5 小时", { timeout: 15_000 });
  await expect(agyWindows.nth(0)).toContainText("剩 90%");
  await expect(agyWindows.nth(1)).toContainText("Gemini 每周");
  await expect(agyWindows.nth(1)).toContainText("剩 60%");
  await screenshot(app, "studio", "antigravity-usage-light", page);
  await page.getByTestId("host-status").click();

  // 2) 新建任务与基础工具回合
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("agy-project") });
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "Antigravity 接入验证",
    workspaceId: ws.id,
    firstSession: { profileId: "antigravity", text: "检查仓库 [[tool]]" },
  });
  expect(session.runtime).toBe("antigravity");
  await page.getByTestId("task-card").filter({ hasText: "Antigravity 接入验证" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-AGY 1", { timeout: 30_000 });
  await expect(page.getByTestId("tool").first()).toHaveAttribute("data-status", "completed");
  await expect(page.getByTestId("session-fork")).toHaveCount(0);
  await page.getByTestId("session-more").click();
  await expect(page.getByTestId("session-terminal")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await screenshot(app, "studio", "antigravity-session-light", page);

  // 3) 默认询问审批 → 审批卡片弹出与批准
  const composer = page.getByLabel("输入消息");
  await composer.fill("跑测试 [[ask: npm test]]");
  await composer.press("Enter");
  const approval = page.getByTestId("approval").last();
  await expect(approval).toContainText("npm test", { timeout: 15_000 });
  await screenshot(app, "studio", "antigravity-approval-light", page);
  await approval.getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-AGY APPROVED: npm test", { timeout: 30_000 });

  // 4) Studio 默认使用深色主题。
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await screenshot(app, "studio", "antigravity-session-dark", page);

  // 5) 新建 Bot 的模型列表包含 Antigravity，选择后展示其权限卡片与非只读提示
  await page.getByRole("button", { name: "新建机器人或群组", exact: true }).click();
  await page.getByRole("menu", { name: "新建机器人或群组" }).getByRole("menuitem", { name: "新建机器人", exact: true }).click();
  const botDialog = page.getByRole("dialog", { name: "新建机器人" });
  await botDialog.getByRole("button", { name: /^选择模型/ }).click();
  await botDialog.getByRole("tab", { name: "Antigravity", exact: true }).click();
  const agyGroup = botDialog.getByTestId("model-drawer").getByRole("group", { name: "Antigravity", exact: true });
  await expect(agyGroup).toBeVisible({ timeout: 10_000 });
  await screenshot(app, "studio", "antigravity-bot-drawer-dark", page);
  await agyGroup.getByRole("button", { name: "Gemini 4 Neon", exact: true }).click();
  await expect(botDialog).toContainText("询问审批");
  await expect(botDialog).toContainText("担任主控时使用只读会话");
  await screenshot(app, "studio", "antigravity-bot-picker-dark", page);
});

test("starts a Gemini coordinator from the topic's new task screen", async () => {
  const agent = fileURLToPath(new URL("../../packages/testkit/scripts/mock-agy-acp.mjs", import.meta.url));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_AGY_AGENT: agent } });
  const { page, app } = studio;
  const workspace = await project(studio, "agy-lead-project");
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "Gemini 主控验证", workspaceIds: [workspace.id] });
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await page.getByRole("button", { name: "+ 在专题里新建任务", exact: true }).click();
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("tab", { name: "Antigravity", exact: true }).click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Antigravity", exact: true }).getByRole("button", { name: "Gemini 4 Neon", exact: true }).click();
  await page.getByTestId("draft-lead").check();
  await page.getByLabel("第一句话").fill("核对主控身份 [[mcp: amo_whoami]]");
  await screenshot(app, "studio", "antigravity-local-lead-light", page);
  await page.getByTestId("draft-start").click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MCP_OK", { timeout: 30_000 });
  await expect(page.getByTestId("msg-agent").last()).toContainText("你在 AMO Studio 里的角色：主控");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const task = state.tasks.find((entry) => entry.topicId === topic.id && entry.leadMode === "local");
  expect(task?.lead).toBe(true);
  expect(state.sessions.find((session) => session.taskId === task?.id)).toMatchObject({ runtime: "antigravity", options: { permission: "read-only" } });

  const bot = await createBot(studio, workspace, "接单小能手", "antigravity");
  const { receipt } = await appointment(studio, { operationId: "agy-lead-appointment", intent: "create", source: { kind: "manual" },
    workspaceId: workspace.id, topic: { topicId: topic.id }, title: "Gemini Bot 带队", botId: bot.id, useWorktree: false });
  const session = await firstSession(studio, receipt.taskId);
  expect(session).toMatchObject({ runtime: "antigravity", options: { permission: "read-only" }, botLeadTerm: { termId: expect.any(String) } });
  await submitMessage(studio, session.id, "核对任期身份 [[mcp: amo_whoami]]");
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`)).some((item) =>
    item.type === "agent" && item.markdown.includes("MCP_OK") && item.markdown.includes("你在 AMO Studio 里的角色：主控"))).toBe(true);
});
