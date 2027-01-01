import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionRoutingRef, type ModelProfile, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { startHostServer, type HostServer } from "../../http/server.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { CLAUDE_PERMISSIONS } from "../../runtime/choices.js";
import { CodexRuntime, RuntimeBase } from "../../host-runtimes.js";
import { DshTranscript } from "../../runtime/dsh/transcript.js";
import { AntigravityTranscript } from "../../runtime/antigravity/transcript.js";
import { CodexRpcClient } from "../../runtime/codex/rpc-client.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { McpIdentities } from "../../mcp/identity.js";
import { prepareCommunication } from "../../core/communication.js";
import { saveTaskExecutor, taskExecutor } from "../botdata/data.js";
import { roleCard, roleCardFor } from "../guide/role.js";
import { HostService } from "../../service.js";
import { enableLeadTree } from "../../store/lead-tree.js";
import { registerIsolatedOrderTask } from "../../store/work-order-identity.js";
import { registerPlaneSharedUnity } from "../../store/plane-bot.js";
import { Store } from "../../store/store.js";
import { isManagedPeer, setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { PERSONAL_INPUT_PREFIX, SESSION_ROUTING_PREFIX, SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import { recordedWorktrees, sessionWorktreeInstructions } from "../checkout/registry.js";
import { writeWorktreeSettings } from "../checkout/settings.js";
import { peerPermission } from "../../runtime/permissions.js";

// 开会话 (session_start, 2026-10-22): a session starts another main session in its own task, at once; with report, the
// new session's first finished turn comes back into the caller's conversation.

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-gpt", label: "GPT", runtime: "codex", provider: "amo-gpt", model: "gpt-model" },
  { id: "p-fast", label: "Fast", runtime: "codex", provider: "openai", model: null },
  { id: "p-plain", label: "Plain", runtime: "codex", provider: "amo-plain", model: null },
  { id: "p-offline", label: "Offline", runtime: "codex", provider: "amo-offline", model: null, unavailable: "离线" },
];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let http: HostServer | undefined;
let identities: McpIdentities;
let alpha: Workspace;
let task: Task;
let caller: Session;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-peer-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES, { mcp: () => http ? { url: `${http.url}/mcp`, token: "model" } : null });
  identities = new McpIdentities(store);
  // Role cards wired as host-process does: a worktree switch must keep the card in the thread's instructions.
  const runtime = new CodexRuntime({ store, servers, profiles: PROFILES, identities,
    roleInstructions: (draft) => roleCardFor(service, { ...draft, kind: "main", runtime: "codex" }) });
  service = new HostService(store, runtime, PROFILES, { commonDir: join(root, "common") });
  mkdirSync(join(root, "alpha"));
  alpha = store.addWorkspace({ path: join(root, "alpha"), name: "alpha" });
  task = store.createTask({ title: "掉落表", workspaceId: alpha.id });
  caller = await service.tasks.addSession(task.id, { profileId: "p-ds" });
  await service.sessions.renameSession(caller.id, "主会话");
});

afterEach(async () => {
  await http?.close();
  http = undefined;
  await servers.close();
  store.close();
  removeTempDir(root);
});

const until = async (pred: () => boolean) => {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(pred()).toBe(true);
};
const userTexts = (sessionId: string) => store.listItems(sessionId).flatMap((i) => (i.type === "user" ? [i.text] : []));

