import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DecisionRequest, ModelProfile, ResponsibilityInbox, Session, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { startHostServer } from "../../http/server.js";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { Store } from "../../store/store.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { CONTACT_KEY, contacts, recoverContacts, rememberContact } from "../../store/responsibility.js";
import { DELIVERY_MODE_PREFIX, GROUP_WORK_PREFIX } from "../../store/kv-keys.js";
import { RESULTS_KEY } from "../../store/task-results.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";
import { ResponsibilitySnapshot, respondAtEntry } from "./service.js";
import { focusRequests, requestHistory, responsibilitySignals } from "./requests.js";
import { followUp } from "./follow-up.js";

const profiles: ModelProfile[] = [{ id: "local", label: "本机模拟", runtime: "codex", provider: null, model: "mock" }];
let folder: string, store: Store, servers: FakeServers, host: HostService, ws: Workspace, bot: StudioBot, groupId: string;
let root: Task, worker: Task, session: Session;
const now = () => new Date().toISOString();
function boot() {
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
}
async function stop() { await host.stopWorkflows(); await servers.close(); store.close(); }
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-responsibility-"));
  boot();
  ws = host.projects.addWorkspace({ path: folder, name: "模拟项目" });
  bot = host.bots.save({ name: "小雨", profileId: "local", workspaceId: ws.id, enabled: true, purpose: "制作", memory: "不应返回" });
  const peer = host.bots.save({ name: "阿原", profileId: "local", workspaceId: ws.id, enabled: true, purpose: "复核", memory: "" });
  groupId = host.bots.saveGroup({ name: "制作组", memberIds: [bot.id, peer.id] }).id;
  const topic = store.createTopic({ title: "新大厅" });
  const scoped = { workspaceId: ws.id, topicId: topic.id, column: "doing" as const };
  root = store.createTask({ ...scoped, title: "大厅总控", lead: true, leadMode: "local" });
  const sub = store.createTask({ ...scoped, title: "入场主控", lead: true, managerTaskId: root.id });
  worker = store.createTask({ ...scoped, title: "图集", managerTaskId: sub.id });
  session = await host.tasks.addSession(worker.id, { profileId: "local" });
});
afterEach(async () => { vi.restoreAllMocks(); await stop(); await removeTempDir(folder); });
const view = (kind: string, id: string) => new ResponsibilitySnapshot(host).view(kind, id).chains;
const approve = (revision: string, decision = "accept") => respondAtEntry(host, "bot", bot.id, worker.id, revision, { kind: "approval", decision });
function pending(id = "first") {
  return store.appendItem({ id, type: "approval", sessionId: session.id, approvalId: "runtime-1", kind: "fileChange", state: "pending", summary: "更新任务清单", createdAt: now() });
}
function issue(id: string, patch: Partial<DecisionRequest> = {}) {
  store.putDecision({ id, sessionId: session.id, taskId: worker.id, question: "需要哪种效果？", options: ["甲", "乙"], state: "open", answer: null, createdAt: now(), answeredAt: null, ...patch });
}

it("sends structured activity for a moving worker, a routed decision and a pending approval", () => {
  const current = () => view("task",root.id)[0]!.nodes.find(n=>n.id===worker.id)!;
  store.updateSession(session.id,{status:"running"});
  expect(current()).toMatchObject({activity:"running",status:"进行中"});
  store.updateSession(session.id,{status:"idle"});
  issue("internal",{routedToTaskId:root.id});
  expect(current()).toMatchObject({activity:"awaiting-manager",status:"等主控处理"});
  pending();
  expect(current()).toMatchObject({activity:"awaiting-person",status:"等你处理"});
});

it("keeps the actual request state alongside the display label in the original conversation", async () => {
  const request = await host.bots.request(bot.id, {id:"layout-question",sourceSessionId:session.id,text:"如何展示失败状态？",destination:"new"});
  const rows = () => host.bots.responsibilityInteractions("task",worker.id,session.id,new Set());
  await vi.waitFor(()=>expect(rows()).toMatchObject([{id:request.id,requestState:"completed",status:"已回复"}]),{timeout:6000});
  expect(host.bots.responsibilityInteractions("task",root.id,session.id,new Set())).toEqual([]);
});

it("addresses five concurrent approvals from two execution cards in the original chat, once each", async () => {
  const home = await host.bots.home(bot.id);
  const alternate = await host.bots.newChat(bot.id, { id: "other-inbox", text: "另一个讨论" });
  rememberContact(store, root.id, { kind: "bot", id: bot.id, sessionId: home.id });
  const second = store.createTask({ workspaceId: ws.id, topicId: root.topicId, managerTaskId: root.id, title: "检查交互", column: "doing" });
  const peer = await host.tasks.addSession(second.id, { profileId: "local" });
  const sources = [session, peer, session, peer, session];
  const rows = sources.map((s, i) => store.appendItem({ id: "item-" + i, type: "approval", sessionId: s.id, approvalId: "runtime-" + Math.floor(i / 2),
    kind: "fileChange", state: "pending", summary: "检查入口 " + i, createdAt: now() }));
  const decisions = vi.spyOn(host.sessions, "respondApproval").mockImplementation(async (id, approvalId, decision) => {
    const item = rows.find(r => r.sessionId === id && r.type === "approval" && r.approvalId === approvalId);
    if (item?.type !== "approval") throw new Error("申请与会话不匹配");
    store.replaceItem({ ...item, state: decision === "accept" ? "accepted" : "declined" });
  });
  const server = await startHostServer({ service: host, token: "person-fixture", mcpToken: "tool-fixture", port: 0 });
  try {
    const path = server.url + "/api/responsibility/bot/" + bot.id;
    const headers = { authorization: "Bearer person-fixture", "content-type": "application/json" };
    const inbox = async (id = home.id) => (await (await fetch(path + "/inbox/" + id, { headers })).json()) as ResponsibilityInbox;
    const current = await inbox();
    expect(current.work).toHaveLength(5);
    expect(new Set(current.work.map(w => w.root.id))).toEqual(new Set([root.id]));
    expect(new Set(current.work.map(w => w.action.revision)).size).toBe(5);
    expect(await inbox(alternate.id)).toEqual({ work: [], records: [], issues: [] });
    const initial = new ResponsibilitySnapshot(host).badge("bot", bot.id);
    expect(initial).toMatchObject({ pending: 5, reviewCount: 0, requestKind: "approval" });
    let handled = 0;
    for (const i of [3, 0, 4, 1, 2]) {
      const { action } = current.work.find(w => w.action.request.kind === "approval" && w.action.request.item.id === rows[i]!.id)!;
      const decision = i % 2 ? "decline" : "accept";
      const answer = () => fetch(path + "/respond", { method: "POST", headers,
        body: JSON.stringify({ taskId: action.taskId, revision: action.revision, response: { kind: "approval", decision } }) });
      expect((await answer()).status).toBe(200);
      expect((await answer()).status).toBe(409);
      expect(decisions).toHaveBeenLastCalledWith(sources[i]!.id, "runtime-" + Math.floor(i / 2), decision);
      const updated = await inbox();
      handled++;
      expect(updated.work).toHaveLength(5 - handled);
      expect(updated.records).toHaveLength(handled);
      expect(updated.records.find(r => r.id === rows[i]!.id)).toMatchObject({ sessionId: sources[i]!.id, status: i % 2 ? "已拒绝" : "已批准" });
    }
    expect(decisions).toHaveBeenCalledTimes(5);
    expect((await inbox(alternate.id)).records).toHaveLength(0);
    expect(store.findItems(home.id, "turn")).toHaveLength(0);
  } finally { await server.close(); }
});

