import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { UnityConsole, UnityConsoleRun, UnityMetrics, UnityStorage } from "@amo-studio/protocol";
import { createUnityFeed } from "./useUnityConsole.js";
import { duration, percent, bytes, projectLabel, splitPath } from "./format.js";
import { Metrics, trendPoints } from "./UnityMetrics.js";
import { UnityPanel, type UnityPanelTab } from "./UnityPage.js";
import { History, RunInfo } from "./UnityRuns.js";
import { StorageList, summarizeStorage } from "./UnityStorage.js";

const link = { url: "http://localhost", token: "" };
const oneGB = 1024 ** 3;
const metrics: UnityMetrics = {
  sampledAt: 80_000, stale: false, privateWorkingSetBytes: oneGB, cpuPercent: 1.5,
  processes: [{ name: "Unity", role: "editor", startedAt: 12_000, pid: 71, privateWorkingSetBytes: oneGB }],
  history: [{ sampledAt: 77_000, privateWorkingSetBytes: oneGB / 2 }, { sampledAt: 80_000, privateWorkingSetBytes: oneGB }],
};
const row: UnityConsoleRun = {
  source: "personal", requested: "foreground", actual: "foreground", stage: "已交还原工程", item: "普通检查", state: "ready", id: "A", taskId: "1", editor: "", commit: "",
};
const data: UnityConsole = {
  state: "busy", stage: "测试中", pid: 71, runnerPid: 912, waiting: 1, sampledAt: 80_000, resident: false,
  paused: false, settings: { team: "background", personal: "foreground", revision: 2 }, metrics, history: [], queue: [],
};
const render = (next: Partial<UnityConsole> = {}, initialPanel: UnityPanelTab = "instances") => renderToStaticMarkup(createElement(UnityPanel, {
  link, version: "1.0", data: { ...data, ...next }, disabled: false, change() {}, initialPanel,
}));

it("shows 2x2 KPI cards, separate source choices, process attribution and sampled rather than inferred counters", () => {
  const html = render({ metrics: { ...metrics, stale: true } });
  expect(html).toContain('data-testid="unity-kpi-grid"');
  expect(html).toContain("个活动实例");
  expect(html).toContain("项排队");
  expect(html).toContain("条记录");
  expect(html).toContain("团队工单验收方式");
  expect(html).toContain("个人任务验收方式");
  // 1 active KPI card + 2 active source mode chips = 3 aria-pressed="true"
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(3);
  expect(html).toContain("采样已过期");
  expect(html).toContain("1.0 GB");
  expect(html).toContain("曲线与进程");

  const metricsHtml = renderToStaticMarkup(createElement(Metrics, { data: { ...data, metrics: { ...metrics, stale: true } }, embedded: true }));
  expect(metricsHtml).toContain("采样已过期");
  expect(metricsHtml).toContain("运行器 PID</dt><dd>912");
  expect(metricsHtml).toContain("Editor PID</dt><dd>71");
  expect(metricsHtml).toContain("1.0 GB");
  expect(metricsHtml).toContain("GPU</span><strong>未知");
  expect(metricsHtml).toContain("专用工作集趋势");

  expect(bytes(0)).toBe("0 B");
  expect(percent(0)).toBe("0%");
  expect(duration(-1)).toBe("未知");
  expect(bytes(undefined)).toBe("未知");
  expect(projectLabel("E:\\Project\\JellybeanUnity")).toBe("JellybeanUnity");
  expect(projectLabel("E:\\Data\\99c3\\worktree")).toBe("99c3");
  expect(splitPath("E:\\a\\b\\c\\d")).toEqual({ prefix: "E:\\a\\b\\", tail: "c\\d" });
});

it("never presents background stop or conversion controls for a foreground session", () => {
  const foreground = render({ queue: [row] });
  expect(foreground).toContain("前台原工程借用");
  expect(foreground).toContain("已交还原工程");
  expect(foreground).not.toMatch(/停止本轮|本次改用后台|取消申请/);

  const needsBgRun = { ...row, state: "queued" as const, actual: undefined, stage: "待确认", needsBackground: true };
  expect(render({ queue: [needsBgRun] })).toContain("本次改用后台");
  expect(render({ queue: [needsBgRun] }, "queue")).toContain("本次改用后台");

  expect(render({ current: { ...row, state: "opening", actual: "background", stage: "启动中" } })).toContain("停止本轮");

  const canceledRun = { ...row, state: "opening" as const, actual: "background" as const, stage: "正在取消", canceled: true, ephemeral: true as const, peakBytes: 3 * oneGB };
  const temporary = render({ current: canceledRun });
  expect(temporary).not.toContain("停止本轮");
  expect(temporary).toContain("个人快照");
  const infoHtml = renderToStaticMarkup(createElement(RunInfo, { run: canceledRun, link }));
  expect(infoHtml).toContain("内存峰值</dt><dd>3.0 GB");
});

