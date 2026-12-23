import { expect, test } from "@playwright/test";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("渠道菜单与添加窗口保持各自顺序，按方案切换字段，重开和刷新后仍匹配", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const settings = page.getByRole("dialog", { name: "设置" });
    const form = page.getByTestId("channel-dialog");
    const kinds = form.getByRole("radiogroup", { name: "渠道类型" });
    const rows = [
      ["claude", "第三方 Claude", "用 Anthropic CLI 跑", "例如 中转 Claude", "https://example.com/api/anthropic（Claude Code 的 ANTHROPIC_BASE_URL）"],
      ["codex", "第三方 Codex", "用 Codex 跑", "例如 GPT-Dxx", "https://example.com/v1（Codex 会在后面接 /responses）"],
      ["dsh", "第三方 DeepSeek", "用 DSH 跑", "例如 中转 DeepSeek", "https://example.com/anthropic（Anthropic 兼容的地址，像 https://api.deepseek.com/anthropic）"],
      ["antigravity", "第三方反重力", "用 Anthropic CLI 跑", "例如 反重力中转", "https://example.com/api/anthropic（Anthropic 兼容的 API 地址）"],
    ] as const;
    const check = async (index: number) => {
      const [id, , , name, address] = rows[index]!;
      await expect(kinds.getByRole("radio")).toHaveText(rows.map(([, label, cli]) => label + cli));
      await expect(kinds.getByRole("radio", { checked: true })).toHaveCount(1);
      await expect(form.getByTestId("channel-kind-" + id)).toHaveAttribute("aria-checked", "true");
      await expect(form.getByTestId("channel-label")).toHaveAttribute("placeholder", name);
      await expect(form.getByTestId("channel-url")).toHaveAttribute("placeholder", address);
      await expect(form.getByLabel("快速模型", { exact: true })).toHaveCount(id === "claude" || id === "antigravity" ? 1 : 0);
      await expect(form.getByTestId("channel-models")).toHaveCount(id === "dsh" ? 1 : 0);
      await expect(form.getByRole("button", { name: "添加型号设置" })).toHaveCount(id === "codex" ? 1 : 0);
    };
    for (const index of [1, 3]) {
      if (index === 3) await page.reload();
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await selectSettingsPage(settings, "模型与渠道");
      await expect(settings.locator(".models-nav-add")).toHaveText(["+ Codex 方案", "+ Claude 方案", "+ DSH 方案", "+ 反重力方案 · Anthropic CLI"]);
      await settings.getByTestId("channel-add-" + rows[index]![0]).click();
      await check(index);
      await screenshot(app, "studio", "catalog-" + rows[index]![0], page);
      for (const i of [0, 2, 3, 1]) {
        await form.getByTestId("channel-kind-" + rows[i]![0]).click();
        await check(i);
      }
      await form.getByRole("button", { name: "取消", exact: true }).click();
      await expect(form).toHaveCount(0);
    }
  } finally { await studio.close(); }
});
