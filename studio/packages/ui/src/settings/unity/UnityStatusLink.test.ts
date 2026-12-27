import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { UnitySummary } from "@amo-studio/protocol";
import { UnityPodTrigger, unitySummaryLabel, unitySummaryTitle } from "./UnityStatusLink.js";

const noop = () => undefined;
const base: UnitySummary = { state: "idle", paused: false, waiting: 0, stage: "常驻就绪", memoryBytes: 4.6 * 1024 ** 3, cpuPercent: 1.2, pid: 81116 };

it("distinguishes every Unity state in the collapsed standalone Unity pod and prevents alert/queue badge overlap", () => {
  const states: Array<{ name: string; summary: UnitySummary; error?: string; want: string[]; absent?: string[] }> = [
    {
      name: "idle",
      summary: base,
      want: ["unity-rail-pod", 'data-state="idle"', 'data-tone="ok"', "unity-pod-led"],
      absent: ["unity-pod-alert", "unity-pod-q", "unity-pod-pause"],
    },
    {
      name: "busy-with-queue",
      summary: { ...base, state: "busy", stage: "PlayMode 验收中", waiting: 2, cpuPercent: 64 },
      want: ['data-state="busy"', 'data-tone="ok"', "unity-pod-q", ">2<"],
      absent: ["unity-pod-alert", "is-left"],
    },
    {
      name: "busy-overflow-queue",
      summary: { ...base, state: "busy", stage: "编译中", waiting: 12 },
      want: ['data-state="busy"', ">9+<"],
    },
    {
      name: "blocked-with-queue-shifts-left",
      summary: { ...base, state: "blocked", stage: "等待选择验收方式", waiting: 1 },
      want: ['data-state="blocked"', 'data-tone="warn"', "unity-pod-alert warn", ">!<", "unity-pod-q is-warn is-left", ">1<"],
    },
    {
      name: "paused",
      summary: { ...base, state: "paused", paused: true, stage: "已暂停接单", waiting: 1 },
      want: ['data-state="paused"', 'data-tone="warn"', "unity-pod-pause", "unity-pod-q is-warn"],
      absent: ["unity-pod-alert"],
    },
    {
      name: "starting",
      summary: { ...base, state: "starting", stage: "常驻预热中" },
      want: ['data-state="starting"', 'data-tone="brand"'],
    },
    {
      name: "stopping",
      summary: { ...base, state: "stopping", stage: "正在释放" },
      want: ['data-state="stopping"', 'data-tone="brand"'],
    },
    {
      name: "error-stale",
      summary: base,
      error: "network error",
      want: ['data-state="error"', 'data-tone="bad"', "unity-pod-alert bad", ">×<", "状态已过期"],
    },
    {
      name: "off",
      summary: { state: "off", paused: false, waiting: 0, stage: "未启动" },
      want: ['data-state="off"', 'data-tone=""', "验收记录"],
      absent: ["unity-pod-alert", "unity-pod-q", "unity-pod-pause"],
    },
  ];

  for (const tc of states) {
    const html = renderToStaticMarkup(createElement(UnityPodTrigger, {
      summary: tc.summary,
      error: tc.error,
      rail: true,
      expanded: false,
      onClick: noop,
    }));
    for (const token of tc.want) expect(html, tc.name).toContain(token);
    for (const token of tc.absent ?? []) expect(html, tc.name).not.toContain(token);
  }
});

it("renders expanded standalone Unity status card with micro LED bar, stage label, memory and queue count", () => {
  const html = renderToStaticMarkup(createElement(UnityPodTrigger, {
    summary: { ...base, state: "busy", stage: "编译中", memoryBytes: 4.2 * 1024 ** 3, waiting: 3 },
    rail: false,
    expanded: true,
    onClick: noop,
  }));
  expect(html).toContain("unity-exp-card");
  expect(html).toContain("unity-exp-led");
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("编译中");
  expect(html).toContain("4.2 GB");
  expect(html).toContain("<b>3</b>");

  expect(unitySummaryLabel({ state: "off", paused: false, waiting: 0, stage: "未启动" })).toEqual({ state: "off", label: "验收记录" });
  expect(unitySummaryTitle({ ...base, waiting: 2 })).toContain("等待 2 项");
});
