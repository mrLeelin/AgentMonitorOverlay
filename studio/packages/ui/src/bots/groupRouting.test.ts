import { expect, it } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type StudioBot } from "@amo-studio/protocol";
import { canDiscuss, groupProjectRoute, groupReplyRoute, groupReplyTargets, projectAllows, retainedAddress } from "./groupRouting.js";
import type { MentionPick } from "../attach/mentions.js";
import { groupInvitation, invitationOptions } from "./groupInvitations.js";

const bot = (id: string, name: string, enabled = true): StudioBot => ({
  id, name, enabled, profileId: "mock", workspaceId: null, taskId: null, homeSessionId: null, purpose: "", memory: "",
});
const members = [bot("a", "审核员"), bot("b", "审核员2"), bot("c", "Build Bot"), bot("d", "已暂停", false), { ...bot("e", "不收消息"), preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false } }];

const auto = { project: false, ownerId: "b", workEnabled: true, method: "auto", mode: "auto",
  profiles: [{ id: "mock", label: "测试", runtime: "codex", provider: null, model: null }] } as const;
const everyone = new Map<string,MentionPick>([["everyone", {kind:"bot",id:"everyone"}]]);

it("keeps everyone local and checks the final deduplicated invitation before sending", () => {
  const guests = Array.from({ length: 6 }, (_, index) => bot("g" + index, "顾问" + index));
  const bots = [...members, ...guests];
  const group = { id: "group", name: "评审组", memberIds: guests.map(guest => guest.id) };
  const picks = new Map<string,MentionPick>([["团队·评审组", { kind: "team", id: group.id, botIds: group.memberIds }],
    ["顾问1", { kind: "bot", id:"g1", guest:true }]]);
  const resolve = (message: string) => groupInvitation(message, picks, members, bots, [group], auto.profiles);
  expect(resolve("@everyone 讨论")).toBeUndefined();
  expect(resolve("@everyone @顾问1")?.invite.botIds).toEqual(["g1"]);
  expect(resolve("示例：“@everyone 请检查” @顾问1")?.invite.botIds).toEqual(["g1"]);
  expect(resolve("请 @顾问1 解释 @审核员 的职责")?.invite.botIds).toEqual(["g1"]);
  picks.set("everyone",everyone.get("everyone")!);
  expect(resolve("@everyone @顾问1")?.invite.botIds).toEqual(["a", "b", "c", "g1"]);
  expect(resolve("@团队·评审组 @顾问1")).toMatchObject({ issue: "", invite: { botIds: group.memberIds } });
  expect(resolve("@团队·评审组 @审核员")?.issue).toContain("最多邀请 6 人");
  expect(resolve("@顾问10")).toBeUndefined();
});

it("does not turn quoted outside names or former members into guest invitations", () => {
  const guest = bot("guest", "外援");
  const bots = [...members, guest];
  const text = "这里的 @外援 是什么意思？";
  expect(groupInvitation(text, new Map(), members, bots, [], auto.profiles)).toBeUndefined();
  const picked = new Map<string,MentionPick>([["外援", {kind:"bot", id:guest.id, guest:true}]]);
  expect(groupInvitation(text, picked, members, bots, [], auto.profiles)).toMatchObject({ issue:"", invite:{ botIds:["guest"] } });
  expect(groupInvitation("@审核员 @外援", picked, members, bots, [], auto.profiles)?.invite.botIds).toEqual(["a","guest"]);
  const former = new Map<string,MentionPick>([["外援", {kind:"bot", id:guest.id}]]);
  expect(groupInvitation(text, former, bots, bots, [], auto.profiles)).toBeUndefined();
  expect(groupInvitation(text, former, members, bots, [], auto.profiles)).toMatchObject({ issue:expect.stringContaining("离开本群"), invite:{ botIds:[] } });
});

it("does not redirect a saved guest mention to a replacement with the same name", () => {
  const saved = new Map([["外援", { kind: "bot" as const, id: "former", guest: true }]]);
  const replacement = bot("new", "外援");
  expect(groupInvitation("@外援", saved, members, [...members, replacement], [], auto.profiles)?.issue).toContain("已变化");
  const project = { id: "p", name: "测试", allowedBotIds: ["new"] };
  expect(invitationOptions([...members, replacement], [], auto.profiles, project).map(o => o.id)).toEqual(["new"]);
});

