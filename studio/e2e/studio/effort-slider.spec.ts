import { expect, test } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { MOCK_MODEL_CATALOG } from "@amo-studio/testkit";
import type { Session, StateSnapshot, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

function launchUltraStudio() {
  const catalog = JSON.parse(readFileSync(MOCK_MODEL_CATALOG, "utf8"));
  catalog.models[0].supported_reasoning_levels = ["low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({ effort, description: effort }));
  const path = test.info().outputPath("ultra.json");
  writeFileSync(path, JSON.stringify(catalog));
  return launchStudio({ env: { AMO_STUDIO_TEST_CATALOG: path.replaceAll("\\", "/") },
    mockScript: request => request.lastUserText === "ready" ? { kind: "text", text: "READY" } : { kind: "text", text: "Working ".repeat(80), chunks: 30, delayMs: 100 } });
}

test("draft slider follows the model's available levels, remembers Ultra and resets to its default", async () => {
  const studio = await launchUltraStudio();
  try {
    const { app, page } = studio;
    await page.getByRole("button", { name: "+ 新任务" }).click();
    await page.getByTestId("effort").click();
    const panel = page.getByRole("dialog", { name: "选择推理强度" });
    const slider = panel.getByRole("slider");
    await expect(slider).toHaveAttribute("max", "5");
    const continuous = panel.getByRole("button", { name: "持续", exact: true });
    await expect(continuous).toHaveCount(0);
    await expect(slider).toBeFocused();
    await expect(slider).toHaveAttribute("aria-valuetext", "高");
    await studio.api("PUT", "/api/settings", { modelPrefs: { "codex-mock": { continuousMode: true } } });
    await expect(continuous).toBeVisible();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(panel.locator(".effort-continuous-tip")).toBeHidden();
    await continuous.hover();
    await expect(panel.locator(".effort-continuous-tip")).toBeVisible();
    await panel.screenshot({ path: "screenshots/studio/effort-continuous-hover.png" });
    await page.keyboard.press("Escape");
    const input = page.getByLabel("第一句话");
    await input.fill("/goal");
    await input.press("Enter");
    await expect(page.getByTestId("effort-label")).toHaveText("持续");
    await expect(page.getByTestId("goal-tag")).toHaveCount(0);
    await page.getByTestId("effort").click();
    await expect(continuous).toHaveAttribute("aria-pressed", "true");
    await continuous.click();
    await expect(page.getByTestId("effort-label")).toHaveText("高");
    const trigger = page.getByTestId("effort");
    const width = (await trigger.boundingBox())!.width;
    const normalColor = await trigger.evaluate(el => getComputedStyle(el).color);
    const triggerBolt = trigger.locator(".effort-trigger-bolt");
    await expect(triggerBolt).toHaveCSS("stroke", normalColor);
    const fast = panel.getByRole("button", { name: "Fast 加速" });
    await fast.click();
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    const fastColor = await fast.locator("svg path").evaluate(el => getComputedStyle(el).fill);
    await expect(triggerBolt).toHaveCSS("stroke", fastColor);
    await expect(page.getByTestId("fast-toggle")).toHaveCount(0);
    await screenshot(app, "studio", "effort-picker-normal", page);
    await slider.press("End");
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultra");
    await expect(panel).toHaveAttribute("data-highest", "true");
    expect((await trigger.boundingBox())!.width).toBe(width);
    await expect(trigger).toHaveCSS("color", await panel.locator("strong").evaluate(el => getComputedStyle(el).color));
    expect(await trigger.evaluate(el => getComputedStyle(el).color)).not.toBe(normalColor);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const particle = panel.locator(".effort-particle").first();
    const transform = () => particle.evaluate(el => getComputedStyle(el).transform);
    const start = await transform();
    await expect.poll(transform).not.toBe(start);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(particle).toHaveCSS("animation-name", "none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(triggerBolt).toHaveCSS("stroke", fastColor);
    const edge = (property: string) => trigger.evaluate((el, prop) => getComputedStyle(el, "::before").getPropertyValue(prop), property);
    const closedFrame = await edge("transform");
    await expect.poll(() => edge("transform")).not.toBe(closedFrame);
    await screenshot(app, "studio", "effort-trigger-particles", page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => edge("animation-name")).toBe("none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.reload();
    await page.getByTestId("effort").click();
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultra");
    await expect(fast).toHaveAttribute("aria-pressed", "true");
    for (const [width, theme] of [[1280, "dark"], [960, "light"]] as const) {
      await app.evaluate(({ BrowserWindow }, [url, w]) => { BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(w, 800); }, [page.url(), width] as const);
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      await expect(triggerBolt).toHaveCSS("stroke", await fast.locator("svg path").evaluate(el => getComputedStyle(el).fill));
      const bounds = (await panel.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
      await screenshot(app, "studio", `effort-picker-ultra-${theme}`, page);
    }
    await continuous.click();
    await expect(continuous).toHaveAttribute("aria-pressed", "true");
    await expect(trigger).toContainText("持续");
    await expect(slider).toHaveAttribute("aria-valuetext", "Ultra");
    await panel.screenshot({ path: "screenshots/studio/effort-continuous.png" });
    await page.reload();
    await trigger.click();
    await expect(continuous).toHaveAttribute("aria-pressed", "true");
    await continuous.click();
    await expect(trigger).toContainText("Ultra");
    await panel.getByRole("button", { name: "恢复模型默认推理强度" }).click();
    await expect(continuous).toHaveAttribute("aria-pressed", "false");
    await expect(slider).toHaveAttribute("aria-valuetext", "高");
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("amo.taskDraft")!).options.effort ?? null)).toBeNull();
    await expect.poll(() => edge("content")).toBe("none");
    await page.keyboard.press("Escape");
    const permission = page.getByRole("combobox", { name: "权限", exact: true });
    await permission.selectOption("full-auto");
    await trigger.click();
    await slider.press("End");
    const warning = page.getByRole("alertdialog", { name: /Ultra/ });
    await expect(warning).toBeVisible();
    await warning.screenshot({ path: "screenshots/studio/effort-confirm.png" });
    await warning.getByRole("button", { name: "取消" }).click();
    await expect(trigger).toContainText("高");
    await trigger.click();
    await slider.press("End");
    await warning.getByText("使用完整访问权限", { exact: true }).click();
    await expect(trigger).toContainText("Ultra");
    await trigger.click();
    await panel.getByTitle("选择模型").click();
    await expect(panel).toBeHidden();
    await expect(page.getByTestId("model-drawer")).toBeVisible();
  } finally { await studio.close(); }
});

test("GPT /goal selects continuous mode and sends a native Goal without overriding effort", async () => {
  const studio = await launchUltraStudio();
  const { page, mock } = studio;
  let id: string | undefined;
  try {
    await studio.api("PUT", "/api/settings", { modelPrefs: { "codex-mock": { continuousMode: true } } });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("ultra") });
    const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "Ultra Goal", workspaceId: ws.id,
      firstSession: { profileId: "codex-mock", text: "ready", options: { effort: "ultra", permission: "ask" } } });
    id = session.id;
    await page.getByTestId("task-card").filter({ hasText: "Ultra Goal" }).click();
    await expect(page.getByText("READY", { exact: true }).first()).toBeVisible({ timeout: 20000 });
    const trigger = page.getByTestId("effort");
    const input = page.getByLabel("输入消息");
    await input.fill("/goal");
    await input.press("Enter");
    await expect(trigger).toContainText("持续");
    await expect(page.getByTestId("goal-tag")).toHaveCount(0);
    await expect(page.getByTestId("goal-tray")).toHaveCount(0);
    await trigger.click();
    const continuous = page.getByRole("button", { name: "持续", exact: true });
    await expect(continuous).toHaveAttribute("aria-pressed", "true");
    await continuous.click();
    await expect(trigger).toContainText("Ultra");
    await continuous.click();
    await page.keyboard.press("Escape");
    await input.fill("检查当前进度");
    const before = mock!.requests.length;
    await input.press("Enter");
    await expect(page.getByTestId("goal-bar")).toContainText("检查当前进度");
    await expect(trigger).toContainText("持续");
    await expect.poll(() => mock!.requests.length).toBeGreaterThan(before);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    expect(state.sessions.find(s => s.id === id)?.options).toMatchObject({ effort: "ultra", permission: "ask" });
    // Codex 0.177.3 sends max to the Responses provider for Ultra. Goal should match the regular Ultra turn.
    const reasoning = mock!.requests[before - 1]!.body.reasoning;
    expect(reasoning).toMatchObject({ effort: expect.stringMatching(/^(max|ultra)$/) });
    expect(mock!.requests.at(-1)?.body.reasoning).toEqual(reasoning);
    await page.getByRole("button", { name: "暂停目标", exact: true }).click();
    await expect(trigger).toContainText("Ultra");
  } finally {
    if (id) {
      await studio.api("POST", `/api/sessions/${id}/interrupt`).catch(() => undefined);
      await studio.api("DELETE", `/api/sessions/${id}/goal`).catch(() => undefined);
    }
    await studio.close();
  }
});
