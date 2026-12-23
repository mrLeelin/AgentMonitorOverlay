import { expect, test } from "@playwright/test";
import { DEFAULT_BOT_PREFERENCES, type StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("机器人回复提示绑定发信人的名称、实际头像和结果", async () => {
  const studio = await launchStudio({ dsh: true });
  try {
    const { page, app, api } = studio;
    const cases = [
      { name: "文档整理", avatar: "A1", input: "核对目录", label: "已回复", role: "status" },
      { name: "变更核对", avatar: "B1", input: "[[fail]]", label: "回复失败", role: "alert" },
      { name: "未设置形象", avatar: null, input: "确认范围", label: "已回复", role: "status" },
    ];
    for (const [index, c] of cases.entries()) {
      const bot = await api<StudioBot>("POST", "/api/bots", {
        name: c.name, avatar: c.avatar && "mascot:" + c.avatar, purpose: "核对通知", memory: "", profileId: "dsh-mock", workspaceId: null, enabled: true,
        preferences: { ...DEFAULT_BOT_PREFERENCES, notifications: { completed: true, failed: true, approval: false } },
      });
      await expect(page.getByTestId("bots-nav").getByRole("button", { name: c.name, exact: true })).toBeVisible();
      await api("POST", `/api/bots/${bot.id}/requests`, { id: "reply-notice-" + index, destination: "new", text: c.input });
      const toast = page.locator(".toast").filter({ hasText: c.name });
      await expect(toast).toHaveCount(1, { timeout: 15_000 });
      await expect(toast).toHaveAttribute("role", c.role);
      await expect(toast.locator(".toast-with-icon")).toHaveText(`${c.name} · ${c.label}`);
      const avatar = toast.locator(".bot-avatar");
      await expect(avatar).toHaveCount(1);
      if (c.avatar) {
        await expect(avatar.locator("img")).toHaveAttribute("src", new RegExp(`/${c.avatar}-[^/]+[.]svg$`));
        await expect.poll(() => avatar.locator("img").evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      } else {
        await expect(avatar.locator("img")).toHaveCount(0);
        await expect(avatar.locator(".bot-avatar-face")).toBeVisible();
      }
      await screenshot(app, "studio", `bot-reply-notice-${index + 1}`, page);
      await toast.getByRole("button", { name: "关闭提示" }).click();
      await expect(toast).toHaveCount(0);
    }
  } finally {
    await studio.close();
  }
});
