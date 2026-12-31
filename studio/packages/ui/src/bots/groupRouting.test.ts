import { expect, it } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type StudioBot } from "@amo-studio/protocol";
import { canDiscuss, groupReplyRoute, groupReplyTargets, inferCoordination, projectAllows, suggestedMode } from "./groupRouting.js";
import { groupInvitation, invitationOptions } from "./groupInvitations.js";

it("uses the summary recommendation only for automatic planning and never upgrades a discussion", () => {
  const recommendation = "建议方式：接力\n先处理，再检查。";
  expect(suggestedMode({ mode:"collaborate", automatic:true }, recommendation)).toBe("relay");
  expect(suggestedMode({ mode:"discuss", automatic:true }, recommendation)).toBe("discuss");
  expect(suggestedMode({ mode:"collaborate" }, recommendation)).toBe("collaborate");
  expect(suggestedMode({ mode:"collaborate", automatic:true }, "正文提及建议方式：接力")).toBe("collaborate");
});

it("suggests group coordination for explicit requests while leaving ordinary messages alone", () => {
  expect(inferCoordination("优化聊天界面，讨论好方案再动手")).toBe("collaborate");
  expect(inferCoordination("请大家一起讨论一下布局，先别开工")).toBe("discuss");
  expect(inferCoordination("@设计 检查布局，然后 @测试 复核交互")).toBe("relay");
  for (const text of ["收到", "如何使用接力执行？", "不要协作完成", "先聊聊，别开工", "@设计 @测试 分别提个建议"])
    expect(inferCoordination(text)).toBeUndefined();
});

const bot = (id: string, name: string, enabled = true): StudioBot => ({
  id, name, enabled, profileId: "mock", workspaceId: null, taskId: null, homeSessionId: null, purpose: "", memory: "",
});
const members = [bot("a", "审核员"), bot("b", "审核员2"), bot("c", "Build Bot"), bot("d", "已暂停", false), { ...bot("e", "不收消息"), preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false } }];

const auto = { project: false, ownerId: "b", workEnabled: true, method: "auto", mode: "auto",
  profiles: [{ id: "mock", label: "测试", runtime: "codex", provider: null, model: null }] } as const;

it("keeps everyone local and checks the final deduplicated invitation before sending", () => {
  const guests = Array.from({ length: 6 }, (_, index) => bot("g" + index, "顾问" + index));
  const bots = [...members, ...guests];
  const group = { id: "group", name: "评审组", memberIds: guests.map(guest => guest.id) };
  const picks = new Map([["团队·评审组", { kind: "team" as const, id: group.id, botIds: group.memberIds }]]);
  const resolve = (message: string) => groupInvitation(message, picks, members, bots, [group], auto.profiles);
  expect(resolve("@everyone 讨论")).toBeUndefined();
  expect(resolve("@everyone @顾问1")?.invite.botIds).toEqual(["a", "b", "c", "g1"]);
  expect(resolve("@团队·评审组 @顾问1")).toMatchObject({ issue: "", invite: { botIds: group.memberIds } });
  expect(resolve("@团队·评审组 @审核员")?.issue).toContain("最多邀请 6 人");
  expect(resolve("@顾问10")).toBeUndefined();
});

it("does not redirect a saved guest mention to a replacement with the same name", () => {
  const saved = new Map([["外援", { kind: "bot" as const, id: "former", guest: true }]]);
  const replacement = bot("new", "外援");
  expect(groupInvitation("@外援", saved, members, [...members, replacement], [], auto.profiles)?.issue).toContain("已变化");
  const project = { id: "p", name: "测试", allowedBotIds: ["new"] };
  expect(invitationOptions([...members, replacement], [], auto.profiles, project).map(o => o.id)).toEqual(["new"]);
});

it("delegates recipient selection even without a routing keyword and never broadcasts a suggestion", () => {
  expect(groupReplyRoute("增加进入战斗的 Timeline，UI 不像游戏。", members, auto)).toMatchObject({ organize: "discuss", targets: [] });
  expect(groupReplyRoute("大家一起讨论一下布局", members, auto)).toMatchObject({ organize: "discuss", choice: "auto", targets: [] });
  expect(groupReplyRoute("讨论清楚再实现", members, auto)).toMatchObject({ organize: "collaborate", targets: [] });
  expect(groupReplyRoute("谢谢", members, auto)).toMatchObject({ organize: "discuss", targets: [] });
});

it("isolates project discussions from previous manual settings and preserves exact mentions", () => {
  const project = { ...auto, project: true, mode: "all", method: "relay" } as const;
  expect(groupReplyRoute("当前进展？", members, project)).toMatchObject({ organize: "discuss", targets: [] });
  expect(groupReplyRoute("@审核员2 看看界面", members, project)).toMatchObject({ organize: "discuss", targets: ["b"] });
  expect(groupReplyRoute("@审核员 检查，然后 @Build Bot 验证", members, project)).toMatchObject({ organize: "discuss", targets: ["a","c"] });
  expect(groupReplyRoute("@everyone 一起看看", members, project)).toMatchObject({ organize: "discuss", targets: ["a","b","c"] });
  expect(groupReplyRoute("@已暂停 看看", members, project).missing).toBe(true);
  expect(groupReplyRoute("@审核员 @不收消息 看看", members, project).missing).toBe(true);
});

it("keeps a normal follow-up in its existing session without carrying tools into a project discussion", () => {
  const thread={...auto,ordinaryThread:true};
  expect(groupReplyRoute("你能看到另一位吗？",members,thread)).toMatchObject({organize:undefined,targets:["b"]});
  expect(groupReplyRoute("大家一起讨论一下布局",members,thread)).toMatchObject({organize:"discuss",targets:[]});
  expect(groupReplyRoute("你能看到另一位吗？",members,{...thread,project:true})).toMatchObject({organize:"discuss",targets:[]});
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

it("routes mentions to whole member names, even when they contain spaces or share a prefix", () => {
  expect(groupReplyTargets("给你：＠审核员２ @BUILD BOT。", members, "bot:a")).toEqual(["b", "c"]);
  expect(groupReplyTargets("（@审核员） @审核员。", members, "mentions")).toEqual(["a"]);
  expect(groupReplyTargets("x@审核员 @审核员2号", members, "mentions")).toEqual([]);
});

it("routes everyone to the enabled members and skips a named paused member without falling back", () => {
  expect(groupReplyTargets("@EVERYONE 查一下。", members, "mentions")).toEqual(["a", "b", "c"]);
  expect(groupReplyTargets("@不收消息", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("@已暂停", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("回复", members, "bot:d")).toEqual([]);
});