it("binds approval models and decisions to the requesting conversation even when two sessions share a card and runtime approval id", async () => {
  rememberContact(store, root.id, { kind: "bot", id: bot.id });
  store.updateSession(session.id, { options: { model: "first-model", effort: "high" } });
  pending();
  const other = store.createSession({ taskId: worker.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "local",
    workspaceId: ws.id, title: "另一会话", status: "idle", writer: "workbench", runtimeRef: null, options: { model: "second-model", effort: "low" } });
  store.appendItem({ id: "other", type: "approval", sessionId: other.id, approvalId: "runtime-1", kind: "fileChange", state: "pending", summary: "检查另一个文件", createdAt: now() });
  const actions = view("bot", bot.id)[0]!.actions;
  expect(actions).toHaveLength(2);
  const bySession = (id: string) => actions.find(a => a.request.kind === "approval" && a.request.item.sessionId === id)!;
  expect(bySession(session.id).model).toMatchObject({ profileId: "local", options: { model: "first-model", effort: "high" } });
  expect(bySession(other.id).model).toMatchObject({ profileId: "local", options: { model: "second-model", effort: "low" } });
  const respond = vi.spyOn(host.sessions, "respondApproval").mockResolvedValue();
  await approve(bySession(other.id).revision, "decline");
  expect(respond).toHaveBeenCalledExactlyOnceWith(other.id, "runtime-1", "decline");
  store.updateSession(session.id, { options: { model: "changed", effort: "medium" } });
  await expect(approve(bySession(session.id).revision)).rejects.toThrow("变化");
  expect(respond).toHaveBeenCalledTimes(1);
});

it("routes each pending item once, including nonblocking questions, excluding internal and requester decisions", async () => {
  rememberContact(store, root.id, { kind: "bot", id: bot.id });
  pending(); pending("copy");
  store.appendItem({ type: "question", id: "question", sessionId: session.id, source: "codex-async", state: "pending", questions: [], createdAt: now() });
  const lead = store.createSession({ taskId: root.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "local",
    workspaceId: ws.id, title: "主控", status: "idle", writer: "workbench", runtimeRef: null });
  issue("internal", { routedToTaskId: root.id }); issue("missing-route");
  issue("external", { sessionId: lead.id, taskId: root.id, audience: "plane-requester" });
  issue("user", { sessionId: lead.id, taskId: root.id });
  const chain = view("bot", bot.id)[0]!;
  const signals = responsibilitySignals(store);
  const focus = focusRequests(store);
  expect(focus.map(r => r.kind)).toEqual(["approval","question"]);
  expect(new Set(focus.map(r => r.version)).size).toBe(2);
  expect(JSON.stringify(focus)).not.toContain("更新任务清单");
  expect(new ResponsibilitySnapshot(host).focusContacts()).toContainEqual(expect.objectContaining({
    rootId:root.id, contact:expect.objectContaining({kind:"bot",id:bot.id}),
  }));
  expect(signals).toEqual(expect.arrayContaining([{ taskId: worker.id, sessionId: session.id, kind: "approval" }, { taskId: worker.id, sessionId: session.id, kind: "question" }]));
  expect(JSON.stringify(signals)).not.toContain("更新任务清单");
  expect(chain.nodes.map(n => n.title)).toEqual(["大厅总控", "入场主控", "图集"]);
  expect(chain.actions.map(a => a.request.kind)).toEqual(["decision", "approval", "question"]);
  expect(view("task", worker.id)[0]!.origin).toMatchObject({ kind: "bot", id: bot.id });
  expect(JSON.stringify(chain)).not.toContain("不应返回");
  const decide = vi.spyOn(host.sessions, "respondApproval").mockResolvedValue();
  const [d, a, q] = chain.actions;
  await expect(respondAtEntry(host, "group", groupId, worker.id, a!.revision, { kind: "approval", decision: "accept" })).rejects.toThrow("变化");
  await expect(respondAtEntry(host, "bot", bot.id, root.id, a!.revision, { kind: "approval", decision: "accept" })).rejects.toThrow("变化");
  await expect(approve(a!.revision, "always")).rejects.toThrow("请选择");
  const first = approve(a!.revision);
  await expect(approve(a!.revision)).rejects.toThrow("已处理");
  await first;
  expect(decide).toHaveBeenCalledExactlyOnceWith(session.id, "runtime-1", "accept");
  const answer = vi.spyOn(host.sessions, "answerQuestion").mockResolvedValue();
  await respondAtEntry(host, "bot", bot.id, worker.id, q!.revision, { kind: "question", reply: { action: "dismiss" } });
  expect(answer).toHaveBeenCalledExactlyOnceWith(session.id, "question", { action: "dismiss" });
  const decision = vi.spyOn(host.orchestration, "answerDecisionByUser").mockReturnValue(store.getDecision("user")!);
  await respondAtEntry(host, "bot", bot.id, root.id, d!.revision, { kind: "decision", answer: "甲" });
  expect(decision).toHaveBeenCalledExactlyOnceWith("user", "甲");
});

it("invalidates old previews on content edits, reparenting, transfer, scope revocation and resolution", async () => {
  rememberContact(store, root.id, { kind: "bot", id: bot.id });
  const item = pending();
  const preview = () => view("bot", bot.id)[0]!.actions[0]!.revision;
  const first = preview();
  store.replaceItem({ ...item, summary: "改了目标" } as typeof item);
  await expect(approve(first)).rejects.toThrow("变化");
  const second = preview();
  store.updateTask(worker.id, { managerTaskId: root.id });
  await expect(approve(second)).rejects.toThrow("变化");
  const third = preview();
  const t = view("task", worker.id)[0]!.transfer!;
  const snapshot = () => new ResponsibilitySnapshot(host);
  expect(() => snapshot().transfer(root.id, t.revision, { kind: "group", id: groupId }, "换到无关团队")).toThrow("变化");
  snapshot().transfer(root.id, t.revision, { kind: "task", id: root.id }, "项目换负责人");
  expect(view("bot", bot.id)).toEqual([]);
  await expect(approve(third)).rejects.toThrow("变化");
  const back = view("task", worker.id)[0]!;
  expect(back.origin.kind).toBe("bot");
  expect(back.transfers?.[0]?.reason).toBe("项目换负责人");
  snapshot().transfer(root.id, back.transfer!.revision, { kind: "bot", id: bot.id }, "恢复入口");
  await expect(approve(third)).rejects.toThrow("变化");
  const fourth = preview();
  setWorkspaceAllowedBots(store, ws.id, ["another"]);
  expect(view("bot", bot.id)).toEqual([]);
  expect(view("task", root.id)[0]!.nodes[0]!.issue).toContain("项目权限");
  await expect(approve(fourth)).rejects.toThrow("变化");
  setWorkspaceAllowedBots(store, ws.id, [bot.id]);
  const final = preview();
  store.replaceItem({ ...item, state: "declined" } as typeof item);
  await expect(approve(final)).rejects.toThrow("变化");
});

