import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, QuestionReply, Session, SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";
import { ResponsibilitySnapshot, respondAtEntry } from "../responsibility/service.js";
import { requestHistory } from "../responsibility/requests.js";

// 2026-11-17, the Free 主控: a 下级's decision woke it (a notification turn), it asked the person with Codex's
// request_user_input_async and that turn ended, leaving the session 等待回答 with no turn running. The person's answer
// (work) was held as if a turn of another purpose still ran, nothing ever ended the wait, and 停止 and 立即发送 found no
// turn to stop. codex-questions.test.ts drives CodexRuntime alone, past the router's purpose boundary, so it never saw it.

type QuestionItem = Extract<SessionItem, { type: "question" }>;
const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
const SUMMER: QuestionReply = { action: "answer", answers: [{ id: "q1", selected: ["夏天"] }] };
let folder: string, store: Store, servers: FakeServers, runtime: CodexRuntime, service: HostService, manager: Session;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-async-answer-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  runtime = new CodexRuntime({ store, servers, profiles });
  service = new HostService(store, runtime, profiles, { commonDir: join(folder, "common") });
  const workspace = store.addWorkspace({ name: "项目", path: folder });
  const lead = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
  manager = await startLeadFixture(service, lead, "test");
});
afterEach(async () => { vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });

const status = () => store.getSession(manager.id)?.status;
const held = () => store.findItems(manager.id, "user", { delivery: "held" }).map((i) => (i.type === "user" ? i.text : ""));
const latestTurn = () => store.findItems(manager.id, "turn", {}, { newest: true, limit: 1 })[0];
const lastAgent = () => store.listItems(manager.id).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent" && !i.streaming).at(-1)?.markdown;
const turnStarts = (text: string) => servers.fakes.get("test")!.calls.filter((c) => c.method === "turn/start" && (c.params as { threadId?: string }).threadId === store.getSession(manager.id)?.runtimeRef && JSON.stringify(c.params).includes(text));

/** A 下级's decision wakes the 主控; in that notification turn Codex asks the person async, and the turn ends. */
async function askedInNotificationTurn(): Promise<QuestionItem> {
  await service.sessions.inbox.put(manager.id, "[[ask-async]] 【直属任务请求决定】按哪种方案做？", undefined, "i-decision-notice", { purpose: "notification" });
  await vi.waitFor(() => {
    expect(lastAgent()).toBe("FAKE-ASKED");
    expect(latestTurn()).toMatchObject({ state: "completed", messagePurpose: "notification" });
    expect(status()).toBe("awaiting-answer");
  }, { timeout: 4000 });
  return store.findItems(manager.id, "question", { source: "codex-async", state: "pending" })[0] as QuestionItem;
}

/** The message started a turn of its own, and that turn is over. */
async function wentIn(text: string): Promise<void> {
  await vi.waitFor(() => expect(turnStarts(text)).toHaveLength(1), { timeout: 4000 });
  await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 4000 });
}

/** 停止 也停了任命主控：人要先在主控卡上恢复，才能再给它发消息（同 user-review.test.ts）。 */
async function resumeLead(): Promise<void> {
  await service.botLeads.flush();
  service.botLeads.control(manager.taskId!, { action: "resume", operationId: "resume-test-lead", expectedTerm: service.botLeads.currentTerm(manager.taskId!) });
  await service.botLeads.flush();
}

it("the card's answer goes in at once as the next turn's work", async () => {
  const question = await askedInNotificationTurn();
  await service.sessions.answerQuestion(manager.id, question.id, SUMMER);
  expect(held()).toEqual([]);
  await wentIn("「你最喜欢哪个季节？」：夏天");
  expect(latestTurn()).toMatchObject({ messagePurpose: "work" });
  expect(store.getItem(question.id)).toMatchObject({ state: "answered" });
}, 15_000);

