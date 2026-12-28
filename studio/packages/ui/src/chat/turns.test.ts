import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ExecutionPlanCard } from "./ExecutionPlanCard.js";
import type { SessionItem } from "@amo-studio/protocol";
import { buildTranscript, closedTitle, foldable, formatDuration, formatTokens, liveTitle, outputSpeed, previousPlan, processStats, segmentWeight, sessionStats, turnLabel, windowStart, type ProcessMember } from "./turns.js";

let seq = 0;
const base = (turnId?: string) => ({ id: `i${++seq}`, sessionId: "s", seq, createdAt: "2026-10-13T00:00:00.000Z", ...(turnId ? { raw: { runtime: "codex" as const, method: "x", turnId } } : {}) });
const turn = (turnId: string, state: "running" | "completed" | "failed" | "interrupted" = "completed", seconds = 72): SessionItem => ({
  ...base(turnId),
  type: "turn",
  turnId,
  state,
  startedAt: "2026-10-13T00:00:00.000Z",
  ...(state === "running" ? {} : { endedAt: new Date(Date.parse("2026-10-13T00:00:00.000Z") + seconds * 1000).toISOString() }),
  usage: { input: 1000, cachedInput: 800, output: 200, reasoning: 50 },
});
const user = (text: string, t?: string): SessionItem => ({ ...base(t), type: "user", text });
const agent = (markdown: string, t?: string, streaming = false): SessionItem => ({ ...base(t), type: "agent", markdown, streaming });
const think = (text: string, t?: string, streaming = false): SessionItem => ({ ...base(t), type: "reasoning", text, streaming });

it("pairs reordered queued messages with their replies before and after turn IDs arrive", () => {
  const start = turn("t1");
  const first = user("开始", "t1");
  const work = think("检查", "t1");
  const a = { ...base(), type: "user" as const, fromPerson: true, afterTurn: true, text: "甲" };
  const b = { ...a, ...base(), text: "乙" };
  const answer = agent("原回复", "t1");
  const second = turn("t2");
  const reply = agent("答乙", "t2");
  const third = turn("t3");
  const last = agent("答甲", "t3");
  const history = (x: SessionItem, y: SessionItem) => [start, first, work, x, y, answer, second, reply, third, last];
  for (const items of [
    history({ ...a, dispatchAfterSeq: reply.seq }, { ...b, dispatchAfterSeq: answer.seq }),
    history({ ...a, raw: third.raw! }, { ...b, raw: second.raw! }),
  ]) {
    const segments = buildTranscript(items, false);
    expect(segments.map(s => [s.inputs.map(i => i.id), s.answer?.markdown])).toEqual([[[first.id], "原回复"], [[b.id], "答乙"], [[a.id], "答甲"]]);
    expect(foldable(segments[0]!)).toBe(true);
    expect(items[3]!.id).toBe(a.id);
  }
});

it("shows a dispatched follow-up below the final reply even before its new turn starts, without moving an interruption", () => {
  const start = turn("t1");
  const first = user("开始", "t1");
  const work = think("检查", "t1");
  const queued = { ...base(), type: "user" as const, fromPerson: true, afterTurn: true, text: "下一条" };
  const steer = user("补充", "t1");
  const answer = agent("上轮结论", "t1");
  const sent = { ...queued, dispatchAfterSeq: answer.seq };
  const segments = buildTranscript([start, first, work, sent, steer, answer], true);
  expect(segments).toHaveLength(2);
  expect(segments[0]).toMatchObject({ interleaved: true, answer, inputs: [first] });
  expect(segments[1]).toMatchObject({ inputs: [sent], running: true });
});

it("carries only the latest unfinished plan in this session until completed, replaced or explicitly cleared", () => {
  const first = agent("```amo-plan\n✓ 完成检查\n○ 回归测试\n```", "t1");
  const history = [turn("t1"), first, turn("t2"), user("继续", "t2"), agent("收到", "t2"), turn("t3", "running"), user("进展", "t3")];
  const active = buildTranscript(history, true);
  expect(previousPlan(active, "s")?.item).toBe(first);
  expect(previousPlan(active, "other", first)).toBeUndefined();
  const update: SessionItem = { ...base("t3"), type: "tool", name: "update_plan", status: "completed", summary: "0/1 已完成", detail: "→ 新步骤" };
  expect(previousPlan(buildTranscript([...history, { ...update, status: "failed" }], true), "s")?.item).toBe(first);
  expect(previousPlan(buildTranscript([...history, update], true), "s")).toBeUndefined();
  const next = [turn("t4"), agent("收到", "t4")];
  expect(previousPlan(buildTranscript([...history, update, ...next], false), "s")?.item).toBe(update);
  const done = { ...update, ...base("t3"), summary: "1/1 已完成", detail: "✓ 新步骤" };
  expect(previousPlan(buildTranscript([...history, update, done, ...next], false), "s", first)).toBeUndefined();
  const clear = { ...update, ...base("t3"), summary: "0/0 已完成", detail: "" };
  expect(previousPlan(buildTranscript([...history, update, clear, ...next], false), "s", first)).toBeUndefined();
});

