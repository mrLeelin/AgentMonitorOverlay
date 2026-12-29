import { selectSettingsPage, useWorkbenchSkin } from "../support/settings.js";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ModelChannel, ModelProfile, ProfileChoices, Session, StateSnapshot, StudioSettings, Task, Workspace } from "@amo-studio/protocol";
import { MOCK_MODEL_CATALOG } from "@amo-studio/testkit";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 设置 → 模型 → 渠道 (2026-10-15): the person's own third-party Codex and Claude endpoints, run against the mocks; the
// balance through CC Switch's 通用 template; 「隐藏」 takes a channel out of the pickers. S18 (2026-10-18): the page is a
// list of channels (支持的渠道 / 第三方, added as a Codex or a Claude scheme) beside the chosen one's page.

let studio: Studio | undefined;

/** A test's own little HTTP server (a relay's model listing), closed after it. */
let server: Server | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
  server?.close();
  server = undefined;
});

async function iconFile(page: Page, color: string, mimeType = "image/png") {
  const icon = await page.evaluate(({ color, mimeType }) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(17, 18, 30, 10);
    ctx.fillRect(17, 36, 20, 10);
    return canvas.toDataURL(mimeType);
  }, { color, mimeType });
  return { name: mimeType === "image/webp" ? "channel.webp" : "channel.png", mimeType, buffer: Buffer.from(icon.split(",")[1]!, "base64") };
}

test("GPT channel Fast default is shown on new tasks and can be overridden or reset", async () => {
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_GPT_PROFILE: "1" } });
  const { page, app } = studio;
  const profileId = "codex-default";
  const section = page.getByRole("region", { name: "型号顺序和默认" });
  const setting = section.getByRole("checkbox", { name: "默认开启 Fast" });
  const openGpt = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(dialog, "模型与渠道");
    await dialog.locator('[data-testid="channel-nav"][data-id="codex-default"]').click();
    return dialog;
  };
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  const dialog = await openGpt();
  const continuous = section.getByRole("switch", { name: "持续模式" });
  await expect(continuous).not.toBeChecked();
  await continuous.click();
  await expect(continuous).toBeChecked();
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  await expect.poll(async () => (await studio!.api<ProfileChoices>("GET", `/api/profiles/${profileId}/choices`)).defaultFast).toBe(true);
  await section.getByRole("button", { name: "恢复 CLI 的顺序和默认" }).scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "gpt-default-fast", page);
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();

  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("effort").click();
  // The default mock catalog has Fast but no persistent reasoning level.
  await expect(page.getByRole("button", { name: "持续", exact: true })).toHaveCount(0);
  const fast = page.getByTestId("effort-fast");
  await expect(fast).toHaveAttribute("aria-pressed", "true");
  await fast.click();
  await page.getByLabel("第一句话").fill("Fast override");
  await page.getByRole("button", { name: "开始", exact: true }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: Fast override", { timeout: 60_000 });
  const snapshot = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(snapshot.sessions.find((s) => s.profileId === profileId)?.options.fast).toBe(false);

  await openGpt();
  await expect(continuous).toBeChecked();
  await expect(setting).toBeChecked();
  await setting.click();
  await expect(setting).not.toBeChecked();
  await expect.poll(async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).modelPrefs[profileId]?.fast).toBeUndefined();
  await setting.click();
  await expect(setting).toBeChecked();
  await section.getByRole("button", { name: "恢复 CLI 的顺序和默认" }).click();
  await expect(continuous).not.toBeChecked();
  await expect(setting).not.toBeChecked();
  await expect.poll(async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).modelPrefs[profileId]?.fast).toBeUndefined();
  const value = { defaultMode: "full", projects: [] };
  const { revision } = await studio.api<{ revision: string }>("POST", "/api/execution-policy/preview", { value });
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value, revision });
  await expect(section.getByLabel("默认权限")).toHaveCount(0);
  await expect(section).not.toContainText(/执行权限|统一设置|全局默认|项目设置优先/);
  await section.getByLabel("默认思考强度").scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "model-defaults-gpt", page);
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
  await expect(section.getByLabel("默认思考强度")).toBeVisible();
  await expect(section.getByRole("combobox", { name: "默认权限" })).toHaveCount(0);
  await expect(section).not.toContainText(/执行权限|统一设置|全局默认|项目设置优先/);
  await expect(setting).toHaveCount(0);
  await expect(continuous).toHaveCount(0);
});