it("keeps the same async prompt actionable after a new prerequisite blocks the answer", async () => {
  const topic = service.topics.createTopic({ title: "验收依赖" });
  const scope = { workspaceId: manager.workspaceId, topicId: topic.id };
  const lead = store.createTask({ ...scope, title: "负责人", lead: true, column: "doing" });
  const prior = store.createTask({ ...scope, managerTaskId: lead.id, title: "前置验收", column: "todo" });
  const worker = store.createTask({ ...scope, managerTaskId: lead.id, title: "待答复", column: "doing" });
  const s = await service.tasks.addSession(worker.id, { profileId: "test" });
  await service.sessions.sendMessage(s.id, "[[ask-async]]", [], [], { purpose: "notification" });
  await vi.waitFor(() => {
    expect(store.getSession(s.id)?.status).toBe("awaiting-answer");
    expect(store.findItems(s.id, "turn").at(-1)).toMatchObject({ state: "completed" });
  });
  const action = () => new ResponsibilitySnapshot(service).view("task", lead.id).chains[0]!.actions[0];
  const original = action()!;
  const question = store.findItems(s.id, "question")[0]!;
  const send = () => respondAtEntry(service, "task", lead.id, worker.id, original.revision, { kind: "question", reply: SUMMER });
  const messages = () => store.findItems(s.id, "user").filter(i => i.type === "user" && i.text.includes("夏天"));
  service.canvases.canvasAddDependency(prior.id, worker.id);
  await expect(send()).rejects.toThrow();
  expect(messages()).toHaveLength(0);
  expect(store.getItem(question.id)).toMatchObject({ state: "pending" });
  expect(action()?.revision).toBe(original.revision);
  expect(requestHistory(store, [worker.id])).toHaveLength(0);
  service.canvases.saveCanvas(topic.id, { ...service.canvases.canvas(topic.id), edges: [] });
  await send();
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"));
  expect(messages()).toHaveLength(1);
  expect(store.getItem(question.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
  expect(requestHistory(store, [worker.id])).toMatchObject([{ id: question.id, status: "已回答" }]);
  expect(action()).toBeUndefined();
  await expect(send()).rejects.toMatchObject({ code: "conflict" });
}, 15_000);

it("keeps a queued answer pending until consumed and refuses a second response while held", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]]", undefined, "i-queued-question", { purpose: "notification" });
  await vi.waitFor(() => expect(store.findItems(manager.id, "question")).toHaveLength(1));
  const q = store.findItems(manager.id, "question")[0]!;
  await service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  expect(held()).toEqual(["「你最喜欢哪个季节？」：夏天"]);
  expect(store.getItem(q.id)).toMatchObject({ state: "pending" });
  await expect(service.sessions.answerQuestion(manager.id, q.id, { action: "dismiss" })).rejects.toMatchObject({ code: "conflict" });
  await wentIn("夏天");
  expect(held()).toEqual([]);
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
}, 15_000);

it("expires a held answer on a changed native thread and can answer again on the original thread", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]]", undefined, "i-change-thread", { purpose: "notification" });
  await vi.waitFor(() => expect(store.findItems(manager.id, "question")).toHaveLength(1));
  const q = store.findItems(manager.id, "question")[0]!;
  const send = () => service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await send();
  const [row] = service.sessions.inbox.held(manager.id);
  const threadId = store.getSession(manager.id)!.runtimeRef;
  store.updateSession(manager.id, { runtimeRef: "other-thread" });
  try { expect(() => service.sessions.inbox.checkSource(row!)).toThrow("原异步问题"); }
  finally { store.updateSession(manager.id, { runtimeRef: threadId }); }
  expect(store.getItem(row!.id)).toMatchObject({ delivery: "expired" });
  expect(store.getItem(q.id)).toMatchObject({ state: "pending" });
  await send();
  await wentIn("夏天");
  expect(store.getItem(q.id)).toMatchObject({ state: "answered" });
}, 15_000);

it("settles an async answer steered into its original work turn exactly once", async () => {
  await service.sessions.sendMessage(manager.id, "[[ask-async:600]]");
  await vi.waitFor(() => expect(store.findItems(manager.id, "question")).toHaveLength(1));
  const q = store.findItems(manager.id, "question")[0]!;
  await service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 4000 });
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
  expect(store.findItems(manager.id, "user", { "asyncAnswer.itemId": q.id })).toMatchObject([{ raw: { itemId: expect.any(String) } }]);
  expect(requestHistory(store, [manager.taskId!])).toMatchObject([{ id: q.id, status: "已回答" }]);
}, 15_000);

