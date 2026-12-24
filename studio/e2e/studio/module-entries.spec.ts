import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { DEFAULT_BOT_PREFERENCES, type StudioSettings } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("装配状态同时约束侧栏、设置、机器人入口和工作树回收", async () => {
  test.setTimeout(120_000);
  const auth = createServer((_, response) => response.writeHead(404).end());
  const port = await listenInStudioRange(auth);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: "http://127.0.0.1:" + port } }).catch(error => { auth.close(); throw error; });
  try {
    const { page, app, api } = studio;
    const base = await api<StudioSettings>("GET", "/api/settings");
    const bots = [
      { name: "本地核对", mark: "A1", count: 2, messages: true, intake: true },
      { name: "文档核对", mark: "B1", count: 5, messages: false, intake: false },
    ];
    for (const bot of bots) await api("POST", "/api/bots", {
      name: bot.name, purpose: "核对项目说明", avatar: "mascot:" + bot.mark, profileId: "codex-mock", workspaceId: null, memory: "", enabled: true,
      preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: bot.messages, allowPlaneIntake: bot.intake, planeConcurrency: bot.count },
    });
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const open = () => page.getByRole("button", { name: "设置", exact: true }).click();
    const close = async () => {
      await dialog.getByRole("button", { name: "关闭设置" }).click();
      await expect(dialog).toHaveCount(0);
    };
    // The previous document may finish an outstanding request during reload. Count calls at the new document's fetch entry.
    await page.addInitScript(() => {
      const paths: string[] = [];
      Object.assign(window, { moduleRequests: paths });
      const original = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
        if (/^\/api\/(team-board|gorilla)\//.test(path)) paths.push(path);
        return original(input, init);
      };
    });
    const headers = { "access-control-allow-origin": "*" };
    let current = base;
    await page.route("**/api/settings", route => route.request().method() === "GET" ? route.fulfill({ headers, json: current }) : route.continue());
    await page.route(/\/api\/(?:team-board|gorilla)\//, route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/intake-center")) return route.fulfill({ headers, json: { pending: [] } });
      if (path.endsWith("/references")) return route.fulfill({ headers, json: {} });
      if (path.endsWith("/bot-attention") || path.endsWith("/chat/attention")) return route.fulfill({ headers, json: [] });
      return route.continue();
    });
    for (const row of [
      { name: "local", teamPlatform: false, unity: false, board: true, orderDays: 7, frameDays: 14 },
      { name: "orders", teamPlatform: true, unity: false, board: true, orderDays: 30, frameDays: 14 },
      { name: "unity", teamPlatform: false, unity: true, board: true, orderDays: 7, frameDays: 3 },
      { name: "both", teamPlatform: true, unity: true, board: true, orderDays: 14, frameDays: 90 },
      { name: "legacy", teamPlatform: true, unity: true, board: false, orderDays: 1, frameDays: 7 },
    ] as const) {
      const { teamPlatform, unity, board } = row;
      // Leave stale saved values present even if a module is missing. The renderer must use the Host's declaration.
      current = { ...base, modules: row.name === "legacy" ? undefined : { teamPlatform, unity }, teamTasksEnabled: board,
        planeWorktreeRetentionDays: row.orderDays, unityFrameRetentionDays: row.frameDays };
      const response = page.waitForResponse(r => r.url().endsWith("/api/settings") && r.request().method() === "GET");
      await page.reload();
      await response;
      const team = page.getByRole("button", { name: "团队任务", exact: true });
      await expect(team).toHaveCount(Number(teamPlatform && board));
      if (teamPlatform && board) {
        await expect(team).toBeVisible();
        await expect(team.locator("svg.lucide-user-round-check")).toBeVisible();
        await expect(team).toHaveAttribute("aria-pressed", "false");
      }
      await open();
      const platform = dialog.getByRole("button", { name: "平台接入", exact: true });
      await expect(platform).toHaveCount(Number(teamPlatform));
      await expect(dialog.locator(".settings-sidebar-foot button")).toHaveText(teamPlatform
        ? ["插件管理", "平台接入", "环境与维护"] : ["插件管理", "环境与维护"]);
      if (teamPlatform) await expect(platform.locator("svg")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "环境与维护", exact: true })).toBeVisible();
      if (!teamPlatform) {
        const cancelled = await page.evaluate(() => {
          let n = 0;
          window.dispatchEvent(new CustomEvent("amo:open-gorilla-settings", { detail: { section: "board", onCancel: () => n++ } }));
          window.dispatchEvent(new CustomEvent("amo:open-settings", { detail: "gorilla" }));
          return n;
        });
        expect(cancelled).toBe(1);
        await expect(dialog.getByRole("heading", { name: "平台接入" })).toHaveCount(0);
        const search = dialog.getByLabel("搜索设置", { exact: true });
        await search.fill("猩球办公");
        await expect(dialog.locator(".settings-search-empty")).toBeVisible();
        await search.fill("");
      }
      await selectSettingsPage(dialog, "工作树管理");
      await dialog.getByRole("tab", { name: "回收设置" }).click();
      const order = dialog.getByLabel("工单归档后多久回收");
      const frame = dialog.getByLabel("成功验收截图保留时间");
      await expect(dialog.locator("#reclaim-session-delete")).toHaveCount(1);
      const presets = dialog.locator(".worktree-preset-card");
      await expect(presets).toHaveCount(3);
      await expect(presets.filter({ hasText: "工单" })).toHaveCount(teamPlatform ? 2 : 0);
      await expect(presets.filter({ hasText: "适合 Unity" })).toHaveCount(Number(unity));
      await expect(order).toHaveCount(Number(teamPlatform));
      await expect(frame).toHaveCount(Number(unity));
      if (teamPlatform) await expect(order).toHaveValue(String(row.orderDays));
      if (unity) await expect(frame).toHaveValue(String(row.frameDays));
      if (row.name === "both" || row.name === "local") {
        if (unity) await frame.scrollIntoViewIfNeeded();
        await screenshot(app, "studio", "modules-" + row.name, page);
      }
      await close();
      await open();
      await expect(platform).toHaveCount(Number(teamPlatform));
      await expect(dialog.getByRole("heading", { name: "工作树管理" })).toBeVisible();
      await selectSettingsPage(dialog, "Bots");
      const editor = dialog.getByTestId("studio-bots-settings");
      for (const bot of [bots[0]!, bots[1]!, bots[0]!]) {
        const button = editor.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: bot.name, exact: true });
        await expect(button.locator(".bot-avatar img")).toHaveAttribute("src", new RegExp("/" + bot.mark + "[-.]"));
        await expect.poll(() => button.locator(".bot-avatar img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
        await button.click();
        await editor.getByRole("button", { name: "接收设置", exact: true }).click();
        const tab = editor.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: teamPlatform ? "接收与接单" : "消息与运行", exact: true });
        await expect(tab).toHaveAttribute("aria-current", "page");
        await expect(editor.getByRole("switch", { name: "接收 @、群聊和机器人提问", exact: true })).toBeChecked({ checked: bot.messages });
        const intake = editor.getByRole("switch", { name: "接收 猩球工单", exact: true });
        const capacity = editor.getByRole("spinbutton", { name: "同时执行工单数" });
        await expect(intake).toHaveCount(Number(teamPlatform));
        await expect(capacity).toHaveCount(Number(teamPlatform));
        await expect(editor.getByRole("button", { name: "配置自动接单" })).toHaveCount(Number(teamPlatform));
        if (teamPlatform) {
          await expect(intake).toBeChecked({ checked: bot.intake });
          await expect(capacity).toHaveValue(String(bot.count));
        }
      }
      await close();
      const requests = await page.evaluate(() => (window as Window & { moduleRequests?: string[] }).moduleRequests ?? null);
      if (!requests) throw new Error("本轮预览未记录请求");
      if (!teamPlatform) expect(requests, row.name).toEqual([]);
      else {
        expect(requests).toContain("/api/gorilla/chat/attention");
        expect(requests.includes("/api/team-board/bot-attention")).toBe(board);
        expect(requests.includes("/api/team-board/intake-center")).toBe(board);
      }
    }
  } finally { await studio.close(); auth.close(); }
});