it("restores group precedence from old receipts, never attaches append-only traffic or fabricates a caller", async () => {
  store.setKv(GROUP_WORK_PREFIX + groupId, JSON.stringify([{ taskId: root.id, action: "lead", workspaceId: ws.id, sources: [{ postId: "post" }] },
    { taskId: worker.id, action: "append", workspaceId: ws.id, sources: [] }]));
  store.setKv("bots.work:" + bot.id, JSON.stringify({ starts: [{ taskId: root.id, workspaceId: ws.id, sessionId: "older" }], follows: [] }));
  recoverContacts(store, store.listTasks());
  expect(contacts(store).has(worker.id)).toBe(false);
  expect(view("group", groupId)[0]!.contact).toMatchObject({ kind: "group", postId: "post" });
  rememberContact(store, root.id, { kind: "bot", id: bot.id });
  await stop(); boot();
  expect(view("group", groupId)[0]!.nodes).toHaveLength(3);
  expect(view("bot", bot.id)).toEqual([]);
  store.db.prepare("DELETE FROM studio_bot_groups WHERE id=?").run(groupId);
  expect(view("task", worker.id)[0]!.contact).toMatchObject({ kind: "task", id: root.id });
});

it("uses the existing operation handler, skips retired patch requests and keeps private approval text out of group posts", async () => {
  rememberContact(store, root.id, { kind: "group", id: groupId });
  const note = { sessionId: session.id, createdAt: now(), type: "notice" as const, message: "本机申请", level: "info" as const };
  store.appendItem({ ...note, id: "op", leadOperation: { state: "pending", action: "commit", taskId: worker.id, cwd: folder, scope: "scope", version: "v" } });
  store.appendItem({ ...note, id: "patch", leadPatch: { state: "pending", taskId: worker.id, cwd: folder, scope: "scope", path: "README.md", line: 1, before: "a", after: "b", reason: "修正", baseHash: "base", resultHash: "result" } });
  const [op, patch] = view("group", groupId)[0]!.actions;
  expect(patch).toBeUndefined();
  await respondAtEntry(host, "group", groupId, worker.id, op!.revision, { kind: "operation", decision: "decline" });
  expect(store.getItem("op")).toMatchObject({ leadOperation: { state: "rejected" } });
  expect(store.getItem("patch")).toMatchObject({ leadPatch: { state: "pending" } });
  expect(view("group", groupId)[0]!.actions).toEqual([]);
  expect(store.db.prepare("SELECT id FROM studio_bot_group_posts").all()).toEqual([]);
});

const checks = [{ criterion: "原始要求", status: "verified" as const, detail: "通过" }];

it("pins a version page to the original task and refuses stale offsets when a delivery changes", async () => {
  const chat=await host.bots.home(bot.id);
  rememberContact(store,root.id,{kind:"bot",id:bot.id,sessionId:chat.id});
  const lead=await host.tasks.addSession(root.id,{profileId:"local"});
  store.appendItem({type:"user",id:"pages",sessionId:chat.id,fromPerson:true,text:"核对各版",createdAt:now()});
  const reports=Array.from({length:21},(_,i)=>({taskId:root.id,managerTaskId:null,id:"v"+(i+1),sessionId:lead.id,summary:"方案"+i,
    verification:"已复查",state:"returned",createdAt:now(),submittedByBotId:bot.id,withdrawn:i===20,deliveryBody:"![原图](original.png)"}));
  store.setKv(RESULTS_KEY+root.id,JSON.stringify(reports));
  const tool=amoToolsFor(host,{sessionId:chat.id}).find(t=>t.name==="bot_work_find")!;
  const read=(args={})=>tool.run({taskId:root.id,versions:true,...args});
  const page=JSON.parse((await read()).content[0]!.text);
  expect(page.versions).toHaveLength(20);
  expect(page.versions[0]).toMatchObject({resultId:"v21",withdrawn:true,imagesAvailable:false});
  const next={revision:page.revision,offset:page.nextOffset};
  expect(JSON.parse((await read(next)).content[0]!.text).versions).toMatchObject([{resultId:"v1",latest:false}]);
  expect((await read({offset:20})).isError).toBe(true);
  store.setKv(RESULTS_KEY+root.id,JSON.stringify(reports.slice(1)));
  expect((await read(next)).isError).toBe(true);
});

it("projects only the root's dated deliveries to the live chat and counts its review separately from approvals", async () => {
  const chat = await host.bots.home(bot.id);
  rememberContact(store, root.id, { kind: "bot", id: bot.id, sessionId: chat.id });
  const lead = await host.tasks.addSession(root.id, { profileId: "local" });
  const report = { taskId: root.id, managerTaskId: null, sessionId: lead.id, submittedByBotId: bot.id, summary: "本轮交付", verification: "仅详情可见",
    acceptanceChecks: [...checks, { criterion: "检查", status: "failed", detail: "仅详情可见" }],
    submissionBasis: { workspaceId: ws.id, turnItemId: "turn-2" },
    worktrees: [{ taskId: worker.id, sessionId: session.id, cwd: "其他工作树" }, { taskId: root.id, sessionId: lead.id, cwd: folder }] };
  store.setKv(RESULTS_KEY + root.id, JSON.stringify([
    { ...report, id: "child", managerTaskId: worker.id, state: "accepted" },
    { ...report, id: "past", deliveryBody: "![旧版](old.png)", state: "returned", createdAt: "2026-12-29T10:00:00Z" },
    { ...report, id: "current", deliveryBody: "[预览](<E:/output folder/card (1).png>)", state: "submitted", createdAt: "2026-12-30T10:00:00Z" },
  ]));
  store.updateTask(root.id, { column: "review" });
  pending();
  const snapshot = () => new ResponsibilitySnapshot(host);
  const rows = snapshot().deliveries("bot", bot.id);
  store.appendItem({type:"user",id:"list-versions",sessionId:chat.id,fromPerson:true,text:"查上版",createdAt:now()});
  const versions = async (extra={}) => {
    const tool=amoToolsFor(host,{sessionId:chat.id}).find(t=>t.name==="bot_work_find")!;
    const reply=await tool.run({versions:true,taskId:root.id,...extra});
    expect(reply.isError,reply.content[0]!.text).toBeFalsy();
    return JSON.parse(reply.content[0]!.text);
  };
  const page=await versions();
  expect(page.versions).toMatchObject([{resultId:"current",version:2,imagesAvailable:true},{resultId:"past",version:1,imagesAvailable:false}]);
  expect(JSON.stringify(page)).not.toMatch(/仅详情可见|其他工作树|不应返回|cwd|sessionId|old.png|card \(1\)/);
  expect((await versions({resultId:"past"})).versions).toEqual([page.versions[1]]);
  expect(rows).toMatchObject([
    { id: "past", latest: false, state: "returned", version: 1 },
    { id: "current", latest: true, version: 2, workspaceId: ws.id, cwd: folder, turnItemId: "turn-2", sessionId: lead.id, pendingReview: true,
      contactSessionId: chat.id, title: root.title, project: ws.name, summary: "本轮交付", verified: 1, total: 2, bot: { id: bot.id, name: bot.name } },
  ]);
  expect(rows[0]?.pendingReview).toBeUndefined();
  expect(snapshot().deliveryImages("bot", bot.id, "past")).toEqual([]);
  expect(snapshot().deliveryImages("bot", bot.id, "current")).toEqual([{ alt: "预览", src: "E:/output folder/card (1).png" }]);
  expect(JSON.stringify(rows)).not.toMatch(/仅详情可见|其他工作树|不应返回/);
  expect(snapshot().badge("bot", bot.id)).toMatchObject({ pending: 2, requestKind: "approval", reviewCount: 1 });
  expect(snapshot().deliveries("task", worker.id)).toEqual([]);
  expect(snapshot().deliveries("group", groupId)).toEqual([]);
  const transfer = view("task", root.id)[0]!.transfer!;
  snapshot().transfer(root.id, transfer.revision, { kind: "task", id: root.id }, "本人处理");
  expect(snapshot().deliveries("bot", bot.id)).toEqual([]);
  expect((await versions()).versions).toEqual([]);
  expect(snapshot().deliveryImages("bot", bot.id, "current")).toEqual([]);
  expect(snapshot().deliveryImages("task", root.id, "current")).toHaveLength(1);
  expect(snapshot().deliveries("task", root.id)).toHaveLength(2);
  store.updateTask(root.id, { archivedAt: now() });
  expect(snapshot().deliveries("task", root.id)).toEqual([]);
});