it.each([
  { prompt: "[[ask]]", first: "chain", reply: { action: "answer", answers: [{ id: "target", selected: ["测试环境"] }] } },
  { prompt: "[[form]]", first: "session", reply: { action: "submit", values: { version: "v1", channel: "steam" } } },
])("allows only one response to $prompt across the original conversation and responsibility panel, $first first", async ({ prompt, first, reply }) => {
  const { task, session } = await service.tasks.createTask({ title: "答复", workspaceId: manager.workspaceId, firstSession: { profileId: "test", text: prompt } });
  const s = session!;
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("awaiting-answer"));
  const q = store.findItems(s.id, "question")[0]!;
  const original = new ResponsibilitySnapshot(service).view("task", task.id).chains[0]!.actions[0]!;
  const handle = await servers.ensure("test");
  const respond = vi.spyOn(handle.client, "respond");
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const preparing = vi.spyOn(servers, "ensure").mockImplementationOnce(async () => { await wait; return handle; });
  const answer = (entry: string, value: unknown) => entry === "session" ? service.sessions.answerQuestion(s.id, q.id, value)
    : respondAtEntry(service, "task", task.id, task.id, original.revision, { kind: "question", reply: value });
  const pending = answer(first, reply);
  try {
    await vi.waitFor(() => expect(preparing).toHaveBeenCalled());
    await expect(answer(first === "session" ? "chain" : "session", { action: "dismiss" })).rejects.toMatchObject({ code: "conflict" });
    expect(respond).not.toHaveBeenCalled();
  } finally { release(); await pending; }
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"));
  expect(respond).toHaveBeenCalledTimes(1);
  expect(store.getItem(q.id)).toMatchObject({ state: "answered" });
  expect(requestHistory(store, [task.id])).toMatchObject([{ id: q.id, status: "已回答" }]);
}, 15_000);

it("keeps a failed native send on one retryable answer row without acknowledging or resending the prompt", async () => {
  const q = await askedInNotificationTurn();
  const client = (await servers.ensure("test")).client;
  const send = client.request.bind(client);
  const rpc = vi.spyOn(client, "request").mockImplementation(async (method, params) => {
    if (method === "turn/start") throw new Error("本次答复传输未确认");
    return send(method, params);
  });
  const answer = () => service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await expect(answer()).rejects.toThrow("传输未确认");
  rpc.mockRestore();
  const replies = () => store.findItems(manager.id, "user", { "asyncAnswer.itemId": q.id });
  expect(replies()).toMatchObject([{ delivery: "unsent", text: expect.stringContaining("夏天") }]);
  expect(store.getItem(q.id)).toMatchObject({ state: "pending" });
  await expect(answer()).rejects.toThrow("原会话核对");
  expect(turnStarts("夏天")).toHaveLength(0);
  await service.sessions.inbox.resend(manager.id, replies()[0]!.id);
  await wentIn("夏天");
  expect(replies()).toHaveLength(1);
  expect(replies()[0]).not.toHaveProperty("delivery");
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
}, 15_000);

it("uses the native echo after a lost RPC acknowledgement and repairs an interrupted question update without replay", async () => {
  const q = await askedInNotificationTurn();
  const client = (await servers.ensure("test")).client;
  const send = client.request.bind(client);
  vi.spyOn(client, "request").mockImplementation(async (method, params) => {
    const result = await send(method, params);
    if (method === "turn/start") {
      await vi.waitFor(() => expect(store.getItem(q.id)).toMatchObject({ state: "answered" }));
      throw new Error("回执传输中断");
    }
    return result;
  });
  await service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await wentIn("夏天");
  const replies = store.findItems(manager.id, "user", { "asyncAnswer.itemId": q.id });
  expect(replies).toHaveLength(1);
  expect(replies[0]).not.toHaveProperty("delivery");
  // Simulate stopping after the echo was committed but before the question was updated.
  store.replaceItem(q);
  const restored = new FakeServers(profiles);
  try {
    new CodexRuntime({ store, servers: restored, profiles });
    expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
    expect(restored.fakes.size).toBe(0);
    await expect(service.sessions.answerQuestion(manager.id, q.id, SUMMER)).rejects.toMatchObject({ code: "conflict" });
    expect(turnStarts("夏天")).toHaveLength(1);
  } finally { await restored.close(); }
}, 15_000);

