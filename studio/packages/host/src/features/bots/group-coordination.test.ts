import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GroupCoordinations } from "./group-coordination.js";

const profiles: ModelProfile[] = [
  { id: "mock", label: "Mock", runtime: "codex", provider: null, model: null },
  { id: "dsh", label: "DSH", runtime: "dsh", provider: null, model: null },
];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-coordination-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { host.bots.stopCoordinations(); host.duty.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  const input = { name: "设计", profileId: "mock", purpose: "设计", memory: "私人记忆", workspaceId: null, enabled: true };
  const a = host.bots.save(input);
  const b = host.bots.save({ ...input, name: "测试" });
  const group = host.bots.saveGroup({ name: "讨论", memberIds: [a.id, b.id] });
  const post = { id: "first", text: "讨论布局，先别开工", targetIds: group.memberIds, coordination: { mode: "collaborate", hostId: a.id } };
  return { store, host, input, runtime, servers, a, b, group, post, posts: () => host.bots.posts(group.id) };
}

function delayedReply() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

const automatic = { id: "auto", text: "需要增加进入战斗的 Timeline，整套 UI 也不像游戏", organize: "discuss", targetIds: [] };

it("lets only the chair select speakers, reuses the answer as the summary and never replays a retry", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const c = host.bots.save({ ...input, name: "客户端" });
  const d = host.bots.save({ ...input, name: "未邀请" });
  host.bots.patchGroup(group.id, { memberIds: [a.id,b.id,c.id,d.id] });
  const model = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({text}) => {
    const { 候选成员, 成员, 已有意见 } = JSON.parse(text);
    if (候选成员) return '{"invite":[1,2]}';
    return 已有意见.length ? "最终方案" : 成员 + "独立建议";
  });
  await Promise.all([host.bots.post(group.id, automatic),host.bots.post(group.id, automatic)]);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("最终方案"));
  expect(posts().map(p => p.coordination?.stage)).toEqual(["summary","input"]);
  expect(posts()[1]?.replies.map(r => r.botId)).toEqual([b.id,c.id]);
  expect((await host.bots.post(group.id, automatic)).targetIds).toEqual([a.id,b.id,c.id]);
  expect(model.mock.calls.map(([args]) => JSON.parse(args.text).已有意见.length)).toEqual([0,0,0,2]);
  expect(model.mock.calls.map(([args]) => JSON.parse(args.text).成员)).toEqual([a.name,b.name,c.name,a.name]);
  expect(JSON.stringify(posts())).not.toContain("invite");
  expect(model.mock.calls.map(([args]) => args.text).join("")).not.toContain("私人记忆");
  await expect(host.bots.post(group.id, {...automatic, targetIds:[a.id]})).rejects.toThrow("消息编号");
  await expect(host.bots.post(group.id, {...automatic, organize:undefined})).rejects.toThrow("消息编号");
});

it("addresses only one disagreement to one invited speaker and caps the discussion", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const c = host.bots.save({ ...input, name: "客户端" });
  host.bots.patchGroup(group.id, { memberIds:[a.id,b.id,c.id] });
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce('{"invite":[1,2]}')
    .mockResolvedValueOnce("不允许跳过").mockResolvedValueOnce("应允许跳过")
    .mockResolvedValueOnce('{"ask":2,"question":"跳过如何重置状态？"}').mockResolvedValueOnce("恢复镜头").mockResolvedValueOnce("最终方案");
  await host.bots.post(group.id, automatic);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("最终方案"));
  expect(model).toHaveBeenCalledTimes(6);
  expect(posts()[1]).toMatchObject({ coordination:{stage:"review"}, targetIds:[c.id], text:expect.stringContaining("跳过如何重置状态") });
  expect(posts()[0]?.replies[0]?.botId).toBe(a.id);
});