it("refreshes private group delivery rows on a same-version change and drops them on loss of project scope", async () => {
  const { task: t, session: lead } = await host.tasks.createTask({ title: "群交付", workspaceId: ws.id, topicId: root.topicId,
    lead: true, leadMode: "local", leadWorktree: false, firstSession: { profileId: "local" } }, undefined, undefined, true);
  rememberContact(store, t.id, { kind: "group", id: groupId });
  const review = vi.spyOn(host.tasks, "hasPendingCollaboration").mockImplementation(id => id === t.id);
  const image="data:image/webp;base64,UklGRg==";
  const deliveryBody=["正文说明仅详情可见","![首页]("+image+")","![重复]("+image+")","![末页](<preview folder/end.png>)",
    "`![代码](inline.png)`","~~~md","![示例](example.png)","~~~","![外部](https://example.org/test.png)"].join("\n");
  const linkImage = "data:image/png;base64," + "AQAB".repeat(150);
  const summary = "群内交付 [打开图片](<" + linkImage + ">)\r\n![重复](" + image + ")[说明](https://example.org/read)";
  const result = host.orchestration.submit(lead!.id, summary, "已验证", { acceptanceChecks: checks,deliveryBody });
  const rows = () => new ResponsibilitySnapshot(host).deliveries("group", groupId);
  const pictures=()=>new ResponsibilitySnapshot(host).deliveryImages("group",groupId,result.id);
  expect(rows()[0]?.hasImages).toBe(true);
  expect(JSON.stringify(rows())).not.toMatch(/base64|正文说明/);
  expect(rows()[0]?.summary).toBe("群内交付 打开图片\r\n[说明](https://example.org/read)");
  expect(pictures()).toEqual([{alt:"首页",src:image},{alt:"末页",src:"preview folder/end.png"},{alt:"打开图片",src:linkImage}]);
  expect(new ResponsibilitySnapshot(host).deliveryImages("group",groupId,"other")).toEqual([]);
  expect(new ResponsibilitySnapshot(host).deliveryImages("bot",bot.id,result.id)).toEqual([]);
  expect(rows()).toMatchObject([{ id: result.id, checking: true, state: "submitted" }]);
  expect(rows()[0]?.pendingReview).toBeUndefined();
  review.mockRestore();
  host.tasks.onPendingWorkSettled(t.id);
  await vi.waitFor(() => expect(rows()).toMatchObject([{ id: result.id, version: 1, state: "delivered" }]));
  expect(rows()[0]?.checking).toBeUndefined();
  const delivered=()=>new ResponsibilitySnapshot(host).deliveredChats();
  expect(delivered()).toEqual([{kind:"group",id:groupId,resultId:result.id,createdAt:result.createdAt}]);
  expect(pictures()).toHaveLength(3);
  expect(new ResponsibilitySnapshot(host).deliveries("bot", bot.id)).toEqual([]);
  setWorkspaceAllowedBots(store, ws.id, ["another"]);
  expect(rows()).toEqual([]);
  expect(delivered()).toEqual([]);
  expect(pictures()).toEqual([]);
  expect(new ResponsibilitySnapshot(host).deliveries("task", t.id)).toHaveLength(1);
  expect(store.db.prepare("SELECT id FROM studio_bot_group_posts").all()).toEqual([]);
});

it("shows a strict personal report in its own timeline and omits an earlier project after a move", async () => {
  const { task, session: own } = await host.tasks.createTask({ title: "独立交付", workspaceId: ws.id, requireUserReview: true,
    firstSession: { profileId: "local" } }, undefined, undefined, true);
  const result = host.orchestration.submit(own!.id, "交付", "已验证", { acceptanceChecks: checks });
  const rows = () => new ResponsibilitySnapshot(host).deliveries("task", task.id);
  expect(rows()).toMatchObject([{ id: result.id, pendingReview: true, version: 1, latest: true, total: 1, verified: 1 }]);
  store.updateTask(task.id, { workspaceId: store.addWorkspace({ name: "另一项目", path: join(folder, "other") }).id });
  expect(rows()).toEqual([]);
});

it("never routes damaged contact data or a stale reply after a new work turn", async () => {
  const t = store.createTask({ title: "普通工作", workspaceId: ws.id, column: "review" });
  const s = store.createSession({ taskId: t.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "local",
    workspaceId: ws.id, title: "本机", status: "idle", writer: "workbench", runtimeRef: null });
  store.setKv(CONTACT_KEY + t.id, JSON.stringify({ origin: { kind: "bot", id: bot.id }, transfers: [{ to: null }] }));
  store.appendItem({ type: "turn", id: "good", sessionId: s.id, createdAt: now(), startedAt: now(), state: "completed", turnId: "good" });
  store.appendItem({ type: "agent", id: "reply", sessionId: s.id, createdAt: now(), streaming: false, markdown: "原始回复" });
  expect(view("bot", bot.id)).toHaveLength(0);
  expect(view("task", t.id)[0]?.replyPreview).toBe("原始回复");
  store.appendItem({ type: "turn", id: "stop", sessionId: s.id, createdAt: now(), startedAt: now(), state: "interrupted", turnId: "stop" });
  expect(view("task", t.id)[0]?.replyPreview).toBeUndefined();
  expect(view("task", t.id)[0]?.nodes[0]?.issue).toContain("中断");
});

it("keeps review-only group instructions on the original one-off authorization path", async () => {
  const original = store.createTask({ title: "群里交办", workspaceId: ws.id, column: "doing" });
  const receiver = store.createSession({ taskId: original.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "local",
    workspaceId: ws.id, title: "原工作", status: "idle", writer: "workbench", runtimeRef: null });
  rememberContact(store, original.id, { kind: "group", id: groupId });
  const group = host.bots.group(groupId);
  const target = view("group", groupId)[0]!.followUp!;
  expect(target.sessionId).toBe(receiver.id);
  host.bots.saveGroup({ name: group.name, memberIds: group.memberIds, policy: { mode: "review", workspaceId: ws.id } }, groupId);
  expect(view("group", groupId)[0]?.followUp).toBeUndefined();
  await expect(followUp(host, "group", groupId, { ...target, rootId: original.id, operationId: "reviewonly", text: "继续执行" })).rejects.toThrow("变化");
  expect(store.findItems(receiver.id, "user")).toHaveLength(0);
});

it("reserves one follow-up for a live owner and reuses its receipt across a restart", async () => {
  const { t, s } = await standalone();
  rememberContact(store, t.id, { kind: "bot", id: bot.id });
  const route = view("bot", bot.id)[0]!.followUp!;
  const input = { rootId: t.id, operationId: "append-1", text: "按原清单追加窄屏测试", revision: route.revision, reopen: false };
  const send = () => followUp(host, "bot", bot.id, input);
  await expect(followUp(host, "group", groupId, input)).rejects.toThrow("变化");
  const first = send();
  await expect(send()).rejects.toThrow(/已登记|变化/);
  const receipt = await first;
  expect(await send()).toEqual(receipt);
  await expect(followUp(host, "bot", bot.id, { ...input, text: "另一个目标" })).rejects.toThrow("变化");
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"));
  await stop(); boot();
  expect(await send()).toEqual(receipt);
  expect(store.findItems(s.id, "user").filter(i => i.type === "user" && i.text.includes(input.text))).toHaveLength(1);
});