test("Codex 故障转移按添加顺序保存备用渠道，排除当前和隐藏渠道", async () => {
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_GPT_PROFILE: "1" } });
  const { page, mock } = studio;
  const create = (label: string) => studio!.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label, baseUrl: mock!.baseUrl, model: "mock-model", key: "mock-channel-key" });
  const source = await create("Dxx_Codex");
  const second = await create("Codex B");
  const hidden = await create("Codex C");
  await studio.api("PUT", `/api/profiles/${hidden.id}/hidden`, { hidden: true });
  const prefs = async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).modelPrefs[source.id];
  await useWorkbenchSkin(page, "dark");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator(`[data-testid="channel-nav"][data-id="${source.id}"]`).click();
  const toggle = dialog.getByRole("switch", { name: "故障转移" });
  const picker = dialog.getByRole("combobox", { name: "添加备用渠道" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(picker).toBeVisible();
  await expect(picker.locator("option")).not.toContainText(["Dxx_Codex"]);
  await expect(picker.locator("option")).not.toContainText(["Codex C"]);
  await picker.selectOption("codex-default");
  await expect(dialog.getByRole("button", { name: "移除备用渠道 GPT" })).toBeVisible();
  await picker.selectOption(second.id);
  await expect.poll(prefs).toMatchObject({ failover: true, fallbackProfiles: ["codex-default", second.id] });
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const remove = dialog.getByRole("button", { name: "移除备用渠道 Codex B" });
  await expect(remove).toBeVisible();
  await dialog.locator(".channel-failover").screenshot({ path: "screenshots/studio/codex-failover.png" });
  await remove.click();
  await expect.poll(prefs).toMatchObject({ fallbackProfiles: ["codex-default"] });
});

test("a third-party Codex channel saves its own Fast default and sends the Fast tier", async () => {
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_GPT_PROFILE: "1" } });
  const { page, app, mock } = studio;
  // The added channel gets its own app-server, using this sandbox's model catalog.
  const config = join(studio.root, "codex-home", "config.toml");
  writeFileSync(config, `model_catalog_json = ${JSON.stringify(MOCK_MODEL_CATALOG.replaceAll("\\", "/"))}\n${readFileSync(config, "utf8")}`);
  const channel = await studio.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label: "第三方 Codex", baseUrl: mock!.baseUrl, model: "mock-model", key: "mock-channel-key" });
  await useWorkbenchSkin(page, "dark");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator(`[data-testid="channel-nav"][data-id="${channel.id}"]`).click();
  const setting = dialog.getByRole("checkbox", { name: "默认开启 Fast" });
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  await screenshot(app, "studio", "third-party-codex-default-fast", page);
  const prefs = (await studio.api<StudioSettings>("GET", "/api/settings")).modelPrefs;
  expect(prefs[channel.id]?.fast).toBe(true);
  expect(prefs["codex-default"]?.fast).toBeUndefined();

  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = "third-party Fast default";
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: channel.id, text } });
  expect(session.options.fast).toBe(true);
  await expect.poll(() => mock!.requests.find((r) => r.lastUserText === text)?.body).toMatchObject({ service_tier: "priority" });
});

