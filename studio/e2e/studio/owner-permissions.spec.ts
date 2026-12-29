import { expect, test } from "@playwright/test";
import { firstSession, snapshot, submitMessage } from "../support/bot-lead-local.js";
import type { StudioSettings, Workspace, Session, Topic } from "@amo-studio/protocol";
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
    await screenshot(studio.app, "studio", "session-owner-permissions", page);
  } finally { await studio.close(); }
});

test("the Bot owns its selection in model settings", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await studio.api("POST", "/api/bots", { name: "交付助手", purpose: "测试权限", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: "交付助手", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "交付助手 的 Bot 侧栏" });
    await panel.getByRole("button", { name: "机器人设置", exact: true }).click();
    const station = page.getByTestId("bot-action");
    await station.getByRole("button", { name: "模型", exact: true }).first().click();
    const select = page.getByLabel("机器人执行权限");
    await expect(select).toHaveValue("full");
    await select.selectOption("read-only");
    await expect(select).toHaveValue("read-only");
    await expect.poll(async () => (await studio.api<{ executionMode?: string }[]>("GET", "/api/bots"))[0]?.executionMode).toBe("read-only");
    await screenshot(studio.app, "studio", "bot-owner-permissions", page);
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
    await expect(page.getByTestId("switch-permission")).toContainText("主控 · 管理与验收");
    await submitMessage(studio, lead.id, '[[mcp: lead_operation {"action":"browser","url":"https://example.com/"}]]');
    const card = page.getByLabel("主控操作申请");
    await expect(card).toContainText("待你确认", { timeout: 16000 });
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16000 });
    await screenshot(studio.app, "studio", "lead-operation", page);
    await card.getByRole("button", { name: "拒绝" }).click();
    await expect(card).toContainText("已拒绝");
  } finally { await studio.close(); }
});