it("keeps a managed review visible even when the final reply only mentions the next assignment", () => {
  const receipt: SessionItem = { ...base(), type: "notice", key: "managed-review", message: "已退回 · 滤镜", level: "info" };
  const answer = agent("已安排下一轮升级", "t1");
  const [seg] = buildTranscript([turn("t1"), user("提升画质", "t1"), think("核对", "t1"), receipt, answer], false);
  expect(seg?.answer).toBe(answer);
  expect(foldable(seg!)).toBe(true);
  expect(seg?.tail).toEqual([receipt]);
});

it("keeps a one-time proposal with the answer even when work is folded", () => {
  const notice: SessionItem = { ...base(), type: "notice", message: "单次修改待确认", level: "info",
    leadPatch: { state: "pending", scope: "scope", taskId: "task", cwd: "root", path: "README.md", line: 2, before: "错字", after: "正字", reason: "勘误", baseHash: "before", resultHash: "after" } };
  const answer = agent("差异已备好", "t1");
  const [seg] = buildTranscript([turn("t1"), user("勘误", "t1"), think("检查", "t1"), notice, answer], false);
  expect(seg?.answer).toBe(answer);
  expect(seg?.tail).toEqual([notice]);
});
const tool = (kind: "read" | "command" | "edit" | "search", summary: string, t?: string, status: "running" | "completed" = "completed"): SessionItem => ({
  ...base(t),
  type: "tool",
  name: kind === "command" ? "shell" : kind,
  kind,
  summary,
  status,
});

it("counts process failures once and measures overlapping calls by elapsed time", () => {
  const command = { ...base(), type: "tool", name: "shell", status: "failed", summary: "test", exitCode: 1, durationMs: 4000 } as const;
  expect(processStats([command, { ...command, status: "completed", durationMs: 2500 }, { ...base(), type: "reasoning", text: "检查结果", streaming: false, durationMs: 500 }]))
    .toEqual({ tools: 2, thoughts: 1, failures: 2, noMatches: 0, queryExits: 0, duration: 4000 });
  expect(processStats([{ ...command, status: "declined", exitCode: null, durationMs: 0 }]))
    .toEqual({ tools: 1, thoughts: 0, failures: 0, noMatches: 0, queryExits: 0, duration: null });
});

it("keeps diagnostics, validation and unknown command failures separate from query exits", () => {
  const shell = (summary: string, detail = "", exitCode = 1) => ({ ...base(), type: "tool", name: "shell", status: "failed", summary, detail, exitCode } as const);
  const search = { ...shell("missing · src"), kind: "search" as const };
  expect(processStats([{ ...search, input: "rg missing src" }, { ...search, input: "npm test | rg missing" }, search]))
    .toMatchObject({ tools: 3, failures: 2, noMatches: 1, queryExits: 0 });
  expect(processStats([shell("rg 'failed|FAIL' test.log"), shell("git grep marker"), shell("Get-Content test.log; rg FAIL test.log | Select-Object -First 2", "previous output"), shell("Get-Process -Id 42")]))
    .toMatchObject({ tools: 4, failures: 0, noMatches: 2, queryExits: 2 });
  expect(processStats([shell("npm test | rg FAIL"), shell("rg fail missing", "Access denied"), shell("rg pattern", "", 2), shell("build; rg error"), shell("Get-Content log; rg FAIL log", "error TS2345"), shell("npm test"), shell("npm test")]))
    .toMatchObject({ tools: 7, failures: 7, noMatches: 0, queryExits: 0 });
});