test("a built-in channel icon can be selected in its header, replaced, persisted and reset", async () => {
  studio = await launchStudio({ mockModel: false });
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { page, app } = studio;
  const choose = async (page: Page) => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(dialog, "模型与渠道");
    const nav = dialog.locator('[data-testid="channel-nav"][data-id="codex-default"]');
    await nav.click();
    return { dialog, nav, card: dialog.getByTestId("channel-page") };
  };
  await useWorkbenchSkin(page, "dark");
  const { dialog, nav, card } = await choose(page);
  const upload = card.getByRole("button", { name: "更换 GPT 图标" });
  const firstChooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await firstChooser).setFiles(await iconFile(page, "#216e64"));
  await expect(upload.locator("img")).toHaveJSProperty("naturalWidth", 64);
  await expect(nav.locator("img")).toHaveJSProperty("naturalWidth", 64);

  const invalidChooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await invalidChooser).setFiles({ name: "broken.png", mimeType: "image/png", buffer: Buffer.from("broken") });
  await expect(card.getByRole("alert")).toContainText("无法打开这张图标图片");
  await expect(upload.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);

  const nextChooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await nextChooser).setFiles(await iconFile(page, "#3852ad", "image/webp"));
  await expect(nav.locator("img")).toHaveAttribute("src", /^data:image\/webp;base64,/);
  await expect(card.getByRole("alert")).toHaveCount(0);
  await screenshot(app, "studio", "channel-icon-custom", page);
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  await expect(page.getByTestId("model-drawer").getByRole("tab", { name: "GPT", exact: true }).locator('img[src^="data:image/webp;base64,"]')).toHaveJSProperty("naturalWidth", 64);

  const { root } = studio;
  await studio.close({ keepData: true });
  studio = await launchStudio({ mockModel: false, root });
  const reopened = await choose(studio.page);
  await expect(reopened.nav.locator("img")).toHaveAttribute("src", /^data:image\/webp;base64,/);
  await reopened.card.getByRole("button", { name: "恢复默认图标", exact: true }).click();
  await expect(reopened.nav.locator(".mark")).toHaveText("G");
  await expect(reopened.card.getByRole("button", { name: "恢复默认图标", exact: true })).toHaveCount(0);
});

test("a third-party Codex channel: added in 设置 with its balance, runs a session, hidden from the pickers", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await expect(dialog.getByTestId("channel-nav")).not.toHaveCount(0);

  await dialog.getByTestId("channel-add-codex").click();
  const form = page.getByTestId("channel-dialog");
  await form.getByTestId("channel-kind-codex").click();
  await form.getByTestId("channel-label").fill("中转 GPT");
  await form.getByTestId("channel-url").fill(studio.mock!.baseUrl);
  await form.getByTestId("channel-key").fill("mock-channel-key");
  await form.getByTestId("channel-model").fill("mock-model");
  await form.getByTestId("balance-general").click();
  await form.getByTestId("balance-test").click();
  await expect(form.getByTestId("balance-test-result")).toHaveText("余额 $12.50");
  await screenshot(app, "stage-14", "S14-H-channel-dialog", page);
  await form.getByTestId("channel-save").click();
  await expect(form).toHaveCount(0);

  // The new channel's page opens, and it is listed under 第三方 as a Codex one.
  const card = dialog.getByTestId("channel-page");
  await expect(card.getByTestId("channel-title")).toHaveText("中转 GPT");
  await expect(card).toContainText("Key 已保存");
  await expect(card).toContainText("Codex 方案");
  await expect(card.getByTestId("channel-balance")).toHaveText("余额 $12.50");
  const [channel] = await studio.api<ModelChannel[]>("GET", "/api/channels");
  const nav = dialog.locator(`[data-testid="channel-nav"][data-id="${channel!.id}"]`);
  await expect(nav).toHaveAttribute("aria-current", "page");
  await expect(nav).toContainText("Codex 方案");
  const iconFileChooser = page.waitForEvent("filechooser");
  await card.getByRole("button", { name: `更换 ${channel!.label} 图标` }).click();
  await (await iconFileChooser).setFiles(await iconFile(page, "#216e64"));
  await expect(nav.locator(".mark-image")).toHaveJSProperty("naturalWidth", 64);
  const iconState = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(iconState.profiles.find((profile) => profile.id === channel!.id)?.icon).toMatch(/^data:image\/png;base64,/);
  await screenshot(app, "stage-18", "S18-models-third-party", page);

  expect(channel).toMatchObject({ kind: "codex", label: "中转 GPT", model: "mock-model", keySaved: true, balance: { template: "general" } });
  // The key never comes back from the Host.
  expect(JSON.stringify(channel)).not.toContain("mock-channel-key");

  // It runs a session like any other model.
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "走中转", workspaceId: ws.id, firstSession: { profileId: channel!.id, text: "hello relay" } });
  expect(session.profileId).toBe(channel!.id);
  await page.keyboard.press("Escape");
  await page.getByTestId("task-card").filter({ hasText: "走中转" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: hello relay", { timeout: 60_000 });
  await expect(page.getByTestId("thread-head")).toContainText("中转 GPT");

  // Hidden: gone from the new-task tiles and the drawer, still the label of its session.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await selectSettingsPage(dialog, "模型与渠道");
  await nav.click();
  await card.getByTestId("channel-hidden").check();
  await expect(nav).toHaveClass(/hidden/);
  await expect(nav).toContainText("已隐藏");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.profiles.find((p: ModelProfile) => p.id === channel!.id)!.hidden).toBe(true);
  // A channel a session uses cannot be deleted.
  await card.getByTestId("channel-remove").click();
  await card.getByTestId("channel-remove-confirm").click();
  await expect(dialog.getByTestId("credential-message")).toContainText("有 1 个会话用这个渠道");
  await page.keyboard.press("Escape");

  await page.getByTestId("back").click();
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  await expect(page.getByTestId("model-drawer").getByRole("group", { name: "中转 GPT", exact: true })).toHaveCount(0);
});

