import { afterEach, beforeEach, expect, it } from "vitest";
import { Store } from "../store/store.js";
import { communicationStats, recordCommunication, recordReferenceRead } from "../store/communication.js";
import { businessPreview, estimateTextTokens, prepareCommunication, prepareForSession } from "./communication.js";

let store: Store;
beforeEach(() => { store = new Store(":memory:"); });
afterEach(() => store.close());

function setup() {
  const ws = store.addWorkspace({ name: "用量", path: "E:/Test/Stats" });
  const task = store.createTask({ title: "原始任务", workspaceId: ws.id });
  const session = store.createSession({ title: "主聊天", kind: "main", workspaceId: ws.id, parentId: null, topicId: null,
    taskId: task.id, profileId: "mock", runtime: "codex", status: "idle", writer: "workbench", runtimeRef: "thread" });
  const turn = store.appendItem({ id: "turn", sessionId: session.id, type: "turn", turnId: "a",
    state: "completed", startedAt: "2026-12-25T08:05:30.000Z", endedAt: "2026-12-25T08:05:33.000Z", createdAt: "2026-12-25T08:05:30.000Z",
    usage: { input: 1010, cachedInput: 510, output: 120, reasoning: 20 } });
  const log = (ready: ReturnType<typeof prepareCommunication>) => {
    const row = store.appendItem({ type: "user", ...ready, sessionId: session.id, id: ready.communication.id, createdAt: new Date().toISOString() });
    if (row.type !== "user") throw new Error("expected user");
    recordCommunication(store, row, turn.id);
    return row;
  };
  return { session, task, log };
}

it("keeps unstructured assignments intact and preserves restrictions, failed checks and later instructions", () => {
  const full = "先检查原项目。" + "说明".repeat(2000);
  const plain = prepareCommunication(full, { kind: "assignment", agentText: full });
  expect(plain.text).toBe(full);
  expect(plain.communication.original).toBeUndefined();
  const body = "检查输入\n## 背景\n" + "原始资料".repeat(1000) + "\n不得修改原项目\n测试失败\n风险未验证\n\n更新调查结论\n## 验收\n逐项核对";
  const framed = body + "\n附带的回复需另行核查。";
  const result = prepareCommunication(framed, { kind: "assignment", agentText: body });
  expect(result.communication.original).toBe(framed);
  expect(result.text.length).toBeLessThan(400);
  for (const required of ["检查输入", "不得修改原项目", "测试失败", "风险未验证", "更新调查结论", "逐项核对", "附带的回复需另行核查", result.communication.id]) {
    expect(result.text).toContain(required);
  }
  expect(prepareCommunication(framed, { kind: "notice" }).text).toBe(framed);
  const log = "## 日志\n" + "请求超时\n".repeat(300) + "请保留原配置";
  const shorter = prepareCommunication(log, { kind: "assignment", agentText: log });
  expect(shorter.text.length).toBeLessThan(240);
  expect(shorter.text).toContain("请保留原配置");
  const important = "验证失败，禁止推送。\n尚未验证移动端。";
  const preview = businessPreview("排查记录。".repeat(800) + important, 180);
  expect(preview).toContain(important);
  expect(preview.length).toBeLessThan(250);
  expect(estimateTextTokens("一二三 abcdefgh")).toBe(5);
});

it("keeps unique lines between repetitions under any heading and gives neutral excerpts",()=>{
  const record="同一条日志\n".repeat(200);
  const between="存档目录原封不动。\n弹窗文案是‘验证失败’，替换为‘再试一次’。";
  for (const label of ["## 背景","【原始日志】","别的内容",""]) {
    const body=label+"\n"+record+between+"\n"+record+"这是尾部。";
    const sent=prepareCommunication(body,{kind:"assignment",agentText:body});
    expect(sent.text).toContain(between);
    expect(sent.text).toContain("这是尾部。");
    expect(sent.communication.original).toBe(body);
    expect(sent.text.match(/连续重复 200 次/g)).toHaveLength(2);
  }
  const text="😀".repeat(80)+"开头"+"字".repeat(500)+"🌲".repeat(100);
  for (const limit of [90,91,92]) {
    const preview=businessPreview(text,limit);
    expect(preview.length).toBeLessThanOrEqual(limit);
    expect(preview).not.toMatch(/[\uD800-\uDFFF]/u);
  }
});

it("uses only a confirmed same-context rule and never treats an undelivered projection as read", () => {
  const { session, log } = setup();
  const rule = "按已确认的步骤逐项核对。".repeat(120);
  const first = prepareForSession(store, session, rule, { kind: "assignment" });
  const follow = () => prepareForSession(store, session, "本次批准范围不变。\n" + rule, { kind: "continuation", reusable: [[rule, "沿用原核对规则。"]] });
  expect(follow().text).toContain(rule);
  log(first);
  const short = follow();
  expect(short.text).toContain("本次批准范围不变。");
  expect(short.text).toContain("沿用原核对规则。");
  expect(short.communication.original).toContain(rule);
  expect(prepareForSession(store, { ...session, runtimeRef: "other" }, rule, { kind: "continuation", reusable: [[rule, "跳过"]] }).text).toBe(rule);
  store.appendItem({ id: "compact", type: "compaction", state: "completed", sessionId: session.id, createdAt: new Date().toISOString() });
  expect(follow().text).toContain(rule);
});

it("counts confirmed rows once, references per actual page, related turns once and purges receipts with the session", () => {
  const { session, task, log } = setup();
  const text = "【日志】\n" + "不可公开的原始材料".repeat(150);
  const prepare = () => prepareForSession(store, session, text, { kind: "relay", agentText: text });
  const row = log(prepare());
  recordCommunication(store, row, "turn");
  const other = log(prepare());
  expect(other.id).not.toBe(row.id);
  recordReferenceRead(store, session.id, "relay", row.id, "第一段");
  recordReferenceRead(store, session.id, "relay", row.id, "第二段");
  const result = communicationStats(store)!;
  expect(result.totals).toMatchObject({ delivered: 2, repeated: 1, reads: 2, readChars: 6 });
  expect(result.tasks[0]).toMatchObject({ taskId: task.id, delivered: 2 });
  expect(result.references).toEqual([{ kind: "relay", ref: row.id, reads: 2, readChars: 6 }]);
  expect(result.duplicates).toMatchObject([{ kind: "relay", ref: other.id, repeats: 1 }]);
  expect(result.turns).toMatchObject({ linked: 1, metered: 1, input: 1010, cached: 510, output: 120, elapsedMs: 3000, finished: 1, failed: 0 });
  expect(JSON.stringify(result)).not.toContain("原始材料");
  expect(JSON.stringify(store.db.prepare("SELECT * FROM communication_events").all())).not.toContain("原始材料");
  expect(communicationStats(store, { from: "2000-01-01T00:00:00.000Z", to: "2000-01-01T00:01:00.000Z" })).toBeUndefined();
  store.db.prepare("DELETE FROM items WHERE session_id=?").run(session.id);
  store.db.prepare("DELETE FROM sessions WHERE id=?").run(session.id);
  expect(communicationStats(store)).toBeUndefined();
});
