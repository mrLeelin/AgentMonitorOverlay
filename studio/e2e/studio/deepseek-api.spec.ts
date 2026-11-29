import { expect, test } from "@playwright/test";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";
import type { Session, Task, Workspace } from "@amo-studio/protocol";

test("DeepSeek adds API direct alongside desktop and clone, with no installed engine", async () => {
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_DEEPSEEK_API: "1", AMO_STUDIO_DSH_REGISTRY: "0" }, claudeMockScript: (req) => req.afterToolOutput ? { kind: "text", text: `API 已完成：${req.lastTool!.result}` } : { kind: "tool_use", name: "mcp__amo__amo_whoami", input: {} } });
  try {
    const { page } = studio;
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(dialog, "模型与渠道");
    await dialog.locator('[data-testid="channel-nav"][data-id="dsh-deepseek"]').click();
    const section = dialog.getByTestId("dsh-section");
    await section.getByTestId("dsh-source-api").click();
    await expect(section.getByTestId("dsh-source-api")).toHaveAttribute("aria-pressed", "true");
    await expect(section.getByTestId("dsh-key")).toContainText("还没有 Key");
    await expect(section.getByTestId("dsh-auth-account")).toHaveCount(0);
    await expect(section.getByTestId("dsh-path")).toHaveCount(0);
    await expect(section.getByText(/不需要安装 DeepSeek Harness/)).toBeVisible();
    // 2026-11-30, the person: the single reply cap must be adjustable instead of fixed at 16384.
    await expect(section.getByTestId("dsh-max-output-input")).toHaveValue("16384");
    await section.getByTestId("dsh-max-output-input").fill("32768");
    await section.getByTestId("dsh-max-output-save").click();
    await expect(section.getByTestId("dsh-max-output-input")).toHaveValue("32768");
    await section.getByTestId("dsh-key-input").fill("sk-e2e-placeholder");
    await section.getByTestId("dsh-key-save").click();
    await expect(section.getByTestId("dsh-key")).toContainText("Key 已保存");
    await expect(dialog.locator('[data-testid="channel-nav"][data-id="dsh-deepseek"]')).not.toContainText("不可用");
    await expect(dialog.getByText("DeepSeek Flash", { exact: true })).toBeVisible();
    await expect(dialog.getByText("API 直连暂不自动压缩。", { exact: false })).toBeVisible();
    await screenshot(studio.app, "studio", "deepseek-api-direct", page);
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(section.getByTestId("dsh-source-api")).toHaveAttribute("aria-pressed", "true");
    await screenshot(studio.app, "studio", "deepseek-api-direct-dark", page);
    await section.getByTestId("dsh-source-clone").click();
    await expect(section.getByTestId("dsh-path")).toBeVisible();
    await section.getByTestId("dsh-source-auto").click();
    await expect(section.getByTestId("dsh-desktop")).toBeVisible();
    await section.getByTestId("dsh-source-api").click();
    await expect(section.getByTestId("dsh-key")).toContainText("Key 已保存");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("api-direct") });
    const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "API 直连执行", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", text: "读取身份" } });
    expect(session.runtime).toBe("deepseek");
    await page.getByTestId("task-card").filter({ hasText: "API 直连执行" }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("API 已完成", { timeout: 15_000 });
    await expect(page.getByTestId("session-fork")).toHaveCount(0);
    await expect(page.getByTestId("compact-button")).toHaveCount(0);
    await page.getByTestId("session-more").click();
    await expect(page.getByTestId("session-terminal")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await screenshot(studio.app, "studio", "deepseek-api-session", page);
  } finally { await studio.close(); }
});