test("a third-party Claude channel runs Claude Code against its address; the last visible channel cannot be hidden", async () => {
  studio = await launchStudio();
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });
  const channel = await studio.api<ModelChannel>("POST", "/api/channels", { kind: "claude", label: "中转 Claude", baseUrl: studio.claudeMock!.baseUrl, model: "mock-claude", key: "mock-key" });
  expect(channel).toMatchObject({ kind: "claude", claudeAuth: "bearer", keySaved: true });
  await studio.api("POST", "/api/tasks", { title: "走 Claude 中转", workspaceId: ws.id, firstSession: { profileId: channel.id, text: "hello claude relay" } });
  await studio.page.getByTestId("task-card").filter({ hasText: "走 Claude 中转" }).click();
  await expect(studio.page.getByTestId("msg-agent").last()).toContainText("MOCK: hello claude relay", { timeout: 60_000 });

  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const others = state.profiles.filter((p) => p.id !== channel.id);
  for (const p of others) await studio.api("PUT", `/api/profiles/${p.id}/hidden`, { hidden: true });
  await expect(studio.api("PUT", `/api/profiles/${channel.id}/hidden`, { hidden: true })).rejects.toThrow(/至少要留一个/);
});

test("a third-party Antigravity scheme accepts an Anthropic URL and key, then runs through Claude Code", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });

  await page.getByRole("button", { name: "设置" }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(settings, "模型与渠道");
  await settings.getByTestId("channel-add-antigravity").click();
  const form = page.getByTestId("channel-dialog");
  await expect(form.getByTestId("channel-kind-antigravity")).toHaveAttribute("aria-checked", "true");
  await form.getByTestId("channel-label").fill("反重力中转");
  await form.getByTestId("channel-url").fill(studio.claudeMock!.baseUrl);
  await form.getByTestId("channel-key").fill("agy-mock-key");
  await form.getByTestId("channel-model").fill("mock-claude");
  await form.getByTestId("channel-save").click();
  await expect(form).toHaveCount(0);

  const channel = (await studio.api<ModelChannel[]>("GET", "/api/channels")).find((item) => item.kind === "antigravity")!;
  expect(channel).toMatchObject({ label: "反重力中转", baseUrl: studio.claudeMock!.baseUrl, model: "mock-claude", keySaved: true });
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.profiles.find((item) => item.id === channel.id)?.runtime).toBe("claude");
  await expect(settings.getByTestId("channel-page")).toContainText("反重力方案 · Anthropic CLI");
  await screenshot(app, "studio", "third-party-antigravity-channel", page);

  await studio.api("POST", "/api/tasks", { title: "走反重力中转", workspaceId: ws.id, firstSession: { profileId: channel.id, text: "hello antigravity relay" } });
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByTestId("task-card").filter({ hasText: "走反重力中转" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: hello antigravity relay", { timeout: 60_000 });
});