it("rechecks an automatic candidate after restart without touching an older pending report", async () => {
  const first = await standalone();
  const second = await standalone();
  const old = second.submit();
  store.setKv("task-results:" + second.t.id, JSON.stringify([{ ...old, autoFinish: undefined }]));
  const pending = first.submit();
  await stop(); boot();
  await vi.waitFor(() => expect(store.getTask(first.t.id)?.column).toBe("done"));
  expect(host.orchestration.results(first.t.id).at(-1)).toMatchObject({ id: pending.id, state: "delivered" });
  expect(host.orchestration.results(second.t.id).at(-1)).toMatchObject({ id: old.id, state: "submitted" });
  expect(store.getTask(second.t.id)?.column).toBe("review");
});

it("does not close a strict report when evidence checks return late", async () => {
  const { t, submit } = await standalone();
  const original = host.orchestration.prepareAcceptance!;
  let release!: () => void;
  const resume = new Promise<void>(r => { release = r; });
  const prepare = vi.fn(async (...args: Parameters<typeof original>) => { await resume; return original(...args); });
  host.orchestration.prepareAcceptance = prepare;
  const report = submit();
  try {
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    host.orchestration.setDeliveryMode(t.id, "strict");
  } finally { release(); }
  await vi.waitFor(() => expect(prepare.mock.settledResults[0]?.type).toBe("fulfilled"));
  expect(host.orchestration.results(t.id).at(-1)).toMatchObject({ id: report.id, state: "submitted" });
  expect(store.getTask(t.id)?.column).toBe("review");
});

it("keeps a minimal original-session audit and expires old operations without executing them", async () => {
  pending();
  const note = store.appendItem({ type: "notice", level: "info", message: "旧操作", id: "expired", sessionId: session.id, createdAt: "2020-01-01T00:00:00Z",
    leadOperation: { action: "stage", state: "pending", taskId: worker.id, cwd: folder, scope: "scope", version: "old", paths: ["private.txt"] } });
  store.appendItem({ type: "notice", level: "info", message: "未完成操作", id: "unknown", sessionId: session.id, createdAt: now(),
    leadOperation: { action: "stage", state: "running", taskId: worker.id, cwd: folder, scope: "scope", version: "in-flight", paths: ["private.txt"] } });
  const other = store.appendItem({ type: "approval", id: "permit", approvalId: "ok", sessionId: session.id, summary: "do not copy", state: "accepted", kind: "command", createdAt: now() });
  expect(requestHistory(store, [worker.id]).map(i => i.id)).toEqual([other.id]);
  await stop(); boot();
  const receipts = requestHistory(store, [worker.id]);
  expect(receipts.find(i => i.id === note.id)).toMatchObject({ status: "已过期", label: "暂存" });
  expect(receipts.find(i => i.id === "unknown")).toMatchObject({ status: "未确认成功", label: "暂存" });
  expect(JSON.stringify(receipts)).not.toMatch(/private\.txt|do not copy/);
  await expect(host.taskFiles.operation(session.id, note.id, { decision: "approve", version: "old" })).rejects.toThrow();
  expect(store.getItem(note.id)).toMatchObject({ leadOperation: { state: "expired" } });
  expect(store.getItem("unknown")).toMatchObject({ leadOperation: { state: "failed", result: expect.stringContaining("没有重试") } });
  expect(store.findItems(session.id, "user")).toHaveLength(0);
});

it("a single receipt waits with the paused requester on restart and cannot wake the successor", async () => {
  const { t, s } = await standalone();
  host.sessions.inbox.pause(s.id);
  const op = store.appendItem({ type: "notice", id: "pending-op", level: "info", sessionId: s.id, createdAt: now(), message: "操作申请",
    leadOperation: { action: "browser", state: "pending", taskId: t.id, cwd: folder, scope: "scope", version: "one", url: "https://example.invalid/private" } });
  const decide = () => host.taskFiles.operation(s.id, op.id, { decision: "reject", version: "one" });
  await decide();
  await expect(decide()).rejects.toThrow("已处理");
  const messageId = "i-lead-operation-receipt-" + op.id;
  const receipt = store.getItem(messageId);
  expect(receipt).toMatchObject({ type: "user", sessionId: s.id, delivery: "held", messagePurpose: "notification", afterTurn: true });
  expect(receipt?.type === "user" && receipt.text).toContain("本人已拒绝");
  expect(receipt?.type === "user" && receipt.text).not.toContain("example.invalid");
  expect(receipt?.type === "user" && receipt.fromPerson).toBeFalsy();
  await stop(); boot();
  const matched = host.sessions.inbox.held(s.id).filter(i => i.id === messageId);
  expect(matched).toHaveLength(1);
  expect(() => host.sessions.inbox.checkSource(matched[0]!)).not.toThrow();
  const terms = new BotLeadStore(store);
  const previous = terms.currentTerm(t.id)!;
  terms.end(previous.termId);
  const successor = terms.appoint(t.id, bot.id, { ...previous.snapshot, name: bot.name }, { kind: "manual" }, "交接给新负责人", "new-lead");
  expect(successor.termId).not.toBe(previous.termId);
  expect(() => host.sessions.inbox.checkSource(matched[0]!)).toThrow("主控已变化");
  expect(store.getItem(messageId)).toMatchObject({ delivery: "expired", sessionId: s.id });
  expect(host.sessions.inbox.held(s.id)).toHaveLength(0);
});

async function standalone() {
  const t = store.createTask({ title: "新交付", workspaceId: ws.id, lead: true, column: "doing" });
  const s = await startLeadFixture(host, t, "local");
  store.setKv(DELIVERY_MODE_PREFIX + t.id, "auto");
  const submit = () => host.orchestration.submit(s.id, "交付", "测试通过", { acceptanceChecks: checks });
  return { t, s, submit };
}

it("does not file while collaboration is active, then rechecks the same report after settlement", async () => {
  const { t, submit } = await standalone();
  const running = vi.spyOn(host.tasks, "hasPendingCollaboration").mockImplementation(id => id === t.id);
  const report = submit();
  await vi.waitFor(() => expect(running).toHaveBeenCalledWith(t.id));
  expect(store.getTask(t.id)?.column).toBe("review");
  running.mockReturnValue(false);
  host.tasks.onPendingWorkSettled(t.id);
  await vi.waitFor(() => expect(host.orchestration.results(t.id).at(-1)).toMatchObject({ state: "delivered", id: report.id }));
});

it("files verified work without awarding a human acceptance, invalidates it on reopen, and preserves explicit strict mode", async () => {
  const { t, submit } = await standalone();
  const result = submit();
  await vi.waitFor(() => expect(store.getTask(t.id)?.column).toBe("done"));
  const current = host.orchestration.results(t.id).at(-1)!;
  expect(current).toMatchObject({ id: result.id, state: "delivered" });
  expect(current.reviewedBy).toBeUndefined();
  expect(current.userReview).toBeUndefined();
  expect(host.orchestration.readResult(t.id, result.id).acceptedCurrent).toBe(false);
  host.tasks.patchTask(t.id, { column: "doing" });
  expect(host.orchestration.results(t.id).at(-1)?.state).toBe("returned");
  host.orchestration.setDeliveryMode(t.id, "strict");
  const next = submit();
  expect(next.autoFinish).toBeUndefined();
  await expect(host.orchestration.reviewByUserAsync(t.id, next.id, true, "本人核对")).resolves.toMatchObject({ reviewedBy: "user" });
});