it("keeps the resident identity visible between runs without repeating the active run", () => {
  const instance = { editor: "D:/Unity/Unity.exe", project: "D:/test/worktree/project", completed: 7, idleSince: 18_000, buildTarget: "win64" } as const;
  const idleData: UnityConsole = { ...data, state: "idle", stage: "空闲", resident: true, instance, metrics: { ...metrics, peakBytes: 2 * oneGB } };
  const idle = render(idleData);
  expect(idle).toContain("常驻工程 · Windows");
  expect(idle).toContain(instance.project);
  expect(idle).toContain("本进程已完成 7 轮 · 已空闲 1 分 2 秒");

  const idleMetrics = renderToStaticMarkup(createElement(Metrics, { data: idleData, embedded: true }));
  expect(idleMetrics).toContain(instance.editor);
  expect(idleMetrics).toContain("进程峰值</span><strong>2.0 GB");
  expect(idleMetrics).not.toContain("本轮峰值");

  const activeData: UnityConsole = { ...data, resident: true, instance, current: { ...row, ...instance, actual: "background", state: "opening" } };
  const active = render(activeData);
  expect(active).toContain("本进程已完成");
  expect(active).not.toContain("已空闲");
  const activeMetrics = renderToStaticMarkup(createElement(Metrics, { data: activeData, embedded: true }));
  expect(activeMetrics).toContain("本进程已完成");
  expect(activeMetrics).not.toContain("已空闲");
});

it("uses the registered name for the active checkout and keeps identically named projects separately selectable", () => {
  const keys = ["a".repeat(24), "b".repeat(24)];
  const projects = keys.map(key => "D:/plugins/unity/" + key + "/worktree");
  const storage = { refresh() {}, loading: false, data: {
    root: "D:/plugins/unity", legacy: false, scanning: true, checkedAt: 80_000,
    entries: projects.map((path, i) => ({ kind: "project" as const, path, projectKey: keys[i], projectName: "隔离样例", bytes: 0, partial: true })),
  } };
  const history = projects.map((path, i) => ({ ...row, id: String(i), project: path.toUpperCase().replaceAll("/", "\\") }));
  const panel = (initialPanel: UnityPanelTab) => renderToStaticMarkup(createElement(UnityPanel, {
    link, version: "1.0", data: { ...data, current: { ...history[0]!, state: "opening", actual: "background" }, history },
    disabled: false, change() {}, initialPanel, storage,
  }));
  const active = panel("instances");
  expect(active).toContain("隔离样例");
  expect(active).not.toContain("至少 0 B");
  expect(active).toContain("统计中");
  const records = panel("history");
  expect(records).toContain("全部工程 (2)");
  expect(records).toContain("隔离样例");
  expect(summarizeStorage(storage.data).totalBytes).toBeUndefined();
  const empty = { ...storage.data, scanning: false, entries: storage.data.entries.map(entry => ({ ...entry, partial: false })) };
  expect(summarizeStorage(empty).totalBytes).toBe(0);
});

it("labels only known background execution history as resident or once per run and supports multi-project filtering", () => {
  const history = [true, false, undefined].map((resident, i) => ({
    ...row,
    id: String(i),
    resident,
    project: i === 0 ? "E:/Projects/JellybeanUnity" : "E:/Projects/GunBeanUnity",
    requested: "background" as const,
    actual: "background" as const,
  }));
  const html = renderToStaticMarkup(createElement(History, { data: { ...data, history: [...history, row] }, link }));
  expect(html.match(/后台常驻/g)).toHaveLength(1);
  expect(html.match(/后台按次/g)).toHaveLength(1);
  expect(html).toContain("全部工程 (2)");
  expect(html).toContain("JellybeanUnity");
  expect(html).toContain("GunBeanUnity");
});