it.each(["start", "steer"])("reconciles a late native %s echo even when the person retries during a timeout", async mode => {
  if (mode === "start") await askedInNotificationTurn();
  else {
    await service.sessions.sendMessage(manager.id, "[[ask-async:900]]");
    await vi.waitFor(() => expect(store.findItems(manager.id, "question")).toHaveLength(1));
  }
  const q = store.findItems(manager.id, "question")[0]!;
  const replies = () => store.findItems(manager.id, "user").filter(i => i.type === "user" && i.text.includes("夏天"));
  const calls = () => servers.fakes.get("test")!.calls.filter(c => (c.method === "turn/start" || c.method === "turn/steer") && JSON.stringify(c.params).includes("夏天"));
  const client = (await servers.ensure("test")).client;
  const timeout = client.defaultTimeoutMs;
  client.defaultTimeoutMs = 100;
  client.pauseOutput(true);
  try {
    await expect(service.sessions.answerQuestion(manager.id, q.id, SUMMER)).rejects.toThrow("timed out");
    expect(calls().map(c => c.method)).toEqual(["turn/" + mode]);
    expect(store.getItem(q.id)).toMatchObject({ state: "pending" });
    expect(replies()).toMatchObject([{ delivery: "unsent", asyncAnswer: { itemId: q.id, clientId: expect.any(String) } }]);
    await expect(service.sessions.resend(manager.id, replies()[0]!.id)).rejects.toThrow("无法确认");
    expect(calls()).toHaveLength(1);
  } finally {
    client.defaultTimeoutMs = timeout;
    client.pauseOutput(false);
  }
  await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 4000 });
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
  expect(replies()).toHaveLength(1);
  expect(replies()[0]).not.toHaveProperty("delivery");
  expect(calls()).toHaveLength(1);
  expect(requestHistory(store, [manager.taskId!])).toMatchObject([{ id: q.id, status: "已回答" }]);
}, 15_000);

it("recognizes the original reply when its native echo is delivered to a replacement observer", async () => {
  const q = await askedInNotificationTurn();
  const client = (await servers.ensure("test")).client;
  const timeout = client.defaultTimeoutMs;
  client.defaultTimeoutMs = 100;
  client.pauseOutput(true);
  try {
    await expect(service.sessions.answerQuestion(manager.id, q.id, SUMMER)).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(runtime.checkpoint(servers.handles)).toBeDefined());
    const snapshot = runtime.checkpoint(servers.handles)!;
    await service.stopWorkflows();
    await runtime.detachObservers();
    runtime = new CodexRuntime({ store, servers, profiles, kept: { snapshot, handles: servers.handles } });
    service = new HostService(store, runtime, profiles, { commonDir: join(folder, "common") });
  } finally {
    client.defaultTimeoutMs = timeout;
    client.pauseOutput(false);
  }
  await wentIn("夏天");
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
  expect(store.findItems(manager.id, "user").filter(i => i.type === "user" && i.text.includes("夏天"))).toHaveLength(1);
}, 15_000);

it("recovers a missing echo from the retained native history without sending again or matching by text", async () => {
  const q = await askedInNotificationTurn();
  await service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await wentIn("夏天");
  const row = store.findItems(manager.id, "user", { "asyncAnswer.itemId": q.id })[0]!;
  if (row.type !== "user" || !row.raw?.itemId || !row.raw.turnId || !row.asyncAnswer?.clientId) throw new Error("missing receipt");
  // Leave only the unconfirmed dispatch in Studio. The fake native thread still has its original receipt.
  store.replaceItem(q);
  store.replaceItem({ ...row, delivery: "unsent", raw: { runtime: "codex", method: "user" } });
  const other = store.appendItem({ ...q, id: "i-same-text-question" });
  await expect(service.sessions.resend(manager.id, row.id)).rejects.toThrow("已经送达");
  expect(store.getItem(row.id)).toMatchObject({ raw: row.raw });
  expect(store.getItem(row.id)).not.toHaveProperty("delivery");
  expect(store.getItem(q.id)).toMatchObject({ state: "answered", answers: [{ id: "q1", selected: ["夏天"] }] });
  const client = (await servers.ensure("test")).client;
  const echo = () => client.emit("notification", { method: "item/completed", params: {
    threadId: manager.runtimeRef!, turnId: row.raw!.turnId!, completedAtMs: Date.now(),
    item: { type: "userMessage", id: row.raw!.itemId!, clientId: row.asyncAnswer!.clientId!, content: [{ type: "text", text: row.text, text_elements: [] }] },
  } });
  echo();
  expect(store.getItem(other.id)).toMatchObject({ state: "pending" });
  expect(turnStarts("夏天")).toHaveLength(1);
  await service.sessions.answerQuestion(manager.id, other.id, SUMMER);
  await vi.waitFor(() => expect(store.getItem(other.id)).toMatchObject({ state: "answered" }));
  await vi.waitFor(() => expect(status()).toBe("idle"));
  echo();
  const rows = store.findItems(manager.id, "user").filter(i => i.type === "user" && i.text.includes("夏天"));
  expect(rows).toHaveLength(2);
  expect(rows.map(i => i.type === "user" && i.asyncAnswer?.itemId)).toEqual([q.id, other.id]);
  expect(turnStarts("夏天")).toHaveLength(2);
}, 15_000);

