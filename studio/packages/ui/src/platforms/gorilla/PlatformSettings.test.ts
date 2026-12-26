import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { GorillaPlatformSettings } from "./PlatformSettings.js";

afterEach(() => vi.unstubAllGlobals());

it("renders connection, order and chat controls from separate settings capabilities", () => {
  vi.stubGlobal("window", {});
  const render = (orders: boolean, chatEnabled: boolean, teamTasksEnabled: boolean) =>
    renderToStaticMarkup(createElement(GorillaPlatformSettings, {
      link: { url: "", token: "" }, orders, chatEnabled, teamTasksEnabled, profiles: [], workspaces: [],
      target: { section: "chat", attentionId: "test-chat-request" },
    }));
  const connector = render(false, false, false);
  expect(connector).toContain('aria-label="看板与连接设置"');
  expect(connector).toContain("猩球机器人");
  expect(connector).not.toMatch(/feature-teamtasks|团队任务|待分配工单|读取评论|机器人聊天设置|交给 AMO Bot/);

  const chatOnly = render(false, true, false);
  expect(chatOnly).toContain('aria-label="机器人聊天设置"');
  expect(chatOnly).toMatch(/<button[^>]*aria-pressed="true"[^>]*>(?:(?!<\/button>).)*<strong>机器人聊天<\/strong>/);
  expect(chatOnly).not.toMatch(/feature-teamtasks|团队任务功能|待分配工单|读取评论/);

  const ordersOnly = render(true, false, true);
  expect(ordersOnly).toContain('aria-label="团队任务功能"');
  expect(ordersOnly).toMatch(/<input[^>]*data-testid="feature-teamtasks"[^>]*checked=""/);
  expect(ordersOnly).toContain("左栏数字红点");
  expect(ordersOnly).toContain("待分配工单");
  expect(ordersOnly).not.toContain('aria-label="机器人聊天设置"');

  const ordersWithBoardOff = render(true, true, false);
  expect(ordersWithBoardOff.match(/<input[^>]*data-testid="feature-teamtasks"[^>]*>/)?.[0]).not.toContain('checked=""');
  expect(ordersWithBoardOff).toContain('aria-label="机器人聊天设置"');
});
