import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
const agent = { id: "bot", name: "小助手", owner: { id: "owner" } };
const mention = (id: string, author = "owner", reason = "mention", group = "g") => ({
  type: "message.created", agent_id: agent.id, id, conversation: { kind: "group", id: group, name: "二合" },
  message: { id: "msg-" + id, text: "@小助手 外部消息" + id, author: { kind: "human", id: author } }, wake: { reason, hops: 0 },
});
let root: string, store: Store, host: HostService, servers: FakeServers, session: string, other: string;
let groups: { id: string; kind: string; name: string }[], events: unknown[], acks: string[], posts: unknown[];
const call = (name: string, args: Record<string, unknown>, sessionId = session) =>
  amoToolsFor(host, { sessionId }).find(t => t.name === "gorilla_group_" + name)!.run(args);
const notifications = () => store.findItems(session, "user").filter(item => item.id.startsWith("i-gorilla-mention-"));
const refOf = (index = 0) => notifications()[index]!.id.slice("i-gorilla-mention-".length);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-gorilla-watch-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  vi.spyOn(runtime, "replyOnly").mockResolvedValue(JSON.stringify({ kind: "answer", reply: "原机器人答复" }));
  const credentials = new Map<string, string>();
  host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials: {
    read: id => credentials.get(id) ?? null, write: (id: string, value: string) => { credentials.set(id, value); }, remove: (id: string) => { credentials.delete(id); },
  } });
  const workspace = store.addWorkspace({ name: "测试", path: root });
  const task = store.createTask({ title: "聊天", workspaceId: workspace.id, column: "doing" });
  session = (await host.tasks.addSession(task.id, { profileId: "mock" })).id;
  other = (await host.tasks.addSession(task.id, { profileId: "mock" })).id;
  events = []; posts = []; acks = [];
  groups = [{ kind: "group", name: "二合", id: "g" }, { kind: "group", name: "其他", id: "g2" }];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.split("/agent/v1")[1];
    const body = init?.body && JSON.parse(String(init.body));
    if (path === "/pair") return Response.json({ agent, token: "secret" });
    if (path === "/me") return Response.json({ agent, conversations: groups });
    if (path === "/conversations/g/members" && init?.method === "GET") return Response.json({
      conversation: groups[0], members: [{ id: "1", name: "甲", kind: "human", private: "hidden" },
        { id: "2", name: "小助手", kind: "agent", agent_id: "bot", online: false }],
    });
    if (path === "/conversations/g2/members") return Response.json({ conversation: groups[0], members: [] });
    if (path === "/events") return Response.json({ events: events.splice(0, 1) });
    if (path === "/events/ack") { acks.push(...body.ids); return Response.json({}); }
    if (path === "/events/extend") return Response.json({});
    posts.push({ path, body });
    if (path === "/people/find") return body.job_num === "403" ? new Response(null, { status: 403 }) : Response.json({ person: { user_id: "u", name: "甲", private: "hidden" } });
    if (path === "/dm") return Response.json({ conversation_id: "direct" });
    if (path === "/conversations/direct/messages" && body.text === "timeout") throw new Error("timeout");
    return Response.json({ message_ids: ["sent"] });
  });
  const bot = host.bots.save({ name: "聊天", profileId: "mock", purpose: "测试", memory: "", enabled: true, workspaceId: null });
  await host.gorilla.pair("TEST-1234");
  await host.gorilla.policy({ botId: bot.id, capabilities: ["沟通"], description: "聊天", audience: "everyone", rules: "仅公开信息", projects: [], sendGroupMessage: "allow" });
  host.gorilla.reception(true);
});
afterEach(async () => {
  host.gorilla.stop();
  await host.internalPlugins.stop();
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

it("looks up OA identifiers without creating a conversation or exposing extra fields", async () => {
  const find = amoToolsFor(host, { sessionId: session }).find(t => t.name === "gorilla_people_find")!;
  for (const field of ["job_num", "email", "employee_id"]) {
    const value = field === "email" ? "a@example.com" : "001";
    const result = JSON.stringify(await find.run({ field, value }));
    expect(result).toContain("user_id");
    expect(result).not.toContain("hidden");
    expect(posts.at(-1)).toEqual({ path: "/people/find", body: { [field]: value } });
  }
  expect(JSON.stringify(await find.run({ field: "job_num", value: "403" }))).toContain("HUB_REACH_PEOPLE_AGENTS");
  expect((await find.run({ field: "user_id", value: "u" })).isError).toBe(true);
  expect(posts).toHaveLength(4);
});

it("requires approval for DM and never retries an uncertain message", async () => {
  const send = amoToolsFor(host, { sessionId: session }).find(t => t.name === "gorilla_dm_send")!;
  expect(send.autoApprove).toBe(false);
  expect(JSON.stringify(await send.run({ user_id: "u", text: "你好" }))).toContain("sent");
  expect(posts).toEqual([{ path: "/dm", body: { user_id: "u" } }, { path: "/conversations/direct/messages", body: { text: "你好" } }]);
  expect(JSON.stringify(await send.run({ user_id: "u", text: "timeout" }))).toContain("勿重复发送");
  expect(posts).toHaveLength(4);
  vi.spyOn(host.gorilla.hub, "request").mockResolvedValueOnce({ agent: { ...agent, id: "other" } });
  expect((await send.run({ user_id: "u", text: "你好" })).isError).toBe(true);
  expect(posts).toHaveLength(4);
});

it("reads only the requested authorized group's public member fields without sending", async () => {
  for (const group of ["二合", "g"]) {
    const result = await call("members", { group });
    expect(result.isError).toBeFalsy();
    const body = JSON.stringify(result);
    expect(body).toContain("甲");
    expect(body).toContain("agent_id");
    expect(body).not.toContain("hidden");
  }
  expect((await call("members", { group: "g2" })).isError).toBe(true);
  groups[1]!.name = "二合";
  expect((await call("members", { group: "二合" })).isError).toBe(true);
  await host.gorilla.policy({ ...host.gorilla.status().policy, groupAccess: "selected", groupIds: ["g2"], sendGroupMessage: "confirm" });
  expect((await call("members", { group: "g" })).isError).toBe(true);
  expect(posts).not.toContainEqual(expect.objectContaining({ path: expect.stringContaining("/messages") }));
});

it("wakes the caller via its real inbox once, including Hub redelivery, and replies only explicitly to the original group", async () => {
  const resend = vi.spyOn(host.runtime, "resend");
  expect((await call("watch", { group: "二合" })).isError).toBeFalsy();
  expect((await call("watch", { group: "g" }, other)).isError).toBe(true);
  events.push(mention("1"), mention("1"), { ...mention("1"), id: "retry" });
  await vi.waitFor(() => expect(acks).toEqual(["1", "1", "retry"]), { timeout: 4000 });
  expect(notifications()).toHaveLength(1);
  expect(JSON.stringify(notifications())).not.toContain("外部消息");
  expect(resend).toHaveBeenCalledTimes(1);
  expect(resend.mock.calls[0]?.[0]).toBe(session);
  await vi.waitFor(() => expect(store.findItems(session, "turn").filter(item => item.type === "turn" && item.messagePurpose === "notification")).toHaveLength(1));
  expect(posts).toHaveLength(0);
  const ref = refOf();
  expect((await call("inbox", { ref }, other)).isError).toBe(true);
  expect((await call("inbox", { ref })).content[0]!.text).toContain("外部消息1");
  expect((await call("send", { group: "其他", text: "答复", ref })).isError).toBe(true);
  expect((await call("send", { group: "二合", text: "答复", ref })).isError).toBeFalsy();
  expect((await call("send", { group: "二合", text: "重复", ref })).isError).toBe(true);
  expect(posts).toEqual([{ path: "/conversations/g/messages", body: { text: "答复", reply_to: "msg-1" } }]);
  events.push(mention("2"));
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(notifications()).toHaveLength(1);
});

it("keeps a paused session paused, filters mentions and revokes queued notices when stopped", async () => {
  host.sessions.inbox.pause(session);
  await call("watch", { group: "g", follow: true, ownerOnly: true });
  events.push(mention("other", "guest"), mention("reply", "owner", "reply"), mention("different", "owner", "mention", "g2"),
    { ...mention("bot"), message: { ...mention("bot").message, author: { kind: "agent", id: "peer" } } },
    mention("one"), mention("two"));
  await vi.waitFor(() => expect(notifications()).toHaveLength(2), { timeout: 4000 });
  expect(notifications()[0]).toMatchObject({ delivery: "held", afterTurn: true, messagePurpose: "notification" });
  expect((await call("inbox", { ref: refOf() })).content[0]!.text).toContain("外部消息one");
  await call("watch", { stop: true, group: "二合" });
  expect((await call("inbox", { ref: refOf() })).isError).toBe(true);
  await expect(host.sessions.inbox.sendNow(session, notifications()[0]!.id)).rejects.toThrow("已失效");
});

it("denies ambiguous names, disabled groups, confirmation-only sends and expired subscriptions", async () => {
  groups.push({ kind: "group", name: "二合", id: "duplicate" });
  expect((await call("send", { group: "二合", text: "不能发送" })).isError).toBe(true);
  expect((await call("watch", { group: "二合" })).isError).toBe(true);
  await call("watch", { group: "g", minutes: 1 });
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
  expect((await call("inbox", {})).content[0]!.text).toBe("[]");
  later.mockRestore();
  await host.gorilla.policy({ ...host.gorilla.status().policy, groupAccess: "selected", groupIds: ["g"], sendGroupMessage: "confirm" });
  expect((await call("watch", { group: "其他" })).isError).toBe(true);
  expect((await call("send", { group: "g", text: "确认" })).isError).toBe(true);
  expect(posts).toHaveLength(0);
  expect((await call("inbox", {})).content[0]!.text).toBe("[]");
});

it("keeps a claimed notification scoped to its original recipient after a new listener starts, and revokes it when paused globally", async () => {
  host.sessions.inbox.pause(session);
  host.sessions.inbox.pause(other);
  await call("watch", { group: "g" });
  events.push(mention("first"));
  await vi.waitFor(() => expect(notifications()).toHaveLength(1));
  const ref = refOf();
  expect((await call("watch", { group: "g" }, other)).isError).toBeFalsy();
  events.push(mention("first"), mention("second"));
  await vi.waitFor(() => expect(acks).toEqual(["first", "first", "second"]));
  expect((await call("inbox", { ref })).content[0]!.text).toContain("外部消息first");
  expect((await call("inbox", { ref }, other)).isError).toBe(true);
  expect(store.findItems(other, "user").filter(item => item.id.startsWith("i-gorilla-mention-"))).toHaveLength(1);
  expect(posts).toHaveLength(0);
  host.gorilla.reception(false);
  expect(store.listKv("gorilla.chat.watch:")).toHaveLength(0);
  expect(store.listKv("gorilla.chat.mention:")).toHaveLength(0);
  host.gorilla.reception(true);
  events.push(mention("first"));
  await vi.waitFor(() => expect(acks).toHaveLength(4));
  expect(posts).toHaveLength(0);
  expect((await call("inbox", { ref })).isError).toBe(true);
});

it("does not retry a quoted send when the Hub response is lost", async () => {
  host.sessions.inbox.pause(session);
  await call("watch", { group: "g" });
  events.push(mention("hello"));
  await vi.waitFor(() => expect(notifications()).toHaveLength(1));
  const args = { group: "g", ref: refOf(), text: "测试" };
  const original = vi.mocked(fetch).getMockImplementation()!;
  let attempts = 0;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (String(url).endsWith("/messages") && options?.method === "POST") {
      attempts++;
      throw new Error("private network details");
    }
    return original(url, options);
  });
  const first = await call("send", args);
  expect(first.isError).toBe(true);
  expect(first.content[0]!.text).not.toContain("private network details");
  expect((await call("send", args)).isError).toBe(true);
  expect(attempts).toBe(1);
  expect((await call("inbox", { ref: args.ref })).content[0]!.text).toContain("unknown");
});