it("does not consume a second async question on the same session when a card answer goes in", async () => {
  const q = await askedInNotificationTurn();
  const other = store.appendItem({ ...q, id: "i-second-question" });
  await service.sessions.answerQuestion(manager.id, q.id, SUMMER);
  await vi.waitFor(() => expect(store.getItem(q.id)).toMatchObject({ state: "answered" }));
  expect(store.getItem(other.id)).toMatchObject({ state: "pending" });
  await service.sessions.answerQuestion(manager.id, other.id, { action: "dismiss" });
  await wentIn("夏天");
}, 15_000);

it("a typed reply answers the open question and goes in at once", async () => {
  const question = await askedInNotificationTurn();
  await service.sessions.sendMessage(manager.id, "冬天");
  expect(held()).toEqual([]);
  await wentIn("冬天");
  expect(store.getItem(question.id)).toMatchObject({ state: "answered" });
}, 15_000);

it("停止 ends the wait for an async question: back to idle, the question closed unanswered", async () => {
  const question = await askedInNotificationTurn();
  await service.sessions.interrupt(manager.id);
  await vi.waitFor(() => expect(status()).toBe("idle"));
  expect(store.getItem(question.id)).toMatchObject({ state: "dismissed" });
  await resumeLead();
  await service.sessions.sendMessage(manager.id, "接着做");
  await wentIn("接着做");
}, 15_000);

it("停止 ends a wait left behind after the question was answered (no card, no turn)", async () => {
  const question = await askedInNotificationTurn();
  // Answered while its message did not go in: what the Free 主控 was left with.
  await runtime.answerQuestion(manager.id, question.id, SUMMER);
  expect(status()).toBe("awaiting-answer");
  await service.sessions.interrupt(manager.id);
  await vi.waitFor(() => expect(status()).toBe("idle"));
}, 15_000);

it("停止 while the turn that asked runs on: one press ends the turn and the wait", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]] 【直属任务请求决定】按哪种方案做？", undefined, "i-decision-notice", { purpose: "notification" });
  await vi.waitFor(() => {
    expect(store.findItems(manager.id, "question", { source: "codex-async", state: "pending" })).toHaveLength(1);
    expect(latestTurn()).toMatchObject({ state: "running" });
  });
  const [question] = store.findItems(manager.id, "question", { source: "codex-async" });
  await service.sessions.interrupt(manager.id);
  // Before (2026-11-17): the turn stopped, the open card put the session back to 等待回答, and a second 停止 ended that.
  await vi.waitFor(() => expect(latestTurn()).not.toMatchObject({ state: "running" }), { timeout: 4000 });
  await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 4000 });
  expect(store.getItem(question!.id)).toMatchObject({ state: "dismissed" });
}, 15_000);

it("立即发送 takes in a message held while the person was asked, with no turn left to wait for", async () => {
  const question = await askedInNotificationTurn();
  // Messages from elsewhere wait while the person is asked (the inbox's design)…
  await service.sessions.inbox.put(manager.id, "等你回答时来的工作", undefined, "i-held-work", { purpose: "work" });
  expect(held()).toHaveLength(1);
  // …and 立即发送 takes one in now. Before, it waited for a turn that was over and failed after STOP_GRACE_MS.
  const sent = service.sessions.sendNow(manager.id, "i-held-work");
  sent.catch(() => undefined);
  await vi.waitFor(() => expect(turnStarts("等你回答时来的工作")).toHaveLength(1), { timeout: 3000 });
  await sent;
  // Not the person's answer (2026-11-17: before, any message closed the card as answered): the card stays open, and
  // once that turn is over the session waits for the person again.
  await vi.waitFor(() => expect(latestTurn()).toMatchObject({ state: "completed", messagePurpose: "work" }), { timeout: 4000 });
  await vi.waitFor(() => expect(status()).toBe("awaiting-answer"), { timeout: 4000 });
  expect(store.getItem(question.id)).toMatchObject({ state: "pending" });
}, 15_000);