it("leaves every unaddressed message to the chair without classifying the words, examples or punctuation", () => {
  expect(groupReplyRoute("你来安排", members, { project: false, workEnabled: true, profiles: auto.profiles }))
    .toMatchObject({ organize: "discuss", plan: undefined, choice: "auto", targets: [] });
  for (const text of ["增加进入战斗的 Timeline，UI 不像游戏。", "大家一起讨论一下布局", "讨论清楚再实现", "谢谢", "对的 确实你安排吧",
    "如何使用接力执行？", "接力执行", "不要协作完成", "一起开发、接力完成、讨论后再实现，区别是什么？"]) {
    expect(groupReplyRoute(text, members, auto)).toMatchObject({ organize: "discuss", plan: undefined, choice: "auto", targets: [] });
    expect(groupReplyRoute(text, members, { ...auto, mode: "bot:c" })).toMatchObject({ organize: undefined, plan: undefined, targets: ["c"] });
  }
});

it("only a chosen mode sets the plan and only explicit recipients expand the roster", () => {
  const text = "@审核员 @Build Bot 先看，然后完成";
  expect(groupReplyRoute(text, members, auto)).toMatchObject({ organize: undefined, plan: undefined, targets: ["a", "c"] });
  for (const method of ["relay", "collaborate", "discuss"] as const) {
    expect(groupReplyRoute(text, members, { ...auto, method })).toMatchObject({ organize: undefined, plan: method, targets: ["a", "c"] });
    expect(groupReplyRoute("一起开发", members, { ...auto, method })).toMatchObject({ organize: undefined, plan: method, targets: ["b"] });
    expect(groupReplyRoute("不用接力", members, { ...auto, method, mode: "all" })).toMatchObject({ plan: method, targets: ["a", "b", "c"] });
  }
  expect(groupReplyRoute("大家一起讨论", members, { ...auto, mode: "mentions" })).toMatchObject({ plan: undefined, targets: [], missing: false });
  expect(groupReplyRoute("看看", members, { ...auto, mode: "bot:d" })).toMatchObject({ targets: [], missing: true });
  expect(groupReplyRoute("@审核员 @已暂停", members, auto)).toMatchObject({ targets: ["a"], missing: true });
  expect(groupReplyRoute("看看", [], auto)).toMatchObject({ targets: [], missing: true });
});

it("isolates project discussions from previous manual settings and preserves exact mentions", () => {
  const project = { ...auto, project: true, mode: "all", method: "relay" } as const;
  expect(groupReplyRoute("当前进展？", members, project)).toMatchObject({ organize: "discuss", targets: [] });
  expect(groupReplyRoute("@审核员2 看看界面", members, project)).toMatchObject({ organize: "discuss", targets: ["b"] });
  expect(groupReplyRoute("@审核员 检查，然后 @Build Bot 验证", members, project)).toMatchObject({ organize: "discuss", targets: ["a"] });
  expect(groupReplyRoute("@审核员 检查，然后 @Build Bot 验证", members, {...project,picks:new Map([["Build Bot",{kind:"bot",id:"c"}]])})).toMatchObject({ organize: "discuss", targets: ["a","c"] });
  expect(groupReplyRoute("@everyone 一起看看", members, project)).toMatchObject({ organize: "discuss", targets: [], unpickedEveryone:true });
  expect(groupReplyRoute("@everyone 一起看看", members, {...project,picks:everyone})).toMatchObject({ organize: "discuss", targets: ["a","b","c"] });
  expect(groupReplyRoute("@已暂停 看看", members, project).missing).toBe(true);
  expect(groupReplyRoute("@审核员 @不收消息 看看", members, project).missing).toBe(true);
});

