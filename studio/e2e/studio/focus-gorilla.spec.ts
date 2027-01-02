import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { listenInStudioRange } from "@amo-studio/testkit";
import type { IntakeCenterView } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus opens Gorilla assignments, approvals and persistent intake errors", async () => {
  // Keep the platform's session probe inside this test just like the mocked intake and chat endpoints.
  const auth = createServer((request, response) => {
    if (request.url?.startsWith("/ai/api/board/me")) response.writeHead(200, { "content-type": "application/json" }).end('{"visible":true}');
    else response.writeHead(404).end();
  });
  const port = await listenInStudioRange(auth);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: "http://127.0.0.1:" + port } }).catch(error => { auth.close(); throw error; });
  try {
    const { page, app, api } = studio;
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    const center = await api<IntakeCenterView>("GET", "/api/team-board/intake-center");
    const pending = [{ id: "ticket", scopeId: "scope", key: "#14", title: "修复侧栏搜索结果跳动", reason: "等待人工选择主控" }];
    const requests = [{ id: "approval", operation: "group-send", workspace: "猩球群聊", target: "项目讨论组", conversation: "验收小组", actor:"小林", actorTag:"08db9cfaa471",canApprove:true,change: "请查看本周进度" }];
    const persistentError = "读取项目看板失败，将自动重试";
    const context = app.context();
    await context.route("**/api/team-board/intake-center", (route) => route.fulfill({ json: { ...center, pending, persistentError } }));
    await context.route("**/api/gorilla/chat/attention", (route) => route.fulfill({ json: requests }));
    await context.route("**/api/gorilla/chat", (route) => route.fulfill({ json: { robot: { name: "小助手" }, state: "online", policy: null, recent: [], requests, startup: true } }));
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const group = focus.getByTestId("focus-gorilla");
    const needs = focus.getByTestId("focus-needs");
    await expect(needs).toHaveText("需要你 3");
    await expect(group).toContainText("等待人工选择主控");
    await screenshot(app, "studio", "focus-gorilla", focus, "focus");
    await group.getByText("#14 修复侧栏搜索结果跳动", { exact: true }).click();
    const target = page.locator('[data-attention-target="true"]');
    await expect(target).toBeVisible();
    await expect(target).toContainText("#14");
    await expect(target).toBeInViewport();
    await screenshot(app, "studio", "focus-gorilla-assignment", page);
    await group.getByText("主动发送群消息").click();
    await expect(target).toContainText("项目讨论组");
    await expect(target).toContainText("验收小组 · 小林（身份 08db9cfaa471）");
    await expect(target.getByRole("button",{name:"确认执行"})).toBeEnabled();
    await screenshot(app,"studio","gorilla-approval-author",page);
    await expect(target).toBeVisible();
    await group.getByText("自动接单持续失败").click();
    await expect(page.getByRole("alert").filter({ hasText: persistentError })).toBeVisible();
    await needs.click();
    await expect(target).toContainText("#14");
    pending.length = 0;
    await api("POST", "/api/bots", { name: "接单助手", avatar: "mascot:B1", purpose: "协助接单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    await expect(needs).toHaveText("需要你 2");
    await expect(group).not.toContainText("#14");
    await api("PUT", "/api/settings", { teamTasksEnabled: false });
    await expect(needs).toHaveText("需要你 1");
    await expect(group).toContainText("主动发送群消息");
    await expect(group).not.toContainText(persistentError);
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    await expect(needs).toHaveText("需要你 2");
    await expect(group).toContainText(persistentError);
    await api("PUT", "/api/settings", { botsEnabled: false });
    await expect(needs).toHaveText("需要你 1");
    await expect(group).toContainText("主动发送群消息");
    await expect(group).not.toContainText(persistentError);
  } finally {
    auth.close();
    await studio.close();
  }
});