describe("session_wait", () => {
  const child = () => store.createSession({ ...caller, id: undefined, startedBy: caller.id, status: "running", runtimeRef: null });
  const change = (id: string, status: Session["status"]) => service.publish({ type: "session.upserted", session: store.updateSession(id, { status }) });
  const end = (sessionId: string, state: "completed" | "failed" | "interrupted", markdown?: string) => {
    const at = new Date().toISOString();
    const id = sessionId + "-" + store.lastItemSeq(sessionId);
    store.appendItem({ id, type: "turn", sessionId, turnId: id, state, startedAt: at, endedAt: at, createdAt: at, ...(state === "failed" ? { error: "校验出错" } : {}) });
    if (markdown) store.appendItem({ id: id + "-reply", type: "agent", sessionId, markdown, streaming: false, createdAt: at });
    change(sessionId, state === "completed" ? "idle" : state === "interrupted" ? "interrupted" : "error");
  };

  it("waits for any or all, keeps the requested order and shares one listener without polling", async () => {
    const [a, b] = [child(), child()];
    const listeners = service.listenerCount("event");
    const args = { sessionIds: [b.id, a.id, b.id], timeoutMs: 2000 };
    const waits = service.sessions.peerWaits;
    const any = waits.read(caller.id, args);
    const all = waits.read(caller.id, { ...args, mode: "all" });
    expect(service.listenerCount("event")).toBe(listeners + 1);
    end(a.id, "completed", "校".repeat(600));
    expect(await any).toMatchObject({ ready: true, timedOut: false, sessions: [
      { sessionId: b.id, done: false }, { sessionId: a.id, done: true, outcome: "completed", truncated: true },
    ] });
    expect(service.listenerCount("event")).toBe(listeners + 1);
    end(b.id, "failed", "尚未完成的回答");
    expect(await all).toMatchObject({ ready: true, sessions: [
      { sessionId: b.id, done: true, outcome: "failed", preview: "校验出错" }, { sessionId: a.id, done: true },
    ] });
    expect(service.listenerCount("event")).toBe(listeners);
  });

  function readingTurn() {
    const sessionId = caller.id, createdAt = new Date().toISOString();
    const raw = { runtime: "codex" as const, turnId: "parent-turn", method: "item/started" };
    change(sessionId, "running");
    const turn = store.appendItem({ id: "parent", type: "turn", turnId: raw.turnId, sessionId, createdAt, startedAt: createdAt, state: "running" });
    if (turn.type !== "turn") throw new Error("expected turn");
    const peer = () => store.createSession({ ...caller, id: undefined, startedBy: sessionId, reportTo: sessionId, status: "running", runtimeRef: null });
    const record = async (name: string, args: Record<string, unknown>) => {
      const result = await amoToolsFor(service, { sessionId }).find(t => t.name === name)!.run(args);
      expect(result.isError, result.content[0]?.text).not.toBe(true);
      store.appendItem({ id: "tool-" + store.lastItemSeq(sessionId), sessionId, createdAt, raw, type: "tool", name: "amo." + name,
        summary: name, kind: "mcp", status: "completed", input: JSON.stringify(args), detail: result.content[0]!.text });
      return JSON.parse(result.content[0]!.text);
    };
    const finish = async (state: "completed" | "interrupted" = "completed", answer: "final_answer" | "commentary" | "none" = "final_answer") => {
      if (answer !== "none") store.appendItem({ id: "answer", sessionId, createdAt, raw, type: "agent", streaming: false, phase: answer, markdown: "已结合各方意见。" });
      store.replaceItem({ ...turn, state, endedAt: new Date().toISOString() });
      change(sessionId, state === "completed" ? "idle" : "interrupted");
      await service.sessions.inbox.flush(sessionId);
    };
    return { peer, record, finish, raw };
  }

  function recordDelivery(queueImmediate = false) {
    return vi.spyOn(service.runtime, "resend").mockImplementation(async (_id, itemId, _images, options) => {
      if (queueImmediate && options?.now) return { mode: "queue" };
      const row = store.getItem(itemId);
      if (row?.type !== "user") throw new Error("expected inbox receipt");
      store.replaceItem({ ...row, delivery: undefined });
      return { mode: "start" };
    });
  }

  it("retains six exact receipts from two rounds without waking the caller again", async () => {
    const { peer, record, finish } = readingTurn();
    const sessions = [peer(), peer(), peer()];
    const send = vi.spyOn(service.runtime, "resend");
    for (let round = 0; round < 2; round++) {
      for (const s of sessions) end(s.id, "completed", "第" + round + "轮 " + s.id);
      await record("session_wait", { sessionIds: sessions.map(s => s.id), mode: "all" });
    }
    const held = service.sessions.inbox.held(caller.id);
    expect(held).toHaveLength(6);
    await finish();
    expect(service.sessions.inbox.held(caller.id)).toEqual([]);
    for (const row of held) expect(store.getItem(row.id)).toMatchObject({ id: row.id, type: "user", delegationReport: { outcome: "completed", readInTurn: true } });
    await service.sessions.inbox.flush(caller.id);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a newer personal message's routing when an earlier report is acknowledged through a tool", async () => {
    const { peer, record, finish } = readingTurn();
    const s = peer();
    end(s.id, "completed", "检查完成");
    await record("session_wait", { sessionIds: [s.id] });
    const sessionId = caller.id, text = "继续检查 @派工组·复查\n\n" + sessionRoutingRef("派工组·复查", "next");
    store.appendItem({ id: "later-input", type: "user", sessionId, text, fromPerson: true, createdAt: new Date().toISOString() });
    const keys = [PERSONAL_INPUT_PREFIX, SESSION_ROUTING_PREFIX].map(key => key + sessionId);
    const before = keys.map(key => store.getKv(key)?.value);
    expect(before).toEqual([expect.stringContaining("later-input"), "next"]);
    await finish();
    expect(service.sessions.inbox.held(sessionId)).toHaveLength(0);
    expect(keys.map(key => store.getKv(key)?.value)).toEqual(before);
  });

  it.each(["complete", "tail", "unread", "interrupted", "failed", "later", "replacement", "managed", "manual", "context", "role"])("only skips fully received replies (%s)", async scenario => {
    const { peer, record, finish } = readingTurn();
    const first = peer(), second = peer();
    const send = recordDelivery();
    end(first.id, "completed", "通过");
    end(second.id, scenario === "failed" ? "failed" : "completed", "长".repeat(650));
    const result = await record("session_wait", { sessionIds: [first.id, second.id] });
    const itemId = result.sessions[1].itemId;
    if (scenario !== "failed" && scenario !== "unread") {
      if (scenario !== "tail") await record("task_read_reply", { itemId, limit: 400 });
      await record("task_read_reply", { itemId, offset: 400 });
    }
    if (scenario === "later") end(first.id, "completed", "本轮新结果");
    if (scenario === "managed") {
      const manager = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
      store.updateTask(task.id, { managerTaskId: manager.id });
    }
    const held = service.sessions.inbox.held(caller.id);
    if (scenario === "replacement" && held[1]?.type === "user") store.replaceItem({ ...held[1], replacesItemId: "earlier" });
    if (scenario === "context" && held[1]?.type === "user") store.replaceItem({ ...held[1], text: held[1].text + "\n[AMO_SHARED_CONTEXT:v1]" });
    if (scenario === "role" && held[1]?.type === "user") store.replaceItem({ ...held[1], text: service.sessions.withRole(held[1].text, ["角色已更新"]) });
    if (scenario === "manual") await service.sessions.inbox.sendNow(caller.id, held[1]!.id);
    await finish(scenario === "interrupted" ? "interrupted" : "completed");
    // Reconcile expires an unbound requirement before dispatch. Never turn that expiry into a successful receipt.
    if (scenario === "context") expect(store.getItem(held[1]!.id)).toMatchObject({ delivery: "expired" });
    const expected = scenario === "complete" || scenario === "context" ? [] : scenario === "managed" || scenario === "interrupted" ? held : held.slice(-1);
    expect(send.mock.calls.map(call => call[1])).toEqual(expected.map(row => row.id));
  });

  it.each(["earlier-progress", "commentary", "manual-queued", "reverse-pages", "wrapped", "paused", "different-server"])("respects real tool completion order and explicit delivery (%s)", async scenario => {
    const { peer, record, finish, raw } = readingTurn();
    const child = peer();
    const send = recordDelivery(true);
    const sessionId = caller.id, createdAt = new Date().toISOString();
    const pending = store.appendItem({ type: "tool", kind: "mcp", name: scenario === "different-server" ? "other.session_wait" : "mcp__amo__session_wait",
      sessionId, createdAt, raw, id: "wait", status: "running", summary: "session_wait" });
    end(child.id, "completed", scenario === "reverse-pages" ? "复".repeat(12001) : "完成核查");
    const wait = await service.sessions.peerWaits.read(sessionId, { sessionIds: [child.id] });
    if (scenario === "earlier-progress") store.appendItem({ id: "progress", sessionId, createdAt, raw, type: "agent", streaming: false, markdown: "还在等结果" });
    if (pending.type !== "tool") throw new Error("expected tool");
    const detail = JSON.stringify(wait);
    store.replaceItem({ ...pending, status: "completed", detail: scenario === "wrapped" ? JSON.stringify({ content: [{ type: "text", text: detail }] }) : detail });
    if (scenario === "reverse-pages") {
      const [reply] = wait.sessions;
      if (!reply || !("itemId" in reply) || !reply.itemId) throw new Error("expected a readable reply");
      for (const offset of [12000, 6000, 0]) await record("task_read_reply", { itemId: reply.itemId, offset });
    }
    const [receipt] = service.sessions.inbox.held(sessionId);
    if (scenario === "manual-queued") {
      await service.sessions.inbox.sendNow(sessionId, receipt!.id);
      expect(store.getItem(receipt!.id)).toMatchObject({ delivery: "held", delegationReport: { manual: true } });
    }
    if (scenario === "paused") service.sessions.inbox.pause(sessionId, "等待恢复");
    await finish("completed", scenario === "earlier-progress" ? "none" : scenario === "commentary" ? "commentary" : "final_answer");
    if (scenario === "paused") {
      expect(store.getItem(receipt!.id)).toMatchObject({ delivery: "held" });
      service.sessions.inbox.resume(sessionId);
      await service.sessions.inbox.flush(sessionId);
    }
    const attempts = scenario === "manual-queued" ? 2 : ["earlier-progress", "commentary", "different-server"].includes(scenario) ? 1 : 0;
    expect(send).toHaveBeenCalledTimes(attempts);
    expect(service.sessions.inbox.held(sessionId)).toHaveLength(0);
  });

  it.each(["completed", "declined", "failed", "running", "truncated"] as const)("does not treat progress during a second read as a final answer to the first one (%s)", async state => {
    const { peer, record, finish, raw } = readingTurn();
    vi.spyOn(service.sessions.inbox, "turnSeen").mockResolvedValue(undefined);
    const a = peer(), b = peer(), sessionId = caller.id, createdAt = new Date().toISOString();
    const send = recordDelivery();
    end(a.id, "completed", "第一项");
    await record("session_wait", { sessionIds: [a.id] });
    const pending = store.appendItem({ type: "tool", kind: "mcp", name: "amo.session_wait", sessionId, createdAt, raw, id: "second", status: "running", summary: "session_wait" });
    if (pending.type !== "tool") throw new Error("expected tool");
    store.appendItem({ type: "agent", sessionId, createdAt, raw, id: "progress", streaming: false, markdown: "还在等第二项" });
    end(b.id, "completed", "第二项");
    const result = await service.sessions.peerWaits.read(sessionId, { sessionIds: [b.id] });
    store.replaceItem({ ...pending, status: state === "truncated" ? "completed" : state, detail: state === "truncated" ? "…partial" : JSON.stringify(result) });
    const held = service.sessions.inbox.held(sessionId);
    await finish("completed", "none");
    expect(held).toHaveLength(2);
    await until(() => send.mock.calls.length === 2);
    expect(send.mock.calls.map(c => c[1])).toEqual(held.map(i => i.id));
  });

  it.each(["completed", "failed", "declined", "running"] as const)("keeps a report when the only text preceded a %s ordinary command result", async status => {
    const { peer, record, finish, raw } = readingTurn();
    const child = peer(), sessionId = caller.id, createdAt = new Date().toISOString();
    const send = recordDelivery();
    end(child.id, "completed", "第一项已检查");
    await record("session_wait", { sessionIds: [child.id] });
    const tool = store.appendItem({ type: "tool", kind: "command", name: "shell", sessionId, createdAt, raw, id: "command", status: "running", summary: "git status" });
    if (tool.type !== "tool") throw new Error("expected tool");
    store.appendItem({ type: "agent", sessionId, createdAt, raw, id: "progress", streaming: false, markdown: "正在核对" });
    store.replaceItem({ ...tool, status });
    await finish("completed", "none");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["active", "archived-child", "archived-owner", "archive-after-queue"] as const)("delivers only the latest tool-read receipt again when an independent task becomes managed (%s)", async mode => {
    if (mode === "archived-owner" || mode === "archive-after-queue") {
      // A native thread without a single persisted turn cannot be resumed after archiving.
      await service.sessions.sendMessage(caller.id, "开始检查");
      await until(() => store.getSession(caller.id)?.status === "idle" && store.findItems(caller.id, "turn", { state: "completed" }).length === 1);
    }
    const { peer, record, finish } = readingTurn();
    const child = peer();
    for (const answer of ["第一版", "第二版"]) {
      end(child.id, "completed", answer);
      await record("session_wait", { sessionIds: [child.id] });
    }
    const inbox = service.sessions.inbox;
    const [old, latest] = inbox.held(caller.id);
    await finish();
    expect(inbox.held(caller.id)).toEqual([]);
    inbox.pause(caller.id);
    const archived = mode === "archived-owner" ? caller.id : mode === "archived-child" ? child.id : undefined;
    if (archived) await service.sessions.archive(archived);
    const manager = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    service.tasks.setManager(task.id, manager.id);
    if (archived) {
      expect(inbox.held(caller.id)).toEqual([]);
      await service.sessions.unarchive(archived);
    }
    expect(store.getItem(old!.id)).toMatchObject({ delegationReport: { readInTurn: true } });
    expect(inbox.held(caller.id).map(row => row.id)).toEqual([latest!.id]);
    const submit = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "task_submit_result")!;
    const deliver = () => submit.run({ summary: "已核对最新回报", verification: "两版均已检查", acceptanceChecks: [{ criterion: "核对", status: "verified", detail: "已复核" }] });
    expect((await deliver()).content[0]!.text).toMatch(/尚未送达/);
    if (mode === "archive-after-queue") {
      // Archiving a pending send deliberately requires an explicit retry, even when the task has a manager.
      await service.sessions.archive(caller.id);
      await service.sessions.unarchive(caller.id);
      expect(store.getItem(latest!.id)).toMatchObject({ delivery: "unsent" });
      expect((await deliver()).content[0]!.text).toMatch(/尚未送达/);
      await service.sessions.resend(caller.id, latest!.id);
    }
    inbox.resume(caller.id);
    await until(() => !inbox.held(caller.id).length && !inbox.isDispatching(caller.id) && store.getSession(caller.id)?.status === "idle");
    const receipt = store.getItem(latest!.id);
    if (receipt?.type !== "user") throw new Error("missing receipt");
    expect(receipt.delivery, receipt.deliveryReason).toBeUndefined();
    expect(receipt.delegationReport?.readInTurn).toBeUndefined();
    const result = await deliver();
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    expect(service.orchestration.results(task.id)).toMatchObject([{ assistantReportIds: [latest!.id] }]);
    expect(store.findItems(caller.id, "user", { "delegationReport.childSessionId": child.id })).toHaveLength(2);
  });

  it("honors a manual pause between queued work and an unread report", async () => {
    const { peer, record, finish } = readingTurn();
    const inbox = service.sessions.inbox;
    const send = recordDelivery();
    const seen = vi.spyOn(inbox, "turnSeen").mockResolvedValue(undefined).mockImplementationOnce(async () => { inbox.pause(caller.id); });
    await inbox.put(caller.id, "第一条", undefined, "first");
    await inbox.put(caller.id, "第二条", undefined, "second", { afterTurn: true });
    const read = peer(), other = peer();
    end(read.id, "completed", "已核对");
    await record("session_wait", { sessionIds: [read.id] });
    end(other.id, "completed", "新结论");
    const unread = inbox.held(caller.id).at(-1)!;
    await finish();
    await until(() => seen.mock.calls.length > 0);
    await inbox.flush(caller.id);
    expect(inbox.isPaused(caller.id)).toBe(true);
    expect(send.mock.calls.map(c => c[1])).toEqual(["first"]);
    expect(inbox.held(caller.id).map(row => row.id)).toEqual(["second", unread.id]);
    inbox.resume(caller.id);
    await inbox.flush(caller.id);
    await until(() => send.mock.calls.length === 3);
    expect(send.mock.calls.map(c => c[1])).toEqual(["first", "second", unread.id]);
  });

  it("resolves each receipt against its own completed caller turn when there was no idle gap", async () => {
    const { peer, record, raw } = readingTurn();
    const child = peer(), sessionId = caller.id, createdAt = new Date().toISOString();
    const first = store.getItem("parent");
    if (first?.type !== "turn") throw new Error("expected parent turn");
    const send = recordDelivery();
    end(child.id, "completed", "相同文字");
    await record("session_wait", { sessionIds: [child.id] });
    store.appendItem({ type: "agent", sessionId, id: "answer", createdAt, raw, streaming: false, markdown: "已汇总" });
    store.replaceItem({ ...first, state: "completed", endedAt: createdAt });
    const turn = store.appendItem({ type: "turn", sessionId, id: "next", turnId: "next", createdAt, startedAt: createdAt, state: "running" });
    if (turn.type !== "turn") throw new Error("expected next turn");
    end(child.id, "completed", "相同文字");
    const held = service.sessions.inbox.held(sessionId);
    expect(held).toHaveLength(2);
    store.replaceItem({ ...turn, state: "completed", endedAt: createdAt });
    change(sessionId, "idle");
    await service.sessions.inbox.flush(sessionId);
    await until(() => send.mock.calls.length > 0);
    expect(send.mock.calls.map(c => c[1])).toEqual([held[1]!.id]);
  });

  it.each(["dsh", "antigravity"] as const)("keeps the answer after an interleaved %s read separate from earlier progress", async runtime => {
    class Harness extends RuntimeBase {
      constructor() { super(store, runtime); }
      core() { return this.makeCore(); }
    }
    const core = new Harness().core();
    const send = vi.spyOn(service.runtime, "resend").mockResolvedValue({ mode: "start" });
    for (const messageId of [undefined, "same"]) {
      const parent = store.createSession({ ...caller, id: undefined, status: "running", runtime, runtimeRef: null });
      const peer = store.createSession({ ...caller, id: undefined, status: "running", startedBy: parent.id, reportTo: parent.id, runtimeRef: null });
      const t = runtime === "dsh" ? new DshTranscript(core, parent.id) : new AntigravityTranscript(core, parent.id);
      const say = (text: string) => t.update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
      t.openTurn();
      t.update({ sessionUpdate: "tool_call", toolCallId: "read", title: runtime === "dsh" ? "mcp__amo__session_wait" : "Run mcp_amo_session_wait", rawInput: { sessionIds: [peer.id] } });
      say("等待结果");
      end(peer.id, "completed", "已检查");
      const result = await service.sessions.peerWaits.read(parent.id, { sessionIds: [peer.id] });
      t.update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: result });
      if (t instanceof DshTranscript) {
        expect(t.lastWasReply()).toBe(true);
        expect(t.endsRound({ sessionUpdate: "agent_message_chunk", messageId: "new-id", content: { type: "text", text: "继续" } })).toBe(false);
      }
      say("已经");
      say("汇总");
      t.closeTurn("end_turn");
      expect(store.findItems(parent.id, "agent")).toMatchObject([{ markdown: "等待结果", streaming: false }, { markdown: "已经汇总", streaming: false }]);
      expect(service.sessions.inbox.held(parent.id)).toHaveLength(1);
      change(parent.id, "idle");
      await service.sessions.inbox.flush(parent.id);
      expect(service.sessions.inbox.held(parent.id)).toHaveLength(0);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("does not attach an earlier answer to a queued, empty or interrupted turn", async () => {
    const s = child();
    const read = () => service.sessions.peerWaits.read(caller.id, { sessionIds: [s.id] });
    end(s.id, "completed", "上一轮结果");
    expect((await read()).sessions[0]).toMatchObject({ preview: "上一轮结果", done: true });
    end(s.id, "completed");
    expect((await read()).sessions[0]).not.toHaveProperty("preview");
    end(s.id, "interrupted", "局部输出");
    const interrupted = await read();
    expect(interrupted.sessions[0]).toMatchObject({ outcome: "interrupted" });
    expect(interrupted.sessions[0]).not.toHaveProperty("preview");
    store.appendItem({ id: "held", type: "user", sessionId: s.id, text: "再查一轮", createdAt: new Date().toISOString(), delivery: "held" });
    expect(await read()).toMatchObject({ ready: false, timedOut: false, sessions: [{ done: false, queued: true }] });
  });

  it("keeps a single result bounded independently of sibling count without building the tree", async () => {
    const tools = amoToolsFor(service, { sessionId: caller.id });
    const selected = child();
    end(selected.id, "completed", "已核对来源文件。".repeat(50));
    const query = async () => (await tools.find(t => t.name === "session_wait")!.run({ sessionIds: [selected.id] })).content[0]!.text;
    const one = await query();
    for (let i = 1; i < 68; i++) end(child().id, "completed", "其他模块的回复。".repeat(50));
    const tree = await tools.find(t => t.name === "session_tree")!.run({ taskId: caller.taskId });
    const list = vi.spyOn(store, "listSessions");
    try {
      const result = await query();
      expect(list).not.toHaveBeenCalled();
      expect(result).toBe(one);
      expect(result).not.toContain("其他模块");
      expect(result.length).toBeLessThan(tree.content[0]!.text.length / 10);
    } finally {
      list.mockRestore();
    }
  });

  it("returns on a question or deadline and does not stop the child", async () => {
    const s = child();
    const args = { sessionIds: [s.id] };
    const waits = service.sessions.peerWaits;
    const listeners = service.listenerCount("event");
    expect(await waits.read(caller.id, args)).toMatchObject({ ready: false, timedOut: false });
    expect(await waits.read(caller.id, { ...args, timeoutMs: 10 })).toMatchObject({ ready: false, timedOut: true, sessions: [{ status: "running" }] });
    const pending = waits.read(caller.id, { ...args, timeoutMs: 2000 });
    change(s.id, "awaiting-answer");
    expect(await pending).toMatchObject({ needsInput: true, ready: false, timedOut: false });
    expect(service.listenerCount("event")).toBe(listeners);
  });

  it("waits through the gap between releasing a queued follow-up and the new turn starting", async () => {
    const s = child();
    end(s.id, "completed", "旧答案");
    const communication = prepareCommunication("继续", { kind: "relay", sender: caller.id }).communication;
    const held = store.appendItem({ id: communication.id, sessionId: s.id, type: "user", text: "继续", delivery: "held", communication,
      createdAt: new Date().toISOString(), raw: { runtime: "codex", method: "user/inbox", turnId: "old-turn" } });
    if (held.type !== "user") throw new Error("expected a user row");
    const pending = service.sessions.peerWaits.read(caller.id, { sessionIds: [s.id], timeoutMs: 2000 });
    service.publish({ type: "item.updated", item: store.replaceItem({ ...held, delivery: undefined }) });
    change(s.id, "running");
    end(s.id, "completed", "新答案");
    expect(await pending).toMatchObject({ ready: true, sessions: [{ preview: "新答案" }] });
  });

  it("rejects unknown, self, unrelated and archived sessions without returning a partial batch", async () => {
    const a = child(), b = child();
    const other = store.createSession({ ...caller, id: undefined, runtimeRef: null });
    const waits = service.sessions.peerWaits;
    for (const id of ["missing", caller.id, other.id]) {
      await expect(waits.read(caller.id, { sessionIds: [a.id, id] })).rejects.toThrow(/同卡/);
    }
    await expect(waits.read(other.id, { sessionIds: [a.id] })).rejects.toThrow(/同卡/);
    const pending = waits.read(caller.id, { sessionIds: [a.id, b.id], timeoutMs: 2000 });
    service.publish({ type: "session.upserted", session: store.archiveSubtree(b.id)[0]! });
    await expect(pending).rejects.toThrow(/未归档/);
    await expect(waits.read(caller.id, { sessionIds: [a.id], timeoutMs: 30001 })).rejects.toThrow(/30000/);
  });

  it("cleans up when the request, caller or host stops", async () => {
    const tool = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "session_wait")!;
    const args = { sessionIds: [child().id], timeoutMs: 30000 };
    const listeners = service.listenerCount("event");
    const controller = new AbortController();
    const pending = tool.run(args, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ isError: true });
    expect(service.listenerCount("event")).toBe(listeners);
    change(caller.id, "running");
    const stopped = tool.run(args);
    change(caller.id, "interrupted");
    expect(await stopped).toMatchObject({ isError: true });
    const shuttingDown = tool.run(args);
    await service.stopWorkflows();
    expect(await shuttingDown).toMatchObject({ isError: true });
    expect(service.listenerCount("event")).toBeLessThanOrEqual(listeners);
  });
});

