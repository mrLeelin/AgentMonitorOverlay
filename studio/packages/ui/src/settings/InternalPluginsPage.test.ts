import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { InternalPluginStatus } from "@amo-studio/protocol";
import { InternalPluginsPage } from "./InternalPluginsPage.js";

const bundled: InternalPluginStatus = {
  id: "usage", name: "数据统计", description: "查看本机用量", version: "1.0.0", apiVersion: 1,
  permissions: ["usage.read"], settingsPage: "stats", tools: [], events: [], installed: false, enabled: false,
  state: "uninstalled", preferences: { sessionTool: false, autoRefresh: false },
};

function render(...plugins: InternalPluginStatus[]) {
  return renderToStaticMarkup(createElement(InternalPluginsPage, {
    link: { url: "", token: "" }, plugins, onOpenPage: () => {},
  }));
}

it("renders the two independent drain states, their blockers and retry controls", () => {
  const unity: InternalPluginStatus = { ...bundled, id: "unity", name: "Unity 验收", installed: true,
    enabled: true, stopping: true, state: "running", settingsPage: "unity-verification", permissions: ["unity.verify"] };
  const working = render(unity);
  expect(working).toContain(">停用中</span>");
  expect(working).toContain("已停止接单。排队申请保留");
  expect(working).toMatch(/<button[^>]*disabled=""[^>]*>正在收尾…<\/button>/);
  expect(working).not.toContain(">重试收尾</button>");
  const failed = render({ ...unity, stopError: "磁盘离线" });
  expect(failed).toContain("异常或未启用（1 故障）");
  expect(failed).toContain(">收尾失败</span>");
  expect(failed).toContain('role="alert">磁盘离线');
  expect(failed).toMatch(/<button(?![^>]*disabled)[^>]*>重试收尾<\/button>/);
  const refs = render({ ...unity, id: "refs-drive", name: "ReFS 虚拟磁盘", permissions: ["refs.plan"], settingsPage: "refs-drive" });
  expect(refs).toContain("已暂停新分配，等待当前磁盘操作完成。");
  expect(refs).not.toContain("排队申请保留");
});

it("binds plugin details, controls and preferences from two Host snapshots", () => {
  const uninstalled = render(bundled);
  expect(uninstalled).toContain('aria-label="数据统计" data-testid="internal-plugin-usage"');
  expect(uninstalled).toContain("版本 1.0.0 · 接口版本 1");
  expect(uninstalled).toContain("查看本机用量");
  expect(uninstalled).toContain("权限：读取统计所需的用量和渠道信息");
  expect(uninstalled).toContain("不可用");
  expect(uninstalled).not.toContain(">安装</button>");
  expect(uninstalled).not.toMatch(/>启用<|>停用<|>重试<|>卸载<|打开数据统计/);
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
  for (const label of ["停用", "重试", "打开数据统计"]) expect(faulted).toContain(`>${label}</button>`);
  expect(faulted).not.toMatch(/>安装<|>卸载<|>启用</);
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
  expect(eventOnly).not.toContain("打开数据统计");
});

it("shows only enable when disabled, while keeping the statistics shortcut hidden", () => {
  const disabled = render({ ...bundled, installed: true, state: "disabled" });
  expect(disabled).toContain("已停用");
  expect(disabled).toContain(">启用</button>");
  expect(disabled).not.toMatch(/>卸载<|>安装</);
  expect(disabled).not.toContain("打开数据统计");
});

it("binds dependency names and blocks the corresponding actions as availability and enablement change", () => {
  const connector: InternalPluginStatus = {
    ...bundled, id: "gorilla", name: "测试连接器", permissions: ["gorilla.board"], settingsPage: undefined,
  };
  const orders: InternalPluginStatus = {
    ...connector, id: "orders", name: "测试工单", requires: ["gorilla"], permissions: ["orders.manage"],
  };
  const chat: InternalPluginStatus = {
    ...connector, id: "chat", name: "测试聊天", requires: ["gorilla"], permissions: ["chat.messaging"],
  };
  const card = (html: string, id: string) => html.split(`data-testid="internal-plugin-${id}">`)[1]?.split("</section>")[0] ?? "";
  const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? "";
  const missing = card(render({ ...orders, installed: true, state: "disabled" }), "orders");
  expect(missing).toContain("gorilla（本版本未提供）");
  expect(button(missing, "启用")).toContain('disabled=""');
  const installedConnector = { ...connector, installed: true, state: "disabled" } as const;
  const installedOrders = { ...orders, installed: true, state: "disabled" } as const;
  const installed = render(installedConnector, installedOrders, chat);
  expect(card(installed, "orders")).toContain("测试连接器（已停用）");
  expect(button(card(installed, "orders"), "启用")).toContain('disabled=""');
  expect(installed).not.toMatch(/>卸载<|>安装</);
  const readyConnector = { ...installedConnector, enabled: true, state: "ready" } as const;
  const ready = render(readyConnector, installedOrders, chat);
  expect(button(card(ready, "orders"), "启用")).toMatch(/^<button(?![^>]*disabled=)/);
  expect(button(card(ready, "gorilla"), "停用")).toMatch(/^<button(?![^>]*disabled=)/);
  const running = render({ ...readyConnector, state: "faulted" }, { ...installedOrders, enabled: true, state: "running" }, chat);
  expect(card(running, "orders")).toContain("测试连接器（故障）");
  expect(button(card(running, "gorilla"), "停用")).toContain("请先停用 测试工单");
  // Repair the failed process without pausing or replaying the dependent's work.
  expect(button(card(running, "gorilla"), "重试")).toMatch(/^<button(?![^>]*disabled=)/);
  expect(button(card(running, "gorilla"), "停用")).toContain('disabled=""');
  expect(running).not.toMatch(/>卸载<|>安装</);
});

it("renders Bento KPI summary counts and slide-over detail drawer when a plugin is selected", () => {
  const usage: InternalPluginStatus = { ...bundled, installed: true, enabled: true, state: "running", permissions: ["usage.read", "session.usage"] };
  const unity: InternalPluginStatus = { ...bundled, id: "unity", name: "Unity 验收", installed: true, enabled: true, state: "ready", permissions: ["unity.verify"], settingsPage: undefined };
  const html = renderToStaticMarkup(createElement(InternalPluginsPage, {
    link: { url: "", token: "" }, plugins: [usage, unity], onOpenPage: () => {}, initialDrawerId: "usage",
  }));
  expect(html).toContain('data-testid="internal-plugins-kpi"');
  expect(html).toContain("内置插件总数");
  expect(html).toContain("运行中进程");
  expect(html).toContain('data-testid="internal-plugin-drawer"');
  expect(html).toContain("宿主授权边界（2 项）");
  expect(html).toContain("usage.read");
  expect(html).not.toMatch(/>卸载<|>安装</);
});
