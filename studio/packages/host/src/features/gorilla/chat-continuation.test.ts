import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { hash } from "./chat-policy.js";
import { continuationId } from "./chat-continuation.js";
import { parseDecision } from "./chat-decision.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "amo-gorilla-continue-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles), runtime = new CodexRuntime({ store, servers, profiles });
  const credentials = new Map<string, string>();
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials: {
    read: (id: string) => credentials.get(id) ?? null, write: (id: string, value: string) => { credentials.set(id, value); }, remove: (id: string) => { credentials.delete(id); },
  } });
  const project = store.addWorkspace({ name: "试验项目", path: root });
  const bot = host.bots.save({ name: "执行员", profileId: "mock", purpose: "处理需求", enabled: true, memory: "", workspaceId: project.id });
  const agent = { id: "ag_demo", name: "小蓝", owner: { id: "owner" } };
  const queue: object[] = [], outbound: { reply_to: string; text: string }[] = [];
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValue('{"kind":"answer","reply":"未执行"}');
  const event = (id: string, text: string, who = "owner", room = "chat") => ({
    id, agent_id: agent.id, type: "message.created", conversation: { id: room, kind: "dm" },
    message: { id: "msg-" + id, text, author: { id: who, name: "同一个名字", kind: "human" } }, wake: { reason: "dm", hops: 0 },
  });
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.split("/agent/v1")[1];
    if (path === "/pair") return Response.json({ agent, token: "fake" });
    if (path === "/me") return Response.json({ agent, conversations: [] });
    if (path === "/events") return Response.json({ events: queue.splice(0, 1) });
    if (path === "/events/extend" || path === "/events/ack") return Response.json({ ok: true });
    if (!path?.endsWith("/messages") || init?.method !== "POST") throw Error("Unexpected mock endpoint");
    const body = JSON.parse(String(init?.body));
    outbound.push(body);
    return Response.json({ message_ids: ["response-" + body.reply_to] });
  });
  cleanups.push(async () => {
    host.gorilla.stop();
    await host.internalPlugins.stop();
    network.mockRestore();
    await servers.close();
    store.close();
    await removeTempDir(root);
  });
  await host.gorilla.pair("DEMO-0202");
  const policy = { botId: bot.id, description: "执行", capabilities: ["检查"], rules: "只查看，不修改", audience: "everyone",
    projects: [{ workspaceId: project.id, read: [], write: { "task-run": "confirm" } }] };
  await host.gorilla.policy(policy);
  host.gorilla.reception(true);
  const respond = (id: string) => outbound.findLast(r => r.reply_to === "msg-" + id)?.text;
  const pending = (id: string) => host.gorilla.status().requests.find(r => r.id === id);
  const waiting = (id: string) => vi.waitFor(() => expect(pending(id), respond(id)).toBeTruthy(), { timeout: 5000 });
  const title = "布局检查", text = "检查书架的布局";
  model.mockResolvedValueOnce(JSON.stringify({ kind: "task-run", title, text }));
  queue.push(event("new", "启动任务 " + title + "，" + text));
  await waiting("new");
  await host.gorilla.decide("new", true);
  await vi.waitFor(() => expect(respond("new")).toContain("Studio 已启动"), { timeout: 5000 });
  const task = store.listTasks().find(t => t.title === title)!;
  const session = store.listSessions({ taskId: task.id })[0]!;
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"), { timeout: 5000 });
  const answer = "补充核对空列表";
  const more = (id: string, changes: object = {}, who?: string, room?: string) => {
    model.mockResolvedValueOnce(JSON.stringify({ kind: "task-run", mode: "continue", text: answer, source: 1, ...changes }));
    queue.push(event(id, answer + "，不要写文件。", who, room));
  };
  const key = (id: string) => "gorilla.chat.receipt:" + hash(agent.id) + ":" + hash(id);
  return { host, store, project, policy, bot, task, session, more, respond, pending, waiting, queue, event, model, outbound, key };
}

it("uses the original approved inbox once, even with repeated envelopes, and never forwards a local answer", async () => {
  const { host, store, task, session, more, respond, waiting, pending, queue, event, model, outbound } = await fixture();
  store.appendItem({ type: "agent", id: "local-only", createdAt: new Date().toISOString(), sessionId: session.id, markdown: "机密执行会话内容", streaming: false });
  more("more");
  await waiting("more");
  expect(pending("more")?.change).toContain("继续原任务");
  expect(pending("more")?.change).toContain("补充核对空列表，不要写文件。");
  expect(JSON.parse(model.mock.calls.at(-1)![0].text).history[0]).toMatchObject({ source: 1, approved: "task-run", canContinue: true });
  expect(store.getItem(continuationId("more"))).toBeUndefined();
  await host.gorilla.decide("more", true);
  await expect(host.gorilla.decide("more", true)).rejects.toThrow("已经处理");
  queue.push(event("more", "另一个要求"));
  await vi.waitFor(() => expect(respond("more")).toContain("原执行会话"), { timeout: 5000 });
  expect(store.getItem(continuationId("more"))).toMatchObject({ sessionId: session.id, type: "user", text: expect.stringContaining("不要写文件"), communication: { kind: "relay" } });
  await vi.waitFor(() => expect(store.getItem(continuationId("more"))).not.toHaveProperty("delivery"), { timeout: 5000 });
  expect(store.listTasks().map(t => t.id)).toEqual([task.id]);
  expect(store.findItems(session.id, "user")).toHaveLength(2);
  expect(JSON.stringify(outbound)).not.toContain("机密执行会话内容");
}, 20000);

