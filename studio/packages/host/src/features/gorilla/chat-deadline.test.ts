import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { hash, policyKey } from "./chat-policy.js";

it("recovers quoted replies, skips expired questions and closes a silent group once across reconnects", { timeout: 12000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-discuss-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const credentials = new Map<string, string>();
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials: {
    read: (id) => credentials.get(id) ?? null, write: (id, value) => { credentials.set(id, value); }, remove: (id) => { credentials.delete(id); },
  } });
  const agent = { id: "ag_self", name: "甲", owner: { id: "owner" } };
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce(JSON.stringify({ kind: "continue", peer: 1, seconds: 2, reply: "已过期，不能唤醒" }))
    .mockResolvedValueOnce(JSON.stringify({ kind: "summary", reply: "大家意见一致，就这么定了。" }))
    .mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return JSON.stringify({ kind: "continue", peer: 1, seconds: 1, reply: "那你想吃什么？" });
    }).mockResolvedValueOnce("【结论】时间已到，还没有确定选项。")
    .mockResolvedValueOnce(JSON.stringify({ kind: "continue", peer: 1, seconds: 2, reply: "我建议米线。你呢？" })).mockResolvedValueOnce("【结论】目前只有米线的建议，尚未得到回应。");
  const messages: Array<{ text: string; reply_to: string; mentions?: string[] }> = [];
  const base = { type: "message.created", agent_id: agent.id, conversation: { kind: "group", id: "group" } };
  const kickoff = (id: string, time?: string) => ({ ...base, id, wake: { reason: "mention", hops: 0 },
    message: { id, time, text: id === "slow" ? "@甲 @乙 讨论1秒" : "@甲 @乙 讨论2秒", author: { kind: "human", id: "owner" }, mentions: [{ agent_id: agent.id }, { agent_id: "peer" }] } });
  const events = [kickoff("stale", new Date(Date.now() - 300000).toISOString()),
    { ...base, id: "follow", wake: { reason: "reply", hops: 1 }, message: { id: "quote", text: "牛腩饭", reply_to: "posted", author: { kind: "agent", id: "member", agent_id: "peer" } } },
    kickoff("slow"), kickoff("silent")];
  let polls = 0;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname.split("/agent/v1")[1];
    if (path === "/pair") return Response.json({ agent, token: "test-token" });
    if (path === "/me") return Response.json({ agent, conversations: [{ kind: "group", id: "group" }] });
    if (path === "/events") {
      polls++;
      return Response.json({ events: events.splice(0, 1) });
    }
    if (path === "/events/ack" || path === "/events/extend") return Response.json({ ok: true });
    expect(path).toBe("/conversations/group/messages");
    if (init?.method === "GET") return Response.json({ messages: [
      { id: "posted", text: "牛腩饭？", reply_to: "original", author: { agent_id: agent.id } },
      ...messages.map((body, i) => ({ ...body, id: String(i), author: { agent_id: agent.id } })),
    ] });
    messages.push(JSON.parse(String(init?.body)));
    return Response.json({ message_ids: [String(messages.length - 1)] });
  });
  try {
    const bot = host.bots.save({ name: "讨论", profileId: "mock", purpose: "讨论收尾测试", memory: "", enabled: true, workspaceId: null });
    await host.gorilla.pair("demo-0202");
    const { policy } = await host.gorilla.policy({ botId: bot.id, description: "讨论", capabilities: ["答疑"], audience: "owner", projects: [], rules: "" });
    const prefix = "gorilla.chat.receipt:" + hash(agent.id) + ":";
    const now = Date.now();
    for (const id of ["original", "expired"]) {
      const expired = id === "expired";
      store.setKv(prefix + hash(id), JSON.stringify({ id, messageId: id, robotId: agent.id, policyKey: policyKey(policy!),
        conversationId: "group", conversationKind: "group", conversation: "群", question: "午饭", reply: expired ? "过期提问" : "牛腩饭？",
        at: new Date(now - 130000).toISOString(), sent: false, firstSentAt: now - (expired ? 3000 : 120000),
        discussion: { root: id, starter: "owner", peers: ["peer"], started: now - 130000, until: now + (expired ? -1000 : 60000), remaining: 8, target: "peer" } }));
    }
    host.gorilla.reception(true);
    await vi.waitFor(() => expect(messages).toHaveLength(4), { timeout: 7000 });
    expect(messages).toEqual([
      { reply_to: "quote", text: "讨论小结：大家意见一致，就这么定了。" },
      { reply_to: "slow", text: "讨论小结：时间已到，还没有确定选项。" },
      { reply_to: "silent", text: "我建议米线。你呢？", mentions: ["peer"] },
      { reply_to: "silent", text: "讨论小结：目前只有米线的建议，尚未得到回应。" },
    ]);
    expect(messages.some(({ text }) => text.includes("那你想吃什么"))).toBe(false);
    expect(model.mock.calls[3]![0].instructions).toContain("讨论已结束");
    expect(model.mock.calls[5]![0].text).toContain("我建议米线");
    expect(model.mock.calls[5]![0].text).not.toContain("牛腩饭");
    host.gorilla.reception(false);
    const key = prefix + hash("discussion-end:" + hash("silent"));
    const summary = JSON.parse(store.getKv(key)!.value);
    store.setKv(key, JSON.stringify({ ...summary, sent: false, firstSentAt: now - 120000 }));
    const before = polls;
    host.gorilla.reception(true);
    await vi.waitFor(() => expect(polls).toBeGreaterThan(before));
    expect(JSON.parse(store.getKv(key)!.value)).toMatchObject({ sent: true, discussion: { sentIds: ["3"] } });
    expect(messages).toHaveLength(4);
    expect(model).toHaveBeenCalledTimes(6);
  } finally {
    host.gorilla.stop();
    await host.internalPlugins.stop();
    fetchSpy.mockRestore();
    await servers.close();
    store.close();
    await removeTempDir(root);
  }
});
