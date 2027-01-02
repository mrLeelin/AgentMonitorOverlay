import { lineSuffix, RUNTIME_LABELS, type FileMark, type ProjectFile, type Session, SESSION_ROUTING_HEADER, sessionRoutingRef, type RoutingConfig, type Task, type Workspace } from "@amo-studio/protocol";
import type { StudioBot } from "@amo-studio/protocol";
import { baseName, dirName } from "./refs.js";

// "@" in a session's composer (stage 11): grouped suggestions — tasks, sessions of the same project or topic, recently
// changed files and the file selector. The hook and the list live beside it.

export type MentionKind = "routing" | "bot" | "team" | "topic" | "task" | "session" | "project" | "mark" | "file" | "find";

export interface MentionOption {
  kind: MentionKind;
  /** Task, session, project or mark id, the file's relative path, or "find". */
  id: string;
  name: string;
  hint: string;
  avatar?: string | null;
  team?: readonly StudioBot[];
  /** A session listed under its task (the new-task page, 2026-10-29). */
  sub?: boolean;
}

export interface MentionGroup {
  kind: MentionKind;
  heading: string;
  options: MentionOption[];
}

/** A reference or AMO action that keeps "@name" in the text and adds its details to the message. */
export type MentionBinding = { at: number; key: string; recalled?: true };
export type MentionOffsets = ReadonlyMap<string, number>;
export type MentionInsertion = { at: number; text: string; offsets: MentionOffsets };
export type MentionPick = (
  | { kind: "team"; id: string; botIds: string[] }
  | { kind: "topic"; id: string }
  | { kind: "task"; id: string }
  | { kind: "bot"; id: string; guest?: boolean }
  | { kind: "session"; id: string; taskId: string | null }
  | { kind: "project"; id: string; path: string }
  | { kind: "routing"; id: string }
  | { kind: "commit"; push: boolean }) & { binding?: MentionBinding };

/** A recipient or action belongs to the selected chip, never to another copy of its visible text. */
export const needsBinding = (p: MentionPick) => p.kind === "bot" || p.kind === "commit" || p.kind === "team";
export function mentionAtOffset(text: string, name: string, at: number) {
  return Number.isSafeInteger(at) && at >= 0 && !!name && text.startsWith("@" + name, at) &&
    !/^[\p{L}\p{M}\p{N}_]/u.test(text.slice(at + name.length + 1));
}
export function boundMention(text: string, name: string, pick: MentionPick) {
  const bound = pick.binding;
  return !!bound && typeof bound.key === "string" && !!bound.key && mentionAtOffset(text, name, bound.at);
}
export function mentionPosition(text: string, name: string) {
  const token = "@" + name;
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + token.length))
    if (mentionAtOffset(text, name, at)) return at;
  return -1;
}
export function bindMention(pick: MentionPick, at: number, recalled = false): MentionPick {
  return { ...pick, binding: { at, key: crypto.randomUUID(), ...(recalled && { recalled: true as const }) } };
}

export function mentionOffsets(picks: ReadonlyMap<string, MentionPick>) {
  const out = new Map<string, number>();
  for (const [name, pick] of picks) if (pick.binding) out.set(name, pick.binding.at);
  return out;
}

/** Shift intact chips through a known edit. Pasted text and undo snapshots contain no authority. */
export function moveMentions(offsets: MentionOffsets, start: number, end: number, inserted: number) {
  const out = new Map<string, number>();
  for (const [name, at] of offsets) {
    if (end <= at) out.set(name, at + inserted - (end - start));
    else if (start >= at + name.length + 1) out.set(name, at);
  }
  return out;
}