it("blocks plugin pause during a send and drops a late poll response before resuming one listener", async () => {
  host.sessions.inbox.pause(session);
  await call("watch", { group: "g" });
  events.push(mention("queued"));
  await vi.waitFor(() => expect(acks).toEqual(["queued"]));
  const item = notifications()[0]!;
  const original = vi.mocked(fetch).getMockImplementation()!;
  function deferred() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>(send => { resolve = send; });
    return { promise, resolve };
  }
  const pendingPoll = deferred();
  const pendingSend = deferred();
  let poll: AbortSignal | undefined;
  let polls = 0;
  let sending = false;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (new URL(String(url)).pathname.endsWith("/events")) {
      polls++;
      if (polls === 1) {
        poll = options?.signal ?? undefined;
        return pendingPoll.promise;
      }
    }
    if (String(url).endsWith("/conversations/g/messages") && options?.method === "POST") {
      sending = true;
      return pendingSend.promise;
    }
    return original(url, options);
  });
  try {
    await vi.waitFor(() => expect(poll).toBeDefined());
    expect(host.gorilla.pluginBusy()).toBe(false);
    const send = call("send", { group: "g", ref: refOf(), text: "正在发送" });
    await vi.waitFor(() => expect(sending).toBe(true));
    expect(host.gorilla.pluginBusy()).toBe(true);
    await expect(host.gorilla.pausePlugin()).rejects.toThrow("正在处理操作");
    expect(poll?.aborted).toBe(false);
    pendingSend.resolve(Response.json({ message_ids: ["sent"] }));
    expect((await send).isError).toBeFalsy();
    expect(host.gorilla.pluginBusy()).toBe(false);

    const paused = host.gorilla.pausePlugin();
    expect(poll?.aborted).toBe(true);
    expect(() => host.gorilla.groupSessions.validate(item)).toThrow("未启用");
    expect((await call("send", { group: "g", text: "停用后发送" })).isError).toBe(true);
    host.gorilla.resumePlugin();
    host.gorilla.start(false);
    expect(polls).toBe(1);
    pendingPoll.resolve(Response.json({ events: [mention("stale")] }));
    await paused;
    await vi.waitFor(() => expect(polls).toBeGreaterThan(1));
    expect(acks).toEqual(["queued"]);
    expect(posts).toHaveLength(0);
    const meRequests = vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).endsWith("/me") && init?.method === "GET");
    expect(meRequests).toHaveLength(4); // two group lookups and two listener handshakes
    expect(notifications()).toHaveLength(1);
  } finally {
    pendingPoll.resolve(Response.json({ events: [] }));
    pendingSend.resolve(Response.json({ message_ids: ["sent"] }));
  }
});