test("设置 → 额度: which accounts show at the bottom of the left column (Focus shows none since 2026-10-29)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const channel = await studio.api<ModelChannel>("POST", "/api/channels", { kind: "codex", label: "中转 GPT", baseUrl: studio.mock!.baseUrl, key: "mock-channel-key", balance: { template: "general" } });
  const footer = page.locator(".usage-toggle");
  const account = footer.locator(".usage-mini-cell").filter({ has: page.getByText("中转 GPT", { exact: true }) });
  await expect(account.locator(".usage-mini-val")).toHaveText("$12.50");

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "额度");
  const row = dialog.locator(`[data-testid="quota-row"][data-id="${channel.id}"]`);
  await expect(row).toContainText("余额 · 余额 $12.50");
  await expect(row.getByTestId("quota-footer")).toBeChecked();
  await expect(row.getByTestId("quota-focus")).toHaveCount(0);
  await row.getByTestId("quota-footer").click();
  await expect(row.getByTestId("quota-footer")).not.toBeChecked();
  await screenshot(app, "stage-14", "S14-H-quota", page);
  const settings = await studio.api<StudioSettings>("GET", "/api/settings");
  expect(settings.quotaDisplay[channel.id]).toMatchObject({ footer: false });
  await page.keyboard.press("Escape");
  await expect(footer).not.toContainText("中转 GPT");
});

test("设置 → 模型 → 快速选择: the automatic row, dragged into the person's own order (2026-10-18)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  // Recent picks naming Mock Claude's default model by id and by "default": one model, so one row.
  await page.evaluate(() => localStorage.setItem("amo.recentModels", JSON.stringify([{ profileId: "claude-mock", model: "mock-claude" }, { profileId: "claude-mock", model: null }])));
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.getByTestId("models-nav-quick").click();
  const section = dialog.getByRole("region", { name: "快速选择" });
  const rows = section.getByTestId("quick-row");
  const names = () => rows.locator(".channel-sub");
  await expect(section.getByTestId("quick-auto")).toBeVisible();
  await expect(names()).toHaveText(["Mock Claude", "Mock 模型", "Claude"]);
  const quick = async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).quickModels;
  expect(await quick()).toEqual([]);

  // A drag keeps the row as the person's own.
  await rows.nth(2).dragTo(rows.nth(0), { targetPosition: { x: 20, y: 2 } });
  await expect(names()).toHaveText(["Claude", "Mock Claude", "Mock 模型"]);
  await expect(section.getByTestId("quick-auto")).toHaveCount(0);
  await expect.poll(quick).toEqual([{ profileId: "claude-subscription", model: null }, { profileId: "claude-mock", model: null }, { profileId: "codex-mock", model: null }]);
  // The keyboard way, a removal, an addition.
  await rows.nth(0).focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(names()).toHaveText(["Mock Claude", "Claude", "Mock 模型"]);
  await rows.nth(2).getByTestId("quick-remove").click();
  await expect(rows).toHaveCount(2);
  await section.getByTestId("quick-profile").selectOption({ label: "Mock Claude" });
  await expect(section.getByTestId("quick-model").locator("option")).toHaveCount(2);
  await section.getByTestId("quick-model").selectOption("mock-claude-b");
  await section.getByTestId("quick-add").click();
  await expect(rows).toHaveCount(3);
  await expect.poll(quick).toEqual([{ profileId: "claude-mock", model: null }, { profileId: "claude-subscription", model: null }, { profileId: "claude-mock", model: "mock-claude-b" }]);
  await screenshot(app, "stage-18", "S18-quick-models", page);
  await page.keyboard.press("Escape");

  // The new-task page still honors quick model shortcuts with the catalog closed.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  const modelButton = page.getByTestId("all-models");
  await expect(modelButton).toBeVisible();
  await page.keyboard.press("Alt+1");
  await expect(modelButton).toHaveAccessibleName(/^mock-claude$/i);
  await page.keyboard.press("Alt+3");
  await expect(modelButton).toContainText(/mock-claude-b|Mock Claude B/i);
});