export function retainedMentions(before: string, after: string, offsets: MentionOffsets) {
  let prefix = 0, suffix = 0;
  const length = Math.min(before.length, after.length);
  while (prefix < length && before[prefix] === after[prefix]) prefix++;
  while (suffix < length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  return moveMentions(offsets, prefix, before.length - suffix, after.length - prefix - suffix);
}

export function editedPicks(before: string, after: string, picks: ReadonlyMap<string, MentionPick>, kept?: MentionOffsets) {
  const out = new Map<string, MentionPick>();
  for (const [name, pick] of picks) {
    if (needsBinding(pick)) {
      if (!boundMention(before, name, pick)) continue;
      const at = kept ? kept.get(name) : pick.binding!.at;
      if (at === undefined || !mentionAtOffset(after, name, at)) continue;
      out.set(name, pick.binding!.at === at ? pick : { ...pick, binding: { ...pick.binding!, at } });
    } else if (mentionPosition(after, name) >= 0) out.set(name, pick);
  }
  return out;
}

/** Restore the previous choice for inspection only. A recalled line is not permission to resend it. */
export function recalledPicks(text: string, picks: ReadonlyMap<string, MentionPick>) {
  const out = new Map<string, MentionPick>();
  for (const [name, pick] of picks) {
    if (!needsBinding(pick)) { out.set(name, pick); continue; }
    const at = pick.binding ? pick.binding.at : mentionPosition(text, name);
    if (mentionAtOffset(text, name, at)) out.set(name, bindMention(pick, at, true));
  }
  return out;
}

/** 快速提交 (10-26): the one name in the text; whether it pushes too was confirmed in its dialog. */
export const QUICK_COMMIT = "快速提交";

/**
 * What 「@快速提交」 asks of the model: commit the local changes (split by what they are about), pull the upstream
 * with a merge, push too when chosen, and ask the person where it is unclear and about every conflict.
 */
export function quickCommitBrief(push: boolean): string {
  return [
    `「@${QUICK_COMMIT}」是人要你现在做的事：把本地改动提交，再拉取上游并合并${push ? "，最后推送" : "（这次不推送）"}。`,
    "1. 先看清本地改动（git status、git diff，没跟踪的文件也算），按开发内容分组：不相关的内容分成多条 commit，每条只放属于它的改动（一个文件里混了几件事时按块暂存）。提交信息照这个仓库以往的写法。",
    "2. 拿不准的先问人，不要猜：某个改动该不该提交（临时文件、调试代码、像密钥的东西）、该归哪一条、为什么这么改看不出来。",
    "3. 提交完拉取当前分支的上游：git pull --no-rebase（用合并，不要变基）。没有上游、或者不确定该从哪里拉时问人。",
    "4. 合并有冲突时不要自己挑：列出每个冲突文件、两边各改了什么、你建议怎么解决，问人；照人的回答解决，确认没有冲突标记、能编译的先编译一下，再完成合并提交。",
    push
      ? "5. 合并好以后 git push 到上游。被拒绝（上游又有新提交）时再拉取合并一次再推；不要 --force。不要用会丢改动的命令（reset --hard、checkout -- 、clean -f、stash drop 之类）。"
      : "5. 不要 push；不要用会丢改动的命令（reset --hard、checkout -- 、clean -f、stash drop、push --force 之类）。",
    `6. 做完告诉人：提交了哪几条（短哈希和标题）、拉下来了哪些提交、冲突怎么解决的${push ? "、推送到了哪里" : ""}。`,
    "问人时用你的提问工具（有的话），没有就停下来在回复里问，等人回答再继续。",
  ].join("\n");
}

const PER_GROUP = 5;
const SESSIONS_PER_TASK = 3;
const contains = (name: string, q: string) => name.toLowerCase().includes(q);

/** Sessions the person may want to point at: the same project, or the same topic, not this one and not subagents. */
export function nearbySessions(sessions: readonly Session[], current: Session): Session[] {
  return sessions
    .filter((s) => s.id !== current.id && !s.archivedAt && s.kind !== "sub" && (s.workspaceId === current.workspaceId || (!!current.topicId && s.topicId === current.topicId)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Each task's sessions a person may point at (not subagents, not archived), newest first. */
function taskSessions(sessions: readonly Session[]): Map<string, Session[]> {
  const out = new Map<string, Session[]>();
  for (const s of [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (!s.taskId || s.archivedAt || s.kind === "sub") continue;
    out.set(s.taskId, [...(out.get(s.taskId) ?? []), s]);
  }
  return out;
}

export function mentionGroups(input: {
  invitations?: { guests: MentionOption[]; teams: MentionOption[] };
  query: string;
  routingConfig?: RoutingConfig;
  bots?: readonly { id: string; name: string; purpose: string; avatar?: string | null }[];
  tasks: readonly Task[];
  /** Tasks of pinned topics and projects come first. */
  pinnedTask?(task: Task): boolean;
  sessions: readonly Session[];
  current: Session | null;
  /** Recent files, or the selector's results for the query (already filtered by the Host). */
  files: readonly ProjectFile[];
  /** The project's file marks (S12-D), matched against their path and note. */
  marks?: readonly FileMark[];
  /** Projects to offer (2026-10-29: the new-task page, and the composer once something is typed). */
  topics?: readonly { id: string; title: string; archivedAt?: string | null }[];
  projects?: readonly Workspace[];
  /**
   * The new-task page (2026-10-29): no session of its own, so each task lists its sessions under it (those matching the
   * query, or the newest ones when the task's own name matches) instead of the sessions near the current one.
   */
  sessionsUnderTasks?: boolean;
  /** "找文件…" is offered (default: yes; the new-task page only once a project is picked). */
  find?: boolean;
}): MentionGroup[] {
  const q = input.query.toLowerCase();
  const pinned = input.pinnedTask ?? (() => false);
  const under = input.sessionsUnderTasks ? taskSessions(input.sessions) : null;
  const titleOf = (t: Task) => t.title || "未命名任务";
  const matchingSessions = (t: Task) => (under?.get(t.id) ?? []).filter((s) => contains(s.title || "未命名会话", q));
  const tasks = [...input.tasks]
    .sort((a, b) => Number(pinned(b)) - Number(pinned(a)))
    .filter((t) => !t.archivedAt && (contains(titleOf(t), q) || (!!q && matchingSessions(t).length > 0)))
    .slice(0, PER_GROUP)
    .flatMap((t): MentionOption[] => {
      const own: MentionOption = { kind: "task", id: t.id, name: titleOf(t), hint: t.column === "done" ? "完成" : "" };
      if (!under) return [own];
      const shown = (contains(titleOf(t), q) ? (under.get(t.id) ?? []) : matchingSessions(t)).slice(0, SESSIONS_PER_TASK);
      return [own, ...shown.map((s): MentionOption => ({ kind: "session", id: s.id, name: s.title || "未命名会话", hint: RUNTIME_LABELS[s.runtime] ?? "", sub: true }))];
    });
  const projects = (input.projects ?? [])
    .filter((w) => contains(w.name, q))
    .slice(0, PER_GROUP)
    .map((w): MentionOption => ({ kind: "project", id: w.id, name: w.name, hint: w.path }));
  const taskTitle = new Map(input.tasks.map((t) => [t.id, titleOf(t)]));
  const sessions = (input.current && !under ? nearbySessions(input.sessions, input.current) : [])
    .filter((s) => contains(s.title || "未命名会话", q))
    .slice(0, PER_GROUP)
    .map((s): MentionOption => ({ kind: "session", id: s.id, name: s.title || "未命名会话", hint: s.taskId ? (taskTitle.get(s.taskId) ?? "") : "专题会话" }));
  const marks = (input.marks ?? [])
    .filter((m) => m.exists && (contains(m.path, q) || contains(m.note, q)))
    .slice(0, PER_GROUP)
    .map((m): MentionOption => ({ kind: "mark", id: m.id, name: `${baseName(m.path)}${lineSuffix(m.startLine, m.endLine)}`, hint: m.note.split("\n")[0] || dirName(m.path) }));
  const files = input.files.slice(0, PER_GROUP).map((f): MentionOption => {
    const slash = f.path.lastIndexOf("/");
    return { kind: "file", id: f.path, name: f.path.slice(slash + 1), hint: slash > 0 ? f.path.slice(0, slash) : "" };
  });
  const routing = (input.routingConfig?.groups ?? [])
    .filter((g) => contains(`派工组·${g.name}`, q))
    .map((g): MentionOption => ({
      kind: "routing", id: g.id, name: `派工组·${g.name}`,
      hint: [g.id === input.routingConfig?.defaultGroupId ? "默认" : "", `${g.lanes.length} 个模型`, `${g.lanes.reduce((n, lane) => n + lane.behaviorIds.length, 0)} 个行为`].filter(Boolean).join(" · "),
    }));
  const groups: MentionGroup[] = [
    { kind: "bot", heading: input.invitations ? "本团队成员" : "Bots", options: (input.bots ?? []).filter((bot) => contains(bot.name, q)).map((bot) => ({ kind: "bot", id: bot.id, name: bot.name, avatar: bot.avatar, hint: bot.purpose.split("\n")[0]!.slice(0, 64) })) },
    { kind: "bot", heading: "其他机器人 · 临时邀请", options: input.invitations?.guests.filter(o => contains(o.name, q)) ?? [] },
    { kind: "team", heading: "其他团队 · 整组邀请", options: input.invitations?.teams.filter(o => contains(o.name, q)) ?? [] },
    { kind: "routing", heading: "子会话派工组 · 仅本条消息", options: routing },
    { kind: "task", heading: "任务", options: tasks },
    { kind: "session", heading: "会话", options: sessions },
    { kind: "topic", heading: "专题", options: (input.topics ?? []).filter(t => !t.archivedAt && contains(t.title, q)).slice(0, PER_GROUP).map(t => ({ kind: "topic" as const, id: t.id, name: t.title, hint: "专题画布" })) },
    { kind: "project", heading: "项目", options: projects },
    { kind: "mark", heading: "书签里的文件", options: marks },
    { kind: "file", heading: input.query ? "文件" : "最近改动的文件", options: files },
  ];
  return [
    ...groups.filter((g) => g.options.length),
    ...(input.find === false ? [] : [{ kind: "find" as const, heading: "", options: [{ kind: "find" as const, id: "find", name: "找文件…", hint: "Ctrl+P" }] }]),
  ];
}

/** The message as sent: the text, then which AMO projects, tasks and sessions its @ names are (only those still in the text). */
export function withMentionRefs(message: string, picked: ReadonlyMap<string, MentionPick>): string {
  // Named in full: 「@快速提交吧」 does not also name 「快速提交」.
  const named = new Set(mentionSpans(message, [...picked.keys()]).flatMap((part) => (part.mention ? [part.text.slice(1)] : [])));
  const refs = [...picked.entries()].filter(([name, pick]) => named.has(name) &&
    (!needsBinding(pick) || boundMention(message, name, pick) && !pick.binding?.recalled));
  const topics = refs.flatMap(([name, p]) => p.kind === "topic" ? [`- @${name}：AMO 专题 ${p.id}`] : []);
  const projects = refs.flatMap(([name, p]) => (p.kind === "project" ? [`- @${name}：AMO 项目 ${p.id}，文件夹 ${p.path}（可以用 AMO 的 project_context 查看）`] : []));
  const tasks = refs.flatMap(([name, p]) => (p.kind === "task" ? [`- @${name}：AMO 任务 ${p.id}（可用当前会话的 AMO 任务查询工具查看）`] : []));
  const sessions = refs.flatMap(([name, p]) =>
    p.kind === "session" ? [`- @${name}：AMO 会话 ${p.id}${p.taskId ? `，属于任务 ${p.taskId}（可以用 AMO 的 session_tree 查看）` : ""}`] : [],
  );
  const routing = refs.flatMap(([name, p]) => p.kind === "routing" ? [sessionRoutingRef(name, p.id)] : []);
  const blocks = [
    topics.length ? `提到的专题：\n${topics.join("\n")}` : "",
    projects.length ? `提到的项目：\n${projects.join("\n")}` : "",
    tasks.length ? `提到的任务：\n${tasks.join("\n")}` : "",
    sessions.length ? `提到的会话：\n${sessions.join("\n")}` : "",
    ...routing,
    ...refs.flatMap(([, p]) => (p.kind === "commit" ? [quickCommitBrief(p.push)] : [])),
  ].filter(Boolean);
  return blocks.length ? `${message}\n\n${blocks.join("\n\n")}` : message;
}

/** Where withMentionRefs' blocks start, each after a blank line ("子会话的开法（": before 2026-11-05). */
const REF_HEADS = ["提到的任务：\n", "提到的会话：\n", "子会话的开法（", `「@${QUICK_COMMIT}」是人要你现在做的事`, "提到的项目：\n", "子会话的设定（", "提到的专题：\n", SESSION_ROUTING_HEADER];

/**
 * A sent message read back (2026-10-28): the person's text, the @ names it picked (each with what the message said of
 * it), and 快速提交 (whether it pushes) — so the conversation colours them as the composer did, the blocks behind a tag.
 */
export function splitMentionRefs(message: string): { text: string; names: Map<string, string>; commit: { push: boolean } | null; blocks: string } {
  const at = Math.min(...REF_HEADS.map((h) => message.indexOf(`\n\n${h}`)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) return { text: message, names: new Map(), commit: null, blocks: "" };
  const blocks = message.slice(at + 2);
  const names = new Map<string, string>();
  for (const line of blocks.split("\n")) {
    // A title can itself contain a colon, for example a group chat named after its first image.
    const m = /^- @(派工组·.+?)：(先用 session_routes .*)$/.exec(line)
      ?? /^- @(.+?)：(AMO (?:项目|专题|任务|会话) .*)$/.exec(line)
      ?? /^- @(.+?)：(.*)$/.exec(line);
    if (m) names.set(m[1]!, m[2]!);
  }
  const brief = blocks.indexOf(REF_HEADS[3]!);
  const commit = brief >= 0 ? { push: blocks.slice(brief).split("\n")[0]!.includes("最后推送") } : null;
  if (commit) names.set(QUICK_COMMIT, commit.push ? "提交、拉取合并，再推送" : "提交、拉取合并，这次不推送");
  return { text: message.slice(0, at), names, commit, blocks };
}

/**
 * The text cut where it names a picked task or session ("@名字"), so the composer can colour those parts (10-22).
 * Longer names win where one name starts another's.
 */
export function mentionSpans(text: string, names: readonly string[]): Array<{ text: string; mention: boolean }> {
  const tokens = [...new Set(names)].filter(Boolean).map((n) => `@${n}`).sort((a, b) => b.length - a.length);
  const out: Array<{ text: string; mention: boolean }> = [];
  let plain = "";
  for (let i = 0; i < text.length; ) {
    const hit = text[i] === "@" ? tokens.find(t => mentionAtOffset(text, t.slice(1), i)) : undefined;
    if (!hit) {
      plain += text[i++];
      continue;
    }
    if (plain) out.push({ text: plain, mention: false });
    plain = "";
    out.push({ text: hit, mention: true });
    i += hit.length;
  }
  if (plain) out.push({ text: plain, mention: false });
  return out;
}

/** Only references still present in the draft count, including recalled messages. */
export function routingMentions(message: string, picked: ReadonlyMap<string, MentionPick>): string[] {
  const ids = mentionSpans(message, [...picked.keys()]).flatMap((span) => {
    const pick = span.mention ? picked.get(span.text.slice(1)) : undefined;
    return pick?.kind === "routing" ? [pick.id] : [];
  });
  return [...new Set(ids)];
}

export function routingMentionError(ids: string[], config?: RoutingConfig): string | null {
  if (!ids.length) return null;
  if (ids.length > 1) return "一条消息只能指定一个派工组，请移除多余的 @派工组。";
  if (!config) return "当前输入不支持子会话派工组，请移除 @派工组。";
  if (!config.groups.some(g => g.id === ids[0])) return "提到的派工组已删除，请重新选择。";
  return null;
}