it("rejects a different author, another conversation, ambiguous and stale originals without creating a new task", async () => {
  const { host, store, task, more, respond, waiting, pending } = await fixture();
  more("who", {}, "other");
  more("where", {}, "owner", "another");
  more("ambiguous", { mode: undefined, title: task.title });
  more("project", { project: "其他项目" });
  more("stale");
  await waiting("stale");
  for (const id of ["who", "where", "ambiguous", "project"]) {
    expect(pending(id)).toBeUndefined();
    expect(respond(id)).toBeTruthy();
  }
  store.updateTask(task.id, { column: "done" });
  expect(pending("stale")?.canApprove).toBe(false);
  await expect(host.gorilla.decide("stale", true)).rejects.toThrow("原任务");
  expect(store.listTasks().map(t => t.id)).toEqual([task.id]);
  expect(store.getItem(continuationId("stale"))).toBeUndefined();
}, 20000);

it("invalidates an already approved held supplement after authorization is withdrawn", async () => {
  const { host, store, session, policy, more, waiting } = await fixture();
  host.sessions.inbox.pause(session.id);
  more("held");
  await waiting("held");
  await host.gorilla.decide("held", true);
  const id = continuationId("held");
  await vi.waitFor(() => expect(store.getItem(id)).toMatchObject({ delivery: "held" }), { timeout: 5000 });
  expect(() => host.sessions.inbox.checkSource(store.getItem(id)!)).not.toThrow();
  await host.gorilla.policy({ ...policy, projects: [] });
  expect(() => host.sessions.inbox.checkSource(store.getItem(id)!)).toThrow();
  expect(store.getItem(id)).toMatchObject({ delivery: "expired" });
}, 20000);

it("does not infer continuation from source or allow a missing source", () => {
  expect(parseDecision('{"kind":"task-run","mode":"continue","text":"补充"}')).toBeUndefined();
  expect(parseDecision('{"kind":"task-run","source":1,"text":"补充"}')).toBeUndefined();
  expect(parseDecision('{"kind":"task-run","source":1,"text":"补充","title":"新项目"}')).not.toHaveProperty("mode");
});

it.each(["identity", "recipient", "scope", "newer", "source"] as const)("blocks a stale approval after %s changes", async (change) => {
  const { host, store, bot, task, session, key, more, waiting, pending } = await fixture();
  more("held");
  await waiting("held");
  if (change === "identity") {
    host.bots.save({ changes: { purpose: "权限审查" }, expectedFiles: { purpose: bot.purpose } }, bot.id);
    expect(host.bots.bot(bot.id).purpose).toBe("权限审查");
  }
  if (change === "recipient") store.updateSession(session.id, { runtimeRef: "replaced" });
  if (change === "scope") {
    const permission = session.options.permission === "full-auto" ? "read-only" : "full-auto";
    store.updateSession(session.id, { options: { ...session.options, permission, executionMode: permission === "read-only" ? "read-only" : "full" } });
    expect(store.getSession(session.id)?.options.permission).not.toBe(session.options.permission);
  }
  if (change === "newer") store.appendItem({ id: "next", type: "user", text: "新的要求", fromPerson: true, sessionId: session.id, createdAt: new Date().toISOString() });
  if (change === "source") store.deleteKv(key("new"));
  expect(pending("held")?.canApprove).toBe(false);
  await expect(host.gorilla.decide("held", true)).rejects.toThrow("原任务");
  expect(store.getItem(continuationId("held"))).toBeUndefined();
  expect(store.listTasks().map(t => t.id)).toEqual([task.id]);
  await host.gorilla.decide("held", false);
  expect(pending("held")).toBeUndefined();
}, 15000);

it("refuses an unbound legacy source and does not substitute a similarly named new card", async () => {
  const { store, task, key, more, respond, pending } = await fixture();
  const row = JSON.parse(store.getKv(key("new"))!.value);
  delete row.action.origin;
  store.setKv(key("new"), JSON.stringify(row));
  more("legacy");
  await vi.waitFor(() => expect(respond("legacy")).toContain("没有另建任务"));
  expect(pending("legacy")).toBeUndefined();
  expect(store.listTasks().map(t => t.id)).toEqual([task.id]);
}, 15000);

it("allows a second supplement to use the first continuation's original binding", async () => {
  const { store, host, task, session, more, waiting, respond } = await fixture();
  more("first");
  await waiting("first");
  await host.gorilla.decide("first", true);
  await vi.waitFor(() => expect(respond("first")).toContain("原执行会话"));
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  more("second", { source: 2 });
  await waiting("second");
  await host.gorilla.decide("second", true);
  await vi.waitFor(() => expect(respond("second")).toContain("原执行会话"));
  expect(store.findItems(session.id, "user")).toHaveLength(3);
  expect(store.listTasks().map(t => t.id)).toEqual([task.id]);
}, 15000);
