import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { ModelProfile, TaskResult } from "@amo-studio/protocol";
import { afterEach, expect, it } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { botTaskInstructions } from "./data.js";
import { BOT_PROJECT_NOTE_MAX } from "./files.js";
import { appendLines, lessonKey, lessonLines } from "./lessons.js";

const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function start() {
  const root = mkdtempSync(join(tmpdir(), "amo-lessons-test-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { host.duty.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  const project = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return store.addWorkspace({ name, path });
  };
  const bot = host.bots.save({ name: "持卡员", profileId: "mock", purpose: "做界面", memory: "已知：先读 HANDOFF", workspaceId: null, enabled: true });
  const card = (workspaceId: string, title: string) => {
    const task = store.createTask({ title, workspaceId });
    store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify({ bot: { id: bot.id, name: bot.name, profileId: "mock", avatar: null }, profileId: "mock", options: {}, prompt: "你是持卡员", skills: [] }));
    return task;
  };
  let n = 0;
  const result = (taskId: string, lessons: TaskResult["lessons"]) => ({ id: `result-${++n}`, taskId, submittedByBotId: bot.id, lessons }) as TaskResult;
  return { host, store, bot, project, card, result };
}

it("preserves technical symbols, versions and code identifiers while folding prose", () => {
  const lines = ["宽度 < 800", "宽度 > 800", "C++", "C#", "1.10", "11.0", "foo_bar", "fooBar", "FooBar"];
  expect(lessonLines(lines.join("\n"))).toEqual(lines);
  expect(lessonLines("1. Run  tests.\n- run tests。")).toEqual(["Run  tests."]);
});

it("does not reintroduce disabled or corrected rules or preferences from a later project lesson", () => {
  const { host, bot, project, card, result } = start();
  const scope = { botId: bot.id, workspaceId: project("游戏").id };
  const task = card(scope.workspaceId, "界面检查");
  host.bots.acceptedLessons(task, result(task.id, { project: "先画草图" }));
  const first = host.practices.library(scope);
  const id = first.rules[0]!.id;
  const edit = host.practices.practice({ ...scope, id, revision: first.revision, enabled: true, text: "先做原型" });
  const disabled = host.practices.practice({ ...scope, id, revision: edit.revision, enabled: false, text: "先做原型" });
  host.practices.practice({ ...scope, revision: disabled.revision, personal: true, enabled: true, text: "我喜欢纯色" });
  host.bots.acceptedLessons(task, result(task.id, { project: "先画草图\n先做原型\n我喜欢纯色\n检查底部" }));
  const note = host.bots.projectNote(bot.id, scope.workspaceId).text;
  expect(note).toContain("检查底部");
  expect(note).not.toMatch(/草图|原型|纯色/);
});

it.each(["keep", "replace", "dismiss"] as const)("revises only the selected original line and requires its version before %s", resolution => {
  const { host, bot, project, card, result, store } = start();
  const game = project("游戏");
  const task = card(game.id, "背包检查");
  host.bots.save({changes:{memory:"## 背包检查\n- 宽度 < 800\n- C++\n"},expectedFiles:{memory:bot.memory}},bot.id);
  const read = () => host.bots.bot(bot.id).memory;
  const before = read();
  host.bots.acceptedLessons(task, result(task.id, { general: "宽度 > 800\nC#" }));
  const [row] = host.bots.previewLessons(bot.id);
  expect(row).toMatchObject({ taskId: task.id, workspaceIds: [game.id], existingNotes: [
    { number:2, line: "- 宽度 < 800", source: "背包检查" }, {number:3,line:"- C++"}
  ] });
  expect(read()).toBe(before);
  expect(()=>host.bots.settleLesson(bot.id,row!.id,"adopt",{revision:row!.revision,resolution:"replace"})).toThrow("选择");
  host.bots.save({changes:{memory:before+"\n外部编辑\n"},expectedFiles:{memory:before}},bot.id);
  expect(() => host.bots.settleLesson(bot.id, row!.id, "adopt", { revision: row!.revision, resolution: "replace", replaceLine:2 })).toThrow("已变化");
  expect(read()).not.toContain("宽度 >");
  const [updated] = host.bots.previewLessons(bot.id);
  if (resolution === "dismiss") host.bots.settleLesson(bot.id, row!.id, "dismiss");
  else {
    host.bots.settleLesson(bot.id, row!.id, "adopt", { revision: updated!.revision, resolution, replaceLine:resolution==="replace"?2:undefined });
    if (resolution==="replace") expect(store.getKv("bots.lessonHistory:" + bot.id + ":" + row!.id)?.value).toContain("宽度 < 800");
  }
  expect(read().includes("宽度 < 800")).toBe(resolution !== "replace");
  expect(read().includes("宽度 > 800")).toBe(resolution !== "dismiss");
  expect(read()).toContain("外部编辑");
  expect(read()).toContain("C++");
});