it("does not join missing, stale or out-of-window samples in a trend", () => {
  const ts = 1_000_000;
  const points = [{ sampledAt: 0, cpuPercent: 2 }, { sampledAt: ts - 45_000, cpuPercent: 2 }, { sampledAt: ts - 44_000, cpuPercent: 2 },
    { sampledAt: ts - 43_000 }, { sampledAt: ts - 42_000, cpuPercent: 2 }, { sampledAt: ts, cpuPercent: 0 }];
  const chart = trendPoints({ ...metrics, sampledAt: ts, history: points }, "cpuPercent");
  expect(chart.start).toBe(ts - 45_000);
  expect(chart.count).toBe(4);
  expect(chart.path.match(/[ML]/g)).toEqual(["M", "L", "M", "M"]);
  expect(chart.scale).toBe(100);
});

it("keeps legacy paths readable, partial totals explicit, unverified folders closed and switches multiple projects cleanly", () => {
  const single: UnityStorage = {
    root: "/data", checkedAt: 1, legacy: true, entries: [
      { kind: "runner", path: "/runner" },
      { kind: "library", path: "/data/key/worktree/Library", directory: "/data/key/worktree/Library", projectKey: "key", projectName: "工程", bytes: oneGB, partial: true },
      { kind: "editor", path: "/Unity.exe", projectKey: "key", bytes: oneGB },
      { kind: "assemblies", path: "/data/key/assemblies-stable", projectKey: "key", bytes: 2 * oneGB },
    ],
  };
  const html = renderToStaticMarkup(createElement(StorageList, { link, version: "2.0", data: single }));
  expect(html).toContain("沿用原位置");
  expect(html).toContain("至少 1.0 GB");
  expect(html).toContain("至少 3.0 GB");
  expect(html).not.toContain("4.0 GB");
  expect(html).toContain('aria-label="打开后台运行器所在目录" disabled=""');
  expect(html).toContain("复制Library 缓存路径");

  const multi: UnityStorage = {
    ...single,
    entries: [
      ...single.entries,
      { kind: "project", path: "/data/key2/worktree/GunBean", directory: "/data/key2/worktree/GunBean", projectKey: "key2", projectName: "GunBeanUnity", bytes: 2 * oneGB },
    ],
  };
  const summary = summarizeStorage(multi);
  expect(summary.projects).toHaveLength(2);
  expect(summary.totalBytes).toBe(5 * oneGB);
  expect(summary.anyPartial).toBe(true);
  const multiHtml = renderToStaticMarkup(createElement(StorageList, { link, version: "2.0", data: multi }));
  expect(multiHtml).toContain("切换验收工程");
  expect(multiHtml).toContain("GunBeanUnity");
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("shares a single poller, ignores pre-command responses and releases listeners after leaving", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  let unblock!: (value: Response) => void;
  const old = new Promise<Response>(resolve => { unblock = resolve; });
  const request = vi.fn<(url: string) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json(data))
    .mockImplementationOnce(() => old)
    .mockResolvedValueOnce(Response.json({ ...data, paused: true }))
    .mockImplementation(async () => Response.json(data));
  vi.stubGlobal("fetch", request);
  const feed = createUnityFeed(link);
  const stopBar = feed.subscribe(() => undefined, false);
  const stopPage = feed.subscribe(() => undefined, true);
  await feed.control({ action: "pause" });
  unblock(Response.json(data));
  await vi.advanceTimersByTimeAsync(0);
  expect(feed.read().detail?.paused).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls.map(args => args[0].split("/").at(-1))).toEqual(["summary", "console", "control", "console"]);
  stopPage();
  expect(feed.read().detail).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls.at(-1)?.[0]).toBe("http://localhost/api/unity/summary");
  stopBar();
  expect(feed.empty).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("reloads a stale revision instead of changing another window's selection, and stops polling while hidden", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const latest = { ...data, settings: { team: "foreground", personal: "background", revision: 3 } };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "其他窗口已修改" } }, { status: 409 }))
    .mockImplementation(async () => Response.json(latest));
  vi.stubGlobal("fetch", request);
  const feed = createUnityFeed(link);
  const stop = feed.subscribe(() => undefined, true);
  await vi.advanceTimersByTimeAsync(0);
  await feed.control({ action: "configure", source: "team", mode: "foreground", revision: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(feed.read().detail?.settings).toEqual(latest.settings);
  expect(feed.read().controlError).toBe("其他窗口已修改");
  await feed.refresh();
  expect(feed.read().controlError).toBeUndefined();
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  const before = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request.mock.calls.length).toBe(before);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.length).toBe(before + 1);
  stop();
});
