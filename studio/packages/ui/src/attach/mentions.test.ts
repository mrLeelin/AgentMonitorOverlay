import { describe, expect, it } from "vitest";
import { sessionRoutingMention, type FileMark, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { bindMention, editedPicks, mentionOffsets, moveMentions, recalledPicks, quickCommitBrief, mentionGroups, mentionSpans, nearbySessions, splitMentionRefs, routingMentions, routingMentionError, withMentionRefs } from "./mentions.js";

const task = (id: string, title: string, extra: Partial<Task> = {}) => ({ id, title, column: "doing", archivedAt: null, workspaceId: "w1", topicId: null, ...extra }) as unknown as Task;
const session = (id: string, title: string, extra: Partial<Session> = {}) =>
  ({ id, title, taskId: "t1", topicId: null, workspaceId: "w1", kind: "main", archivedAt: null, updatedAt: "2026-10-13T10:00:00Z", ...extra }) as unknown as Session;

describe("@ suggestions", () => {
  it("keeps the complete session title when it contains a numbered image", () => {
    const name = "检查【图片 1：首页.png】";
    const sent = withMentionRefs("@" + name, new Map([[name, { kind: "session" as const, id: "s1", taskId: null }]]));
    expect(splitMentionRefs(sent).names.get(name)).toBe("AMO 会话 s1");
  });
  it("lists all available bots even before typing a name", () => {
    const bots = ["一", "二", "三", "四", "五", "提交Git"].map(name => ({ id: name, name, purpose: "" }));
    const names = (query: string) => mentionGroups({ query, bots, tasks: [], sessions: [], current: null, files: [] })
      .find(group => group.kind === "bot")?.options.map(option => option.name);
    expect(names("")).toEqual(bots.map(bot => bot.name));
    expect(names("git")).toEqual(["提交Git"]);
  });
  const current = session("s0", "这里");
  const sessions = [
    current,
    session("s1", "摸底", { updatedAt: "2026-10-13T09:00:00Z" }),
    session("s2", "改导入器", { updatedAt: "2026-10-13T11:00:00Z" }),
    session("s3", "别的项目", { workspaceId: "w2" }),
    session("s4", "同专题", { workspaceId: "w2", topicId: "p1", taskId: null }),
    session("s5", "子 agent", { kind: "sub" }),
    session("s6", "归档的", { archivedAt: "2026-10-01T00:00:00Z" }),
  ];

  it("offers sessions of the same project (and topic), newest first, not this one, subagents or archived ones", () => {
    expect(nearbySessions(sessions, current).map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(nearbySessions(sessions, { ...current, topicId: "p1" }).map((s) => s.id)).toEqual(["s2", "s4", "s1"]);
  });

  it("groups tasks, sessions and files, and always ends with 找文件…", () => {
    const groups = mentionGroups({
      query: "",
      tasks: [task("t1", "掉落表"), task("t2", "旧的", { archivedAt: "x" } as Partial<Task>)],
      sessions,
      current,
      files: [{ path: "src/app/main.ts", size: 1, modifiedAt: null, change: "M" }],
    });
    expect(groups.map((g) => g.heading)).toEqual(["任务", "会话", "最近改动的文件", ""]);
    expect(groups[0]!.options.map((o) => o.name)).toEqual(["掉落表"]);
    expect(groups[2]!.options[0]).toMatchObject({ kind: "file", id: "src/app/main.ts", name: "main.ts", hint: "src/app" });
    expect(groups.at(-1)!.options[0]).toMatchObject({ kind: "find", name: "找文件…" });
  });

  it("filters by the query and drops empty groups; pinned tasks first", () => {
    const groups = mentionGroups({ query: "导入", tasks: [task("t1", "掉落表"), task("t3", "导入 B"), task("t4", "导入 A", { topicId: "pin" })], pinnedTask: (t) => t.topicId === "pin", sessions, current, files: [] });
    expect(groups.map((g) => g.kind)).toEqual(["task", "session", "find"]);
    expect(groups[0]!.options.map((o) => o.name)).toEqual(["导入 A", "导入 B"]);
    expect(groups[1]!.options.map((o) => o.id)).toEqual(["s2"]);
  });
});

describe("@ 标记的文件 (S12-D)", () => {
  const mark = (id: string, path: string, note: string, extra: Partial<FileMark> = {}) =>
    ({ id, path, note, workspaceId: "w1", startLine: null, endLine: null, order: 0, createdAt: "", updatedAt: "", exists: true, folder: false, ...extra }) as FileMark;
  const marks = [
    mark("m1", "C:\\game\\drop.lua", "掉落表\n第二行", { startLine: 12, endLine: 30 }),
    mark("m2", "C:\\game\\docs\\boss.md", ""),
    mark("m3", "C:\\game\\gone.lua", "掉落", { exists: false }),
  ];
  const base = { tasks: [], sessions: [], current: null, files: [] };

  it("lists the project's marks after sessions, with their range and the note's first line", () => {
    const groups = mentionGroups({ ...base, query: "", marks });
    expect(groups.map((g) => g.heading)).toEqual(["书签里的文件", ""]);
    expect(groups[0]!.options).toEqual([
      { kind: "mark", id: "m1", name: "drop.lua:12-30", hint: "掉落表" },
      { kind: "mark", id: "m2", name: "boss.md", hint: "C:\\game\\docs" },
    ]);
  });

  it("matches the query against the path and the note; missing files are left out", () => {
    expect(mentionGroups({ ...base, query: "掉落", marks })[0]!.options.map((o) => o.id)).toEqual(["m1"]);
    expect(mentionGroups({ ...base, query: "BOSS", marks })[0]!.options.map((o) => o.id)).toEqual(["m2"]);
    expect(mentionGroups({ ...base, query: "zzz", marks }).map((g) => g.kind)).toEqual(["find"]);
  });
});

describe("the message as sent", () => {
  it("says which tasks and sessions the @ names are, only for names still in the text", () => {
    const picked = new Map([
      ["掉落表", { kind: "task" as const, id: "t1" }],
      ["摸底", { kind: "session" as const, id: "s1", taskId: "t1" }],
      ["删掉了", { kind: "task" as const, id: "t9" }],
    ]);
    expect(withMentionRefs("看 @掉落表 和 @摸底", picked)).toBe(
      "看 @掉落表 和 @摸底\n\n提到的任务：\n- @掉落表：AMO 任务 t1（可用当前会话的 AMO 任务查询工具查看）\n\n提到的会话：\n- @摸底：AMO 会话 s1，属于任务 t1（可以用 AMO 的 session_tree 查看）",
    );
    expect(withMentionRefs("没有提到", picked)).toBe("没有提到");
  });
});

describe("mentionSpans", () => {
  it("does not match a longer name or act on a quoted copy after replacement", () => {
    expect(mentionSpans("讨论 @甲方 的要求", ["甲"])).toEqual([{ text: "讨论 @甲方 的要求", mention: false }]);
    const old = new Map([["快速提交", bindMention({ kind: "commit", push: true }, 0)]]);
    const example = "只是解释“@快速提交”这四个字";
    expect(withMentionRefs(example, old)).toBe(example);
    const replacement = "@快速提交 的说明";
    const kept = editedPicks("@快速提交 ", replacement, old, new Map());
    expect(withMentionRefs(replacement, kept)).toBe(replacement);
    expect(withMentionRefs("@快速提交", recalledPicks("@快速提交", old))).toBe("@快速提交");
    expect(withMentionRefs("@快速提交", new Map([["快速提交", { kind: "commit", push: true }]]))).toBe("@快速提交");
  });

  it("keeps an untouched chip through an insertion and cannot transfer it to a second occurrence", () => {
    const before = "@甲 核对 @甲";
    const original = new Map([["甲", bindMention({ kind: "bot", id: "first" }, 0)]]);
    const kept = editedPicks(before, "请 " + before, original, moveMentions(mentionOffsets(original), 0, 0, 2));
    expect(kept.get("甲")?.binding).toEqual({ ...original.get("甲")!.binding, at: 2 });
    expect(editedPicks(before, before.slice(3), original, moveMentions(mentionOffsets(original), 0, 3, 0)).size).toBe(0);
    expect(editedPicks(before, "@甲方 核对 @甲", original, mentionOffsets(original)).size).toBe(0);
  });

  it("cuts out the picked names, longest first, and leaves other @ alone", () => {
    expect(mentionSpans("看 @掉落表 和 @掉落表二 再问 @别人", ["掉落表", "掉落表二"])).toEqual([
      { text: "看 ", mention: false },
      { text: "@掉落表", mention: true },
      { text: " 和 ", mention: false },
      { text: "@掉落表二", mention: true },
      { text: " 再问 @别人", mention: false },
    ]);
    expect(mentionSpans("没有提及", [])).toEqual([{ text: "没有提及", mention: false }]);
  });
});

describe("派工组和快捷指令", () => {
  const routingConfig = { groups: [{ id: "g1", name: "开发", lanes: [] }, { id: "g2", name: "开发 协作", lanes: [] }], behaviors: [], defaultGroupId: "g1" };
  const picked = new Map([["派工组·开发", { kind: "routing" as const, id: "g1" }], ["派工组·开发 协作", { kind: "routing" as const, id: "g2" }]]);

  it("offers group and name searches, marks the default, and binds only a complete selected mention", () => {
    const menu = (query: string) => mentionGroups({ query, tasks: [], sessions: [], current: null, files: [], routingConfig });
    expect(menu("派工组")[0]?.options).toMatchObject([{ name: "派工组·开发", hint: expect.stringContaining("默认") }, { name: "派工组·开发 协作" }]);
    expect(menu("协作")[0]?.options).toMatchObject([{ id: "g2" }]);
    const text = "开一个子会话 @派工组·开发 协作";
    const sent = withMentionRefs(text, picked);
    expect(sessionRoutingMention(sent)).toMatchObject({ id: "g2", tag: "派工组·开发 协作" });
    expect(sessionRoutingMention(sent.slice(0, 60))).toBeUndefined();
    expect(splitMentionRefs(sent).text).toBe(text);
    expect(splitMentionRefs(sent).names.get("派工组·开发 协作")).toContain("session_routes");
    expect(splitMentionRefs(sent).names.get("派工组·开发 协作")).toContain("直接用 session_start 填 model");
    const oldBlock = '\n\n子会话派工组（仅本条消息） "g2"\n- @派工组·开发 协作：先用 session_routes 查询本组的行为和模型，开 AMO 子会话时用 session_start 填 route。';
    expect(sessionRoutingMention(text + oldBlock)).toEqual({ id: "g2", tag: "派工组·开发 协作", block: oldBlock });
    expect(withMentionRefs("去掉了", picked)).toBe("去掉了");
    expect(sessionRoutingMention(text)).toBeUndefined();
    expect(routingMentionError(routingMentions(text, picked), routingConfig)).toBeNull();
    expect(routingMentionError(routingMentions(text + " @派工组·开发", picked), routingConfig)).toContain("只能指定一个");
    expect(routingMentionError(["deleted"], routingConfig)).toContain("已删除");
  });

  it("keeps retired setup references readable without turning them into routing instructions", () => {
    const old = '用 @子会话·Sonnet·high\n\n子会话的设定（旧版）\n- @子会话·Sonnet·high：session_start 带 setup: "旧版"';
    expect(splitMentionRefs(old).names.get("子会话·Sonnet·high")).toContain("旧版");
    expect(sessionRoutingMention(old)).toBeUndefined();
  });

  it("「@快速提交」 tells the model to commit split by content, pull with a merge, push only when chosen, and ask about the unclear and conflicts (10-26)", () => {
    expect(withMentionRefs("改完了 @快速提交", new Map([["快速提交", bindMention({ kind: "commit", push: false }, 4)]]))).toBe(`改完了 @快速提交\n\n${quickCommitBrief(false)}`);
    const picked = new Map([["快速提交", bindMention({ kind: "commit", push: true }, 4)]]);
    expect(withMentionRefs("改完了 @快速提交", picked)).toBe(`改完了 @快速提交\n\n${quickCommitBrief(true)}`);
    for (const push of [false, true]) {
      expect(quickCommitBrief(push)).toContain("分成多条 commit");
      expect(quickCommitBrief(push)).toContain("git pull --no-rebase");
      expect(quickCommitBrief(push)).toContain("冲突时不要自己挑");
    }
    expect(quickCommitBrief(false)).toContain("不要 push");
    // A name that only starts with a picked one is not it.
    expect(withMentionRefs("@快速提交吧", new Map([["快速提交吧", { kind: "task" as const, id: "t1" }], ["快速提交", { kind: "commit" as const, push: false }]]))).not.toContain("是人要你现在做的事");
    expect(quickCommitBrief(true)).toContain("git push 到上游");
    expect(quickCommitBrief(true)).toContain("不要 --force");
    expect(withMentionRefs("算了", picked)).toBe("算了");
  });

  it("reads a sent message back: the person's text, its @ names with what was said of them, and 快速提交 (2026-10-28)", () => {
    const body = "改完 @掉落表 了，@快速提交";
    const sent = withMentionRefs(body, new Map([["掉落表", { kind: "task" as const, id: "t1" }], ["快速提交", bindMention({ kind: "commit", push: true }, body.indexOf("@快速提交"))]]));
    const back = splitMentionRefs(sent);
    expect(back.text).toBe("改完 @掉落表 了，@快速提交");
    expect(back.commit).toEqual({ push: true });
    expect([...back.names.keys()]).toEqual(["掉落表", "快速提交"]);
    expect(back.names.get("掉落表")).toContain("AMO 任务 t1");
    expect(splitMentionRefs(withMentionRefs("@快速提交", new Map([["快速提交", bindMention({ kind: "commit", push: false }, 0)]]))).commit).toEqual({ push: false });
    // A message without them is left as it is.
    expect(splitMentionRefs("提到的任务：随便写写")).toEqual({ text: "提到的任务：随便写写", names: new Map(), commit: null, blocks: "" });
  });
});

describe("projects, and sessions under their tasks (the new-task page, 2026-10-29)", () => {
  const ws = (id: string, name: string) => ({ id, name, path: `G:\\${name}`, createdAt: "" }) as unknown as Workspace;
  const projects = [ws("w1", "BattleConfig"), ws("w2", "IceTools")];
  const sessions = [
    session("s1", "数值对比", { taskId: "t1", runtime: "codex", updatedAt: "2026-10-13T09:00:00Z" }),
    session("s2", "写结论", { taskId: "t1", runtime: "claude", updatedAt: "2026-10-13T11:00:00Z" }),
    session("s3", "子 agent", { taskId: "t1", kind: "sub" }),
    session("s4", "冰的会话", { taskId: "t2", runtime: "codex" }),
  ];
  const tasks = [task("t1", "冰冻炮迭代复核"), task("t2", "掉落表")];

  it("lists each task's sessions under it, then the projects; no 找文件… without a project", () => {
    const groups = mentionGroups({ query: "", tasks, sessions, current: null, files: [], projects, sessionsUnderTasks: true, find: false });
    expect(groups.map((g) => g.heading)).toEqual(["任务", "项目"]);
    expect(groups[0]!.options.map((o) => `${o.kind}:${o.name}${o.sub ? "↳" : ""}`)).toEqual(["task:冰冻炮迭代复核", "session:写结论↳", "session:数值对比↳", "task:掉落表", "session:冰的会话↳"]);
    expect(groups[0]!.options[1]).toMatchObject({ hint: "Claude" });
    expect(groups[1]!.options[0]).toMatchObject({ kind: "project", id: "w1", name: "BattleConfig", hint: "G:\\BattleConfig" });
  });

  it("a task shows when one of its sessions matches, with only those", () => {
    const groups = mentionGroups({ query: "冰", tasks, sessions, current: null, files: [], projects, sessionsUnderTasks: true, find: false });
    expect(groups[0]!.options.map((o) => o.name)).toEqual(["冰冻炮迭代复核", "写结论", "数值对比", "掉落表", "冰的会话"]);
    const narrow = mentionGroups({ query: "结论", tasks, sessions, current: null, files: [], projects, sessionsUnderTasks: true, find: false });
    expect(narrow.map((g) => g.kind)).toEqual(["task"]);
    expect(narrow[0]!.options.map((o) => o.name)).toEqual(["冰冻炮迭代复核", "写结论"]);
  });

  it("the composer keeps its groups and puts projects after sessions", () => {
    const current = session("s0", "这里");
    const groups = mentionGroups({ query: "i", tasks: [], sessions: [current], current, files: [], projects });
    expect(groups.map((g) => g.kind)).toEqual(["project", "find"]);
    expect(groups[0]!.options.map((o) => o.name)).toEqual(["BattleConfig", "IceTools"]);
  });

  it("a picked project is named with its folder, and read back", () => {
    const message = withMentionRefs("看看 @IceTools 里的导出", new Map([["IceTools", { kind: "project" as const, id: "w2", path: "G:\\IceTools" }]]));
    expect(message).toBe("看看 @IceTools 里的导出\n\n提到的项目：\n- @IceTools：AMO 项目 w2，文件夹 G:\\IceTools（可以用 AMO 的 project_context 查看）");
    const back = splitMentionRefs(message);
    expect(back.text).toBe("看看 @IceTools 里的导出");
    expect([...back.names.keys()]).toEqual(["IceTools"]);
  });
});
