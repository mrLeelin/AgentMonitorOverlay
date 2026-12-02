import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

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
  await dialog.getByTestId("antigravity-models-reload").click();
  await expect(dialog.getByTestId("channel-page")).toContainText("Gemini 4 Carbon");
  // Switching default / hiding models updates immediately from cached choices without refreshing the page.
  await dialog.getByRole("button", { name: "隐藏 Orchestrator (Neon)" }).click();
  await expect(dialog.getByRole("button", { name: "显示 Orchestrator (Neon)" })).toBeVisible({ timeout: 3000 });
  const carbonRow = dialog.getByTestId("model-order-row").filter({ hasText: "Gemini 4 Carbon" });
  await carbonRow.getByRole("button", { name: "设为默认" }).click();
  await expect(carbonRow.getByRole("button", { name: "默认", exact: true })).toBeVisible({ timeout: 3000 });
  await dialog.getByRole("button", { name: "显示 Orchestrator (Neon)" }).click();
  await dialog.getByTestId("model-order-row").filter({ hasText: "Gemini 4 Neon" }).getByRole("button", { name: "设为默认" }).click();
  await screenshot(app, "studio", "antigravity-settings-light", page);
  await page.keyboard.press("Escape");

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

  // 4) 切深色主题截图核对样式与 badge
  await page.getByRole("button", { name: "深色模式", exact: true }).click();
  await screenshot(app, "studio", "antigravity-session-dark", page);
});
