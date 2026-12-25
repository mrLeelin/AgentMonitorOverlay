import { expect, test, type Locator } from "@playwright/test";
import type { StateSnapshot, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

async function scene(studio: Studio) {
  const { page } = studio;
  const bot = (name: string, avatar: string) => studio.api<StudioBot>("POST", "/api/bots", { name, avatar, purpose: "校对界面", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const mint = await bot("薄荷", "mascot:B1"), violet = await bot("小紫", "mascot:A1");
  const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("garden") });
  const create = async (title: string) => (await studio.api<{ task: Task }>("POST", "/api/tasks", { title, workspaceId: project.id, description: title + "详情" })).task;
  const first = await create("检查渐变"), next = await create("复核布局");
  const row = (name: string) => page.getByTestId("bots-nav").getByRole("button", { name, exact: true });
  const card = (task: Task) => page.getByTestId("task-card").filter({ hasText: task.title });
  const hint = page.locator(".bot-drag-preview small"), panel = page.getByTestId("bot-action");
  const start = async (from: Locator = row(mint.name)) => { await from.hover(); await page.mouse.down(); await page.mouse.move(640, 320, { steps: 6 }); };
  const stop = async () => { await page.keyboard.press("Escape"); await page.mouse.up(); await expect(page.locator(".bot-drag-preview")).toHaveCount(0); };
  const state = () => studio.api<StateSnapshot>("GET", "/api/state");
  return { mint, violet, first, next, row, card, hint, panel, start, stop, state, project };
}

test("01–03, 22, 32–33 shake, status, wheel cancellation and lost focus clean up without commands", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { start, panel, hint, card, first, mint } = await scene(studio);
    await start();
    await expect(hint).toHaveAttribute("data-number", "01");
    await expect(hint).toHaveAttribute("data-number", "33");
    for (const x of [490, 675, 490, 675, 490]) await page.mouse.move(x, 320, { steps: 3 });
    await expect(hint).toHaveAttribute("data-number", "03");
    await page.mouse.up();
    await expect(panel).toHaveAccessibleName(`机器人工位 · ${mint.name}`);
    const history = panel.getByRole("region", { name: "交付记录" });
    await expect(history).toContainText("验收通过 0 次");
    await expect(history).toContainText("退回修改 0 次");
    await screenshot(studio.app, "studio", "bot-flight-station", page);
    await page.keyboard.press("Escape");
    // Releasing the secondary button while still holding the primary sends pointermove before mouseup.
    await start();
    await card(first).hover();
    await expect(page.locator(".bot-flight-frame[data-bot-over]")).toHaveCount(1);
    await page.evaluate(() => {
      const root = document.documentElement;
      const { x, y, width, height } = document.querySelector(".bot-flight-frame[data-bot-over]")!.getBoundingClientRect();
      const point = { clientX: x + width / 2, clientY: y + height / 2, bubbles: true };
      root.dispatchEvent(new MouseEvent("mousedown", { ...point, button: 2, buttons: 3 }));
      if (!document.querySelector(".bot-wheel-root")?.textContent?.includes("打开工位")) throw Error("轮盘中没有工位入口");
      const cancel = document.querySelector(".bot-wheel-root .is-danger")!;
      const rect = cancel.getBoundingClientRect();
      const pointerId = 1;
      root.dispatchEvent(new PointerEvent("pointermove", { ...point, pointerId, buttons: 3, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
      if (!cancel.classList.contains("is-on")) throw new Error("Cancel was not selected");
      root.dispatchEvent(new PointerEvent("pointermove", { ...point, pointerId, button: 2, buttons: 1 }));
    });
    await page.mouse.up();
    await expect(page.locator("[data-drag-bot], .bot-wheel-root, .bot-drag-preview, .bot-flight-frame")).toHaveCount(0);
    await expect(panel).toBeHidden();
    await screenshot(studio.app, "studio", "bot-wheel-cancel", page);
    await start(); await card(first).hover();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.mouse.up();
    await expect(page.locator("[data-drag-bot], .bot-wheel-root, .bot-drag-preview, .bot-flight-frame, .bot-flight-path")).toHaveCount(0);
    await expect(panel).toBeHidden(); expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("14 releasing before collection cancels and R3 row edges stay separate from 17", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { start, panel, hint, row, mint, violet, card, first } = await scene(studio);
    await start();
    await card(first).hover();
    await page.keyboard.down("Shift");
    await page.mouse.up();
    await page.keyboard.up("Shift");
    await expect(page.locator("[data-drag-bot]")).toHaveCount(0);
    await expect(panel).toBeHidden();
    const above = async () => (await row(mint.name).boundingBox())!.y < (await row(violet.name).boundingBox())!.y;
    const before = await above();
    await start();
    const rect = (await row(violet.name).boundingBox())!;
    await page.mouse.move(rect.x + rect.width / 2, rect.y + (before ? rect.height - 3 : 3));
    await expect(hint).toHaveAttribute("data-number", "R3");
    await page.mouse.up();
    await expect.poll(above).toBe(!before);
    await expect(panel).toBeHidden();
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("all eight configured skins share candidate, hover and landing effects, reduced motion and direct cancellation", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { start, stop, card, first, hint, panel } = await scene(studio);
    const candidate = page.locator('.bot-flight-frame[data-bot-candidate="task"]').first();
    const otherCard = page.locator('.bot-flight-frame[data-bot-candidate="task"]').last();
    const keys = page.locator(".bot-drag-preview .bot-flight-keys");
    for (const skin of ["marching", "orbit", "hud", "radar", "pulse", "prism", "beacon", "stripe"]) {
      await page.evaluate(style => { document.documentElement.dataset.botDragStyle = style; }, skin);
      await start();
      const animation = "bot-drag-" + (skin === "marching" ? "march" : skin);
      await expect(page.locator('.bot-flight-frame[data-bot-candidate="task"]')).toHaveCount(2);
      for (const zone of [candidate, otherCard]) {
        await expect(zone).toHaveAttribute("data-drag-style", skin);
        expect(await zone.evaluate(el => getComputedStyle(el, "::after").animationName)).toBe(animation);
      }
      await card(first).hover();
      await expect(hint).toHaveAttribute("data-number", "10");
      await expect(keys).toBeVisible();
      await expect(keys).toHaveText(/Shift 停留收集.*右键轮盘/);
      const frame = page.locator('.bot-flight-frame[data-bot-over]');
      await expect(frame).toHaveAttribute("data-drag-style", skin);
      expect(await frame.evaluate(el => getComputedStyle(el, "::after").animationName)).not.toBe("none");
      expect(await frame.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return Array.from(document.querySelectorAll("[data-bot-candidate]")).some(other => {
          const b = other.getBoundingClientRect();
          return Math.abs(b.left - rect.left) + Math.abs(b.top - rect.top) + Math.abs(b.width - rect.width) + Math.abs(b.height - rect.height) < 1;
        });
      })).toBe(false);
      await page.mouse.up();
      const landing = page.locator('.bot-flight-frame[data-bot-dropped][data-drag-style=' + skin + ']');
      expect(await landing.evaluate(el => getComputedStyle(el, "::after").animationName)).toContain("bot-drop-");
      await expect(page.locator("[data-bot-candidate], [data-bot-direct]")).toHaveCount(0);
      await expect(panel).toBeFocused(); await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    await start(); await card(first).hover();
    await expect(otherCard).toBeVisible();
    expect(await otherCard.evaluate(el => getComputedStyle(el, "::after").animationName)).toBe("none");
    expect(await page.locator('.bot-flight-frame[data-bot-over]').evaluate(el => getComputedStyle(el, "::after").animationName)).toBe("none");
    await stop(); await expect(panel).toBeHidden();
    await expect(page.locator(".bot-flight-frame, [data-bot-direct]")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("01/94 no ghost targets behind overlays, and only one preview on window exit and return", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { start, stop, first, card, panel } = await scene(studio);
    await expect(card(first)).toBeVisible();
    await card(first).evaluate(el => {
      const box = el.getBoundingClientRect();
      const cover = document.createElement("div");
      cover.id = "flight-cover";
      Object.assign(cover.style, { position: "fixed", left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px", zIndex: "1000000" });
      document.getElementById("root")!.append(cover);
    });
    await start();
    const candidates = page.locator('.bot-flight-frame[data-bot-candidate="task"]');
    await expect(candidates).toHaveCount(1);
    await page.locator("#flight-cover").evaluate(el => el.remove());
    await expect(candidates).toHaveCount(2);
    const face = page.locator(".bot-drag-preview .bot-avatar");
    const path = page.locator(".bot-flight-path");
    await expect(face).toBeVisible();
    await page.mouse.move(-12, 320);
    await expect(face).toBeHidden();
    await expect(page.locator(".bot-flight-frame")).toHaveCount(0);
    await expect(path).toBeHidden();
    await expect(path.locator("path")).not.toHaveAttribute("d", /.+/);
    await page.mouse.move(640, 320);
    await expect(face).toBeVisible();
    await expect(path).toBeVisible();
    // Board drags have no canvas lasso. The available task targets should return with the avatar.
    await expect(candidates).toHaveCount(2);
    await stop();
    await expect(panel).toBeHidden();
    await expect(page.locator(".bot-flight-frame, .bot-flight-path, .bot-flight-keys")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("14/16/21 collect unique cards and preview multi-member join with a restricted member", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const { start, next, first, card, row, mint, violet, hint, panel, state, project } = await scene(studio);
    await studio.api("POST", "/api/bot-groups", { name: "复核小队", memberIds: [mint.id, violet.id] });
    await studio.api("PATCH", "/api/workspaces/" + project.id, { allowedBotIds: [mint.id] });
    await start(row("复核小队"));
    await card(first).hover(); await page.keyboard.down("Shift");
    await expect(hint).toContainText("已收集");
    await card(next).hover(); await expect(page.locator(".bot-drag-preview strong")).toContainText("背包 2");
    await card(first).hover(); await expect(hint).toContainText("已收集");
    await screenshot(studio.app, "studio", "bot-flight-pack", page);
    await page.keyboard.up("Shift"); await page.mouse.up();
    await expect(panel.locator(".bot-brief-doc")).toHaveCount(2);
    await panel.getByRole("button", { name: "添加协作", exact: true }).click();
    await expect(panel.getByText("项目未开放给该机器人")).toHaveCount(2);
    await panel.getByRole("button", { name: "确认加入 · 2" }).click();
    await expect(panel).toContainText("已加入 2 项");
    const data = await state();
    for (const t of [first, next]) expect(data.tasks.find(task => task.id === t.id)?.capabilityBots?.map(b => b.id)).toEqual([mint.id]);
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("05 selected lines follow zoom and scroll clipping as candidates, on hover and during Shift collection", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "开头忽略这里请看选中的文字分成多行之后框线也应该跟着文字移动只有选中的这一段才需要被讨论最后这几句请忽略" }) });
  try {
    const { page } = studio;
    const { start, stop, first, card, hint } = await scene(studio);
    const chat = await studio.api<{ id: string }>("POST", "/api/tasks/" + first.id + "/sessions", { profileId: "codex-mock" });
    await studio.api("POST", "/api/sessions/" + chat.id + "/messages", { text: "检查选区" });
    await card(first).click();
    const reply = page.locator(".turn:not([data-running]) .msg-agent[data-bot-surface] p").first();
    await expect(reply).toContainText("最后这几句", { timeout: 30000 });
    await reply.evaluate(el => {
      Object.assign(el.style, { width: "158px", height: "64px", lineHeight: "24px", fontSize: "14px", overflow: "auto", transformOrigin: "top left", transform: "scale(.85)" });
      const range = document.createRange();
      range.setStart(el.firstChild!, 5); range.setEnd(el.firstChild!, 41);
      window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    });
    const check = async (state: string) => {
      await expect.poll(() => reply.evaluate((el, selector) => {
        const range = document.createRange();
        range.setStart(el.firstChild!, 5); range.setEnd(el.firstChild!, 41);
        const clip = el.getBoundingClientRect();
        const want = Array.from(range.getClientRects(), r => [r.left, Math.max(clip.top, r.top), r.right, Math.min(clip.bottom, r.bottom)])
          .filter(r => r[3]! > r[1]!);
        const got = Array.from(document.querySelectorAll(".bot-flight-frame[data-bot-selection]" + selector), n => n.getBoundingClientRect());
        return want.length >= 2 && got.length === want.length && got.every((r, i) =>
          [r.left, r.top, r.right, r.bottom].every((v, j) => Math.abs(want[i]![j]! - v) < 1));
      }, state)).toBe(true);
    };
    await start();
    await page.mouse.move(640, 25);
    await check("[data-bot-candidate]");
    await reply.evaluate(el => { el.scrollTop = 17; });
    await check("[data-bot-candidate]");
    await reply.hover();
    await expect(hint).toHaveAttribute("data-number", "05");
    await check("[data-bot-over]");
    await reply.evaluate(el => { el.scrollTop = 32; });
    await check("[data-bot-over]");
    await page.keyboard.down("Shift");
    await expect(hint).toContainText("已收集");
    await check('[data-bot-over="join"]');
    await page.keyboard.up("Shift");
    await stop();
    await expect(page.locator(".bot-flight-frame")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("05 a selected excerpt remains scoped to its own reply and can be edited before sending", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "只看这句话。忽略其余文字。" }) });
  try {
    const { page } = studio;
    const { first, card, row, mint, panel } = await scene(studio);
    const chat = await studio.api<{ id: string }>("POST", "/api/tasks/" + first.id + "/sessions", { profileId: "codex-mock" });
    await studio.api("POST", "/api/sessions/" + chat.id + "/messages", { text: "检查排版" });
    await card(first).click();
    const reply = page.locator(".turn:not([data-running]) .msg-agent[data-bot-surface] p").first();
    await expect(reply).toContainText("只看这句话", { timeout: 30000 });
    await reply.evaluate(el => {
      const range = document.createRange(); range.setStart(el.firstChild!, 0); range.setEnd(el.firstChild!, 6);
      window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
    });
    await row(mint.name).hover(); await page.mouse.down(); await reply.hover();
    await expect(page.locator(".bot-drag-preview small")).toHaveAttribute("data-number","05");
    const selected = page.locator(".bot-flight-frame[data-bot-selection][data-bot-over]");
    await expect(selected).toHaveCount(1);
    const line = await reply.evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild!, 0); range.setEnd(el.firstChild!, 6);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    });
    const box = (await selected.boundingBox())!;
    for (const key of ["x", "y", "width", "height"] as const) expect(Math.abs(box[key] - line[key])).toBeLessThan(1);
    await expect(page.locator('.bot-flight-frame[data-bot-candidate="reply"]')).toHaveCount(0);
    await page.mouse.up();
    await expect(page.locator(".bot-flight-frame[data-bot-selection][data-bot-dropped]")).toHaveCount(1);
    await expect(panel).toContainText("选中文字");
    await panel.locator(".bot-brief-doc summary").click();
    await expect(panel.getByLabel("引用内容 1")).toHaveValue("只看这句话。");
    await panel.getByLabel("引用内容 1").fill("仅讨论标题层级");
    await panel.getByRole("button", { name: "改写" }).click();
    await panel.getByRole("button", { name: "发送提问" }).click();
    await expect.poll(() => studio.mock!.requests.some(req => req.lastUserText.includes("仅讨论标题层级") && !req.lastUserText.includes("其余文字")), { timeout: 30000 }).toBe(true);
  } finally { await studio.close(); }
});