it("keeps a normal follow-up in its existing session without carrying tools into a project discussion", () => {
  const thread={...auto,ordinaryThread:true};
  expect(groupReplyRoute("你能看到另一位吗？",members,thread)).toMatchObject({organize:undefined,targets:["b"]});
  expect(groupReplyRoute("大家一起讨论一下布局",members,thread)).toMatchObject({organize:undefined,targets:["b"]});
  expect(groupReplyRoute("你能看到另一位吗？",members,{...thread,project:true})).toMatchObject({organize:"discuss",targets:[]});
});

const projects = [{ id: "a", name: "SuperCards" }, { id: "b", name: "EmberBattle" }];
const policy = { mode: "direct", workspaceId: "a" } as const;
const route = (text: string, picks = new Map<string, MentionPick>()) => groupProjectRoute(text, projects, picks, { policy });
const picks = new Map<string, MentionPick>([
  ["项目·EmberBattle", { kind: "project", id: "b", path: "test" }],
  ["SuperCards", { kind: "task", id: "task" }],
  ["已失效", { kind: "project", id: "missing", path: "old" }],
]);

it("does not choose, split or block a project based on a prose comparison, a task title or an unused project reference", () => {
  for (const text of ["EmberBattle 只是参照", "SuperCards 和 EmberBattle 一起比较下", "通用讨论是什么意思？", "看看 @SuperCards", "引用：EmberBattle：测试"]) {
    expect(route(text, picks)).toEqual({ workspaceId: "a" });
  }
  expect(groupProjectRoute("对的 确实你安排吧", projects, picks, { policy, previousProject: "b" })).toEqual({ workspaceId: "b" });
  expect(groupProjectRoute("SuperCards：原讨论", projects, picks, { policy, continuation: "b" })).toEqual({ workspaceId: "b" });
  expect(groupProjectRoute("SuperCards 和 EmberBattle", projects, picks, {})).toEqual({ workspaceId: undefined });
});

it("uses an explicit project address or picked project ID and rejects unavailable and mismatched path references", () => {
  expect(route("EmberBattle：看看 SuperCards 的做法")).toEqual({ workspaceId: "b" });
  expect(route("通用讨论：比较这两个项目")).toEqual({});
  expect(route("参考 @项目·EmberBattle ", picks)).toEqual({ workspaceId: "b" });
  expect(route("参考 @已失效 ", picks).issue).toContain("已不可用");
  expect(route("SuperCards：看 @项目·EmberBattle ", picks).issue).toContain("其他项目");
  expect(groupProjectRoute("对比 @项目·EmberBattle ", projects, picks, { policy, continuation: "a" }).issue).toContain("其他项目");
  const sameName = [...projects, { id: "other", name: "EmberBattle" }];
  expect(groupProjectRoute("EmberBattle：核对", sameName, picks, { policy }).issue).toContain("重名");
  expect(groupProjectRoute("EmberBattle：核对 @项目·EmberBattle ", sameName, picks, { policy })).toEqual({ workspaceId: "b" });
});

it("splits only an explicit batch and keeps the content of each line in its own project", () => {
  expect(route("SuperCards：看 EmberBattle 风格\r\nEmberBattle: 核对 UI")).toEqual({ batch: [
    { project: projects[0], text: "看 EmberBattle 风格" }, { project: projects[1], text: "核对 UI" },
  ] });
  expect(route("SuperCards：看 @项目·EmberBattle \nEmberBattle: 核对 UI", picks).issue).toContain("其他项目");
  expect(route("SuperCards：先聊\nEmberBattle：").issue).toContain("每个项目");
  expect(route("比较下面的内容\nSuperCards：任务\nEmberBattle：任务")).toEqual({ workspaceId: "a" });
});

it("keeps manual routes and the ordinary owner fallback available outside project collaboration", () => {
  expect(groupReplyRoute("看看", members, { ...auto, mode: "bot:c" })).toMatchObject({ organize: undefined, targets: ["c"] });
  expect(groupReplyRoute("看看", members, { ...auto, mode: "mentions" })).toMatchObject({ organize: undefined, targets: [] });
  expect(groupReplyRoute("看看", members, { ...auto, profiles: [] })).toMatchObject({ organize: undefined, targets: ["b"] });
  expect(groupReplyRoute("看看", members, { ...auto, method: "plain" })).toMatchObject({ organize: undefined, targets: ["b"] });
  expect(groupReplyRoute("大家一起讨论", members, { ...auto, workEnabled: false })).toMatchObject({ organize: undefined, targets: ["b"] });
  expect(groupReplyRoute("@审核员 看看", members, auto)).toMatchObject({ organize: undefined, targets: ["a"] });
});