test("设置 → 模型 → a channel's 自动压缩点: 272k by default, its own value, the CLI's, or back to the default (S18)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const own = async () => (await studio!.api<StudioSettings>("GET", "/api/settings")).autoCompactProfiles["codex-mock"];
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="codex-mock"]').click();
  const section = dialog.getByRole("region", { name: "自动压缩点" });
  const input = section.getByTestId("auto-compact-input");
  await expect(input).toHaveValue("272");
  await expect(section.getByTestId("auto-compact-shared-tag")).toBeVisible();
  await input.fill("200");
  await input.press("Enter");
  await expect(section.getByRole("status")).toContainText("200k");
  await expect.poll(own).toBe(200_000);
  await expect(section.getByTestId("auto-compact-shared-tag")).toHaveCount(0);
  await input.fill("10");
  await section.getByTestId("auto-compact-save").click();
  await expect(section.getByRole("alert")).toContainText("50 到 1000");
  await input.fill("200");
  await section.scrollIntoViewIfNeeded();
  await screenshot(app, "stage-18", "S18-models-channel", page);
  await section.getByTestId("auto-compact-cli").click();
  await expect(section.getByTestId("auto-compact-off")).toBeVisible();
  await expect.poll(own).toBe("cli");

  // Another channel keeps the default.
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
  await expect(dialog.getByRole("region", { name: "自动压缩点" }).getByTestId("auto-compact-input")).toHaveValue("272");

  await dialog.locator('[data-testid="channel-nav"][data-id="codex-mock"]').click();
  await section.getByTestId("auto-compact-shared").click();
  await expect(section.getByTestId("auto-compact-input")).toHaveValue("272");
  await expect(section.getByTestId("auto-compact-shared-tag")).toBeVisible();
  await expect.poll(own).toBeUndefined();
});