it("skips acknowledgements, routes names directly and falls back temporarily if the owner opts out", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValue("直接回答");
  await host.bots.post(group.id, {...automatic, text:"好的，谢谢！"});
  expect(model).not.toHaveBeenCalled();
  expect(posts()[0]?.targetIds).toEqual([]);
  await host.bots.post(group.id, {...automatic,id:"one",text:"@测试 怎么测？",targetIds:[b.id]});
  await host.bots.post(group.id, {...automatic,id:"two",text:"测试，这里怎么测？"});
  await vi.waitFor(() => expect(posts().filter(p=>p.coordination?.stage==="summary" && p.replies[0]?.result)).toHaveLength(2));
  host.bots.save({...input,enabled:false},a.id);
  await host.bots.post(group.id, {...automatic,id:"three"});
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("直接回答"));
  expect(posts()[1]?.coordination).toMatchObject({acting:true,hostId:b.id});
  expect(host.bots.group(group.id).ownerId).toBe(a.id);
  await expect(host.bots.post(group.id, {...automatic,id:"disabled",text:"@设计 看看"})).rejects.toThrow("被提及");
  expect(model.mock.calls.map(([args])=>JSON.parse(args.text).成员)).toEqual([b.name,b.name,b.name]);
});

it("rejects invalid invitations, a revoked candidate and late routing after stop without waking anyone else", async () => {
  const { host, runtime, group, input, b, posts } = setup();
  const waiting = delayedReply();
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce('{"invite":[99]}').mockImplementation(()=>waiting.promise);
  await host.bots.post(group.id, automatic);
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.stopped).toBe(true));
  await host.bots.post(group.id, {...automatic,id:"stop"});
  host.bots.stopCoordination(group.id,"stop");
  await host.bots.post(group.id, {...automatic,id:"revoke"});
  host.bots.save({...input,name:b.name,enabled:false},b.id);
  waiting.resolve('{"invite":[1]}');
  await vi.waitFor(()=>expect(posts().every(p=>p.coordination?.stopped)).toBe(true));
  expect(model).toHaveBeenCalledTimes(3);
  expect(posts().flatMap(p=>p.replies)).toEqual([]);
});

it("runs an isolated round, one independent critique and a host summary exactly once, with reusable completed sources", async () => {
  const { host, runtime, group, post, posts, a, b } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({ text }) => {
    const { 成员, 已有意见 } = JSON.parse(text);
    return 成员 + "·" + 已有意见.length + " @测试";
  });
  await Promise.all([host.bots.post(group.id, post), host.bots.post(group.id, post)]);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("设计·3 @测试"));
  const [summary, review, first] = posts();
  expect(first).toMatchObject({ id: "first", coordination: { stage: "input" } });
  expect(review).toMatchObject({ rootPostId: "first", targetIds: [b.id], coordination: { stage: "review" } });
  expect(summary).toMatchObject({ rootPostId: "first", targetIds: [a.id], coordination: { stage: "summary" } });
  expect(reply).toHaveBeenCalledTimes(4);
  expect(reply.mock.calls.map(([args]) => JSON.parse(args.text).已有意见.length)).toEqual([0, 0, 2, 3]);
  expect(reply.mock.calls.map(([args]) => args.text).join("")).not.toContain("私人记忆");
  expect(host.bots.appointmentRequest(summary!.replies[0]!.id)).toMatchObject({ result: "设计·3 @测试", sessionId: null });
  expect(host.bots.bot(a.id).taskId).toBeFalsy();
  await expect(host.bots.post(group.id, { ...post, coordination: undefined })).rejects.toThrow("协作方式");
  await expect(host.bots.post(group.id, { ...post, coordination: { ...post.coordination, hostId: b.id } })).rejects.toThrow("汇总成员");
});

it("uses the actual mock Codex reply-only path and skips critique with one participant", async () => {
  const { host, runtime, servers, group, post, posts, a } = setup();
  const reply = vi.spyOn(runtime, "replyOnly");
  await host.bots.post(group.id, { ...post, targetIds: [a.id], coordination: { mode: "discuss", hostId: a.id } });
  await reply.mock.results[0]?.value;
  await vi.waitFor(() => expect(posts()[0]).toMatchObject({ coordination: { stage: "summary" }, replies: [{ status: "completed" }] }), { timeout: 3000 });
  expect(posts()).toHaveLength(2);
  const threads = servers.fakes.get("mock")!.calls.filter(call => call.method === "thread/start");
  expect(threads).toHaveLength(2);
  for (const call of threads) expect(call.params).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [] });
});