it("立即发送 across purposes stops the turn that asked, and leaves the person's question open", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]] 【直属任务请求决定】按哪种方案做？", undefined, "i-decision-notice", { purpose: "notification" });
  await vi.waitFor(() => {
    expect(store.findItems(manager.id, "question", { source: "codex-async", state: "pending" })).toHaveLength(1);
    expect(latestTurn()).toMatchObject({ state: "running", messagePurpose: "notification" });
  });
  const [question] = store.findItems(manager.id, "question", { source: "codex-async" });
  await service.sessions.inbox.put(manager.id, "跨用途立即发送的工作", undefined, "i-cross-work", { purpose: "work" });
  expect(held()).toEqual(["跨用途立即发送的工作"]);
  // The notification turn gives way to the work message (the router's purpose boundary), as for the person's 停止 —
  // but nobody stopped waiting for the person, and an agent's message is no answer.
  await service.sessions.sendNow(manager.id, "i-cross-work");
  await vi.waitFor(() => expect(turnStarts("跨用途立即发送的工作")).toHaveLength(1), { timeout: 4000 });
  await vi.waitFor(() => expect(latestTurn()).toMatchObject({ state: "completed", messagePurpose: "work" }), { timeout: 4000 });
  await vi.waitFor(() => expect(status()).toBe("awaiting-answer"), { timeout: 4000 });
  expect(store.getItem(question!.id)).toMatchObject({ state: "pending" });
}, 15_000);

// The other side: only a turn that is over stops counting. One still running keeps its purpose boundary.

it("while the turn that asked runs on, a message of another purpose waits for it, then goes in as the answer", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]] 【直属任务请求决定】按哪种方案做？", undefined, "i-decision-notice", { purpose: "notification" });
  await vi.waitFor(() => {
    expect(store.findItems(manager.id, "question", { source: "codex-async", state: "pending" })).toHaveLength(1);
    expect(latestTurn()).toMatchObject({ state: "running", messagePurpose: "notification" });
  });
  const [question] = store.findItems(manager.id, "question", { source: "codex-async" });
  // 人在输入框里写的：只有输入框的路由会标 fromPerson，排队后才算人的回答（deferMessage 不再默认当成人的）。
  await service.sessions.sendMessage(manager.id, "冬天", [], [], { fromPerson: true });
  expect(held()).toEqual(["冬天"]);
  expect(turnStarts("冬天")).toHaveLength(0);
  await vi.waitFor(() => expect(latestTurn()).toMatchObject({ state: "completed" }), { timeout: 4000 });
  // Once that turn is over only the person's answer is awaited (2026-11-17): their message goes in as the next turn and
  // answers the card. Before, it waited behind the card until the card was answered or 立即发送 pressed.
  await wentIn("冬天");
  expect(held()).toEqual([]);
  expect(store.getItem(question!.id)).toMatchObject({ state: "answered" });
}, 15_000);

it("a blocking question of the running turn still holds a message of another purpose", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask]] 【直属任务请求决定】按哪种方案做？", undefined, "i-ask-notice", { purpose: "notification" });
  await vi.waitFor(() => expect(store.findItems(manager.id, "question", { source: "codex-input", state: "pending" })).toHaveLength(1));
  expect(status()).toBe("awaiting-answer");
  await service.sessions.sendMessage(manager.id, "别的事");
  expect(held()).toEqual(["别的事"]);
  await service.sessions.interrupt(manager.id);
  await vi.waitFor(() => expect(status()).toBe("idle"), { timeout: 4000 });
}, 15_000);

it("a turn a restarted Host took over still counts as running, though its turn/started came before", async () => {
  await service.sessions.inbox.put(manager.id, "[[ask-async:600]] 【直属任务请求决定】按哪种方案做？", undefined, "i-decision-notice", { purpose: "notification" });
  await vi.waitFor(() => expect(latestTurn()).toMatchObject({ state: "running" }));
  await vi.waitFor(() => expect(status()).toBe("awaiting-answer"));
  // The next Host on the same data: no activeTurnId yet, while the turn row still runs.
  const again = new FakeServers(profiles);
  try {
    expect(new CodexRuntime({ store, servers: again, profiles }).betweenTurns(manager.id)).toBe(false);
  } finally {
    await again.close();
  }
  await vi.waitFor(() => expect(latestTurn()).toMatchObject({ state: "completed" }), { timeout: 4000 });
}, 15_000);
