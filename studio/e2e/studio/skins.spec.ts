import { expect, test } from "@playwright/test";
import type { Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

// 自定义外观（2026-12-10，plans/done/studio-custom-skin.md）：界面页的快捷卡换皮肤，外观皮肤页调参数、预览、保存。
test("skins: quick switch, edit a preset into a copy, preview both modes and go back to the default", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const primary = () => page.evaluate(() => getComputedStyle(document.body).getPropertyValue("--primary").trim());
  const before = await primary();

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });

  // 界面 → 外观：点一下就换；默认皮肤不在窗口上留任何覆盖。
  await expect(dialog.getByTestId("skin-quick-default")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).not.toHaveAttribute("data-skin");
  await dialog.getByTestId("skin-quick-cyan").click();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "cyan");
  expect(await primary()).not.toBe(before);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "skin-quick-cyan-dark", page);

  // 外观皮肤页：改预设的主色，保存时另存为副本并应用。
  await dialog.getByRole("button", { name: "自定义皮肤…" }).click();
  await expect(dialog.getByTestId("skin-page")).toBeVisible();
  await dialog.getByTestId("skin-card-amber").click();
  await expect(page.locator("html")).toHaveAttribute("data-skin", "amber"); // 同步到当前窗口
  await dialog.getByRole("button", { name: "玫红", exact: true }).click();
  await dialog.getByRole("tab", { name: "阅读对话" }).click();
  await dialog.getByRole("radio", { name: "渐变微光" }).click();
  await screenshot(app, "studio", "skin-editor-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "skin-editor-light", page);
  await dialog.getByTestId("skin-save").click();
  await expect(dialog.getByTestId("skin-status")).toContainText("暖琥珀 副本");
  const saved = await page.evaluate(() => ({ active: localStorage.getItem("amo.skin.active"), custom: JSON.parse(localStorage.getItem("amo.skin.custom") ?? "[]") as { id: string; name: string; brand: string; bubble: string }[] }));
  expect(saved.custom).toHaveLength(1);
  expect(saved.custom[0]).toMatchObject({ name: "暖琥珀 副本", brand: "#d95b96", bubble: "gradient" });
  expect(saved.active).toBe(saved.custom[0]!.id);

  // 新皮肤出现在库里；删除要点两次，删掉后回到默认。
  await expect(dialog.getByTestId(`skin-card-${saved.custom[0]!.id}`)).toContainText("使用中");
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(dialog.getByTestId(`skin-card-${saved.custom[0]!.id}`)).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute("data-skin");
  expect(await primary()).toBe(before);
});

// 第 3 步：本地壁纸压缩后存进 IndexedDB，重开窗口还在；附加 CSS 写坏时 Ctrl+Alt+Shift+K 暂停。
test("skins: a local wallpaper is shrunk, kept across reloads, and custom CSS can be paused with the rescue key", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const png = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 2400;
    c.height = 1200;
    const g = c.getContext("2d")!;
    const grad = g.createLinearGradient(0, 0, 2400, 1200);
    grad.addColorStop(0, "#2584ec");
    grad.addColorStop(1, "#d95b96");
    g.fillStyle = grad;
    g.fillRect(0, 0, 2400, 1200);
    return c.toDataURL("image/png").split(",")[1]!;
  });

  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "自定义皮肤…" }).click();
  await dialog.getByTestId("skin-card-cyan").click();
  await dialog.getByRole("tab", { name: "背景层次" }).click();
  await dialog.getByRole("radio", { name: "自定义壁纸" }).click();
  await dialog.getByTestId("skin-wallpaper-file").setInputFiles({ name: "wall.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await expect(dialog.getByTestId("skin-status")).toContainText("wall.png");
  await expect.poll(() => page.evaluate(() => document.getElementById("amo-skin-vars")?.textContent ?? "")).toContain('url("blob:');

  // 附加 CSS：保存前写一条明显的规则。
  await dialog.getByRole("tab", { name: "形态进阶" }).click();
  await dialog.getByLabel("附加 CSS", { exact: true }).fill(".topbar { outline: 3px solid rgb(255, 0, 0); }");
  await dialog.getByTestId("skin-save").click();
  await expect(dialog.getByTestId("skin-status")).toContainText("深海青 副本");
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("amo.skin.custom") ?? "[]") as { bgImageId?: string; customCssEnabled: boolean }[]);
  expect(stored[0]?.bgImageId).toMatch(/^wp-/);
  expect(stored[0]?.customCssEnabled).toBe(true);
  const width = await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open("amo-skin-assets"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    const blob = await new Promise<Blob>((ok, no) => { const r = db.transaction("wallpapers").objectStore("wallpapers").get(id); r.onsuccess = () => ok(r.result as Blob); r.onerror = () => no(r.error); });
    return { width: (await createImageBitmap(blob)).width, type: blob.type };
  }, stored[0]!.bgImageId!);
  expect(width).toEqual({ width: 1920, type: "image/webp" });
  await page.keyboard.press("Escape");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "skin-wallpaper-dark", page);

  // 重开窗口：皮肤和壁纸都还在。
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-skin", /^skin-/);
  await expect.poll(() => page.evaluate(() => document.getElementById("amo-skin-vars")?.textContent ?? "")).toContain('url("blob:');
  const outline = () => page.evaluate(() => getComputedStyle(document.querySelector(".topbar")!).outlineColor);
  await expect.poll(outline).toBe("rgb(255, 0, 0)");

  // 救急键：暂停附加 CSS，记在本机，再按一次恢复。
  await page.keyboard.press("Control+Alt+Shift+K");
  await expect.poll(outline).not.toBe("rgb(255, 0, 0)");
  expect(await page.evaluate(() => localStorage.getItem("amo.skin.cssPaused"))).toBe("1");
  await page.keyboard.press("Control+Alt+Shift+K");
  await expect.poll(outline).toBe("rgb(255, 0, 0)");
});

// 第 4 步：几套皮肤下的对话（气泡、表格、代码块、链接）和画布，深浅各一张，看文字是否清楚。
test("skins: the chat and the canvas under several skins, dark and light", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "画布" });
  const { task } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "皮肤对比", workspaceId: ws.id, topicId: topic.id, firstSession: { profileId: "codex-mock", text: "看看 [[markdown]] 的效果" } });
  await studio.api("PUT", `/api/tasks/${task.id}/canvas`, { onCanvas: true });
  const shots: [string, "dark" | "light"][] = [["cyan", "dark"], ["forest", "dark"], ["paper", "light"], ["amber", "light"]];
  for (const [skin, theme] of shots) {
    await page.evaluate(([s, t]) => { localStorage.setItem("amo.skin.active", s!); localStorage.setItem("amo.theme", t!); }, [skin, theme]);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await page.getByRole("button", { name: "看板", exact: true }).click(); // 重开后停在上次的画布
    await page.getByTestId("task-card").filter({ hasText: "皮肤对比" }).click();
    await expect(page.getByTestId("msg-agent").last().locator("table")).toBeVisible({ timeout: 60_000 });
    await screenshot(app, "studio", `skin-chat-${skin}-${theme}`, page);
    await page.getByRole("button", { name: "画布", exact: true }).click();
    await expect(page.getByTestId("canvas-card")).toHaveCount(1);
    await screenshot(app, "studio", `skin-canvas-${skin}-${theme}`, page);
  }
});
