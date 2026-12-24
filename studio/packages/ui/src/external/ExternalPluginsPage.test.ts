import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ExternalResponse, ExternalStatus, Workspace } from "@amo-studio/protocol";
import { emitHostEvent } from "../host/events.js";
import { watchLive } from "../host/live.js";
import { ExternalPluginsPage } from "./ExternalPluginsPage.js";
import { PluginContent, pluginKey } from "./PluginContent.js";
import { panelOptions, PluginSidebar } from "./PluginSidebar.js";

const link = { url: "", token: "" };
const workspaces: Workspace[] = [
  { id: "a", name: "项目甲", path: "/alpha", createdAt: "" },
  { id: "b", name: "项目乙", path: "/beta", createdAt: "" },
  { id: "c", name: "公共目录", path: "/common", builtin: "common", createdAt: "" },
  { id: "d", name: "已归档项目", path: "/old", createdAt: "", archivedAt: "yesterday" },
];

const first: ExternalStatus = {
  manifest: {
    id: "test.notes", name: "摘录", description: "记录摘录", version: "1.2.3", apiVersion: 1, entry: "main.js",
    permissions: ["storage", "tools"],
    contributes: {
      commands: [{ id: "note", label: "保存摘录", description: "写入本机" }],
      tools: [{ id: "show", label: "显示", description: "只读摘录" }],
      settings: [{ id: "name", label: "名称", default: "默认摘录" }],
      events: [], sidebar: { label: "摘录栏" },
    },
  },
  digest: "package1", revision: "r1", settings: {}, enabled: false, grants: [], state: "disabled",
};
const second: ExternalStatus = {
  manifest: {
    id: "test.list", name: "清单", description: "任务预览", version: "2.0.0", apiVersion: 1, entry: "main.js",
    permissions: ["tasks.read", "tasks.create", "events"],
    contributes: {
      commands: [{ id: "count", label: "查看数量", description: "读取标题" }], tools: [],
      settings: [{ id: "title", label: "标题", default: "默认标题" }],
      events: ["tasks.changed"], sidebar: { label: "任务栏" },
    },
  },
  digest: "package2", revision: "r2", settings: { title: "<甲> & 记录" },
  enabled: true, workspaceId: "a", grants: ["tasks.read", "events"], state: "ready",
};
const page = (plugins?: ExternalStatus[]) => render(createElement(ExternalPluginsPage, { link, workspaces, plugins }));
const sidebar = (plugins: ExternalStatus[], workspaceId?: string) => render(createElement(PluginSidebar, { link, workspaces, plugins, workspaceId }));