it("leaves unchecked evidence, explicitly authorized continuations and a stale approval preview for the person", async () => {
  const { t, s } = await standalone();
  const api = host.orchestration;
  const latest = () => api.results(t.id).at(-1)!;
  const result = api.submit(s.id, "需看效果", "未实测", { acceptanceChecks: [{ ...checks[0]!, status: "needs-human", detail: "请在真机查看效果" }] });
  await vi.waitFor(() => expect(latest().autoFinish?.issue).toContain("本人"));
  expect(() => api.setDeliveryMode(t.id, "auto", "stale")).toThrow("已变化");
  expect(store.getTask(t.id)?.column).toBe("review");
  api.reviewByUser(t.id, result.id, false, "请先验证");
  api.continuations = () => [{ id: "next", title: "提交后续工作" }];
  api.submit(s.id, "已验证", "完成", { acceptanceChecks: checks });
  await vi.waitFor(() => expect(latest().autoFinish?.issue).toContain("续办"));
  expect(latest().state).toBe("submitted");
});

it("defaults new local roots to automatic filing, preserves strict personal opt-in and disallows opting managed work out", async () => {
  const t = host.tasks.createTaskRecord({ title: "个人任务", workspaceId: ws.id });
  expect(view("task", t.id)[0]?.mode).toBe("auto");
  expect(() => host.orchestration.setDeliveryMode(worker.id, "auto")).toThrow("仅本地");
  host.orchestration.setDeliveryMode(t.id, "strict");
  expect(store.getTask(t.id)?.personalReview).toBe(true);
  expect(() => host.tasks.updateTask(t.id, { column: "done" })).toThrow("验收");
  const main = await host.tasks.addSession(t.id, { profileId: "local" });
  const report = host.orchestration.submit(main.id, "个人成果", "本人要求验收", { acceptanceChecks: checks });
  expect(report.autoFinish).toBeUndefined();
  expect(host.orchestration.reviewByUser(t.id, report.id, true, "通过")).toMatchObject({ reviewedBy: "user" });
});

it("keeps a personal submission pending during chat and reopens it only on explicit rework", async () => {
  const { task, session } = await host.tasks.createTask({ title: "验收时追问", workspaceId: ws.id, requireUserReview: true,
    firstSession: { profileId: "local" } }, undefined, undefined, true);
  const id = session!.id;
  const report = host.orchestration.submit(id, "离线工具", "已验证", { acceptanceChecks: checks });
  const latest = () => host.orchestration.results(task.id).at(-1);
  await host.sessions.sendMessage(id, "支持离线使用吗？", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.findItems(id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ messagePurpose: "inquiry", state: "completed" }));
  expect(latest()).toMatchObject({ id: report.id, state: "submitted" });
  expect(store.getTask(task.id)?.column).toBe("review");
  await host.sessions.sendMessage(id, "重新开工", [], [], { fromPerson: true, purpose: "reopen" });
  await vi.waitFor(() => expect(latest()).toMatchObject({ id: report.id, state: "returned", reopened: true }));
  expect(latest()?.userReview).toBeUndefined();
});

it("isolates external tools for pending delivery questions and restores the same thread on rework", async () => {
  const { task, session: chat } = await host.tasks.createTask({ title: "交付后询问", workspaceId: ws.id, requireUserReview: true,
    firstSession: { profileId: "local", text: "开始工作", options: { permission: "full-auto", executionMode: "full" } } }, undefined, undefined, true);
  const id = chat!.id;
  const finished = (count: number) => vi.waitFor(() => {
    expect(store.findItems(id, "turn", { state: "completed" })).toHaveLength(count);
    expect(store.getSession(id)?.status).toBe("idle");
  });
  await finished(1);
  const report = host.orchestration.submit(id, "离线工具", "已验证", { acceptanceChecks: checks });
  const threadId = store.getSession(id)!.runtimeRef!;
  const fake = servers.fakes.get("local")!;
  const thread = fake.threads.get(threadId)!;
  const client = servers.handles.get("local")!.client;
  const request = client.request.bind(client);
  let stuck = true;
  vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
    if (method === "config/read") return Promise.resolve({ config: { mcp_servers: { outside: {}, amo: {} } } });
    if (method === "mcpServerStatus/list" && (stuck || thread.config["mcp_servers.outside.enabled"] !== false))
      return Promise.resolve({ data: [{ name: "outside", runtimeStatus: "ready" }], nextCursor: null });
    return request(method as never, params);
  }) as typeof client.request);

  await expect(host.sessions.sendMessage(id, "这是正式交付吗？", [], [], { fromPerson: true })).rejects.toThrow(/非 AMO/);
  const failed = store.findItems(id, "user", {}, { newest: true, limit: 1 })[0]!;
  expect(failed).toMatchObject({ messagePurpose: "inquiry", delivery: "unsent" });
  expect(thread.turns).toHaveLength(1);
  stuck = false;
  await host.sessions.resend(id, failed.id);
  await finished(2);
  expect(store.getItem(failed.id)).toMatchObject({ messagePurpose: "inquiry" });
  expect(store.findItems(id, "user", {})).toHaveLength(2);
  expect(thread.config).toMatchObject({ "mcp_servers.outside.enabled": false, "features.plugins": false, "features.apps": false });
  const reloads = () => fake.calls.filter(c => c.method === "thread/unsubscribe").length;
  const before = reloads();
  expect(before).toBeGreaterThan(0);
  await host.sessions.sendMessage(id, "还能继续问吗？", [], [], { fromPerson: true });
  await finished(3);
  expect(reloads()).toBe(before);
  for (const turn of store.findItems(id, "turn", {}, { newest: true, limit: 2 })) {
    expect(turn).toMatchObject({ messagePurpose: "inquiry", request: { execution: { mode: "read-only", approval: "never", verified: true } } });
  }
  expect(host.orchestration.results(task.id).at(-1)).toMatchObject({ id: report.id, state: "submitted" });
  expect(store.getTask(task.id)?.column).toBe("review");
  await host.sessions.sendMessage(id, "重新开工", [], [], { fromPerson: true, purpose: "reopen" });
  await finished(4);
  expect(thread.config["mcp_servers.outside.enabled"]).toBeUndefined();
  expect(store.getSession(id)).toMatchObject({ runtimeRef: threadId, options: chat!.options });
  expect(thread.turns).toHaveLength(4);
  expect(host.orchestration.results(task.id).at(-1)).toMatchObject({ id: report.id, state: "returned", reopened: true });
});

it("keeps the transfer-time name even if the destination bot changes its name", () => {
  rememberContact(store, root.id, { kind: "bot", id: bot.id });
  const transfer = (kind: "bot" | "task", id: string) => {
    const snapshot = new ResponsibilitySnapshot(host);
    const choice = snapshot.view("task", root.id).chains[0]!.transfer!;
    snapshot.transfer(root.id, choice.revision, { kind, id }, "调整联系入口");
  };
  transfer("task", root.id);
  transfer("bot", bot.id);
  host.bots.save({ changes: { name: "调整后的名字" } }, bot.id);
  const chain = view("task", root.id)[0]!;
  expect(chain.contact.label).toBe("调整后的名字");
  expect(chain.transfers?.map(t => t.label)).toEqual([root.title, bot.name]);
});