describe("session_start (开会话)", () => {
  it("files one independent task in the requested project and leaves the original task alone", async () => {
    mkdirSync(join(root, "beta"));
    const beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
    const input = { newTask: true, workspace: beta.name, title: "验收复测", permission: "write", text: "只运行已有测试" };
    for (const dir of ["Packages", "ProjectSettings", "Assets"]) mkdirSync(join(beta.path, dir));
    writeFileSync(join(beta.path, "Packages/manifest.json"), '{"dependencies":{}}');
    writeFileSync(join(beta.path, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.30f1");
    store.updateSession(caller.id, { options: { ...caller.options, permission: "full-auto", executionMode: "full" } });
    const start = (extra = {}) => service.sessions.startPeer(caller.id, { ...input, ...extra });
    await expect(start()).rejects.toThrow(/本人发起/);
    await service.sessions.sendMessage(caller.id, "在 beta 新建任务实测 [[slow]]", [], [], { fromPerson: true });
    await until(() => store.getSession(caller.id)?.status === "running");
    for (const extra of [{ automatic: true }, { forPerson: true }, { report: true }, { permission: "full" }])
      await expect(start(extra)).rejects.toThrow(/独立任务/);
    const tool = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "session_start")!;
    const reply = await tool.run(input);
    expect(reply.isError, reply.content[0]!.text).not.toBe(true);
    const { taskId, sessionId } = JSON.parse(reply.content[0]!.text);
    expect(taskId).not.toBe(task.id);
    expect(store.getTask(taskId)).toMatchObject({ workspaceId: beta.id, title: input.title });
    expect(store.getSession(sessionId)).toMatchObject({ taskId, workspaceId: beta.id, kind: "main", options: { permission: "workspace-write" } });
    expect(store.getSession(sessionId)?.startedBy).toBeFalsy();
    expect(amoToolsFor(service, { sessionId }).some(t => t.name === "team_unity_verification")).toBe(true);
    expect(amoToolsFor(service, { sessionId: caller.id }).some(t => t.name === "team_unity_verification")).toBe(false);
    expect(store.getTask(task.id)?.workspaceId).toBe(alpha.id);
    await expect(start()).rejects.toThrow(taskId);
    expect(store.listTasks()).toHaveLength(2);
    await service.sessions.interrupt(caller.id);
  });

  it("cannot detach a managed worker or grant write access to a restricted parent", async () => {
    const input = { newTask: true, workspace: alpha.id, title: "验收", permission: "write", text: "实测" };
    await service.sessions.sendMessage(caller.id, "新建验收任务 [[slow]]", [], [], { fromPerson: true });
    await until(() => store.getSession(caller.id)?.status === "running");
    store.updateSession(caller.id, { options: { ...caller.options, permission: "read-only", executionMode: "read-only" } });
    await expect(service.sessions.startPeer(caller.id, input)).rejects.toThrow();
    const manager = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    store.updateTask(task.id, { managerTaskId: manager.id });
    await expect(service.sessions.startPeer(caller.id, { ...input, permission: "read-only" })).rejects.toThrow();
    expect(store.listTasks()).toHaveLength(2);
    await service.sessions.interrupt(caller.id);
  });

  it("keeps independent launches scoped to the person's request and does not grant full access", async () => {
    const input = { newTask: true, workspace: alpha.id, title: "单独核查", permission: "read-only", text: "核查" };
    await service.sessions.sendMessage(caller.id, "单独开一个核查任务 [[slow]]", [], [], { fromPerson: true });
    await until(() => store.getSession(caller.id)?.status === "running");
    const results = await Promise.allSettled([1, 2].map(() => service.sessions.startPeer(caller.id, input)));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const created = results.find(r => r.status === "fulfilled")!.value;
    expect(created.options.permission).toBe("read-only");
    expect(store.listTasks()).toHaveLength(2);
    await expect(service.sessions.startPeer(created.id, input)).rejects.toThrow();
    await service.sessions.interrupt(caller.id);
  });

  it.each([true, false])("binds the original caller and the report choice before child input (report=%s)", async report => {
    const first = new Map<string, { startedBy?: string | null; reportTo?: string | null }>();
    service.on("event", event => {
      if (event.type !== "item.appended" || event.item.type !== "user" || event.item.sessionId === caller.id) return;
      const id = event.item.sessionId;
      const session = store.getSession(id);
      if (!first.has(id)) first.set(id, { startedBy: session?.startedBy, reportTo: session?.reportTo });
    });
    const child = await service.sessions.startPeer(caller.id, { text: "回报时序检查", report });
    expect(first.get(child.id)).toEqual({ startedBy: caller.id, reportTo: report ? caller.id : undefined });
    await until(() => store.getSession(child.id)?.status === "idle");
    const reports = () => store.listItems(caller.id).filter(i => i.type === "user" && i.delegationReport?.childSessionId === child.id);
    if (report) await until(() => reports().length === 1);
    service.publish({ type: "session.upserted", session: store.getSession(child.id)! });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(reports()).toHaveLength(Number(report));
    await until(() => store.getSession(caller.id)?.status === "idle");
  });

  it("keeps shared verification instructions on the owner and off the helper's actual Codex thread", async () => {
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    const card = store.createTask({ title: "处理", workspaceId: alpha.id, managerTaskId: lead.id });
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
      VALUES ('guide', 'request', 'fixture', 'viewer', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 1)`).run(alpha.id, lead.id, now);
    store.db.prepare(`INSERT INTO plane_bot_approvals
      (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('guide', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)`).run(alpha.id, alpha.path, now);
    registerPlaneSharedUnity(store, lead.id);
    const runtime = new CodexRuntime({ store, servers, profiles: PROFILES, identities,
      roleInstructions: draft => roleCardFor(service, { ...draft, kind: "main", runtime: "codex" }) });
    const input = { taskId: card.id, topicId: null, profileId: "p-ds", workspace: alpha, options: { permission: "read-only" } };
    const instructions = () => (servers.fakes.get("p-ds")!.calls.filter(c => c.method === "thread/start").at(-1)!.params as { developerInstructions: string }).developerInstructions;
    const owner = await runtime.startSession(input);
    expect(instructions().match(/amo_guide\(\{section:"unity-test"\}\)/g)).toHaveLength(1);
    expect(instructions()).not.toContain("AMO_UNITY_RUN_ID");
    await runtime.startSession({ ...input, managedPeer: { startedBy: owner.id, reportTo: owner.id } });
    expect(instructions()).toContain("同卡只读助手");
    expect(instructions()).not.toContain("unity-test");
    expect(instructions()).not.toContain("task_worktree_add_paths");
  });

  it("starts a managed assistant read-only before its first turn and reports to the executor on every turn", async () => {
    http = await startHostServer({ service, token: "ui", mcpToken: "model", mcpIdentities: identities, port: 0 });
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    const card = store.createTask({ title: "实现", workspaceId: alpha.id, managerTaskId: lead.id });
    setTaskExecutionPermission(store, card.id, "workspace-write");
    const owner = await service.tasks.addSession(card.id, { profileId: "p-ds" });
    const tool = amoToolsFor(service, { sessionId: owner.id }).find(t => t.name === "session_start")!;
    const reply = await tool.run({ text: "独立核对", model: "gpt", report: false });
    expect(reply.isError, reply.content[0]!.text).not.toBe(true);
    const result = JSON.parse(reply.content[0]!.text);
    expect(result).toMatchObject({ report: true, permission: "read-only" });
    const helper = store.getSession(result.sessionId)!;
    expect(helper).toMatchObject({ startedBy: owner.id, reportTo: owner.id, options: { permission: "read-only" } });
    expect(userTexts(helper.id)[0]).not.toContain("mailbox_send");
    expect(isManagedPeer(store, helper)).toBe(true);
    const fake = servers.fakes.get("p-gpt")!;
    expect(fake.calls.find(x => x.method === "thread/start")!.params).toMatchObject({
      approvalPolicy: "never", sandbox: "read-only", developerInstructions: expect.stringContaining("同卡只读助手"),
    });
    const reports = () => userTexts(owner.id).filter(t => t.includes(helper.id) && t.includes("这一轮做完了"));
    await until(() => reports().length === 1);
    expect(() => service.sessions.updateSessionOptions(helper.id, { permission: "workspace-write" })).toThrow();
    await service.sessions.updateSessionOptions(helper.id, { model: helper.options.model });
    await service.sessions.sendPeer(owner.id, { sessionId: helper.id, text: "继续核对" });
    await until(() => reports().length === 2);
    const turns = fake.calls.filter(x => x.method === "turn/start");
    expect(turns).toHaveLength(2);
    for (const turn of turns) expect(turn.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } });
    expect(store.getSession(owner.id)?.options.permission).toBe("workspace-write");
    await expect(service.sessions.startPeer(helper.id, { text: "继续分工", forPerson: true })).rejects.toThrow(/不能再开/);
    await expect(service.sessions.fork(helper.id)).rejects.toThrow(/不能创建分支/);
    await expect(service.sessions.terminal(helper.id, false)).rejects.toThrow(/不能交给终端/);
    await until(() => store.getSession(owner.id)?.status === "idle");
    const switched = await service.sessions.switchProfile(helper.id, { profileId: "p-plain" });
    expect(switched.options.permission).toBe("read-only");
    expect((await service.sessions.switchProfile(helper.id, { profileId: "p-gpt" })).options.permission).toBe("read-only");
  });

  it("keeps the managed Bot holder's model without inheriting its file permission", async () => {
    http = await startHostServer({ service, token: "ui", mcpToken: "model", mcpIdentities: identities, port: 0 });
    const lead = store.createTask({ title: "主管", workspaceId: alpha.id, lead: true });
    const card = store.createTask({ title: "持卡执行", workspaceId: alpha.id, managerTaskId: lead.id });
    const bot = service.bots.save({ name: "执行", profileId: "p-ds", purpose: "实现", memory: "", workspaceId: alpha.id, enabled: true });
    setTaskExecutionPermission(store, card.id, "workspace-write");
    saveTaskExecutor(store, card.id, { bot: { id: bot.id, name: bot.name, profileId: bot.profileId }, source: "lead", generation: 1, profileId: bot.profileId, options: { model: "ds-model", permission: "workspace-write" }, prompt: "执行", skills: [] });
    const owner = await service.tasks.addSession(card.id, { profileId: "p-ds" });
    const helper = await service.sessions.startPeer(owner.id, { text: "核对" });
    expect(helper).toMatchObject({ profileId: "p-ds", options: { model: "ds-model", permission: "read-only" }, reportTo: owner.id });
    await until(() => userTexts(owner.id).some(text => text.includes(helper.id)) && store.getSession(owner.id)?.status === "idle");
    await service.sessions.updateSessionOptions(helper.id, { model: "other-model" });
    expect(taskExecutor(store, card.id)?.options).toMatchObject({ model: "ds-model", permission: "workspace-write" });
  });

  it("reserves managed delegation to the owner and leaves the person's independent session alone", async () => {
    http = await startHostServer({ service, token: "ui", mcpToken: "model", mcpIdentities: identities, port: 0 });
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    const card = store.createTask({ title: "执行", workspaceId: alpha.id, managerTaskId: lead.id });
    setTaskExecutionPermission(store, card.id, "workspace-write");
    const owner = await service.tasks.addSession(card.id, { profileId: "p-ds" });
    for (const permission of ["write", "full"]) await expect(service.sessions.startPeer(owner.id, { text: "想修改文件", permission })).rejects.toThrow(/协作子会话只读/);
    expect(store.listSessions({ taskId: card.id })).toHaveLength(1);
    const person = await service.sessions.startPeer(owner.id, { text: "给我单独开一个", forPerson: true });
    expect(person.startedBy).toBeFalsy();
    expect(person.reportTo).toBeFalsy();
    expect(person.options.permission).toBe("workspace-write");
    await expect(service.sessions.startPeer(person.id, { text: "再派" })).rejects.toThrow(/负责会话/);
    await until(() => store.getSession(person.id)?.status === "idle");
  });

  it("allows the owner to submit only after both concurrent assistants' actual inbox reports arrive", async () => {
    http = await startHostServer({ service, token: "ui", mcpToken: "model", mcpIdentities: identities, port: 0 });
    const lead = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
    const card = store.createTask({ title: "运行中", workspaceId: alpha.id, managerTaskId: lead.id });
    setTaskExecutionPermission(store, card.id, "workspace-write");
    const owner = await service.tasks.addSession(card.id, { profileId: "p-ds" });
    service.sessions.inbox.pause(owner.id);
    const submit = amoToolsFor(service, { sessionId: owner.id }).find(t => t.name === "task_submit_result")!;
    const deliver = () => submit.run({ summary: "已整合两份报告", verification: "逐条复核", acceptanceChecks: [{ criterion: "已核实", status: "verified", detail: "两项均通过" }] });
    const peers = await Promise.all(["模型", "权限"].map(text => service.sessions.startPeer(owner.id, { text, model: "gpt" })));
    for (const peer of peers) expect(amoToolsFor(service, { sessionId: peer.id }).every(t => t.readOnly)).toBe(true);
    const reports = () => store.findItems(owner.id, "user", {}).filter(item => item.type === "user" && item.delegationReport);
    await until(() => reports().length === 2 && peers.every(peer => store.getSession(peer.id)?.status === "idle"));
    const observed = await service.sessions.peerWaits.read(owner.id, { sessionIds: peers.map(peer => peer.id), mode: "all" });
    expect(observed.ready).toBe(true);
    expect(observed.sessions).toHaveLength(2);
    expect(reports().every(item => item.type === "user" && item.delivery === "held")).toBe(true);
    const early = await deliver();
    expect(early.isError).toBe(true);
    expect(early.content[0]!.text).toMatch(/尚未送达/);
    expect(service.orchestration.results(card.id)).toHaveLength(0);
    service.sessions.inbox.resume(owner.id);
    await until(() => reports().length === 2 && reports().every(item => item.type === "user" && !item.delivery) && store.getSession(owner.id)?.status === "idle");
    const delivered = await deliver();
    expect(delivered.isError, delivered.content[0]!.text).not.toBe(true);
    expect(service.orchestration.results(card.id)).toMatchObject([{ sessionId: owner.id, state: "submitted" }]);
  }, 15_000);

  it("starts a main session in the caller's task, marked as from it, on the caller's model unless named", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "只改数值表，别动界面", title: "改数值" });
    expect(s).toMatchObject({ taskId: task.id, kind: "main", parentId: null, startedBy: caller.id, profileId: "p-ds", title: "改数值" });
    expect(store.getSession(s.id)?.startedBy).toBe(caller.id);
    const first = userTexts(s.id)[0]!;
    expect(first).toContain("【由本任务的会话「主会话」开启】");
    expect(first).toContain("只改数值表，别动界面");
    expect(first).toContain(`mailbox_send 给会话 ${caller.id}`);
    expect((await service.sessions.startPeer(caller.id, { text: "看看界面", model: "gpt" })).profileId).toBe("p-gpt");
    // permission: the runtime's own option for the level (Codex: read-only, full-auto), never wider than the caller's
    // (10-29); left out, the caller's own (here none was picked: the default it runs on, Codex's 逐条询问).
    expect(s.options.permission).toBe("ask");
    expect((await service.sessions.startPeer(caller.id, { text: "只读看看", permission: "read-only" })).options.permission).toBe("read-only");
    await expect(service.sessions.startPeer(caller.id, { text: "跑一串命令", permission: "full" })).rejects.toThrow(/不能比你宽：permission 用 read-only/);
    store.updateSession(caller.id, { options: { ...store.getSession(caller.id)!.options, permission: "full-auto" } });
    expect((await service.sessions.startPeer(caller.id, { text: "跑一串命令", permission: "full" })).options.permission).toBe("full-auto");
    expect((await service.sessions.startPeer(caller.id, { text: "接着跑" })).options.permission).toBe("full-auto");
    // effort (10-26): one the model the session runs takes, as its CLI names it; any other is refused with the list.
    expect((await service.sessions.startPeer(caller.id, { text: "想深一点", model: "Plain", effort: "HIGH" })).options.effort).toBe("high");
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "Plain", effort: "max" })).rejects.toThrow(/effort 只能是：low, high/);
    // A model its CLI does not know the efforts of (a third-party one): none to pick, as in the workbench.
    await expect(service.sessions.startPeer(caller.id, { text: "x", effort: "high" })).rejects.toThrow(/没有思考强度可选/);
    // A particular model of an account: "<account>/<model>" by id or name; efforts are that model's.
    const slow = await service.sessions.startPeer(caller.id, { text: "慢慢来", model: "Plain/Fake Slow" });
    expect(slow).toMatchObject({ profileId: "p-plain", options: { model: "fake-slow" } });
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "plain/fake-slow", effort: "high" })).rejects.toThrow(/没有思考强度可选/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "Plain/gpt-9" })).rejects.toThrow(/Plain 没有型号 gpt-9/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "nobody" })).rejects.toThrow(/model nobody not found/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", permission: "root" })).rejects.toThrow(/permission must be/);
    // Archiving the caller leaves the sessions it started alone.
    await service.sessions.archive(caller.id);
    expect(store.getSession(s.id)?.archivedAt).toBeNull();
    // No report asked: nothing comes back into the caller.
    await new Promise((r) => setTimeout(r, 300));
    expect(userTexts(caller.id).some((t) => t.includes("这一轮做完了"))).toBe(false);
  });

  const routing = {
    behaviors: [{ id: "b1", key: "review", name: "审查", description: "核对风险" }, { id: "b2", key: "art", name: "绘图", description: "" }],
    groups: [
      { id: "g1", name: "日常", lanes: [{ id: "l1", profileId: "p-plain", model: "fake-slow", behaviorIds: ["b1"] }] },
      { id: "g2", name: "加速", lanes: [{ id: "l2", profileId: "p-fast", model: "fake-model", effort: "low", fast: true, behaviorIds: ["b1"] }] },
    ],
    defaultGroupId: "g1",
  };
  const marked = "请审查 @派工组·加速\n\n" + sessionRoutingRef("派工组·加速", "g2");

  describe("automatic read-only assistants", () => {
    const begin = async (text = "分模块核查") => {
      await service.sessions.sendMessage(caller.id, text + " [[slow]]", [], [], { fromPerson: true });
      await until(() => store.getSession(caller.id)?.status === "running");
    };
    const auto = (text: string) => service.sessions.startPeer(caller.id, { text, automatic: true });

    it("requires a live personal work request, honors the preference and leaves named delegation available", async () => {
      await expect(auto("调查")).rejects.toThrow(/本人发起/);
      await begin();
      service.config.updateSettings({ subagentMode: "manual" });
      await expect(auto("调查")).rejects.toThrow(/不允许主动/);
      const named = await service.sessions.startPeer(caller.id, { text: "按要求审核", model: "gpt" });
      expect(named.profileId).toBe("p-gpt");
      service.config.updateSettings({ subagentMode: "proactive" });
      for (const extra of [{ permission: "full" }, { model: "gpt" }, { fast: true }, { forPerson: true }, { report: false }]) {
        await expect(service.sessions.startPeer(caller.id, { text: "核查", automatic: true, ...extra })).rejects.toThrow(/只读助手/);
      }
      await service.sessions.interrupt(caller.id);
      await expect(auto("停止后")).rejects.toThrow();
    });

    it("selects the routing group, locks the first turn and returns a report without enabling recursive delegation", async () => {
      service.config.updateSettings({ routingConfig: routing });
      await begin(marked);
      await expect(auto("遗漏路线")).rejects.toThrow(/route/);
      const tool = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "session_start")!;
      const result = await tool.run({ automatic: true, text: "独立复核", route: "review" });
      expect(result.isError, result.content[0]!.text).not.toBe(true);
      const receipt = JSON.parse(result.content[0]!.text);
      expect(receipt).toMatchObject({ permission: "read-only", report: true, route: "review", effort: "low", fast: true });
      const child = store.getSession(receipt.sessionId)!;
      expect(child).toMatchObject({ profileId: "p-fast", startedBy: caller.id, reportTo: caller.id, options: { executionMode: "read-only" } });
      expect(servers.fakes.get("p-fast")!.calls.find(c => c.method === "thread/start")!.params).toMatchObject({
        sandbox: "read-only", developerInstructions: expect.stringContaining("自动只读助手"),
      });
      expect(amoToolsFor(service, { sessionId: child.id }).every(t => t.readOnly)).toBe(true);
      await expect(service.sessions.startPeer(child.id, { text: "再次分工" })).rejects.toThrow(/不能再开/);
      await expect(service.sessions.startPeer(child.id, { text: "再分工", automatic: true })).rejects.toThrow(/不允许主动/);
      expect(() => service.sessions.updateSessionOptions(child.id, { permission: "full-auto" })).toThrow();
      await until(() => store.listItems(caller.id).some(i => i.type === "user" && i.delegationReport?.childSessionId === child.id));
      await service.sessions.interrupt(caller.id);
    });

    it.each([4, 10])("admits exactly %i automatic helpers under parallel dispatch", async limit => {
      if (limit !== 4) service.config.updateSettings({ subagentLimit: limit });
      await begin();
      const results = await Promise.allSettled(Array.from({ length: limit + 1 }, (_, i) => auto(`核查模块 ${i} [[slow]]`)));
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(limit);
      expect(results[limit]).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining(`最多主动开启 ${limit} 个`) } });
      await service.sessions.interrupt(caller.id);
    });

    it("counts completed helpers for the same request and uses the new limit on subsequent dispatches", async () => {
      service.config.updateSettings({ subagentLimit: 1 });
      await begin();
      const first = await auto("查订单");
      await until(() => store.latestWorkTurn(first.id)?.state === "completed");
      await expect(auto("查库存")).rejects.toThrow("最多主动开启 1 个");
      service.config.updateSettings({ subagentLimit: 3 });
      const next = await auto("查库存 [[slow]]");
      await until(() => store.getSession(next.id)?.status === "running");
      service.config.updateSettings({ subagentLimit: 1 });
      await expect(auto("查支付")).rejects.toThrow("最多主动开启 1 个");
      expect(store.getSession(next.id)?.status).toBe("running");
      await service.sessions.interrupt(caller.id);
    });

    it("applies the concurrent cap across personal messages and rechecks pending starts when lowered", async () => {
      await begin();
      const first = await auto("查库存 [[slow]]");
      await until(() => store.getSession(first.id)?.status === "running");
      const pending = auto("查订单 [[slow]]");
      service.config.updateSettings({ subagentLimit: 1 });
      await expect(pending).rejects.toThrow("最多主动开启 1 个");
      await begin("再检查一下库存");
      await expect(auto("查库存 [[slow]]")).rejects.toThrow("最多主动开启 1 个");
      service.config.updateSettings({ subagentLimit: 2 });
      const second = await auto("查库存 [[slow]]");
      expect(second.id).not.toBe(first.id);
      await service.sessions.interrupt(caller.id);
    });

    it("reserves before async lookup, deduplicates, and interrupts only the automatic children", async () => {
      service.config.updateSettings({ subagentLimit: 2 });
      await begin();
      const manual = await service.sessions.startPeer(caller.id, { text: "独立安排 [[slow]]" });
      const results = await Promise.allSettled([auto("查订单 [[slow]]"), auto("查订单   [[slow]]"), auto("查库存 [[slow]]"), auto("查支付")]);
      expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "rejected"]);
      const children = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
      await until(() => children.every(s => store.getSession(s.id)?.status === "running"));
      await expect(auto("另一个")).rejects.toThrow(/最多/);
      await service.sessions.interrupt(caller.id);
      await until(() => children.every(s => store.latestWorkTurn(s.id)?.state === "interrupted"));
      expect(store.getSession(manual.id)?.status).toBe("running");
      await service.sessions.interrupt(manual.id);
    });

    it("rechecks the preference during startup and releases the unused slot", async () => {
      await begin();
      const pending = auto("暂停派工 [[slow]]");
      service.config.updateSettings({ subagentMode: "manual" });
      await expect(pending).rejects.toThrow(/不允许主动/);
      service.config.updateSettings({ subagentMode: "proactive" });
      const child = await auto("暂停派工 [[slow]]");
      expect(child.reportTo).toBe(caller.id);
      await service.sessions.interrupt(caller.id);
    });

    it("does not delegate on notification turns, in a managed task or after a parent stop during model selection", async () => {
      await service.sessions.sendMessage(caller.id, "已回传 [[slow]]", [], [], { purpose: "notification" });
      await until(() => store.getSession(caller.id)?.status === "running");
      await expect(auto("收到后再派")).rejects.toThrow(/不允许主动/);
      await service.sessions.interrupt(caller.id);
      await until(() => store.getSession(caller.id)?.status === "idle");
      await begin();
      const pending = auto("中途停止");
      const stopped = service.sessions.interrupt(caller.id);
      await expect(pending).rejects.toThrow(/不允许主动|已停止|本人发起/);
      await stopped;
      expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
      const lead = store.createTask({ title: "主控", workspaceId: alpha.id, lead: true });
      store.updateTask(task.id, { managerTaskId: lead.id });
      await expect(auto("受管任务")).rejects.toThrow(/不允许主动/);
    });
  });

  it("queries and starts on the delivered message's group, with full model, effort, Fast and permission checks", async () => {
    service.config.updateSettings({ routingConfig: routing });
    const { session, task: created } = await service.tasks.createTask({ workspaceId: alpha.id, firstSession: { profileId: "p-ds", text: marked } });
    expect(created.title).toBe("请审查 @派工组·加速");
    expect(store.getSession(session!.id)?.title).toBe(created.title);
    const id = session!.id;
    expect(roleCard(service, id)).toContain("session_routes");
    const tools = amoToolsFor(service, { sessionId: id });
    const catalog = await tools.find(t => t.name === "task_plan_models")!.run({ profile: "p-fast" });
    expect(JSON.parse(catalog.content[0]!.text).models).toContainEqual(expect.objectContaining({ model: "p-fast/fake-model", isDefault: true, supportsFast: true }));
    const query = tools.find(t => t.name === "session_routes")!;
    expect(query.readOnly).toBe(true);
    const result = await query.run({});
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ group: { id: "g2" }, routes: [
      { route: "review", description: "核对风险", profileId: "p-fast", model: "fake-model", effort: "low", fast: true, available: true },
      { route: "fallback", profileId: "p-fast" },
    ] });
    await expect(service.sessions.startPeer(id, { text: "越权", route: "review", permission: "full" })).rejects.toThrow(/不能比你宽/);
    const receipt = await tools.find(t => t.name === "session_start")!.run({ text: "核对风险", route: "review", permission: "read-only" });
    const started = JSON.parse(receipt.content[0]!.text);
    expect(started).toMatchObject({ route: "review", model: "Fast/fake-model", effort: "low", fast: true, permission: "read-only" });
    const peer = store.getSession(started.sessionId)!;
    expect(peer).toMatchObject({ taskId: session!.taskId, startedBy: id, options: { model: "fake-model", effort: "low", fast: true, permission: "read-only" } });
    expect(roleCard(service, peer.id)).toContain("session_routes");
    expect(service.sessions.peerRoutes(peer.id).group?.id).toBe("g1");
    const next = await service.sessions.startPeer(peer.id, { text: "只读", route: "fallback" });
    expect(next).toMatchObject({ profileId: "p-plain", startedBy: peer.id, options: { model: "fake-slow", permission: "read-only" } });
    expect(store.getTask(session!.taskId!)?.routingGroupId).toBeFalsy();
  });

  it("does not let waiting inputs switch groups, old selections stick or a deleted mention silently fall back", async () => {
    service.config.updateSettings({ routingConfig: routing });
    const append = (id: string, text: string, delivery?: "held") => store.appendItem({ type: "user", id, text, delivery, sessionId: caller.id, createdAt: new Date().toISOString() });
    const earlier = append("earlier", marked, "held");
    append("immediate", "这条先发");
    expect(service.sessions.peerRoutes(caller.id).group?.id).toBe("g1");
    if (earlier.type === "user") store.replaceItem({ ...earlier, delivery: undefined });
    expect(service.sessions.peerRoutes(caller.id).group?.id).toBe("g2");
    append("waiting", "排在下一轮", "held");
    expect(service.sessions.peerRoutes(caller.id).group?.id).toBe("g2");
    service.config.updateSettings({ routingConfig: { ...routing, groups: routing.groups.slice(0, 1) } });
    expect(() => service.sessions.peerRoutes(caller.id)).toThrow(/已删除/);
    await expect(service.sessions.startPeer(caller.id, { text: "核查", route: "review" })).rejects.toThrow(/已删除/);
    append("plain", "接下来走默认");
    expect(service.sessions.peerRoutes(caller.id).group?.id).toBe("g1");
  });

  it("keeps a named review visible in the session tree with a return address despite a different default route", async () => {
    service.config.updateSettings({ routingConfig: routing });
    const tools = amoToolsFor(service, { sessionId: caller.id });
    const start = tools.find(t => t.name === "session_start")!;
    expect(start.description).toContain("使用 Codex 进行审核");
    const receipt = await start.run({ model: "GPT", text: "独立审核改动", report: true, permission: "read-only" });
    const review = JSON.parse(receipt.content[0]!.text);
    expect(review).toMatchObject({ report: true, permission: "read-only" });
    expect(store.getSession(review.sessionId)).toMatchObject({ profileId: "p-gpt", startedBy: caller.id, reportTo: caller.id });
    const tree = await tools.find(t => t.name === "session_tree")!.run({ taskId: task.id });
    // AMO peers use startedBy. The nested children field is for native branches and subagents.
    expect(JSON.parse(tree.content[0]!.text).sessions).toContainEqual(expect.objectContaining({ id: review.sessionId, startedBy: caller.id }));
    await until(() => userTexts(caller.id).some(text => text.includes(review.sessionId) && text.includes("这一轮做完了")));
  });

  it("starts a named channel or model outside the default group without changing subsequent routing", async () => {
    service.config.updateSettings({ routingConfig: routing, modelPrefs: { "p-fast": { model: "fake-slow", fast: true } } });
    const peer = await service.sessions.startPeer(caller.id, { text: "独立评估", model: " gpt ", report: true });
    expect(peer).toMatchObject({ profileId: "p-gpt", startedBy: caller.id, reportTo: caller.id });
    const specific = await service.sessions.startPeer(caller.id, { text: "复核", model: "p-fast/fake-model", effort: "high", fast: false });
    expect(specific).toMatchObject({ profileId: "p-fast", options: { model: "fake-model", effort: "high", fast: false } });
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "Plain/retired" })).rejects.toThrow(/没有型号/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "Offline" })).rejects.toThrow(/当前不可用.*离线/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "GPT", permission: "full" })).rejects.toThrow(/不能比你宽/);
    expect((await service.sessions.startPeer(caller.id, { text: "按组复核", route: "review" })).profileId).toBe("p-plain");
  });

  it("uses a named model independently of a mentioned group even if the group was removed", async () => {
    service.config.updateSettings({ routingConfig: routing });
    store.appendItem({ type: "user", id: "mention", text: marked, sessionId: caller.id, createdAt: new Date().toISOString() });
    const direct = await service.sessions.startPeer(caller.id, { text: "单独核查", model: "Plain" });
    expect(direct.profileId).toBe("p-plain");
    expect(direct.options.fast).toBeUndefined();
    expect(direct.options.effort).toBeUndefined();
    expect(service.sessions.peerRoutes(caller.id).group?.id).toBe("g2");
    service.config.updateSettings({ routingConfig: { ...routing, groups: routing.groups.slice(0, 1) } });
    expect((await service.sessions.startPeer(caller.id, { text: "独立评估", model: "GPT" })).profileId).toBe("p-gpt");
  });

  it("requires a route unless a model is named, never mixes both or appoints a Bot", async () => {
    const bot = service.bots.save({ name: "画师", purpose: "画图", memory: "", workspaceId: null, profileId: "p-plain", model: null, enabled: true });
    service.config.updateSettings({ routingConfig: { ...routing, groups: [{ ...routing.groups[0]!, botRoutes: [{ behaviorId: "b2", botId: bot.id }] }] } });
    expect(service.sessions.peerRoutes(caller.id).routes).toContainEqual(expect.objectContaining({ route: "art", available: false }));
    for (const args of [{ model: "GPT" }, { effort: "high" }, { fast: false }]) {
      await expect(service.sessions.startPeer(caller.id, { text: "x", route: "review", ...args })).rejects.toThrow(/不要指定/);
    }
    await expect(service.sessions.startPeer(caller.id, { text: "x" })).rejects.toThrow(/须指定 route/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "  " })).rejects.toThrow(/须指定 route/);
    for (const args of [{ effort: "high" }, { fast: false }]) {
      await expect(service.sessions.startPeer(caller.id, { text: "x", ...args })).rejects.toThrow(/不要指定/);
    }
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "typo" })).rejects.toThrow(/不包含路线/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "art" })).rejects.toThrow(/Bot 持卡/);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
  });

  it("pins a lane default explicitly, applies Fast false and catches invalid catalog choices", async () => {
    const lane = routing.groups[1]!.lanes[0]!;
    const use = (override: object) => service.config.updateSettings({
      modelPrefs: { "p-fast": { model: "fake-slow", fast: true } },
      routingConfig: { ...routing, groups: [{ ...routing.groups[0]!, lanes: [{ ...lane, fast: false, ...override }] }] },
    });
    use({});
    const peer = await service.sessions.startPeer(caller.id, { text: "默认不加速", route: "review" });
    expect(peer.options).toMatchObject({ model: "fake-model", effort: "low", fast: false });
    use({ model: "fake-slow", effort: null, fast: true });
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "review" })).rejects.toThrow(/没有 Fast/);
    use({ effort: "unsupported" });
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "review" })).rejects.toThrow(/effort 只能是/);
    use({ model: "retired" });
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "review" })).rejects.toThrow(/没有可用型号/);
  });

  it("ignores old notes and stored setups and keeps direct model calls without a default group", async () => {
    const legacy = JSON.stringify([{ name: "旧", profileId: "p-plain", model: null, note: "旧用法", effort: "low", permission: "full" }]);
    store.setKv("settings:subsession-notes", legacy);
    store.setKv("subsession-setup:" + caller.id, legacy);
    service.config.updateSettings({ routingConfig: { ...routing, defaultGroupId: null } });
    expect(service.sessions.peerRoutes(caller.id).group).toBeNull();
    expect(roleCard(service, caller.id)).not.toContain("旧用法");
    await expect(service.sessions.startPeer(caller.id, { text: "x", route: "review" })).rejects.toThrow(/没有指定或默认派工组/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "Plain", fast: true })).rejects.toThrow(/没有 Fast/);
    const peer = await service.sessions.startPeer(caller.id, { text: "x", model: "Plain" });
    expect(peer.options.permission).toBe("ask");
    expect(peer.options.effort).not.toBe("low");
    expect(store.getKv("settings:subsession-notes")?.value).toBe(legacy);
    const start = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "session_start")!;
    expect(start.inputSchema).not.toHaveProperty("setup");
    expect((await start.run({ text: "旧请求", setup: "旧" })).isError).toBe(true);
  });

  it("forPerson: a session the person works in, beside the caller rather than under it, not reporting back (2026-10-26)", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "拳套的问题人来处理，背景如下……", title: "拳套", forPerson: true });
    expect(s).toMatchObject({ taskId: task.id, kind: "main", parentId: null, title: "拳套" });
    expect(store.getSession(s.id)?.startedBy ?? null).toBeNull();
    expect(store.getSession(s.id)?.reportTo ?? null).toBeNull();
    const first = userTexts(s.id)[0]!;
    expect(first).toContain("应人的要求开启：人会在这里和你一起推进");
    expect(first).toContain(`mailbox_send 给会话 ${caller.id}`);
    await expect(service.sessions.startPeer(caller.id, { text: "x", forPerson: true, report: true })).rejects.toThrow(/去掉 report/);
  });

  it("runs in another project when asked (by name or path), still a session of the task, and says where it works", async () => {
    mkdirSync(join(root, "beta"));
    const beta = store.addWorkspace({ path: join(root, "beta"), name: "beta" });
    const byName = await service.sessions.startPeer(caller.id, { text: "看 beta 的提交", workspace: "beta" });
    expect(byName).toMatchObject({ taskId: task.id, workspaceId: beta.id, startedBy: caller.id });
    expect(userTexts(byName.id)[0]).toContain(`你在项目「beta」的文件夹 ${beta.path} 里工作`);
    expect((await service.sessions.startPeer(caller.id, { text: "再看", workspace: `${beta.path}\\` })).workspaceId).toBe(beta.id);
    // Its own project: no note.
    expect(userTexts((await service.sessions.startPeer(caller.id, { text: "本项目", workspace: "alpha" })).id)[0]).not.toContain("里工作，和任务本身的项目不同");
    await expect(service.sessions.startPeer(caller.id, { text: "x", workspace: "nope" })).rejects.toThrow(/project nope not found/);
  });

  describe("switching the current session to a new worktree", () => {
    function git(cwd: string, ...args: string[]) {
      return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
        { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    }

    beforeEach(() => {
      git(alpha.path, "init", "-b", "main");
      writeFileSync(join(alpha.path, "AGENTS.md"), "# Fixture instructions\n");
      writeFileSync(join(alpha.path, "README.md"), "# Fixture\n");
      git(alpha.path, "add", ".");
      git(alpha.path, "commit", "-m", "initial");
      git(alpha.path, "switch", "-c", "release/feature");
      mkdirSync(join(alpha.path, "content"));
      writeFileSync(join(alpha.path, "content", "branch-only.txt"), "content from release/feature\n");
      writeFileSync(join(alpha.path, "content", "unreferenced.txt"), "other content from release/feature\n");
      git(alpha.path, "add", ".");
      git(alpha.path, "commit", "-m", "feature");
      git(alpha.path, "switch", "main");
      writeFileSync(join(alpha.path, "README.md"), "# Uncommitted original changes\n");
      store.updateTask(task.id, { column: "doing" });
    });

    it.each(["sparse", "full"] as const)("continues the same thread in a %s checkout and sends queued input there", async (checkout) => {
      let catalog: Promise<string[]> | undefined;
      const hold = identities.holdForWorktreeSwitch.bind(identities);
      vi.spyOn(identities, "holdForWorktreeSwitch").mockImplementation(id => {
        const finish = hold(id);
        catalog = identities.catalogReady(identities.boundToken(id))?.then(() => amoToolsFor(service, { sessionId: id }).map(tool => tool.name));
        return finish;
      });
      await service.sessions.sendMessage(caller.id, "[[busy: 1200]]");
      await until(() => store.getSession(caller.id)?.status === "running");
      const start = amoToolsFor(service, { sessionId: caller.id }).find((tool) => tool.name === "session_switch_worktree")!;
      const result = await start.run({ branch: "release/feature", checkout, paths: ["content/branch-only.txt"] });
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      const receipt = JSON.parse(result.content[0]!.text);
      expect(receipt).toMatchObject({ sessionId: caller.id, branch: "release/feature", checkout, status: "pending" });
      expect(store.getSession(caller.id)?.cwd).toBe(caller.cwd);
      expect(recordedWorktrees(store)).toEqual([]);
      expect(await service.sessions.sendMessage(caller.id, "继续任务", [], [], { fromPerson: true })).toEqual({ mode: "queue" });
      const fake = servers.fakes.get(caller.profileId)!;
      await until(() => fake.calls.filter((call) => call.method === "turn/start").length === 2);
      const session = store.getSession(caller.id)!;
      expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
      expect(session).toMatchObject({ id: caller.id, runtimeRef: caller.runtimeRef, taskId: task.id, workspaceId: alpha.id, kind: "main", options: caller.options });
      const cwd = session.cwd!;
      expect(cwd).not.toBe(alpha.path);
      expect(fake.calls.filter((call) => call.method === "turn/start").at(-1)?.params).toMatchObject({ threadId: caller.runtimeRef, cwd });
      expect(fake.calls.filter((call) => call.method === "thread/start")).toHaveLength(1);
      expect(fake.calls.filter((call) => call.method === "thread/resume").map((call) => call.params)).toContainEqual(expect.objectContaining({ cwd }));
      expect(userTexts(caller.id)).toContain("[[busy: 1200]]");
      expect(git(cwd, "rev-parse", "HEAD")).toBe(git(alpha.path, "rev-parse", "refs/heads/release/feature"));
      expect(git(alpha.path, "branch", "--show-current")).toBe("main");
      expect(git(alpha.path, "status", "--porcelain")).toBe("M README.md");
      expect(existsSync(join(cwd, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(cwd, "content", "branch-only.txt"))).toBe(true);
      expect(existsSync(join(cwd, "content", "unreferenced.txt"))).toBe(checkout === "full");
      expect(recordedWorktrees(store).map(({ record }) => record)).toMatchObject([{ cwd, taskId: task.id, workspaceId: alpha.id, kind: "fork" }]);
      const prompt = sessionWorktreeInstructions(store, task.id, cwd);
      expect(catalog).toBeDefined();
      expect((await catalog)!.includes("task_worktree_add_paths")).toBe(checkout === "sparse");
      if (checkout === "sparse") expect(prompt).toContain("task_worktree_add_paths");
      else expect(prompt).not.toContain("task_worktree_add_paths");
      // The session started without a stored prompt: the switched thread keeps its role card and holds the rule once.
      const resumed = fake.calls.filter((call) => call.method === "thread/resume" && (call.params as { cwd?: string }).cwd === cwd).at(-1)!.params as { developerInstructions: string };
      expect(resumed.developerInstructions).toContain("你在 AMO Studio 里的角色");
      expect(resumed.developerInstructions.split("工作树约束：")).toHaveLength(2);
      expect(resumed.developerInstructions).toContain(prompt);
    }, 15000);

    it("gives a native turn fork the project policy and scoped tools during thread creation", async () => {
      writeWorktreeSettings(store, { startFromRemote: false, projects: { [alpha.id]: { checkoutMode: "sparse", sparsePolicy: { alwaysInclude: ["content/branch-only.txt"] } } } });
      await service.sessions.sendMessage(caller.id, "准备分支");
      await until(() => store.findItems(caller.id, "turn").some(item => item.type === "turn" && item.state === "completed"));
      const turn = store.findItems(caller.id, "turn").find(item => item.type === "turn" && item.state === "completed")!;
      const fork = await service.sessions.fork(caller.id, undefined, { turnItemId: turn.id, branch: "release/feature", newWorktree: true });
      expect(existsSync(join(fork.cwd!, "content", "branch-only.txt"))).toBe(true);
      expect(existsSync(join(fork.cwd!, "content", "unreferenced.txt"))).toBe(false);
      const start = servers.fakes.get(caller.profileId)!.calls.find(call => call.method === "thread/fork")!.params as { developerInstructions: string };
      expect(start.developerInstructions).toContain("task_worktree_add_paths");
      expect(amoToolsFor(service, { sessionId: fork.id }).some(t => t.name === "task_worktree_add_paths")).toBe(true);
      expect(amoToolsFor(service, { sessionId: caller.id }).some(t => t.name === "task_worktree_add_paths")).toBe(false);
    }, 20_000);

    it("requires an explicit checkout type and branch before creating anything", async () => {
      await expect(service.sessions.queueWorktreeSwitch(caller.id, { branch: "release/feature" })).rejects.toThrow(/问用户要稀疏树还是全量树/);
      await expect(service.sessions.queueWorktreeSwitch(caller.id, { checkout: "full" })).rejects.toThrow(/哪个本地分支/);
      await expect(service.sessions.queueWorktreeSwitch(caller.id, { branch: "unknown", checkout: "full" })).rejects.toThrow(/本地分支已不存在/);
      expect(git(alpha.path, "worktree", "list", "--porcelain")).not.toContain("-amo-");
      expect(recordedWorktrees(store)).toEqual([]);
      expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
    });

    it("keeps the old directory and pauses queued input when an attached client prevents native reload", async () => {
      await service.sessions.sendMessage(caller.id, "初始上下文");
      await until(() => store.getSession(caller.id)?.status === "idle" && store.findItems(caller.id, "agent").length > 0);
      const fake = servers.fakes.get(caller.profileId)!;
      const secondClient = await CodexRpcClient.connect({ url: fake.url, token: fake.token });
      try {
        await secondClient.request("thread/resume", { threadId: caller.runtimeRef! });
        await service.sessions.queueWorktreeSwitch(caller.id, { branch: "release/feature", checkout: "sparse" });
        expect(await service.sessions.sendMessage(caller.id, "继续任务", [], [], { fromPerson: true })).toEqual({ mode: "queue" });
        await until(() => store.findItems(caller.id, "notice").some((item) => item.type === "notice" && item.message.includes("工作树切换失败")));
        expect(service.sessions.inbox.systemPauseReason(caller.id)).toContain("工作树切换失败");
      } finally {
        secondClient.close();
      }
      expect(store.getSession(caller.id)?.cwd).toBe(caller.cwd);
      expect(store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + caller.id)).toBeUndefined();
      expect(fake.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
      expect(git(alpha.path, "worktree", "list", "--porcelain")).not.toContain("-amo-");
      expect(recordedWorktrees(store)).toEqual([]);
    }, 15000);

    it("keeps an isolated verification conversation in the assigned directory for both fork and switch", async () => {
      registerIsolatedOrderTask(store, task.id, "verification-root", alpha.path);
      const now = new Date().toISOString();
      const done = store.appendItem({ id: "i-verify", sessionId: caller.id, createdAt: now, type: "turn", turnId: "turn-verify", state: "completed", startedAt: now });
      const before = git(alpha.path, "worktree", "list", "--porcelain");
      expect((await service.sessions.forkOptions(caller.id)).git).toBeNull();
      await expect(service.sessions.fork(caller.id, undefined, { newWorktree: true, turnItemId: done.id })).rejects.toThrow(/已分配的执行目录/);
      await expect(service.sessions.queueWorktreeSwitch(caller.id, { branch: "main", checkout: "full" })).rejects.toThrow(/已分配的执行目录/);
      expect(git(alpha.path, "worktree", "list", "--porcelain")).toBe(before);
      expect(recordedWorktrees(store)).toEqual([]);
    });

    it("checks the checkout policy again when a lead takes over during the model lookup", async () => {
      const options = await service.sessions.forkOptions(caller.id);
      expect(options.git?.branch).toBe("main");
      const before = git(alpha.path, "worktree", "list", "--porcelain");
      const now = new Date().toISOString();
      const done = store.appendItem({ id: "i-fork", sessionId: caller.id, createdAt: now, type: "turn", turnId: "turn-fork", state: "completed", startedAt: now });
      const choices = vi.spyOn(service.config, "choices").mockImplementationOnce(async (profileId) => {
        const lead = store.createTask({ title: "新主控", workspaceId: alpha.id, lead: true });
        store.updateTask(task.id, { managerTaskId: lead.id });
        enableLeadTree(store, lead.id);
        return { profileId, defaultPermission: "", permissions: [], source: "builtin", models: [] };
      });
      try {
        await expect(service.sessions.fork(caller.id, undefined, { newWorktree: true, turnItemId: done.id, options: { fast: false } })).rejects.toThrow(/总主控的执行树/);
        expect(choices).toHaveBeenCalledOnce();
        expect((await service.sessions.forkOptions(caller.id)).git).toBeNull();
        expect(git(alpha.path, "worktree", "list", "--porcelain")).toBe(before);
        expect(recordedWorktrees(store)).toEqual([]);
      } finally {
        choices.mockRestore();
      }
    });

    it("keeps a worker in its lead's assigned checkout", async () => {
      const lead = store.createTask({ title: "总主控", workspaceId: alpha.id, lead: true });
      store.updateTask(task.id, { managerTaskId: lead.id });
      enableLeadTree(store, lead.id);
      await expect(service.sessions.queueWorktreeSwitch(caller.id, { branch: "release/feature", checkout: "full" })).rejects.toThrow(/总主控的执行树/);
      expect(recordedWorktrees(store)).toEqual([]);
    });
  });

  it("keeps original assignments and follow-ups available across restart while sending only marked background once", async () => {
    const body = "检查重试逻辑\n【日志】\n" + "测试样本".repeat(1800) + "\n\n【边界】\n用户未授权推送。";
    const peer = await service.sessions.startPeer(caller.id, { text: body, title: "只读检查" });
    await until(() => store.getSession(peer.id)?.status === "idle");
    const send = async () => {
      await service.sessions.sendPeer(caller.id, { sessionId: peer.id, text: body });
      await until(() => store.getSession(peer.id)?.status === "idle");
    };
    await send(); await send();
    const received = store.findItems(peer.id, "user");
    expect(received).toHaveLength(3);
    for (const row of received) {
      if (row.type !== "user") throw new Error("expected inbox input");
      expect(row.text).toContain("用户未授权推送");
      expect(row.text).toContain("task_read_reply");
      expect(row.text).not.toContain(body);
      expect(() => service.orchestration.readReply(caller.id, row.id)).toThrow();
    }
    expect(received[2]).toMatchObject({ text: expect.stringContaining("背景同前") });
    const first = received[0]!, text = service.orchestration.readReply(peer.id, first.id);
    expect(text.nextOffset).toBe(6000);
    const restored = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { commonDir: join(root, "common") });
    try {
      const tail = restored.orchestration.readReply(peer.id, first.id, 6000);
      expect(text.text + tail.text).toContain(body);
      const sent = servers.fakes.get("p-ds")!.calls.filter(c => c.method === "turn/start" && (c.params as { threadId: string }).threadId === peer.runtimeRef);
      expect(sent).toHaveLength(3);
      const chars = sent.reduce((n, c) => n + (c.params as { input: { text: string }[] }).input.reduce((sum, x) => sum + (x.text?.length ?? 0), 0), 0);
      const stats = (await restored.stats.tokens()).communication!;
      if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ originalChars: stats.totals.originalChars, chars, readChars: stats.totals.readChars, turns: stats.turns.linked });
      expect(stats.totals).toMatchObject({ delivered: 3, reads: 2, repeated: 1, readChars: text.length });
      expect(chars + stats.totals.readChars).toBeLessThan(stats.totals.originalChars / 2);
    } finally { await restored.stopWorkflows(); }
  }, 15_000);

  it("forwards a helper reply to exactly the sibling selected by the initiator without copying it", async () => {
    const source = await service.sessions.startPeer(caller.id, { text: "原始核查材料".repeat(230), report: true });
    await until(() => userTexts(caller.id).some(t => t.includes(source.id)) && store.getSession(caller.id)?.status === "idle");
    const [reply] = store.findItems(source.id, "agent", {}, { newest: true, limit: 1 });
    const target = await service.sessions.startPeer(caller.id, { text: "等待补充" });
    await until(() => store.getSession(target.id)?.status === "idle");
    const send = amoToolsFor(service, { sessionId: caller.id }).find(t => t.name === "session_send")!;
    const args = { sessionId: target.id, text: "只核查第二段", replyItemId: reply!.id };
    expect((await send.run({ ...args, replyItemId: store.findItems(source.id, "user")[0]!.id })).isError).toBe(true);
    expect((await send.run(args)).isError).not.toBe(true);
    await until(() => store.getSession(target.id)?.status === "idle");
    const [received] = store.findItems(target.id, "user", { "replyRef.itemId": reply!.id });
    expect(received).toMatchObject({ text: expect.stringContaining("只核查第二段") });
    expect(received?.type === "user" && received.text).not.toContain("原始核查材料");
    const text = reply?.type === "agent" ? reply.markdown : "";
    expect(service.orchestration.readReply(target.id, received!.id, 50, 10).text).toBe(text.slice(50, 60));
    expect(() => service.orchestration.readReply(source.id, received!.id)).toThrow();
    store.archiveSubtree(source.id);
    expect(() => service.orchestration.readReply(target.id, received!.id)).toThrow();
  });

  it("with report, the new session's first finished turn comes back into the caller's conversation", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "数一下有几张表", report: true });
    expect(userTexts(s.id)[0]).toContain("你最后的回复会自动转给它");
    await until(() => userTexts(caller.id).some((t) => t.includes(`（${s.id}）这一轮做完了`)));
    const report = userTexts(caller.id).find((t) => t.includes("这一轮做完了"))!;
    // The fake app-server answers with its own text; whatever it is, the report carries the reply.
    const [reply] = store.findItems(s.id, "agent", {}, { newest: true, limit: 1 });
    expect(reply && reply.type === "agent" && report.includes(reply.markdown.trim().slice(0, 20))).toBe(true);
    // Once only.
    await new Promise((r) => setTimeout(r, 300));
    expect(userTexts(caller.id).filter((t) => t.includes("这一轮做完了"))).toHaveLength(1);
  });

  it("rechecks a fast turn when the title is saved before the final session event arrives", async () => {
    // Keep the real caller/report registration. Only control when the child's first turn ends.
    const send = vi.spyOn(service.sessions, "sendMessage").mockResolvedValueOnce({ mode: "start" });
    const rename = vi.spyOn(service.sessions, "renameSession").mockImplementationOnce(async (sessionId, title) => {
      const now = new Date().toISOString();
      store.appendItem({ id: "i-fast", sessionId, createdAt: now, type: "turn", turnId: "fast", state: "completed", startedAt: now });
      return store.updateSession(sessionId, { status: "idle", title: String(title) });
    });
    try {
      const child = await service.sessions.startPeer(caller.id, { text: "核对", title: "快速核对", report: true });
      expect(send.mock.calls[0]?.[0]).toBe(child.id);
      const id = `i-delegation-report-${child.id}-fast`;
      expect(store.getKv("report-turn:" + child.id)?.value).toBe("i-fast");
      expect(store.getItem(id)).toMatchObject({ sessionId: caller.id, type: "user", text: expect.stringContaining("「快速核对」"),
        messagePurpose: "notification", delegationReport: { childSessionId: child.id, turnId: "fast", outcome: "completed" } });
      service.publish({ type: "session.upserted", session: child });
      // The caller starts idle too. Wait for this particular row and the fake runtime's reply before closing the store.
      await until(() => {
        const row = store.getItem(id);
        return row?.type === "user" && row.delivery === undefined && store.getSession(caller.id)?.status === "idle" &&
          store.findItems(caller.id, "agent").some((item) => item.type === "agent" && item.markdown.includes(child.id));
      });
      expect(userTexts(caller.id).filter(t => t.includes(child.id))).toHaveLength(1);
      expect(store.listMail({ sessionId: caller.id })).toHaveLength(0);
    } finally {
      send.mockRestore();
      rename.mockRestore();
    }
  });

  it("falls back to one unread report when the caller was archived, even after a repeated session update", async () => {
    const child = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    store.setSessionStartedBy(child.id, caller.id);
    store.setSessionReportTo(child.id, caller.id);
    store.updateSession(caller.id, { writer: "archived" });
    const now = new Date().toISOString();
    const turn = store.appendItem({ id: "i-report", sessionId: child.id, createdAt: now, type: "turn", turnId: "turn-report", state: "failed", error: "未能完成", startedAt: now });
    const session = store.updateSession(child.id, { status: "error", title: "核对目录" });
    const mail = () => store.listMail({ sessionId: caller.id });
    service.publish({ type: "session.upserted", session });
    await until(() => mail().length === 1);
    service.publish({ type: "session.upserted", session });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(store.getKv(`report-turn:${child.id}`)?.value).toBe(turn.id);
    expect(mail()).toMatchObject([{ fromSessionId: child.id, fromTaskId: task.id, to: { kind: "session", sessionId: caller.id },
      state: "unread", text: `【你开的会话「核对目录」（${child.id}）出错停下了】\n未能完成` }]);
    expect(store.getItem(`i-delegation-report-${child.id}-turn-report`)).toBeUndefined();
  });

  it("reports every turn that ends: stopped by the person is not done; the turn that finishes reports its reply; mail already left gets one line", async () => {
    const reports = (s: Session) => userTexts(caller.id).filter((t) => t.includes(`（${s.id}）`));
    const s = await service.sessions.startPeer(caller.id, { text: "[[slow]]", report: true });
    expect(store.getSession(s.id)?.reportTo).toBe(caller.id);
    await until(() => store.getSession(s.id)?.status === "running");
    await service.sessions.interrupt(s.id);
    await until(() => reports(s).length === 1);
    expect(reports(s)[0]).toContain("被人停下了，还没有结论");
    expect(reports(s)[0]).not.toContain("做完了");

    await service.sessions.sendMessage(s.id, "接着做完");
    await until(() => reports(s).length === 2);
    expect(reports(s)[1]).toContain("这一轮做完了");
    expect(reports(s)[1]).toContain("FAKE: 接着做完");

    // A turn in which it left the caller mail: the report is one line, not the reply again.
    await service.sessions.sendMessage(s.id, "[[slow]]");
    await until(() => store.getSession(s.id)?.status === "running");
    service.collab.sendMail(s.id, { kind: "session", sessionId: caller.id }, "结论：3 张表");
    await until(() => reports(s).length === 3);
    expect(reports(s)[2]).toContain("它已经用留言把结果发给你");
    expect(reports(s)[2]).not.toContain("slow slow");
    // No turn is told twice, whatever else changes on the session.
    await service.sessions.renameSession(s.id, "改个名");
    await new Promise((r) => setTimeout(r, 300));
    expect(reports(s)).toHaveLength(3);
    // A whole [[slow]] turn is 3 s, and since the inbox (2026-11-04) each report waits for the caller's own turn to end:
    // about 5.1 s alone, over vitest's 5 s (the release's unit run stopped on it).
  }, 15_000);

  it("permission across CLIs (10-29): Claude's write is 帮我审批, the caller's own when left out, never wider than it", () => {
    const claude = { permissions: CLAUDE_PERMISSIONS, defaultPermission: "default" };
    const auto = { runtime: "claude" as const, permission: "auto" };
    // A Claude session started with write by one on 帮我审批 asked about every command (自动接受编辑): now 帮我审批.
    expect(peerPermission(auto, "claude", "write", claude)).toBe("auto");
    expect(peerPermission(auto, "claude", null, claude)).toBe("auto");
    expect(peerPermission(auto, "claude", "read-only", claude)).toBe("plan");
    expect(() => peerPermission(auto, "claude", "full", claude)).toThrow(/不能比你宽：permission 用 read-only 或 write/);
    // No classifier on another endpoint (GLM…): write is 自动接受编辑.
    const glm = { permissions: CLAUDE_PERMISSIONS.map((p) => (p.id === "auto" ? { ...p, unavailable: "x" } : p)), defaultPermission: "default" };
    expect(peerPermission(auto, "claude", null, glm)).toBe("acceptEdits");
    expect(peerPermission({ runtime: "claude", permission: "acceptEdits" }, "claude", "write", glm)).toBe("acceptEdits");
    // The same CLI goes by order: a caller on 自动接受编辑 cannot start one on 帮我审批.
    expect(() => peerPermission({ runtime: "claude", permission: "acceptEdits" }, "claude", "write", claude)).toThrow(/不能比你宽/);
    // Another CLI: its default, unless wider than the caller's level (a read-only caller starts read-only ones).
    const codex = { permissions: [], defaultPermission: "ask" };
    expect(peerPermission(auto, "codex", null, codex)).toBeUndefined();
    expect(peerPermission({ runtime: "claude", permission: "plan" }, "codex", null, codex)).toBe("read-only");
    expect(peerPermission({ runtime: "claude", permission: "bypassPermissions" }, "dsh", "full", null)).toBe("full-access");
    expect(() => peerPermission(auto, "dsh", "full", null)).toThrow(/不能比你宽/);
    // No caller to go by (a remote one): the level as asked, or the model's default.
    expect(peerPermission(null, "claude", "full", claude)).toBe("bypassPermissions");
    expect(peerPermission(null, "claude", null, claude)).toBeUndefined();
  });

  it("refuses subagents, topic sessions, archived tasks, an unknown model and an empty message", async () => {
    const sub = store.createSession({ taskId: task.id, topicId: null, parentId: caller.id, kind: "sub", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-sub" });
    await expect(service.sessions.startPeer(sub.id, { text: "x" })).rejects.toThrow(/子 agent/);
    const topic = service.topics.createTopic({ title: "迁移" });
    const topicSession = store.createSession({ taskId: null, topicId: topic.id, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", writer: "workbench", runtimeRef: "thr-topic" });
    await expect(service.sessions.startPeer(topicSession.id, { text: "x" })).rejects.toThrow(/专题会话/);
    await expect(service.sessions.startPeer(caller.id, { text: " " })).rejects.toThrow(/text/);
    await expect(service.sessions.startPeer(caller.id, { text: "x", model: "nope" })).rejects.toThrow(/model nope not found/);
    await service.tasks.archiveTask(task.id);
    await expect(service.sessions.startPeer(caller.id, { text: "x" })).rejects.toThrow(/归档/);
  });
});

// 收会话 (session_archive, 2026-11-01, 问题 #6): what a session started it can archive again; nothing else.
// 续发 (session_send, 2026-11-01): what a session started it can tell more; one in a turn gets it after the turn.
describe("session_send (续发)", () => {
  it("sends into a session the caller started, marked as from it; refuses itself, the person's, another's, forPerson and archived ones", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "阶段 1：只改数值表" });
    await until(() => store.getSession(s.id)?.status === "idle");
    const sent = await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 2：再加一列" });
    expect(sent).toMatchObject({ delivered: true, waiting: 0 });
    await until(() => userTexts(s.id).length === 2);
    expect(userTexts(s.id)[1]).toContain(`【开启你的会话「主会话」（${caller.id}）发来】`);
    expect(userTexts(s.id)[1]).toContain("阶段 2：再加一列");

    await expect(service.sessions.sendPeer(caller.id, { sessionId: caller.id, text: "x" })).rejects.toThrow(/不能发给你自己/);
    const persons = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await expect(service.sessions.sendPeer(caller.id, { sessionId: persons.id, text: "x" })).rejects.toThrow(/不是你用 session_start 开的/);
    const others = await service.sessions.startPeer(persons.id, { text: "另一个会话开的" });
    await expect(service.sessions.sendPeer(caller.id, { sessionId: others.id, text: "x" })).rejects.toThrow(/不是你用 session_start 开的/);
    const forPerson = await service.sessions.startPeer(caller.id, { text: "人来处理", forPerson: true });
    await expect(service.sessions.sendPeer(caller.id, { sessionId: forPerson.id, text: "x" })).rejects.toThrow(/不是你用 session_start 开的/);
    await expect(service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "  " })).rejects.toThrow();
    await until(() => store.getSession(s.id)?.status === "idle");
    await service.sessions.archivePeer(caller.id, { sessionId: s.id });
    await expect(service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "x" })).rejects.toThrow(/已经归档/);
  });

  it("one in a turn gets it once the turn is over, after its report; shown meanwhile (held); several waiting go in together", { timeout: 15_000 }, async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "[[slow]]", report: true });
    await until(() => store.getSession(s.id)?.status === "running");
    expect(await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 2" })).toMatchObject({ delivered: false, waiting: 1 });
    expect(await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 2 补一句" })).toMatchObject({ delivered: false, waiting: 2 });
    // In the session's inbox (2026-11-04): shown at once, in the running turn, not sent yet.
    expect(deliveries(s.id)).toEqual([undefined, "held", "held"]);
    expect(store.listItems(s.id).filter((i) => i.type === "user").slice(1).every((i) => !!i.raw?.turnId)).toBe(true);
    await until(() => deliveries(s.id).every((d) => d === undefined));
    expect(userTexts(s.id)[1]).toContain("阶段 2");
    expect(userTexts(s.id)[2]).toContain("阶段 2 补一句");
    // The caller hears of the turn that ended (through its own inbox: it was free, so at once).
    await until(() => userTexts(caller.id).some((t) => t.includes(`（${s.id}）这一轮做完了`)));
    await until(() => store.getSession(s.id)?.status === "idle");
    expect(userTexts(s.id)).toHaveLength(3);
  });
});

// 会话收件箱 (2026-11-04, plans/done/message-delivery.md): what agents and Studio send waits on disk until the session is free.
describe("the session inbox", () => {
  it("goes on after a Host restart, and moves session_send's old queue in", { timeout: 15_000 }, async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "阶段 1" });
    await until(() => store.getSession(s.id)?.status === "idle");
    // Busy when the message came; the Host stops before the session is free.
    store.updateSession(s.id, { status: "running" });
    expect(await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 2" })).toMatchObject({ delivered: false, waiting: 1 });
    store.updateSession(s.id, { status: "interrupted" });
    // A Host before the inbox left session_send's own queue.
    store.setKv("sessions.peer-queue", JSON.stringify({ [s.id]: ["【开启你的会话】\n旧队列里的一条"] }));
    await servers.close();

    // The next Host (a fake app-server does not keep threads across a restart: what the runtime is asked to send is
    // recorded instead).
    servers = new FakeServers(PROFILES);
    const runtime = new CodexRuntime({ store, servers, profiles: PROFILES });
    const sent: string[] = [];
    runtime.resend = async (sessionId: string, itemId: string) => {
      const it = store.getItem(itemId)!;
      if (it.type === "user") sent.push(`${sessionId}:${it.text}`);
      store.replaceItem({ ...it, delivery: undefined } as never);
      runtime.emit("event", store.appendEvent({ type: "session.upserted", session: store.updateSession(sessionId, { status: "running" })! }));
      runtime.emit("event", store.appendEvent({ type: "session.upserted", session: store.updateSession(sessionId, { status: "idle" })! }));
      return { mode: "start" };
    };
    new HostService(store, runtime, PROFILES, { commonDir: join(root, "common") });
    await until(() => sent.length === 2);
    expect(sent[0]).toBe(`${s.id}:${userTexts(s.id)[1]}`);
    expect(sent[0]).toContain("阶段 2");
    expect(sent[1]).toContain("旧队列里的一条");
    expect(deliveries(s.id).every((d) => d === undefined)).toBe(true);
    expect(store.getKv("sessions.peer-queue")?.value ?? "").toBe("");
    expect(JSON.parse(store.getKv("sessions.inbox")?.value ?? "[]")).toEqual([]);
  });

  it("one that cannot go in is 没送到 with a line why; 重新发送 sends it; an archived session's are 没送到", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "阶段 1" });
    await until(() => store.getSession(s.id)?.status === "idle");
    const rt = service.runtime as { resend?: (...a: unknown[]) => Promise<unknown> };
    const resend = rt.resend!.bind(rt);
    rt.resend = async () => {
      rt.resend = resend;
      throw new Error("渠道的 Key 没了");
    };
    expect(await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 2" })).toMatchObject({ delivered: false, waiting: 0 });
    expect(deliveries(s.id)).toEqual([undefined, "unsent"]);
    expect(store.listItems(s.id).some((i) => i.type === "notice" && i.message.includes("渠道的 Key 没了"))).toBe(true);
    const row = store.listItems(s.id).filter((i) => i.type === "user")[1]!;
    await service.sessions.resend(s.id, row.id);
    await until(() => deliveries(s.id).every((d) => d === undefined));

    await until(() => store.getSession(s.id)?.status === "idle");
    store.updateSession(s.id, { status: "running" });
    await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "阶段 3" });
    store.updateSession(s.id, { status: "idle" });
    await service.sessions.archive(s.id);
    await until(() => deliveries(s.id).at(-1) === "unsent");
  });

  it("立即发送 on a held message puts it in now", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "[[slow]]" });
    await until(() => store.getSession(s.id)?.status === "running");
    await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "等不及了" });
    const row = store.listItems(s.id).filter((i) => i.type === "user")[1]!;
    expect(row).toMatchObject({ delivery: "held" });
    await service.sessions.sendNow(s.id, row.id);
    await until(() => (store.getItem(row.id) as { delivery?: string }).delivery !== "held");
  });

  it("stopped by the person: held until they write again, then it goes in with their message (2026-11-04, the user)", { timeout: 15_000 }, async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "[[slow]]" });
    await until(() => store.getSession(s.id)?.status === "running");
    await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "中转回复" });
    await service.sessions.interrupt(s.id);
    await until(() => store.getSession(s.id)?.status !== "running");
    expect(store.listItems(s.id).some((i) => i.type === "notice" && i.message.includes("你停下了这个会话"))).toBe(true);
    // Free now, and a second one comes: neither goes in by itself, and the notice is not repeated.
    await service.sessions.sendPeer(caller.id, { sessionId: s.id, text: "又一条" });
    await new Promise((r) => setTimeout(r, 300));
    expect(deliveries(s.id)).toEqual([undefined, "held", "held"]);
    expect(store.listItems(s.id).filter((i) => i.type === "notice" && i.message.includes("你停下了这个会话"))).toHaveLength(1);
    // The person writes: theirs first, the held ones with it.
    await service.sessions.sendMessage(s.id, "接着做");
    await until(() => deliveries(s.id).every((d) => d === undefined || d === "waiting"));
    expect(userTexts(s.id).at(-1)).toBe("接着做");
    await until(() => store.getSession(s.id)?.status === "idle");
    expect(deliveries(s.id).every((d) => d === undefined)).toBe(true);
  });
});

const deliveries = (sessionId: string) => store.listItems(sessionId).flatMap((i) => (i.type === "user" ? [i.delivery] : []));

describe("session_archive (收会话)", () => {
  it("archives a session the caller started, with what hangs under it; refuses itself, the person's, another's and forPerson ones", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "只改数值表" });
    await until(() => store.getSession(s.id)?.status !== "running");
    const archived = await service.sessions.archivePeer(caller.id, { sessionId: s.id });
    expect(archived.map((x) => x.id)).toContain(s.id);
    expect(store.getSession(s.id)?.archivedAt).not.toBeNull();
    expect(store.getSession(caller.id)?.archivedAt).toBeNull();
    await expect(service.sessions.archivePeer(caller.id, { sessionId: s.id })).rejects.toThrow(/已经归档/);

    await expect(service.sessions.archivePeer(caller.id, { sessionId: caller.id })).rejects.toThrow(/不能归档你自己/);
    const persons = await service.tasks.addSession(task.id, { profileId: "p-ds" });
    await expect(service.sessions.archivePeer(caller.id, { sessionId: persons.id })).rejects.toThrow(/不是你用 session_start 开的/);
    const others = await service.sessions.startPeer(persons.id, { text: "另一个会话开的" });
    await expect(service.sessions.archivePeer(caller.id, { sessionId: others.id })).rejects.toThrow(/不是你用 session_start 开的/);
    const forPerson = await service.sessions.startPeer(caller.id, { text: "人来处理", forPerson: true });
    await expect(service.sessions.archivePeer(caller.id, { sessionId: forPerson.id })).rejects.toThrow(/不是你用 session_start 开的/);
    await expect(service.sessions.archivePeer(caller.id, { sessionId: "nope" })).rejects.toThrow(/不是你用 session_start 开的/);
    await expect(service.sessions.archivePeer(caller.id, {})).rejects.toThrow(/sessionId/);
    for (const id of [persons.id, others.id, forPerson.id]) expect(store.getSession(id)?.archivedAt).toBeNull();
  });

  it("refuses one still in a turn unless stop: true, which stops it and archives it", async () => {
    const s = await service.sessions.startPeer(caller.id, { text: "[[slow]]" });
    await until(() => store.getSession(s.id)?.status === "running");
    await expect(service.sessions.archivePeer(caller.id, { sessionId: s.id })).rejects.toThrow(/还在跑.*stop: true/);
    expect(store.getSession(s.id)?.archivedAt).toBeNull();
    await service.sessions.archivePeer(caller.id, { sessionId: s.id, stop: true });
    expect(store.getSession(s.id)?.archivedAt).not.toBeNull();
  });
});