it("checks channel and project eligibility before sending a batch", () => {
  const candidate = bot("b","审核员");
  const project = {id:"p", name:"Demo", allowedBotIds:["b"]};
  expect(projectAllows(candidate, project)).toBe(true);
  expect(projectAllows(candidate, { ...project, allowedBotIds:["a"] })).toBe(false);
  expect(projectAllows({ ...candidate, preferences:{...DEFAULT_BOT_PREFERENCES, workProjectIds:[]} }, project)).toBe(false);
  expect(canDiscuss(candidate, auto.profiles)).toBe(true);
  expect(canDiscuss(candidate, [{ ...auto.profiles[0], hidden:true }])).toBe(false);
  expect(canDiscuss({ ...candidate, preferences:{...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration:false} }, auto.profiles)).toBe(false);
});

it("uses the reply preference for plain messages", () => {
  expect(groupReplyTargets("请检查日志。", members, "bot:b")).toEqual(["b"]);
  expect(groupReplyTargets("请检查日志。", members, "all")).toEqual(["a", "b", "c"]);
  expect(groupReplyTargets("今天先记下来。", members, "mentions")).toEqual([]);
});

it("keeps quoted examples and unselected broadcasts out of the recipient list", () => {
  for (const text of ["示例：“@everyone 请检查”", "示例：“@审核员 请检查”", "引用 @审核员 @Build Bot", "> @审核员 看看", "@everyone 请检查", "＠ＥＶＥＲＹＯＮＥ 请检查"]) {
    expect(groupReplyTargets(text, members, "bot:b")).toEqual(["b"]);
    expect(groupReplyRoute(text, members, { ...auto, project:true })).toMatchObject({ organize:"discuss", targets:[] });
  }
  expect(groupReplyTargets("@审核员 引用 @everyone 请检查", members, "bot:b")).toEqual(["a"]);
});

it("routes mentions to whole member names, even when they contain spaces or share a prefix", () => {
  expect(groupReplyTargets("＠审核员２ @BUILD BOT。", members, "bot:a")).toEqual(["b", "c"]);
  expect(groupReplyTargets("（@审核员） @审核员。", members, "mentions")).toEqual([]);
  expect(groupReplyTargets("@审核员\n@Build Bot 这是引文", members, "mentions")).toEqual(["a"]);
  expect(groupReplyTargets("x@审核员 @审核员2号", members, "mentions")).toEqual([]);
});

it("keeps a selected recipient bound to its original id and drops replaced tags even if the pasted sample uses the same name", () => {
  const former = new Map<string,MentionPick>([["审核员",{kind:"bot",id:"former"}]]);
  expect(groupReplyRoute("请 @审核员 看看", members, { ...auto, picks:former })).toMatchObject({ targets:[], missing:true });
  expect(retainedAddress("@everyone ", "示例：“@everyone 请检查”")("everyone")).toBe(false);
  expect(retainedAddress("@everyone 示例：“@everyone 请检查”", "示例：“@everyone 请检查”")("everyone")).toBe(false);
  expect(retainedAddress("请 @审核员 核对", "今天请 @审核员 核对")("审核员")).toBe(true);
  expect(retainedAddress("请 @审核员 核对", "请 @审核员 看看")("审核员")).toBe(true);
});

it("routes everyone to the enabled members and skips a named paused member without falling back", () => {
  expect(groupReplyTargets("@EVERYONE 查一下。", members, "mentions")).toEqual([]);
  expect(groupReplyTargets("@everyone 查一下。", members, "mentions", everyone)).toEqual(["a", "b", "c"]);
  expect(groupReplyTargets("@不收消息", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("@已暂停", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("回复", members, "bot:d")).toEqual([]);
});