it("pins an agent's turn before awaiting verification even if another turn takes over", async () => {
  const { t, s } = await standalone();
  const running = () => store.findItems(s.id, "turn", { state: "running" })[0];
  await host.sessions.sendMessage(s.id, "[[slow]] 原始提交");
  await vi.waitFor(() => expect(running()).toBeDefined());
  const first = running()!;
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const report = host.orchestration.submitAsync(s.id, "提交原报告", "本机验证", { acceptanceChecks: checks },
    async () => { await pause; return undefined; });
  try {
    await host.runtime.interrupt(s.id);
    await vi.waitFor(() => expect(store.getItem(first.id)).toMatchObject({ state: "interrupted" }));
    await host.sessions.sendMessage(s.id, "另一个回合");
    await vi.waitFor(() => expect(store.findItems(s.id, "turn", { state: "completed" })).toHaveLength(1));
  } finally { release(); }
  const submitted = await report;
  expect(submitted.submissionBasis).toMatchObject({ source: "agent", turnItemId: first.id });
  const result = () => host.orchestration.results(t.id).at(-1)!;
  await vi.waitFor(() => expect(result().autoFinish?.issue).toContain("未正常结束"));
  host.orchestration.setDeliveryMode(t.id, "strict");
  host.orchestration.setDeliveryMode(t.id, "auto", submitted.id);
  await vi.waitFor(() => expect(result().autoFinish).toMatchObject({ turnItemId: first.id, issue: expect.stringContaining("未正常结束") }));
  expect(store.getTask(t.id)?.column).toBe("review");
});

it("does not infer the missing original scope of an older report from the current card", async () => {
  const { t, submit } = await standalone();
  host.orchestration.setDeliveryMode(t.id, "strict");
  const old = submit();
  store.setKv("task-results:" + t.id, JSON.stringify([{ ...old, submissionBasis: undefined }]));
  expect(() => host.orchestration.setDeliveryMode(t.id, "auto", old.id)).toThrow("原始提交回合");
  expect(host.tasks.deliveryMode(store.getTask(t.id)!)?.mode).toBe("strict");
  expect(host.orchestration.results(t.id).at(-1)).toMatchObject({ id: old.id, state: "submitted" });
});

it("requires a fresh human confirmation of the same delivered version for a new dependent", async () => {
  const { t, submit } = await standalone();
  const id = t.id, topicId = store.getTask(id)!.topicId!, service = host.orchestration;
  const report = submit();
  await vi.waitFor(() => expect(store.getTask(id)?.column).toBe("done"));
  const sibling = host.tasks.createTaskRecord({ workspaceId: ws.id, topicId, title: "下一组工作", lead: true, leadMode: "local", column: "doing" });
  const create = (title: string) => {
    const target = host.tasks.createTaskRecord({ workspaceId: ws.id, topicId, title, managerTaskId: sibling.id });
    host.canvases.setTaskOnCanvas(target.id, { onCanvas: true });
    host.canvases.canvasAddDependency(id, target.id);
    return target.id;
  };
  host.canvases.setTaskOnCanvas(id, { onCanvas: true });
  const first = create("等待一");
  const target=service.chatRevisionTarget(id,report.id);
  if (target.team) throw Error("unexpected team task");
  const recognize=()=>service.recognizeDelivery(id,report.id,target.revision);
  expect(()=>service.recognizeDelivery(id,report.id,target.revision,()=>{throw Error("反馈未落盘");})).toThrow("反馈未落盘");
  expect(service.results(id).at(-1)?.recognizedAt).toBeUndefined();
  const feedback=recognize();
  expect(feedback).toMatchObject({state:"delivered",recognizedAt:expect.any(String)});
  expect(()=>recognize()).toThrow("交付版本已变化");
  expect(view("task",id)[0]?.outcome).toMatchObject({status:"已认可",recognizedAt:feedback.recognizedAt});
  expect(service.readResult(id,report.id).acceptedCurrent).toBe(false);
  const gate = service.rootReviewGate(id)!;
  expect(gate).toMatchObject({ resultId: report.id, supplement: true, dependentTasks: [{ taskId: first }] });
  expect(view("task", id)[0]?.outcome?.supplement).toBe(true);
  expect(new ResponsibilitySnapshot(host).deliveries("task", id)).toMatchObject([{ id: report.id, supplement: true, version: 1 }]);
  expect(new ResponsibilitySnapshot(host).badge("task", id)).toMatchObject({ pending: 1, reviewCount: 1 });
  expect(host.taskPlans.waitingFor(first).map(t => t.id)).toEqual([id]);
  const second = create("等待二");
  const confirm = (ids: string[]) => service.confirmDelivered(id, report.id, "本人重新核对", ids, []);
  await expect(confirm([first])).rejects.toThrow("依赖");
  await expect(service.reviewByUserAsync(id, report.id, true, "旧窗口")).rejects.toThrow("已经处理");
  expect(service.results(id).at(-1)).toMatchObject({ id: report.id, state: "delivered" });
  expect(service.results(id).at(-1)?.userReview).toBeUndefined();
  const ids = [first, second].sort();
  await expect(confirm(ids)).resolves.toMatchObject({ id: report.id, state: "accepted", userReview: { state: "accepted", review: "本人重新核对" } });
  expect(new ResponsibilitySnapshot(host).deliveries("task", id)).toMatchObject([{ id: report.id, state: "accepted", version: 1 }]);
  expect(new ResponsibilitySnapshot(host).badge("task", id)).toMatchObject({ pending: 0, reviewCount: 0 });
  expect(service.results(id)).toHaveLength(1);
  for (const child of ids) expect(host.taskPlans.waitingFor(child)).toHaveLength(0);
  await expect(confirm(ids)).rejects.toThrow("交付");
});

it.each(["reject", "crash", "later"] as const)("an overlapping operation cannot silently close a report (%s)", async action => {
  const { t, s, submit } = await standalone();
  const enqueue = (state: "pending" | "running") => {
    const item = store.appendItem({ type: "notice", level: "info", sessionId: s.id, id: "overlap", message: "浏览器检查", createdAt: now(),
      leadOperation: { action: "browser", state, taskId: t.id, cwd: folder, scope: "scope", version: "v1", url: "https://example.invalid/" } });
    host.publish({ type: "item.appended", item });
  };
  if (action !== "later") enqueue(action === "crash" ? "running" : "pending");
  const report = submit();
  if (action === "later") enqueue("pending");
  const latest = () => host.orchestration.results(t.id).at(-1)!;
  await vi.waitFor(() => expect(latest().autoFinish?.issue).toContain("待处理"));
  if (action === "crash") {
    // Closing the mock server loses its in-memory threads. Restore the same thread before releasing the receipt.
    host.sessions.inbox.pause(s.id);
    const threads = new Map(servers.fakes.get("local")!.threads);
    await stop(); boot();
    await servers.ensure("local");
    for (const [id, thread] of threads) servers.fakes.get("local")!.threads.set(id, thread);
    expect(host.sessions.inbox.held(s.id).filter(i => i.id === "i-lead-operation-receipt-overlap")).toHaveLength(1);
    host.sessions.inbox.resume(s.id);
  }
  else await host.taskFiles.operation(s.id, "overlap", { decision: "reject", version: "v1" });
  await vi.waitFor(() => expect(latest().autoFinish?.issue).toContain("结果未确认"));
  expect(latest()).toMatchObject({ id: report.id, state: "submitted", submissionBasis: { operationIds: ["overlap"] } });
  expect(store.getTask(t.id)?.column).toBe("review");
  expect(store.getItem("overlap")).toMatchObject({ leadOperation: { state: action === "crash" ? "failed" : "rejected" } });
  expect(store.getItem("i-lead-operation-receipt-overlap")).toMatchObject({ messagePurpose: "notification", sessionId: s.id });
});

