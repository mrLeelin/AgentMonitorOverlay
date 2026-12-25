import { expect, test } from "@playwright/test";
import type { StateSnapshot, Workspace } from "@amo-studio/protocol";
import { pickDraftProject } from "../support/newtask.js";
import { applyDefaultSkin } from "../support/settings.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// In-place cross-runtime context handoff: switch from Codex to Claude inside the same session,
// deferring context transfer until the next user message, hiding the injected prelude from the bubble,
// and showing a quiet divider with an expandable digest card.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("in-place cross-runtime handoff: lazy switch, quiet divider, hidden prelude and expandable digest", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });

  // 1. Start a session on Codex (Mock 模型).
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "alpha");
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  await page.getByLabel("第一句话").fill("第一轮需求：把跨渠道切换做成同会话无缝交接");
  await page.getByLabel("第一句话").press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: 第一轮需求", { timeout: 60_000 });

  const beforeState = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(beforeState.sessions).toHaveLength(1);
  const sessionId = beforeState.sessions[0]!.id;

  // 2. Switch to Mock Claude in place via the bottom model tray — lazy handoff, no new session.
  // Clicking another channel or its model only previews/stages; explicit confirmation triggers the handoff.
  await page.getByTestId("switch-model").click();
  await screenshot(app, "handoff", "model-tray-current", page);
  const handoffBox = page.getByTestId("cross-runtime-handoff");
  await expect(handoffBox).toBeVisible();
  await handoffBox.getByRole("button", { name: /Mock Claude/ }).click();
  await page.getByTestId("cross-runtime-models").getByTestId("switch-model-mock-claude").click();
  await expect(page.getByTestId("pending-handoff-badge")).toHaveCount(0);
  await screenshot(app, "handoff", "model-tray-cross-preview", page);
  await page.getByTestId("switch-profile-confirm").click();

  await expect(page.getByTestId("pending-handoff-badge")).toBeVisible();
  await expect(page.getByTestId("options-note")).toContainText("发送下一条消息时自动交接上下文");
  const midState = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(midState.sessions).toHaveLength(1);
  expect(midState.sessions[0]!.id).toBe(sessionId);
  expect(midState.sessions[0]!.runtime).toBe("claude");
  expect(midState.sessions[0]!.pendingHandoff).toBeTruthy();

  // 3. Send the next real message — triggers lazy handoff inside the same session.
  const composer = page.getByLabel("输入消息");
  await composer.fill("继续实现前端分隔线和折叠前情");
  await composer.press("Enter");

  const divider = page.getByTestId("handoff-divider");
  await expect(divider).toBeVisible({ timeout: 30_000 });
  await expect(divider).toContainText("上下文交接");
  await expect(page.getByTestId("msg-agent").last()).toContainText("继续实现前端分隔线和折叠前情", { timeout: 60_000 });
  await expect(page.getByTestId("pending-handoff-badge")).toHaveCount(0);

  // User bubble shows only the person's own message, never the hidden handoff prelude.
  const lastUserBubble = page.getByTestId("msg-user").last();
  await expect(lastUserBubble).toContainText("继续实现前端分隔线和折叠前情");
  await expect(lastUserBubble).not.toContainText("AMO：上下文交接前情");
  await expect(lastUserBubble).not.toContainText("第一轮需求");

  await divider.scrollIntoViewIfNeeded();
  await screenshot(app, "handoff", "handoff-light-collapsed", page);

  // 4. Expand the digest card to inspect what context was carried over.
  await divider.getByTestId("handoff-digest-toggle").click();
  const card = page.getByTestId("handoff-digest-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("初始需求");
  await expect(card).toContainText("近期对话");
  await divider.scrollIntoViewIfNeeded();
  await screenshot(app, "handoff", "handoff-light-expanded", page);

  // 5. Switch skins and confirm the same handoff is still expanded.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await applyDefaultSkin(settings, "dark");
  await settings.getByRole("button", { name: "关闭设置" }).click();
  await expect(card).toBeVisible();
  await divider.scrollIntoViewIfNeeded();
  await screenshot(app, "handoff", "handoff-dark-expanded", page);
  await divider.getByTestId("handoff-digest-toggle").click();
  await expect(card).toHaveCount(0);
  await divider.scrollIntoViewIfNeeded();
  await screenshot(app, "handoff", "handoff-dark-collapsed", page);
});
