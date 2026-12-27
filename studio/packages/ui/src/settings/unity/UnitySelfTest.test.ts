import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { UnityConsole, UnityConsoleRun, UnitySelfTest } from "@amo-studio/protocol";
import { UnityPanel } from "./UnityPage.js";
import { RunInfo } from "./UnityRuns.js";
import { selfTestBlocked } from "./UnitySelfTest.js";

const link = { url: "", token: "" };
const base: UnityConsole = {
  state: "off", paused: false, stage: "未启动", waiting: 0, sampledAt: 100, resident: false,
  settings: { team: "background", personal: "foreground", revision: 1 }, queue: [], history: [],
};
const run: UnityConsoleRun = {
  id: "run-1", taskId: "", source: "personal", selfTest: true, requested: "background", actual: "background",
  item: "后台诊断", stage: "运行中", state: "opening", commit: "", editor: "",
};
const selfTest: UnitySelfTest = {
  id: "sample", scenario: "repeat", state: "running", total: 5, completed: 1, message: "正在检查重复运行", directory: "D:/test/self-test",
  steps: [{ name: "第一轮", pid: 101, state: "passed", elapsedMs: 3000 }, { name: "第二轮", pid: 101, state: "running" }],
};
const render = (data: UnityConsole, history = false) => renderToStaticMarkup(createElement(UnityPanel, {
  link, data, version: "1", initialPanel: history ? "history" : "instances", disabled: false, change() {},
}));

it("offers self-test only while the background slot is free and taking work", () => {
  expect(render(base)).toContain("运行自检");
  expect(selfTestBlocked(base)).toBe("");
  for (const patch of [{ paused: true }, { current: run }, { queue: [run] }, { waiting: 1 }, { pid: 812 }, { runnerPid: 3 }, { selfTest }]) {
    expect(selfTestBlocked({ ...base, ...patch })).not.toBe("");
  }
  expect(selfTestBlocked({ ...base, selfTest: { ...selfTest, state: "passed" } })).toBe("");
});

it("displays self-test progress without offering cleanup, business evidence or release while active", () => {
  const html = render({ ...base, state: "busy", current: run, selfTest });
  for (const text of ["插件自检", "连续运行", "已完成 1 / 5 步", "第一轮", "第二轮", "PID 101", "停止本轮"]) expect(html).toContain(text);
  expect(html).not.toMatch(/清理自检|本轮后退出|查看任务/);
  expect(renderToStaticMarkup(createElement(RunInfo, { link, run }))).toContain("不能用于业务验收");
  const history = render({ ...base, history: [{ ...run, state: "ready" }] }, true);
  expect(history).toContain("插件自检");
  expect(history).not.toContain("个人任务 · 后台");
});

it("keeps a failed diagnosis and never loads an arbitrary screenshot path or remote source", () => {
  const result: UnitySelfTest = { ...selfTest, state: "failed", scenario: "visual", message: "画面异常",
    steps: [{ name: "蓝色", state: "failed", message: "颜色不一致", imagePath: "D:/bad/file.png", imageDataUrl: "https://invalid.example/file.png" }] };
  const html = render({ ...base, selfTest: result });
  expect(html).toContain("画面异常");
  expect(html).toContain("颜色不一致");
  expect(html).toContain("清理自检");
  expect(html).toContain("截图无法预览");
  expect(html).not.toMatch(/<img|invalid\.example|D:\/bad/);
});