it("keeps an earlier failure out of an unrelated new delivery", async () => {
  const { t, s, submit } = await standalone();
  store.appendItem({ type: "notice", level: "warning", id: "old", sessionId: s.id, message: "既有失败", createdAt: now(),
    leadOperation: { action: "stage", state: "failed", taskId: t.id, cwd: folder, scope: "scope", version: "old", paths: ["old.txt"] } });
  expect(submit().submissionBasis?.operationIds).toBeUndefined();
  await vi.waitFor(() => expect(store.getTask(t.id)?.column).toBe("done"));
});

it.each(["completed", "interrupted", "unrelated"] as const)("checks the precise receipt when a child report wakes the lead (%s)", async mode => {
  const { t, s } = await standalone();
  const api = host.orchestration;
  const child = host.tasks.createTaskRecord({ title: "核对回执", workspaceId: ws.id, topicId: store.getTask(t.id)!.topicId, managerTaskId: t.id, column: "doing" });
  const worker = await host.tasks.addSession(child.id, { profileId: "local" });
  const result = api.submit(worker.id, "[[slow]] 两条回执已核对", "已核对原始记录", { acceptanceChecks: checks });
  const running = () => store.findItems(s.id, "turn", { state: "running" })[0];
  await vi.waitFor(() => expect(running()).toMatchObject({ messagePurpose: "notification" }), { timeout: 8000 });
  const turn = running()!;
  expect(api.review(s.id, result.id, true, "已逐项核对")).toMatchObject({ state: "accepted", reviewedBy: "manager" });
  if (mode === "unrelated") {
    await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"), { timeout: 9000 });
    await host.sessions.inbox.put(s.id, "[[slow]] 其他通知", undefined, "i-unrelated-report", { purpose: "notification", communication: { kind: "report" } });
    await vi.waitFor(() => expect(running()).toMatchObject({ messagePurpose: "notification" }));
    expect(running()?.id).not.toBe(turn.id);
  }
  const final = api.submit(s.id, "合并核对完成", "已核对下级报告", { acceptanceChecks: checks }, undefined, "agent");
  expect(final.includedResultIds).toEqual([result.id]);
  expect(final.autoFinish?.turnItemId).toBe(running()?.id);
  if (mode === "interrupted") await host.runtime.interrupt(s.id);
  const latest = () => api.results(t.id).at(-1)!;
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).not.toBe("running"), { timeout: 9000 });
  await vi.waitFor(() => expect(latest().state === "delivered" || !!latest().autoFinish?.issue).toBe(true));
  expect(latest().state).toBe(mode === "completed" ? "delivered" : "submitted");
  expect(store.getTask(t.id)?.column).toBe(mode === "completed" ? "done" : "review");
  expect(latest().userReview).toBeUndefined();
}, 22000);

it("does not file in the gap between starting a handover and installing the new lead", async () => {
  const { t, submit } = await standalone();
  const prior = host.botLeads.currentTerm(t.id)!;
  const accept = host.orchestration.prepareAcceptance!;
  let finishEvidence!: () => void, finishHandoff!: () => void;
  const evidence = new Promise<void>(resolve => { finishEvidence = resolve; });
  const handoff = new Promise<void>(resolve => { finishHandoff = resolve; });
  const prepare = vi.fn(async (...args: Parameters<typeof accept>) => { await evidence; return accept(...args); });
  host.orchestration.prepareAcceptance = prepare;
  const lead = host.botLeads as unknown as { handoff(...args: unknown[]): Promise<string> };
  const collect = lead.handoff.bind(lead);
  const blocked = vi.spyOn(lead, "handoff").mockImplementationOnce(async (...args) => {
    const summary = await collect(...args);
    await handoff;
    return summary;
  });
  const report = submit();
  try {
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    host.botLeads.control(t.id, { action: "replace", botId: bot.id, operationId: "while-reviewing",
      expectedTerm: { termId: prior.termId, generation: prior.generation } });
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
    expect(host.botLeads.currentTerm(t.id)).toMatchObject({ termId: prior.termId, state: "handing-off" });
    finishEvidence();
    await vi.waitFor(() => expect(host.orchestration.results(t.id).at(-1)?.autoFinish?.issue).toContain("负责人"));
    expect(store.getTask(t.id)?.column).toBe("review");
  } finally { finishEvidence(); finishHandoff(); }
  await host.botLeads.flush();
  expect(host.botLeads.currentTerm(t.id)?.termId).not.toBe(prior.termId);
  expect(host.orchestration.results(t.id).at(-1)).toMatchObject({ id: report.id, state: "submitted" });
});

it.each(["new manager", "declined operation"] as const)("checks changes entirely inside the submission preparation window (%s)", async event => {
  const topic = host.topics.createTopic({ title: "归属验证", workspaceIds: [ws.id] });
  const base = { workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local" as const };
  const { task, session: main } = await host.tasks.createTask({ ...base, title: "原总主控", leadWorktree: false,
    firstSession: { profileId: "local", text: "[[slow]] 当前回合" } }, undefined, undefined, true);
  const id = main!.id;
  await vi.waitFor(() => expect(store.findItems(id, "turn", { state: "running" })).toHaveLength(1));
  const manager = host.tasks.createTaskRecord({ ...base, title: "另一个主控", column: "doing" });
  const tool = (name: string) => amoToolsFor(host, { sessionId: id }).find(t => t.name === name)!;
  const original = host.taskPlans.worktrees.prepareDelivery.bind(host.taskPlans.worktrees);
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const prepare = vi.spyOn(host.taskPlans.worktrees, "prepareDelivery").mockImplementationOnce(async (...args) => {
    const verified = await original(...args);
    await pending;
    return verified;
  });
  const submit = tool("task_submit_result").run({ summary: "仅供原主控的报告", verification: "已核对", acceptanceChecks: checks });
  let operation: string | undefined;
  try {
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    if (event === "new manager") {
      host.tasks.patchTask(task.id, { managerTaskId: manager.id });
    } else {
      const proposal = await tool("lead_operation").run({ action: "browser", url: "https://example.invalid/" });
      expect(proposal.isError).not.toBe(true);
      const item = store.findItems(id, "notice", { "leadOperation.state": "pending" })[0];
      if (item?.type !== "notice" || !item.leadOperation) throw Error("缺少申请");
      operation = item.id;
      await host.taskFiles.operation(id, item.id, { decision: "reject", version: item.leadOperation.version });
    }
  } finally { resume(); }
  const outcome = await submit;
  if (event === "new manager") {
    expect(outcome.isError).toBe(true);
    expect(host.orchestration.results(task.id)).toHaveLength(0);
    expect(host.orchestration.workflow(manager.id).results).toHaveLength(0);
    await host.runtime.interrupt(id);
  } else {
    expect(outcome.isError).not.toBe(true);
    const latest = () => host.orchestration.results(task.id).at(-1)!;
    expect(latest().submissionBasis?.operationIds).toEqual([operation]);
    await vi.waitFor(() => expect(latest().autoFinish?.issue).toContain("拒绝"), { timeout: 10000 });
    expect(latest().state).toBe("submitted");
    expect(store.getItem("i-lead-operation-receipt-" + operation)).not.toMatchObject({ delivery: "expired" });
  }
}, 15000);