it("keeps old hosts read-only and binds two different packages through the management page", () => {
  expect(page()).toContain("当前 Host 不支持外部插件");
  expect(page()).not.toContain("external-file");
  expect(page([])).toContain("external-file");
  const disabled = page([first]);
  for (const value of ["摘录", "记录摘录", "test.notes", "v1.2.3", "已停用", "命令 1 · 工具 1 · 设置 1 · 侧栏 · 包摘要",
    "ext_test_notes_show", "只读摘录", "保存摘录", "名称", "默认摘录", "摘录栏", "package1", "external-grant-storage", "external-grant-tools", "无权限启用"]) expect(disabled).toContain(value);
  expect(disabled).not.toMatch(/external-command-|external-workspace|checked=""/);
  expect(sidebar([first])).toBe("");
  const enabled = page([second]);
  for (const value of ["清单", "任务预览", "test.list", "v2.0.0", "已启用", "命令 1 · 工具 0 · 设置 1 · 侧栏 · 事件 · 包摘要",
    "tasks.changed", "任务栏", "package2", "external-command-count", "查看数量", "读取标题", "external-setting-title",
    "&lt;甲&gt; &amp; 记录", "项目甲 · /alpha", "项目乙 · /beta", "停用"]) expect(enabled).toContain(value);
  expect(enabled).toMatch(/<option value="a" selected=""/);
  expect(enabled).toMatch(/external-grant-tasks.read" disabled="" checked=""/);
  expect(enabled).toMatch(/external-grant-events" disabled="" checked=""/);
  expect(enabled).toMatch(/external-grant-tasks.create" disabled=""\/>/);
  expect(enabled).not.toMatch(/摘录|默认标题|公共目录|已归档项目|<甲>/);
  expect(page([first, second])).toContain("external-plugin-test.notes");
  expect(page([second, first])).toContain("external-plugin-test.list");
});

it("isolates sidebar state by workspace, revision and availability", () => {
  expect(sidebar([second])).toContain("任务栏");
  expect(sidebar([second], "a")).toContain("external-sidebar-test.list");
  expect(sidebar([second], "b")).toBe("");
  expect(sidebar([{ ...second, workspaceId: "d" }])).toBe("");
  expect(page([{ ...second, workspaceId: "d" }])).toContain("已授权工作区不可用");
  const key = pluginKey(second, workspaces);
  expect(pluginKey({ ...second, revision: "r3" }, workspaces)).not.toBe(key);
  expect(pluginKey({ ...second, workspaceId: "b" }, workspaces)).not.toBe(key);
  expect(pluginKey(second, [])).not.toBe(key);
  expect(sidebar([{ ...first, enabled: true, state: "running" }], "b")).toContain("摘录栏");
});

it("renders result strings as plain text and replaces all old rows on the next view", () => {
  const content = (result: ExternalResponse) => render(createElement(PluginContent, { result }));
  const note = content({ text: "<img src=x>", view: { title: "摘录", rows: [{ label: "正文", value: "<b>Hello</b>" }, { label: "数量", value: "17" }] } });
  expect(note).toContain("&lt;img src=x&gt;");
  expect(note).toContain("<strong>摘录</strong>");
  expect(note).toContain("<dt>正文</dt><dd>&lt;b&gt;Hello&lt;/b&gt;</dd>");
  expect(note).toContain("<dt>数量</dt><dd>17</dd>");
  const list = content({ view: { title: "清单", rows: [{ label: "待办", value: "4" }] } });
  expect(list).toContain("<strong>清单</strong>");
  expect(list).toContain("<dt>待办</dt><dd>4</dd>");
  expect(list).not.toMatch(/摘录|正文|数量|17|Hello|img/);
});

it("refreshes only the matching panel and ignores replies after supersession and close", async () => {
  const pending: ((value: Response) => void)[] = [];
  const fetcher = vi.fn(() => new Promise<Response>(resolve => pending.push(resolve)));
  vi.stubGlobal("fetch", fetcher);
  const options = panelOptions(link, second);
  const updates: unknown[] = [];
  const watcher = watchLive(() => options, apply => updates.push(apply(null)));
  const event = { type: "external-plugin.updated", seq: 1, pluginId: "test.list", revision: "r2" } as const;
  try {
    expect(fetcher).toHaveBeenCalledWith("/api/external-plugins/test.list/invoke", expect.objectContaining({
      body: JSON.stringify({ revision: "r2", kind: "panel", id: "sidebar" }),
    }));
    emitHostEvent({ ...event, revision: "r1" });
    emitHostEvent({ ...event, pluginId: "test.notes" });
    expect(pending).toHaveLength(1);
    emitHostEvent(event);
    expect(pending).toHaveLength(2);
    pending[1]!(Response.json({ text: "最新" }));
    await vi.waitFor(() => expect(updates).toEqual([{ result: { text: "最新" } }]));
    pending[0]!(Response.json({ text: "过期" }));
    await new Promise(resolve => setTimeout(resolve, 0));
    watcher.reload();
    watcher.stop();
    pending[2]!(Response.json({ text: "已关闭" }));
    emitHostEvent(event);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(updates).toEqual([{ result: { text: "最新" } }]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    watcher.stop();
    vi.unstubAllGlobals();
  }
});