it("stops the entire run and ignores a late reply even after the feature is disabled", async () => {
  const { host, runtime, group, post, posts } = setup();
  const waiting = delayedReply();
  const reply = vi.spyOn(runtime, "replyOnly").mockImplementation(() => waiting.promise);
  await host.bots.post(group.id, post);
  await expect(host.bots.removeGroup(group.id)).rejects.toThrow("停止");
  host.bots.stopCoordination(group.id, post.id);
  host.config.updateSettings({ disabledFeatures: ["botGroupWork"] });
  host.bots.stopCoordination(group.id, post.id);
  expect(reply.mock.calls.every(([args]) => args.signal.aborted)).toBe(true);
  waiting.resolve("迟到");
  await host.bots.post(group.id, post);
  expect(posts()[0]?.coordination?.stopped).toBe(true);
  expect(posts()[0]?.replies.every(r => r.status === "stopped" && !r.result)).toBe(true);
  await expect(host.bots.post(group.id, { ...post, id: "another" })).rejects.toThrow("群聊交办已关闭");
  expect(reply).toHaveBeenCalledTimes(2);
});

it("does not continue on a missing reply, a private exception or changed membership", async () => {
  const { host, runtime, group, post, posts, a } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockRejectedValue(new Error("隐私信息"));
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(JSON.stringify(posts())).not.toContain("隐私信息");
  const waiting = delayedReply();
  reply.mockImplementation(() => waiting.promise);
  await host.bots.post(group.id, { ...post, id: "changed" });
  host.bots.patchGroup(group.id, { memberIds: [a.id] });
  waiting.resolve("已完成");
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(posts()).toHaveLength(2);
  expect(reply).toHaveBeenCalledTimes(4);
});

it("checks opt-in, membership, channel support and call budget before sending", async () => {
  const { host, runtime, group, post, posts, input, b } = setup();
  const reply = vi.spyOn(runtime, "replyOnly");
  await expect(host.bots.post(group.id, { ...post, coordination: { mode: "relay", hostId: "outsider" } })).rejects.toThrow("汇总");
  await expect(host.bots.post(group.id, { ...post, targetIds: [...post.targetIds, "c", "d", "e", "f", "g"] })).rejects.toThrow("6");
  host.bots.save({ ...input, name: b.name, preferences: { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: false } }, b.id);
  await expect(host.bots.post(group.id, post)).rejects.toThrow("主动协作");
  const other = host.bots.save({ ...input, name: "外部", profileId: "dsh" });
  const next = { ...post, targetIds: [other.id], coordination: { mode: "relay", hostId: other.id } };
  await expect(host.bots.post(group.id, next)).rejects.toThrow("仍在本群");
  host.bots.patchGroup(group.id, { memberIds: [other.id] });
  await expect(host.bots.post(group.id, next)).rejects.toThrow("独立文本");
  expect(reply).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(0);
});

it("keeps the user request and critique available when the page cuts through a summary", async () => {
  const { host, runtime, store, group, post, posts } = setup();
  vi.spyOn(runtime, "replyOnly").mockResolvedValue("意见");
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stage).toBe("summary"));
  const insert = store.db.prepare("INSERT INTO studio_bot_group_posts (id,group_id,created_at,data,dispatched) VALUES (?,?,?,?,1)");
  const createdAt = new Date(Date.now() + 1000).toISOString();
  store.transaction(() => {
    for (let i = 1; i <= 99; i++) {
      const id = "new-" + i;
      insert.run(id, group.id, createdAt, JSON.stringify({ id, text: "普通消息", targetIds: [], createdAt }));
    }
  });
  expect(posts().slice(-3).map(p => p.coordination?.stage)).toEqual(["summary", "review", "input"]);
});

it("marks an interrupted discussion as stopped on recovery and never replays an ordinary group request", async () => {
  const { host, runtime, store, group, post, posts } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockResolvedValue("意见");
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stage).toBe("summary"));
  const summary = posts()[0]!;
  store.db.prepare("UPDATE studio_bot_group_posts SET data=json_set(data,'$.coordinationPending',json('true')) WHERE id=?").run(post.id);
  store.db.prepare("UPDATE studio_bot_requests SET data=json_remove(json_set(data,'$.status','running'),'$.result') WHERE id=?").run(summary.replies[0]!.id);
  const recovered = new GroupCoordinations(host, host.bots);
  recovered.recover();
  recovered.recover();
  await host.bots.post(group.id, post);
  expect(posts().at(-1)?.coordination).toMatchObject({ stopped: true, issue: expect.stringContaining("中断") });
  expect(posts()[0]?.replies[0]?.status).toBe("failed");
  expect(reply).toHaveBeenCalledTimes(4);
  expect(store.db.prepare("SELECT count(*) AS n FROM studio_bot_group_posts WHERE dispatched=0").get()).toMatchObject({ n: 0 });
});