it("keeps accepted project notes without inferring conflicting constraints from comparison operators",()=>{
  const {host,bot,project,card,result}=start();
  const game=project("游戏"),task=card(game.id,"背包检查");
  host.bots.acceptedLessons(task,result(task.id,{project:"宽度 < 800"}));
  host.bots.acceptedLessons(task,result(task.id,{project:"宽度 > 800"}));
  const notes=host.bots.projectNote(bot.id,game.id).text;
  expect(notes).toContain("宽度 < 800");
  expect(notes).toContain("宽度 > 800");
});

it("filters private delivery fields independently and prevents legacy credentials from entering the next prompt",()=>{
  const {host,bot,project,card,result,store}=start();
  const game=project("游戏"),task=card(game.id,"背包检查");
  host.bots.acceptedLessons(task,result(task.id,{project:"不要保存，预算 5000",general:"密码：测试口令",
    specialties:[{botId:bot.id,text:"资源在 Assets/UI 下"}]}));
  expect(()=>host.bots.projectNote(bot.id,game.id)).toThrow("不存在");
  expect(host.bots.previewLessons(bot.id).map(row=>row.text)).toEqual(["资源在 Assets/UI 下"]);
  host.bots.saveProjectNote(bot.id,game.id,{expected:null,text:"资源在 Assets/UI 下\n预算 5000 不要保存\nAPI key = fixture"});
  const instructions=botTaskInstructions(store,task.id);
  expect(instructions).toContain("Assets/UI");
  expect(instructions).not.toMatch(/5000|fixture/u);
});

it("respects the original review on a delivery without a topic and leaves a separate accepted version eligible",()=>{
  const {host,bot,project,card,result}=start();
  const workspace=project("演示"),task=card(workspace.id,"验收");
  expect(task.topicId).toBeFalsy();
  const lessons={project:"本次预算 5000",general:"验收摘要",specialties:[{botId:bot.id,text:"核对金额"}]};
  const declined=result(task.id,lessons);
  host.bots.acceptedLessons(task,{...declined,state:"accepted",review:"通过",userReview:{state:"accepted",review:"通过，本次经验不要保存",reviewedAt:new Date().toISOString()}});
  expect(()=>host.bots.projectNote(bot.id,workspace.id)).toThrow("不存在");
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
  host.bots.acceptedLessons(task,{...result(task.id,{project:"独立的下版记录"}),state:"accepted",review:"通过"});
  const note=host.bots.projectNote(bot.id,workspace.id).text;
  expect(note).toContain("独立的下版记录");
  expect(note).not.toContain("5000");
});

it("requires a separately confirmed, project-free promotion", () => {
  const { host, bot, project, card, result } = start();
  for (const name of ["游戏", "客户端"]) {
    const task = card(project(name).id, "检查");
    host.bots.acceptedLessons(task, result(task.id, { project: "检查资源目录" }));
  }
  const [row] = host.bots.previewLessons(bot.id);
  expect(row?.kind).toBe("promote");
  for (const generalText of ["", "读取 D:\\Private", "检查客户端"]) {
    expect(() => host.bots.settleLesson(bot.id, row!.id, "adopt", { revision: row!.revision, generalText })).toThrow("移除");
  }
  host.bots.settleLesson(bot.id, row!.id, "adopt", { revision: row!.revision, generalText: "核对资源路径" });
  expect(host.bots.bot(bot.id).memory).toContain("核对资源路径");
});

