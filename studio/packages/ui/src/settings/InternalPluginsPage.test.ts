import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { InternalPluginStatus } from "@amo-studio/protocol";
import { InternalPluginsPage } from "./InternalPluginsPage.js";

const bundled: InternalPluginStatus = {
  id: "usage", name: "用量统计", description: "查看本机用量", version: "1.0.0", apiVersion: 1,
  permissions: ["usage.read"], settingsPage: "stats", tools: [], events: [], installed: false, enabled: false,
  state: "uninstalled", preferences: { sessionTool: false, autoRefresh: false },
};

function render(plugin: InternalPluginStatus) {
  return renderToStaticMarkup(createElement(InternalPluginsPage, {
    link: { url: "", token: "" }, plugins: [plugin], onOpenPage: () => {},
  }));
}

it("binds plugin details, controls and preferences from two Host snapshots", () => {
  const uninstalled = render(bundled);
  expect(uninstalled).toContain('aria-label="用量统计" data-testid="internal-plugin-usage"');
  expect(uninstalled).toContain("版本 1.0.0 · 接口版本 1");
  expect(uninstalled).toContain("查看本机用量");
  expect(uninstalled).toContain("权限：读取统计所需的用量和渠道信息");
  expect(uninstalled).toContain("未安装");
  expect(uninstalled).toContain(">安装</button>");
  expect(uninstalled).not.toMatch(/>启用<|>停用<|>重试<|>卸载<|打开用量统计/);
  expect(uninstalled).not.toMatch(/本会话用量工具|统计页自动刷新|role="switch"/);

  const faulted = render({
    ...bundled, name: "本机会话用量", description: "查看会话用量", version: "2.3.1", apiVersion: 2,
    permissions: ["usage.read", "session.usage", "usage.events"], tools: ["session_token_usage"], events: ["usage.changed"], installed: true, enabled: true,
    state: "faulted", error: "统计服务读取失败", preferences: { sessionTool: true, autoRefresh: false },
  });
  expect(faulted).toContain('aria-label="本机会话用量" data-testid="internal-plugin-usage"');
  expect(faulted).toContain("版本 2.3.1 · 接口版本 2");
  expect(faulted).toContain("查看会话用量");
  expect(faulted).toContain("权限：读取统计所需的用量和渠道信息、仅读取当前会话用量、接收用量变更通知");
  expect(faulted).toContain(">故障</span>");
  expect(faulted).toContain("统计服务读取失败");
  for (const label of ["停用", "重试", "卸载", "打开用量统计"]) expect(faulted).toContain(`>${label}</button>`);
  expect(faulted).not.toMatch(/>安装<|>启用</);
  const switches = faulted.match(/<input [^>]*role="switch"[^>]*>/g) ?? [];
  expect(switches).toHaveLength(2);
  expect(switches[0]).toMatch(/-sessionTool[^>]*checked=""/);
  expect(switches[1]).toMatch(/-autoRefresh/);
  expect(switches[1]).not.toContain('checked=""');
  expect(switches.every(input => !input.includes('disabled=""'))).toBe(true);
});

it("renders only the preference granted by a plugin's declared permissions", () => {
  const eventOnly = render({ ...bundled, id: "other", permissions: ["usage.events"], preferences: { sessionTool: false, autoRefresh: true } });
  expect(eventOnly).toContain("统计页自动刷新");
  expect(eventOnly).toMatch(/<input [^>]*-autoRefresh[^>]*disabled=""[^>]*checked=""/);
  expect(eventOnly).not.toContain("本会话用量工具");
  expect(eventOnly).not.toContain("打开用量统计");
});

it("shows enable and uninstall after installation, while keeping the statistics shortcut hidden", () => {
  const disabled = render({ ...bundled, installed: true, state: "disabled" });
  expect(disabled).toContain("已停用");
  expect(disabled).toContain(">启用</button>");
  expect(disabled).toContain(">卸载</button>");
  expect(disabled).not.toContain("打开用量统计");
});
