import { expect, test } from "@playwright/test";
import type { BotGroup, BotGroupPost, Session, StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot, settlePaint } from "../support/studio.js";

test("Focus groups unread team messages and opens the latest team from the compact header", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "回归检查已完成", waitMs: 500 }) });
  try {
    const { page, app, api } = studio;
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const count = focus.getByTestId("focus-bot-replies");
    const rows = focus.getByTestId("focus-team-reply");
    const needs = focus.getByTestId("focus-needs");
    const create = (name: string, avatar: string) => api<StudioBot>("POST", "/api/bots", {
      name, avatar: `mascot:${avatar}`, purpose: "复核回归用例", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const whale = await create("小鲸鱼", "B1"), penguin = await create("小企鹅", "A1");
    const team = (name: string, memberIds: string[]) => api<BotGroup>("POST", "/api/bot-groups", { name, memberIds });
    const first = await team("界面验收", [whale.id, penguin.id]);
    const second = await team("发布复核", [penguin.id]);
    const nav = (group: BotGroup) => page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true });
    const dot = (group: BotGroup) => nav(group).getByRole("img", { name: "未读" });
    const avatars = () => rows.evaluateAll(items => items.map(row => Array.from(row.querySelectorAll<HTMLImageElement>(".bot-avatar img"),
      img => img.naturalWidth ? new URL(img.src).pathname.split("/").at(-1)?.split(/[-.]/)[0] : null)));
    const post = async (group: BotGroup, id: string) => {
      const url = `/api/bot-groups/${group.id}/posts`;
      await api("POST", url, { id, text: "请检查本次变更", targetIds: group.memberIds });
      await expect.poll(async () => (await api<BotGroupPost[]>("GET", url)).find(p => p.id === id)?.replies.map(r => r.status), { timeout: 20_000 }).toEqual(group.memberIds.map(() => "completed"));
    };
    await expect(needs).toHaveText("没有待处理");
    await post(first, "ui-check");
    await expect(count).toHaveAccessibleName("有新回复 1");
    await expect(rows.locator(".focus-title")).toHaveText([first.name]);
    await expect.poll(avatars).toEqual([["B1", "A1"]]);
    await expect(dot(first)).toBeVisible();
    await expect(rows.locator(".focus-reply-label")).toHaveText("有新回复");
    await expect(needs).toHaveText("没有待处理");
    await settlePaint(focus);
    await screenshot(app, "studio", "focus-teams-after", focus, "focus");
    await post(second, "release-check");
    await expect(count).toHaveAccessibleName("有新回复 2");
    await expect(rows.locator(".focus-title")).toHaveText([second.name, first.name]);
    await expect.poll(avatars).toEqual([["A1"], ["B1", "A1"]]);
    await expect(dot(second)).toBeVisible();
    await expect(rows.locator(".focus-reply-label")).toHaveText(["有新回复", "有新回复"]);
    await expect(needs).toHaveText("没有待处理");
    await settlePaint(focus);
    await screenshot(app, "studio", "focus-teams-two", focus, "focus");
    await focus.reload();
    await expect(rows.locator(".focus-title")).toHaveText([second.name, first.name]);
    await expect(count).toHaveAccessibleName("有新回复 2");
    await focus.getByTestId("focus-compact").click();
    await expect(rows).toHaveCount(0);
    await settlePaint(focus);
    await screenshot(app, "studio", "focus-teams-compact", focus, "focus");
    await count.click();
    await expect(page.getByTestId("group-thread-head")).toContainText(second.name);
    await expect(dot(second)).toHaveCount(0);
    await expect(dot(first)).toBeVisible();
    await expect(count).toHaveAccessibleName("有新回复 1");
    await focus.getByTestId("focus-compact").click();
    await rows.locator(".focus-title").click();
    await expect(page.getByTestId("group-thread-head")).toContainText(first.name);
    await expect(count).toHaveCount(0);
    await expect(rows).toHaveCount(0);
    await expect(dot(first)).toHaveCount(0);
    const messages = page.getByTestId("bot-group-post").locator(".bot-group-reply-body");
    await expect(messages).toHaveText(["回归检查已完成", "回归检查已完成"]);
    await screenshot(app, "studio", "focus-teams-open", page);
    // A refresh while the user is away must not swallow an unread message in the open chat.
    await post(first, "ui-followup");
    await expect(messages).toHaveText(Array(4).fill("回归检查已完成"));
    await expect(rows.locator(".focus-title")).toHaveText(first.name);
    await expect(count).toHaveAccessibleName("有新回复 1");
    await nav(first).click();
    await expect(count).toHaveCount(0);
    await nav(second).click({ button: "right" });
    await page.getByRole("menuitem", { name: "标记为未读" }).click();
    await expect(rows.locator(".focus-title")).toHaveText(second.name);
    await nav(second).click({ button: "right" });
    await page.getByRole("menuitem", { name: "标记为已读" }).click();
    await expect(rows).toHaveCount(0);
    const toggle = async () => {
      await page.getByRole("button", { name: "更多工具", exact: true }).click();
      await page.getByRole("button", { name: /^Focus/ }).click();
    };
    const closed = focus.waitForEvent("close");
    await toggle();
    await closed;
    await post(second, "release-followup");
    await expect(dot(second)).toBeVisible();
    const nextWindow = app.waitForEvent("window");
    await toggle();
    const reopened = await nextWindow;
    const remaining = reopened.getByTestId("focus-bot-replies");
    await expect(reopened.getByTestId("focus-team-reply").locator(".focus-title")).toHaveText(second.name);
    await expect(remaining).toHaveAccessibleName("有新回复 1");
    const home = await api<Session>("POST", `/api/bots/${whale.id}/home`, {});
    await api("POST", `/api/sessions/${home.id}/messages`, { text: "单独复核" });
    await expect(remaining).toHaveAccessibleName("有新回复 2");
    await remaining.click();
    await expect(page.getByTestId("msg-agent").getByText("回归检查已完成", { exact: true })).toBeVisible();
    await expect(remaining).toHaveAccessibleName("有新回复 1");
    await expect(reopened.getByTestId("focus-team-reply").locator(".focus-title")).toHaveText(second.name);
    await api("DELETE", `/api/bot-groups/${second.id}`);
    await expect(remaining).toHaveCount(0);
    await expect(reopened.getByTestId("focus-needs")).toHaveText("没有待处理");
  } finally {
    await studio.close();
  }
});