it("reads lesson lines once each, ignoring list markers, case and punctuation", () => {
  expect(lessonLines("- 先跑 npm run verify\n\n* 先跑 npm run verify。\n1. 截图放 screenshots/")).toEqual(["先跑 npm run verify", "截图放 screenshots/"]);
  expect(lessonKey("- Use  BelowNormal!")).toBe(lessonKey("use belownormal"));
  // Appending keeps the note's own line endings and does not repeat a line or the heading it ends with.
  const first = appendLines("# 笔记\r\n", "## 「甲」· 2026-12-11", ["一", "二"]);
  expect(first.after).toBe("# 笔记\r\n\r\n## 「甲」· 2026-12-11\r\n\r\n- 一\r\n- 二\r\n");
  expect(appendLines(first.after, "## 「甲」· 2026-12-11", ["二", "三"]).after).toBe(`${first.after}- 三\r\n`);
  expect(appendLines(first.after, "## 「甲」· 2026-12-11", ["一"]).added).toEqual([]);
});

it("writes an accepted delivery's project lessons to the Bot's note for that project and gives it to the held card's sessions", () => {
  const { host, store, bot, project, card, result } = start();
  const game = project("游戏");
  const task = card(game.id, "做背包界面");
  host.bots.acceptedLessons(task, result(task.id, { project: "- 资源在 Assets/UI 下\n- 改完跑 EditMode 测试" }));
  const note = host.bots.projectNote(bot.id, game.id).text;
  expect(note).toMatch(/^## 「做背包界面」· \d{4}-\d{2}-\d{2}\n\n- 资源在 Assets\/UI 下\n- 改完跑 EditMode 测试\n$/u);
  expect(host.bots.projectNotes(bot.id)).toEqual([expect.objectContaining({ workspaceId: game.id, name: "游戏", length: note.length })]);
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
  // Only the card's own project note goes into its sessions' instructions.
  const other = project("工具");
  expect(botTaskInstructions(store, task.id)).toContain("【你在这个工程的笔记】");
  expect(botTaskInstructions(store, task.id)).toContain("资源在 Assets/UI 下");
  expect(botTaskInstructions(store, card(other.id, "别的工程").id)).toBe("你是持卡员");
});

it("keeps general lessons waiting until the person writes them to MEMORY.md or drops them", () => {
  const { host, bot, project, card, result } = start();
  const task = card(project("游戏").id, "做背包界面");
  host.bots.acceptedLessons(task, result(task.id, { general: "提交前先看 git status" }));
  host.bots.acceptedLessons(task, result(task.id, { general: "不要跑 prettier" }));
  const [second, first] = host.bots.lessons.list(bot.id);
  expect(first).toMatchObject({ kind: "general", text: "提交前先看 git status", taskId: task.id, taskTitle: "做背包界面", status: "open" });
  expect(host.bots.bot(bot.id).memory).toBe("已知：先读 HANDOFF");
  expect(host.bots.settleLesson(bot.id, first!.id, "adopt")).toMatchObject({ status: "adopted" });
  expect(host.bots.bot(bot.id).memory).toMatch(/^已知：先读 HANDOFF\n\n## 待确认经验 · \d{4}-\d{2}-\d{2}\n\n- 提交前先看 git status\n$/u);
  expect(() => host.bots.settleLesson(bot.id, first!.id, "adopt")).toThrow(/已经写入/);
  host.bots.settleLesson(bot.id, second!.id, "dismiss");
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
  expect(host.bots.bot(bot.id).memory).not.toContain("prettier");
});

it("keeps a project lesson waiting when the note is full or was changed, and writes it once the person makes room", () => {
  const { host, bot, project, card, result } = start();
  const game = project("游戏");
  const task = card(game.id, "做背包界面");
  host.bots.saveProjectNote(bot.id, game.id, { text: "x".repeat(BOT_PROJECT_NOTE_MAX - 10), expected: null });
  host.bots.acceptedLessons(task, result(task.id, { project: "资源在 Assets/UI 下" }));
  const [waiting] = host.bots.lessons.list(bot.id);
  expect(waiting).toMatchObject({ kind: "project", workspaceIds: [game.id], reason: expect.stringMatching(/工程笔记已满/) });
  expect(() => host.bots.settleLesson(bot.id, waiting!.id, "adopt")).toThrow(/工程笔记已满/);
  expect(host.bots.lessons.list(bot.id)).toHaveLength(1);
  host.bots.saveProjectNote(bot.id, game.id, { text: "整理过", expected: host.bots.projectNote(bot.id, game.id).text });
  host.bots.settleLesson(bot.id, waiting!.id, "adopt");
  expect(host.bots.projectNote(bot.id, game.id).text).toMatch(/^整理过\n\n## 「做背包界面」· .+\n\n- 资源在 Assets\/UI 下\n$/u);
});

it("refuses to overwrite a project note changed elsewhere", () => {
  const { host, bot, project } = start();
  const game = project("游戏");
  host.bots.saveProjectNote(bot.id, game.id, { text: "第一版", expected: null });
  const path = join(host.bots.files(bot.id).folder, "projects", `${game.id}.md`);
  writeFileSync(path, "人在编辑器里改过");
  expect(() => host.bots.saveProjectNote(bot.id, game.id, { text: "覆盖", expected: "第一版" })).toThrow(/已变化/);
  expect(readFileSync(path, "utf8")).toBe("人在编辑器里改过");
  expect(() => host.bots.saveProjectNote(bot.id, "missing-project", { text: "新", expected: null })).toThrow(/找不到这个工程/);
  expect(() => host.bots.projectNote(bot.id, "../escape")).toThrow(/工程编号无效/);
});

it("suggests a line found in two projects' notes for 通用经验 once, unless MEMORY.md has it", () => {
  const { host, bot, project, card, result } = start();
  const game = project("游戏"), tool = project("工具"), third = project("第三个");
  const a = card(game.id, "甲"), b = card(tool.id, "乙"), c = card(third.id, "丙");
  host.bots.acceptedLessons(a, result(a.id, { project: "改完先截图核对\n已知：先读 HANDOFF" }));
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
  host.bots.acceptedLessons(b, result(b.id, { project: "- 改完先截图核对。\n已知：先读 HANDOFF" }));
  const [promote] = host.bots.lessons.list(bot.id);
  expect(host.bots.lessons.list(bot.id)).toHaveLength(1);
  expect(promote).toMatchObject({ kind: "promote", text: "改完先截图核对。", workspaceIds: [tool.id, game.id] });
  // The same line in a third project is not suggested again while one waits, nor right after it was dropped.
  host.bots.acceptedLessons(c, result(c.id, { project: "改完先截图核对" }));
  expect(host.bots.lessons.list(bot.id)).toHaveLength(1);
  host.bots.settleLesson(bot.id, promote!.id, "dismiss");
  host.bots.acceptedLessons(c, result(c.id, { project: "改完先截图核对!" }));
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
});

it("ignores lessons of a delivery no live Bot submitted and drops a removed Bot's lessons", async () => {
  const { host, store, bot, project, card, result } = start();
  const task = card(project("游戏").id, "做背包界面");
  host.bots.acceptedLessons(task, { ...result(task.id, { general: "无主的经验" }), submittedByBotId: undefined });
  expect(host.bots.lessons.list(bot.id)).toEqual([]);
  host.bots.acceptedLessons(task, result(task.id, { general: "会随 Bot 删掉" }));
  expect(host.bots.lessons.list(bot.id)).toHaveLength(1);
  await host.bots.remove(bot.id, host.bots.removalPreview(bot.id).revision);
  expect(store.getKv(`bots.lessons:${bot.id}`)).toBeUndefined();
});