test("a third-party DeepSeek channel run by DSH: its address, its own key and the site's model names reach DSH (2026-10-19)", async () => {
  // The relay's model listing (GET /v1/models), as Sub2API answers it; only this key may read it.
  const relay = createServer((req, res) => {
    const ok = req.url === "/v1/models" && req.headers.authorization === "Bearer sk-relay-ds";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { object: "list", data: [{ id: "deepseek/deepseek-v4.1-flash" }, { id: "deepseek/deepseek-v4-pro" }, { id: "deepseek/deepseek-ocr" }] } : { error: "no" }));
  });
  server = relay;
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  studio = await launchStudio({ dsh: true });
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.getByTestId("channel-add-dsh").click();
  const form = page.getByTestId("channel-dialog");
  await expect(form.getByTestId("channel-kind-dsh")).toHaveAttribute("aria-checked", "true");
  await form.getByTestId("channel-label").fill("中转 DeepSeek");
  await form.getByTestId("channel-url").fill(relayUrl);
  await form.getByTestId("channel-key").fill("sk-relay-ds");
  // 从网址读取: the site's names to click in; the first clicked is the default.
  await form.getByTestId("channel-models-read").click();
  const site = form.getByTestId("channel-site-models");
  await expect(site.getByRole("button")).toHaveText(["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro", "deepseek/deepseek-ocr"]);
  await site.getByRole("button", { name: "deepseek/deepseek-v4-pro" }).click();
  await site.getByRole("button", { name: "deepseek/deepseek-v4.1-flash" }).click();
  await expect(form.getByTestId("channel-models")).toHaveValue("deepseek/deepseek-v4-pro\ndeepseek/deepseek-v4.1-flash");
  await screenshot(app, "stage-18", "S18-dsh-channel", page);
  await form.getByTestId("channel-save").click();
  await expect(form).toHaveCount(0);
  const card = dialog.getByTestId("channel-page");
  await expect(card.getByTestId("channel-title")).toHaveText("中转 DeepSeek");
  await expect(card).toContainText("DSH 方案");
  const channel = (await studio.api<ModelChannel[]>("GET", "/api/channels")).find((c) => c.kind === "dsh")!;
  expect(channel).toMatchObject({ label: "中转 DeepSeek", baseUrl: relayUrl, model: null, models: ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4.1-flash"], keySaved: true });
  expect(JSON.stringify(channel)).not.toContain("sk-relay-ds");

  // A session on it: DSH starts with the channel's address, key and model.
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "走中转 DeepSeek", workspaceId: ws.id, firstSession: { profileId: channel.id, text: "[[endpoint]]" } });
  await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByTestId("task-card").filter({ hasText: "走中转 DeepSeek" }).click();
  await expect(page.getByTestId("msg-agent").last()).toHaveText(`ENDPOINT base=${relayUrl} key=sk-relay-ds model=["deepseek-official","deepseek/deepseek-v4-pro"]`, { timeout: 60_000 });
  await expect(page.getByTestId("thread-head")).toContainText("中转 DeepSeek");

  // The channel's model list changes (10-22): the conversation's models and 型号顺序和默认 follow without a reload.
  const tray = page.getByTestId("options-tray").getByRole("group", { name: "型号" }).locator(".mtile-main");
  await page.getByTestId("switch-model").click();
  await expect(tray).toHaveText(["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4.1-flash"]);
  await page.getByTestId("switch-model").click();
  await studio.api("PATCH", `/api/channels/${channel.id}`, { models: ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-ocr"] });
  await page.getByTestId("switch-model").click();
  await expect(tray).toHaveText(["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-ocr"]);
  await page.getByTestId("switch-model").click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator(`[data-testid="channel-nav"][data-id="${channel.id}"]`).click();
  const rows = dialog.getByRole("region", { name: "型号顺序和默认" }).getByTestId("model-order-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAccessibleName("deepseek/deepseek-v4.1-flash，第 1 个，默认");
  await expect(rows.last()).toHaveAccessibleName("deepseek/deepseek-ocr，第 2 个");
});

test("without a Claude Code client the Claude channels are unavailable, and 设置 says why (2026-10-24)", async () => {
  // The portable build ships no Claude Code; a path that does not exist stands for a machine without one.
  studio = await launchStudio({ env: { AMO_STUDIO_CLAUDE: "C:/amo-e2e/no-claude-code/claude.exe" } });
  const { page, app } = studio;
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.profiles.find((p) => p.id === "claude-mock")!.unavailable).toMatch(/没有找到 Claude Code/);
  expect(state.profiles.find((p) => p.id === "codex-mock")!.unavailable).toBeUndefined();

  // 设置 → 模型: the channel is marked, its page says what is missing and how to install it.
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  const nav = dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]');
  await expect(nav).toContainText("不可用");
  await nav.click();
  const card = dialog.getByTestId("channel-page");
  const section = card.getByTestId("claude-code-section");
  await expect(section).toHaveAttribute("data-found", "0");
  await expect(section.getByTestId("claude-code-state")).toHaveText("没有找到");
  await expect(section).toContainText("irm https://claude.ai/install.ps1 | iex");
  await section.getByTestId("claude-code-check").click();
  await expect(section).toContainText("还是没有找到");
  await screenshot(app, "stage-18", "S18-claude-code-missing", page);
  await page.keyboard.press("Escape");

  // Not offered for a new task.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  const drawer = page.getByTestId("model-drawer");
  await expect(drawer.getByRole("group", { name: "Mock 模型", exact: true })).toBeVisible();
  await expect(drawer.getByRole("group", { name: "Mock Claude", exact: true })).toHaveCount(0);
});

test("a Claude channel's page names the Claude Code its sessions run on", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
  const section = dialog.getByTestId("channel-page").getByTestId("claude-code-section");
  await expect(section).toHaveAttribute("data-found", "1");
  // A source checkout: the SDK's own copy.
  await expect(section.getByTestId("claude-code-state")).toContainText(/SDK 附带的（源码运行） · 版本 \d+\.\d+\.\d+/);
  await expect(dialog.getByTestId("channel-unavailable")).toHaveCount(0);
});

