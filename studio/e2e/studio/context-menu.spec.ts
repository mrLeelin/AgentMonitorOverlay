import { expect, test } from "@playwright/test";
import type { Annotation, Session, Task, Workspace } from "@amo-studio/protocol";
import { selectAndRelease, selectAndRightClick } from "../support/selection.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

async function openMarkdownReply(s: Studio) {
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace("alpha") });
  const created = await s.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "审阅",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[markdown]]" },
  });
  await s.page.getByTestId("task-card").first().click();
  const reply = s.page.getByTestId("msg-agent").last();
  await expect(reply.locator("table.md-table")).toBeVisible({ timeout: 30_000 });
  return { reply, session: created.session };
}

test("mouse-selected text is visible on the sent message in both themes", async () => {
  studio = await launchStudio();
  const { app, page } = studio;
  await openMarkdownReply(studio);
  const message = page.getByTestId("msg-user").first();
  const text = message.locator(".msg-text");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await text.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await text.boundingBox())!;
    await page.mouse.move(x + 1, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width - 1, y + height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("[[markdown]]");

    const contrast = await text.evaluate((span) => {
      const selection = getComputedStyle(span, "::selection");
      const bubble = getComputedStyle(span.closest(".msg-user")!);
      const luminance = (rgb: string) => rgb.match(/\d+/g)!.slice(0, 3).reduce((total, channel, i) => {
        const value = Number(channel) / 255;
        return total + [0.2126, 0.7152, 0.0722][i]! * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      }, 0);
      const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const highlight = luminance(selection.backgroundColor);
      return { bubble: ratio(highlight, luminance(bubble.backgroundColor)), text: ratio(highlight, luminance(selection.color)) };
    });
    expect(contrast.bubble, `${theme} highlight against the message bubble`).toBeGreaterThanOrEqual(1.5);
    expect(contrast.text, `${theme} selected text against the highlight`).toBeGreaterThanOrEqual(4.5);
    await screenshot(app, "studio", `chat-selection-${theme}`, page);
  }
});

// 2026-10-19: what was the right-click menu on selected text (添加批注 / 引用到输入框 / 复制) is the bar that comes up
// with the selection — 批注 / 引用 / 复制 / 书签; a right-click on a selection opens nothing.
test("selection bar: annotate, quote into the composer, copy; no right-click menu", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const { reply, session } = await openMarkdownReply(studio);
  const bar = page.getByTestId("selection-bar");

  // 批注: the bubble by the selection shows the quote; saving stores it with its source range and context.
  await selectAndRelease(reply, "发现 3 张表");
  await expect(bar.getByRole("button")).toHaveText(["批注", "引用", "复制", "书签"]);
  await screenshot(studio.app, "stage-2", "S2-03-context-menu", page);
  await bar.getByRole("button", { name: "批注" }).click();
  await expect(bar).toHaveCount(0);
  const draft = page.getByTestId("annotation-bubble");
  await expect(draft).toContainText("发现 3 张表");
  await draft.getByLabel("批注内容").fill("这里应该说明是哪三张");
  await draft.getByRole("button", { name: "保存" }).click();
  await expect(draft).toHaveCount(0);
  const [saved] = await studio.api<Annotation[]>("GET", `/api/sessions/${session.id}/annotations`);
  expect(saved).toMatchObject({ quote: "发现 3 张表", note: "这里应该说明是哪三张", sentAt: null });
  const item = (await studio.api<Array<{ id: string; type: string; markdown?: string }>>("GET", `/api/sessions/${session.id}/items`)).find((i) => i.id === saved!.itemId)!;
  expect(item.markdown!.slice(saved!.start, saved!.end)).toBe("发现 **3** 张表");

  // 引用
  await selectAndRelease(reply, "先修正概率");
  await bar.getByRole("button", { name: "引用" }).click();
  await expect(page.getByLabel("输入消息")).toHaveText("> 先修正概率\n\n");

  // 复制: the bar stays and says so a moment.
  await selectAndRelease(reply, "Boss_Lv20");
  await page.getByTestId("selection-copy").click();
  // Test mode records copies instead of overwriting the user's clipboard.
  await expect.poll(() => studio!.app.evaluate(() => (globalThis as { __amoCopied?: string[] }).__amoCopied?.at(-1))).toBe("Boss_Lv20");
  await expect(page.getByTestId("selection-copy")).toHaveText("已复制");
  await expect(page.getByTestId("selection-copy")).toHaveText("复制");

  // A right-click on a selection: no menu of its own any more.
  await selectAndRightClick(page, reply, "校验结果");
  await expect(page.getByRole("menu", { name: "选中文字" })).toHaveCount(0);
});