it("keeps an older 0/3 snapshot historical until a real current-turn update replaces it", () => {
  const old = agent("```amo-plan\n→ 检查\n○ 修复\n○ 验证\n```", "t1");
  const active = [turn("t2", "running"), agent("继续处理", "t2")];
  const previous = previousPlan(buildTranscript(active, true), "s", old)!;
  const history = renderToStaticMarkup(createElement(ExecutionPlanCard, { plan: previous.plan, running: false, showSteps: false, previous: true, recordedAt: previous.item.createdAt }));
  expect(history).toContain("历史清单 0/3");
  expect(history).toContain("本轮未更新");
  expect(history).toContain('style="width:0%"');
  expect(history).toContain('aria-expanded="false"');
  expect(history).not.toContain('aria-current="step"');
  expect(history.match(/data-state="[^"]+"/g)).toEqual(['data-state="unfinished"', 'data-state="pending"', 'data-state="pending"']);
  const updated = buildTranscript([...active, agent("```amo-plan\n✓ 检查\n→ 验证\n```", "t2")], true);
  expect(previousPlan(updated, "s", old)).toBeUndefined();
  expect(updated.at(-1)?.planUpdate?.plan).toMatchObject({ completed: 1, steps: [{ title: "检查", status: "completed" }, { title: "验证", status: "in-progress" }] });
  const current = renderToStaticMarkup(createElement(ExecutionPlanCard, { plan: updated.at(-1)!.planUpdate!.plan, running: true, showSteps: true, recordedAt: old.createdAt }));
  expect(current).toContain("任务 1/2");
  expect(current).not.toContain("本轮未更新");
  expect(current).toContain('style="width:50%"');
  expect(current).toContain('aria-expanded="true"');
  expect(current).toContain('class="execution-plan-current" title="验证">验证');
  expect(current).toContain('data-state="in-progress" aria-current="step"');
  expect(current).toContain('aria-label="已完成"');
});

describe("buildTranscript", () => {
  it("updates the checklist at its first position and keeps the native tool records", () => {
    const codex: SessionItem = { ...base("t1"), type: "tool", kind: "plan", name: "update_plan", status: "completed", summary: "1/2 已完成", detail: "先检查输出\n✓ 读计划\n→ 运行验证\n  记录结果" };
    const previous: SessionItem = { ...base("t2"), type: "tool", kind: "plan", name: "update_plan", status: "completed", summary: "0/2 已完成", input: "→ 读计划\n○ 运行验证" };
    const afterPlan = think("先根据清单核对文件", "t2");
    const latest: SessionItem = { ...previous, ...base("t2"), summary: "1/2 已完成", input: "✓ 读计划\n→ 运行验证" };
    const unstructured: SessionItem = { ...base("t2"), type: "tool", kind: "plan", name: "todo_write", status: "completed", summary: "更新待办", input: "{}" };
    const [first, second] = buildTranscript([turn("t1"), user("执行", "t1"), codex, turn("t2", "running"), user("再执行一次", "t2"), previous, afterPlan, latest, unstructured], true);
    expect(first!.rows).toMatchObject([{ kind: "item", item: codex, plan: { completed: 1, explanation: "先检查输出", steps: [{ title: "读计划", status: "completed" }, { title: "运行验证\n  记录结果", status: "in-progress" }] } }]);
    expect(second!.rows).toMatchObject([{ kind: "item", key: previous.id, item: previous, plan: { completed: 1 } }, { kind: "group", members: [afterPlan, latest, unstructured], closed: false }]);
  });

  it("keeps truncated and cleared step lists in ordinary tool history", () => {
    const plan: SessionItem = { ...base("t1"), type: "tool", kind: "plan", name: "update_plan", status: "completed", summary: "0/2 已完成", detail: "→ 运行验证\n…" };
    const valid: SessionItem = { ...plan, ...base("t2"), detail: "→ 运行验证\n○ 整理结果" };
    const cleared: SessionItem = { ...plan, ...base("t2"), detail: "", summary: "0/0 已完成" };
    const [first, second] = buildTranscript([turn("t1"), plan, turn("t2"), valid, cleared], false);
    expect(first!.rows).toMatchObject([{ kind: "group", members: [plan] }]);
    expect(second!.rows).toMatchObject([{ kind: "group", members: [valid, cleared] }]);
  });

  it("shows just the latest standalone plan message and preserves the regular reply", () => {
    const first = agent("```amo-plan\n→ 检查记录\n○ 查看清单\n```", "t1");
    const latest = agent("```amo-plan\r\n✓ 检查记录\r\n→ 查看清单\r\n```", "t1");
    const reply = agent("使用说明\n\n```amo-plan\n✓ 检查记录\n```", "t1");
    const runningItems = [turn("t1", "running"), user("试一下", "t1"), first, tool("read", "session items", "t1"), latest];
    const [running] = buildTranscript(runningItems, true);
    expect(running!.answer).toBeNull();
    expect(running!.rows).toMatchObject([{ kind: "item", key: first.id, item: first, plan: { completed: 1 } }, { kind: "group" }]);
    const [finished] = buildTranscript([turn("t1"), ...runningItems.slice(1), reply], false);
    expect(finished!.answer).toBe(reply);
    expect(finished!.rows).toHaveLength(2);
  });

  it("leaves an invalid plan block as ordinary conversation", () => {
    const invalid = agent("```amo-plan\n- 这不是有效的步骤状态\n```", "t1");
    const [segment] = buildTranscript([turn("t1"), invalid], false);
    expect(segment!.answer).toBe(invalid);
    expect(segment!.rows).toHaveLength(0);
  });

  it("keeps CLI records in sight: compaction and command output at the end, no rows for background commands or suggestions", () => {
    const compaction: SessionItem = { ...base("t2"), type: "compaction", state: "completed", beforeTokens: 12000 };
    const output: SessionItem = { ...base("t3"), type: "command", name: "cost", output: "Total cost: $0" };
    const background: SessionItem = { ...base("t1"), type: "background", taskId: "b1", command: "npm run dev", state: "running", startedAt: "2026-10-13T00:00:00.000Z" };
    const suggestion: SessionItem = { ...base(), type: "suggestion", text: "再跑一遍测试" };
    const items = [turn("t1"), user("go", "t1"), tool("command", "npm run dev", "t1"), background, agent("", "t1"), agent("started", "t1"), suggestion, user("/compact"), turn("t2"), compaction, user("/cost"), turn("t3"), output];
    const segs = buildTranscript(items, false);
    expect(segs).toHaveLength(3);
    expect(segs[0]!.rows.flatMap((r) => (r.kind === "group" ? r.members : [r.item])).map((i) => i.type)).toEqual(["tool"]);
    expect(segs[0]!.answer).toMatchObject({ markdown: "started" });
    expect(segs[1]!.tail).toEqual([compaction]);
    expect(segs[1]!.rows).toEqual([]);
    expect(segs[2]!.tail).toEqual([output]);
  });

  it("keeps in-place handoff dividers visible in the turn tail", () => {
    const handoff: SessionItem = {
      ...base(),
      type: "handoff",
      fromRuntime: "codex",
      fromProfileId: "codex",
      fromLabel: "Codex",
      fromModel: "gpt-5.4",
      toRuntime: "claude",
      toProfileId: "claude",
      toLabel: "Claude",
      toModel: "claude-opus-4-6",
      digestChars: 4200,
      initialRequest: true,
      recentTurns: 3,
      editedFiles: 2,
      omittedTurns: 0,
    };
    const items = [turn("t1"), user("先查问题", "t1"), agent("查完了", "t1"), handoff, turn("t2"), user("继续修", "t2"), agent("修好了", "t2")];
    const segs = buildTranscript(items, false);
    expect(segs).toHaveLength(2);
    expect(segs[0]!.tail).toEqual([handoff]);
    expect(segs[1]!.inputs[0]).toMatchObject({ type: "user", text: "继续修" });
  });

  it("splits a turn into the message, the work, the answer", () => {
    const items = [turn("t1"), user("加重试", "t1"), think("先读文件", "t1"), tool("read", "importer.py", "t1"), tool("command", "npm test", "t1"), agent("改好了", "t1")];
    const [seg] = buildTranscript(items, false);
    expect(seg!.inputs.map((i) => i.type)).toEqual(["user"]);
    expect(seg!.rows).toHaveLength(1);
    expect(seg!.rows[0]).toMatchObject({ kind: "group", closed: true });
    expect((seg!.rows[0] as { members: ProcessMember[] }).members.map((m) => m.type)).toEqual(["reasoning", "tool", "tool"]);
    expect(seg!.answer).toMatchObject({ markdown: "改好了" });
    expect(seg!.turn).toMatchObject({ turnId: "t1" });
    expect(foldable(seg!)).toBe(true);
  });

  it("starts a new segment at each message and at each new turn", () => {
    const items = [turn("t1"), user("a", "t1"), agent("A", "t1"), turn("t2"), user("b", "t2"), agent("B", "t2"), turn("t3"), agent("C (background)", "t3")];
    const segs = buildTranscript(items, false);
    expect(segs.map((s) => s.answer?.markdown)).toEqual(["A", "B", "C (background)"]);
    expect(segs.map((s) => s.inputs.length)).toEqual([1, 1, 0]);
  });

  it("splits sessions without turn records at the person's messages", () => {
    const segs = buildTranscript([user("a"), tool("command", "x"), agent("A"), user("b"), agent("B")], false);
    expect(segs).toHaveLength(2);
    expect(segs[0]!.turn).toBeNull();
    expect(foldable(segs[0]!)).toBe(true);
    expect(segs[1]!.rows).toEqual([]);
  });

  it("keeps a finished turn's answer when a DSH goal went on without a turn (问题 #13), in rounds of their own", () => {
    const items = [user("继续"), turn("t1"), think("先看脚本", "t1"), tool("read", "a.ps1", "t1"), agent("脚本在 tools 里", "t1"), think("Round 9"), tool("command", "Get-Process YY"), agent("准备好了"), think("Round 10"), tool("edit", "x.cs")];
    const segs = buildTranscript(items, false);
    expect(segs).toHaveLength(3);
    expect(segs[0]!.answer?.markdown).toBe("脚本在 tools 里");
    expect(foldable(segs[0]!)).toBe(true);
    expect(segs[1]!.inputs).toEqual([]);
    expect(segs[1]!.answer?.markdown).toBe("准备好了");
    expect(segs[1]!.turn).toBeNull();
    expect(segs[2]!.answer).toBeNull();
    expect(segs[2]!.rows.flatMap((r) => (r.kind === "group" ? r.members : [r.item])).map((i) => i.type)).toEqual(["reasoning", "tool"]);
  });

  it("leaves notices without a turn with the turn before, and a reply between steps in its round", () => {
    const notice: SessionItem = { ...base(), type: "notice", level: "warning", message: "到上限了" };
    const items = [user("a"), turn("t1"), tool("read", "x", "t1"), agent("A", "t1"), notice, think("go on"), agent("看到了，接着改"), tool("edit", "x"), agent("B"), user("b"), turn("t2"), agent("C", "t2")];
    const segs = buildTranscript(items, false);
    expect(segs.map((s) => s.answer?.markdown)).toEqual(["A", "B", "C"]);
    expect(segs[0]!.tail).toEqual([notice]);
    expect(segs[1]!.rows.map((r) => r.kind)).toEqual(["group", "item", "group"]);
    expect(segs[2]!.inputs.map((i) => i.type)).toEqual(["user"]);
  });

  it("does not split a running turn's work without turn ids", () => {
    const items = [user("a"), turn("t1", "running"), tool("read", "x", "t1"), think("…")];
    const segs = buildTranscript(items, true);
    expect(segs).toHaveLength(1);
  });

  it("shows a Claude subagent's handed-back report as its answer, also one cut at the input limit", () => {
    const handback = (input: string): SessionItem => ({ ...base(), type: "tool", name: "SubagentHandback", kind: "other", summary: "", input, status: "completed" });
    const report = "## 结论\n首关 638 只怪，\"1003\" 是分裂怪";
    const [seg] = buildTranscript([user("查首关"), tool("read", "Wave.json"), handback(JSON.stringify({ message: report }, null, 2))], false);
    expect(seg!.answer?.markdown).toBe(report);
    expect(seg!.rows.flatMap((r) => (r.kind === "group" ? r.members : [r.item])).map((i) => i.type)).toEqual(["tool"]);
    const cut = `${JSON.stringify({ message: `${report}\n${"细节".repeat(50)}` }, null, 2).slice(0, 60)}\n…`;
    const [cutSeg] = buildTranscript([user("查首关"), handback(cut)], false);
    expect(cutSeg!.answer?.markdown).toMatch(/^## 结论\n首关 638 只怪，"1003" 是分裂怪[\s\S]*只留了前面一部分）$/);
  });

  it("keeps a reply between steps in the work, and lets it end the group before it", () => {
    const items = [turn("t1"), user("a", "t1"), tool("read", "x", "t1"), agent("看到了，接着改", "t1"), tool("edit", "x", "t1"), agent("done", "t1")];
    const [seg] = buildTranscript(items, false);
    expect(seg!.rows.map((r) => r.kind)).toEqual(["group", "item", "group"]);
    expect(seg!.answer?.markdown).toBe("done");
  });

  it("keeps the last group of a running turn open and does not fold it", () => {
    const items = [turn("t1", "running"), user("a", "t1"), think("…", "t1", true), tool("command", "npm test", "t1", "running")];
    const [seg] = buildTranscript(items, true);
    expect(seg!.running).toBe(true);
    expect(seg!.rows[0]).toMatchObject({ kind: "group", closed: false });
    expect(foldable(seg!)).toBe(false);
  });

  it("keeps the group open while the turn waits on an approval for it", () => {
    const pending: SessionItem = { ...base("t1"), type: "approval", approvalId: "1", kind: "command", summary: "cat x", state: "pending" };
    const [seg] = buildTranscript([turn("t1", "running"), user("a", "t1"), tool("read", "x", "t1", "running"), pending], true);
    expect(seg!.rows.map((r) => r.kind)).toEqual(["group", "item"]);
    expect(seg!.rows[0]).toMatchObject({ closed: false });
  });

  it("steering stays in its turn and stops the turn folding as one", () => {
    const items = [turn("t1"), user("a", "t1"), tool("read", "x", "t1"), user("顺便看下测试", "t1"), tool("command", "t", "t1"), agent("ok", "t1")];
    const segs = buildTranscript(items, false);
    expect(segs).toHaveLength(1);
    expect(segs[0]!.interleaved).toBe(true);
    expect(foldable(segs[0]!)).toBe(false);
  });

  it("puts a pending approval on its own and answered ones inside the group; errors stay visible at the end", () => {
    const pending: SessionItem = { ...base("t1"), type: "approval", approvalId: "1", kind: "command", summary: "rm x", state: "pending" };
    const answered: SessionItem = { ...base("t1"), type: "approval", approvalId: "0", kind: "command", summary: "ls", state: "accepted" };
    const error: SessionItem = { ...base("t1"), type: "error", message: "boom" };
    const [seg] = buildTranscript([turn("t1", "failed"), user("a", "t1"), tool("command", "ls", "t1"), answered, tool("command", "rm x", "t1"), pending, error], false);
    expect(seg!.rows.map((r) => r.kind)).toEqual(["group", "item"]);
    expect((seg!.rows[0] as { members: ProcessMember[] }).members).toHaveLength(3);
    expect(seg!.tail.map((i) => i.type)).toEqual(["error"]);
    expect(foldable(seg!)).toBe(false);
  });

  it("drops thinking that ended empty", () => {
    const [seg] = buildTranscript([user("a"), think(""), agent("A")], false);
    expect(seg!.rows).toEqual([]);
  });
});

describe("titles", () => {
  const members = (...kinds: Array<"read" | "command" | "edit" | "search">) => kinds.map((k) => tool(k, k) as ProcessMember);

  it("names a finished group by its most frequent work", () => {
    expect(closedTitle([]).title).toBe("已完成分析");
    expect(closedTitle(members("read")).title).toBe("已读取文件");
    expect(closedTitle(members("read", "search")).title).toBe("已读取文件并搜索代码");
    expect(closedTitle(members("command", "read", "read")).title).toBe("已读取文件并执行了命令");
    expect(closedTitle(members("read", "command", "edit")).title).toBe("已读取文件，执行了命令，修改了文件");
    expect(closedTitle(members("read", "command", "edit", "search")).title).toBe("已读取文件，执行了命令，修改了文件等");
  });

  it("names a running group by what runs now", () => {
    expect(liveTitle([think("x", undefined, true) as ProcessMember])).toMatchObject({ title: "正在分析请求", detail: "" });
    expect(liveTitle([tool("read", "a.ts") as ProcessMember, tool("command", "npm test", undefined, "running") as ProcessMember])).toMatchObject({
      title: "正在运行命令",
      detail: "npm test",
    });
  });

  it("formats the fold line, durations and token counts", () => {
    expect(turnLabel(turn("t") as never)).toBe("已完成，用时 1分12秒");
    expect(turnLabel(turn("t", "failed") as never)).toBe("处理失败");
    expect(turnLabel(null)).toBe("已完成");
    expect(formatDuration(400)).toBe("1秒");
    expect(formatDuration(3_725_000)).toBe("1小时2分");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(9600)).toBe("9.6k");
    expect(formatTokens(25_400)).toBe("25k");
    expect(formatTokens(1_234_567)).toBe("1.2M");
  });

  it("sums the session's statistics", () => {
    expect(sessionStats([turn("a"), turn("b"), tool("read", "x"), tool("command", "y")])).toEqual({ turns: 2, steps: 2, tokens: 2400, subTokens: 0, cacheHit: 80, context: null });
    // What subagents spent themselves, apart (2026-10-17).
    const sub = { id: "s", sessionId: "x", seq: 9, createdAt: "", type: "subagent" as const, childSessionId: "c", summary: "helper", usage: { input: 900, cachedInput: 0, output: 100, reasoning: 0 } };
    expect(sessionStats([turn("a"), sub]).subTokens).toBe(1000);
    // Context use comes from the latest turn that reported it.
    const withContext = (id: string, context: number, contextWindow?: number): SessionItem => {
      const t = turn(id) as Extract<SessionItem, { type: "turn" }>;
      return { ...t, usage: { ...t.usage!, context, ...(contextWindow ? { contextWindow } : {}) } };
    };
    expect(sessionStats([withContext("a", 20_000, 200_000), withContext("b", 170_000, 200_000)]).context).toEqual({ used: 170_000, window: 200_000, percent: 85 });
    expect(sessionStats([withContext("a", 5000)]).context).toEqual({ used: 5000, window: null, percent: null });
  });

  it("measures output speed over the model calls' generating time only (as DSH)", () => {
    // 400 tokens generated over 10 s in all (the turn itself took longer: first tokens, a command, an approval).
    const t = { ...(turn("t") as Extract<SessionItem, { type: "turn" }>), decode: { ms: 10_000, tokens: 400 } };
    expect(outputSpeed(t)).toBe(40);
    expect(outputSpeed({ ...t, decode: { ms: 100, tokens: 5 } })).toBeNull();
    expect(outputSpeed({ ...t, decode: { ms: 5000, tokens: 0 } })).toBeNull();
    // Turns recorded before the measure: no number rather than a wrong one.
    expect(outputSpeed(turn("t") as never)).toBeNull();
    expect(outputSpeed(undefined)).toBeNull();
  });

  it("uses only measured stream tokens and hides unfinished timing after a lost connection", () => {
    const t = { ...(turn("t") as Extract<SessionItem, { type: "turn" }>), decode: { basis: "stream" as const, ms: 1500, tokens: 60 } };
    expect(outputSpeed({ ...t, state: "running" })).toBe(40);
    expect(outputSpeed({ ...t, state: "interrupted" })).toBeNull();
    expect(outputSpeed({ ...t, timing: { wallMs: 7000, decodeMs: 1500, toolMs: 4000, waitMs: 1000, otherMs: 500, incomplete: true } })).toBe(40);
  });
});

describe("the window drawn of a long session (2026-10-24)", () => {
  // 30 finished turns, each: the message, ten steps of work, the answer.
  const items = Array.from({ length: 30 }, (_, n) => {
    const t = `w${n}`;
    return [turn(t), user(`q${n}`, t), ...Array.from({ length: 10 }, (_, k) => tool("read", `f${k}.ts`, t)), agent(`a${n}`, t)];
  }).flat();
  const segs = buildTranscript(items, false);

  it("counts a turn's work only where it is drawn", () => {
    expect(segmentWeight(segs[0]!, false)).toBe(3);
    expect(segmentWeight(segs[0]!, true)).toBe(12);
  });

  it("starts back from the end while the turns fit, at least two, and never after the place kept", () => {
    // Folded work: all 30 turns (90) fit.
    expect(windowStart(segs, false)).toBe(0);
    // Unfolded: 12 each, 400 holds 33 → all; 100 holds 8.
    expect(windowStart(segs, true, segs.length, 100)).toBe(22);
    // Earlier ones, back from where the window starts.
    expect(windowStart(segs, true, 22, 100)).toBe(14);
    // Two turns even over the budget.
    expect(windowStart(segs, true, segs.length, 5)).toBe(28);
    // A place to go back to is kept in.
    expect(windowStart(segs, true, segs.length, 100, segs[3]!.key)).toBe(3);
    expect(windowStart([], true)).toBe(0);
  });
});