// 问题 #14 (2026-11-03): hiding the model a form has picked moves it to the default at once (it used to keep the one it
// opened with), and Claude 订阅's page says where its requests go as the person's Claude Code setup has it.
test("hiding the picked model moves 新建任务 to the default; Claude 订阅 shows its request address", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  const drawer = page.getByTestId("model-drawer");
  const codex = drawer.getByRole("group", { name: "Mock 模型", exact: true });
  await expect(codex.getByRole("button", { pressed: true })).toHaveAccessibleName("Mock Model");

  // The Host reads the person's real ~/.claude here, so the page gets a stand-in answer.
  await page.route("**/api/profiles/claude-subscription/endpoint", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        url: "https://relay.example.com/claude",
        from: String.raw`C:\Users\me\.claude\settings.json 的 env.ANTHROPIC_BASE_URL`,
        model: "kimi-k3",
        modelFrom: String.raw`C:\Users\me\.claude\settings.json 的 env.ANTHROPIC_MODEL`,
        note: "项目自己的 .claude/settings.json 或 settings.local.json 另设了的，那个项目里以项目的为准",
        readAt: new Date().toISOString(),
      }),
    }),
  );
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-subscription"]').click();
  const endpoint = dialog.getByTestId("channel-page").getByTestId("channel-endpoint");
  await expect(endpoint.getByTestId("channel-endpoint-url").first()).toHaveText("https://relay.example.com/claude");
  await expect(endpoint).toContainText("kimi-k3");
  await screenshot(app, "studio", "issue-14-claude-endpoint", page);
  // The models Studio routes itself have no such row (their address is in the line under the name).
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
  await expect(dialog.getByTestId("channel-page")).toHaveAttribute("data-id", "claude-mock");
  await expect(dialog.getByTestId("channel-endpoint")).toHaveCount(0);

  await dialog.locator('[data-testid="channel-nav"][data-id="codex-mock"]').click();
  await dialog.getByTestId("channel-page").getByTestId("channel-hidden").check();
  await expect(dialog.locator('[data-testid="channel-nav"][data-id="codex-mock"]')).toContainText("已隐藏");
  await page.keyboard.press("Escape");
  await expect(codex).toHaveCount(0);
  await expect(drawer.getByRole("button", { pressed: true })).toHaveCount(1);
});

test("型号管理：长列表收起、搜索和恢复", async () => {
  const catalog = JSON.parse(readFileSync(MOCK_MODEL_CATALOG, "utf8"));
  const names = ["GPT-6.3 Astra", "GPT-6.2 Sol", "GPT-6.1 Terra", "GPT-6 Luna"];
  catalog.models = Array.from({ length: 14 }, (_, i) => ({ ...catalog.models[0], slug: i ? "model-" + i : "mock-model", display_name: names[i] ?? "Archive " + i, priority: i,
    supported_reasoning_levels: ["low", "medium", "high", ...(i ? [] : ["persistent"])].map(effort => ({ effort, description: effort })) }));
  const path = test.info().outputPath("models.json");
  writeFileSync(path, JSON.stringify(catalog));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_CATALOG: path.replaceAll("\\", "/") } });
  const { page, app } = studio;
  const hidden = Array.from({ length: 10 }, (_, i) => "model-" + (i + 4));
  await studio.api("PUT", "/api/settings", { modelPrefs: { "codex-mock": { hidden, continuousMode: true } } });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="codex-mock"]').click();
  const section = dialog.getByRole("region", { name: "型号顺序和默认" });
  const rows = section.getByTestId("model-order-row");
  await expect(rows).toHaveCount(4);
  await expect(section.getByText("∞ 持续")).toHaveCount(1);
  await expect(section.locator("summary")).toContainText("10");
  for (const [width, theme] of [[1280, "dark"], [960, "light"]] as const) {
    await app.evaluate(({ BrowserWindow }, [url, w]) => { BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(w, 840); }, [page.url(), width] as const);
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    await section.scrollIntoViewIfNeeded();
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const effort = section.getByLabel("默认思考强度");
    await expect(section.locator(".model-pref-select")).toHaveCount(1);
    await expect(effort).toBeVisible();
    expect(await effort.evaluate(el => el.clientWidth >= el.closest(".model-preferences")!.clientWidth * 0.8)).toBe(true);
    await section.screenshot({ path: "screenshots/studio/model-defaults-" + theme + ".png" });
  }
  await section.locator("summary").click();
  const search = section.getByRole("searchbox");
  await search.fill("missing");
  await expect(section.getByRole("status")).toHaveText("没有匹配的型号");
  await search.fill("MODEL-12");
  await section.getByRole("button", { name: "显示 Archive 12" }).click();
  await expect(rows).toHaveCount(5);
  await expect(section.locator("summary")).toContainText("9");
});
