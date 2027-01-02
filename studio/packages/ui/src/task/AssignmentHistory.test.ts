import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ModelProfile, TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import { AssignmentHistory } from "./AssignmentHistory.js";

const first = { taskId: "worker", id: "initial", state: "returned", review: "补充验证" } as TaskResult;
const other = { taskId: "another", id: "other", state: "returned", review: "另一张卡的意见" } as TaskResult;
const next = { taskId: "worker", id: "revised", state: "submitted", submittedByBotId: "b", profileId: "p", model: "test-model", effort: "high" } as TaskResult;
const workflow: TaskWorkflow = { rootTaskId: "root", assignments: { worker: "原始要求" }, decisions: [], deliveryIssues: [], results: [first, other, next] };
const render = (result: TaskResult, data: TaskWorkflow) => renderToStaticMarkup(createElement(AssignmentHistory, {
  result, workflow: data, directory: { profiles: [{ id: "p", runtime: "claude" } as ModelProfile], bots: [] },
}));

it("renders only this task and revision with the frozen submitter, channel mark and retries", () => {
  const html = render(next, { ...workflow, dispatchHistory: { worker: { pending: [], rounds: {
    initial: { events: [{ id: "old", at: "2026-12-01", kind: "work", text: "首版补充" }] },
    revised: { bot: { name: "原执行者" }, events: [{ id: "new", at: "2026-12-02", kind: "retry", attempt: 2 }] },
  } } } });
  for (const word of ["第 2 轮", "原始要求", "补充验证", "原执行者", "bot-avatar-face", "mark-cl", "test-model", "思考 高", "执行重试", "第 2 次"]) expect(html).toContain(word);
  expect(html).not.toMatch(/另一张卡的意见|首版补充/);
});

it("preserves plain legacy text and never infers a missing effort or treats a withdrawal as a correction", () => {
  expect(render(first, workflow)).toContain("原始要求");
  expect(render(first, workflow)).not.toMatch(/思考|执行重试|历史机器人/);
  expect(render({ ...next, effort: undefined }, workflow)).toContain("思考 未记录");
  expect(render({ ...next, effort: null }, workflow)).toContain("思考 默认");
  for (const change of [{ withdrawn: true }, { reopened: true }] as const)
    expect(render(next, { ...workflow, results: [{ ...first, ...change }, next] })).not.toContain("补充验证");
});

it("keeps amendments from chat separate from review decisions", () => {
  const html=render(next,{...workflow,results:[{...first,chatRevision:true},next]});
  expect(html).toContain("上次聊天中的修改要求");
  expect(html).toContain("补充验证");
  expect(html).not.toContain("退回");
  expect(render(next,workflow)).toContain("上次退回意见");
});
