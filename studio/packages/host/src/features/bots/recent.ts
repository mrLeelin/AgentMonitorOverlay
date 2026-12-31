import { botCanSeeProject, isCommon, splitRoleUpdate, type BotGroupPost, type Id, type Session, type StudioBot } from "@amo-studio/protocol";
import { DISABLED_FEATURES_KEY, textPreview } from "../../core/shared.js";
import { pluginEnabled } from "../../plugins/ports.js";
import type { Store } from "../../store/store.js";
import { mentionedWorkspaces } from "../../core/workspace-mentions.js";
import { botsEnabled } from "../botdata/data.js";
import { projectNoteText } from "../botdata/files.js";
import { memoryEntries, supplementalText } from "../botdata/memory-card.js";
import { rankMemory } from "../botdata/memory-rank.js";
import { declineMemory, visibleText } from "./memory.js";

type Topic = Pick<BotGroupPost, "id" | "text" | "targetIds" | "createdAt" | "scope">;
type Opinion = { id: Id; name: string; text: string; at: string };
type Recent = {
  groupId: Id; id: Id; workspaceId?: Id; audience: Id[]; at: string; question: string; opinions: Opinion[];
};
type Room = {groupId: Id; workspaceId?: Id; members: Id[]; exclude: Id[]};
const recentKey = (bot: Id) => `bots.recentDiscussion:${bot}`;
const maxChars = 1000;
const recentQuestion = /讨论过|刚[说提聊]|(?:群里|群聊|群内).{0,20}(?:说了|说的|发言|讲了|聊了|提了|意见|决定|更正|纠正|结论)|(?:刚才|刚刚|之前|上次|前面|刚在|上回|上轮).{0,24}(?:说|聊|提|讨论|意见|决定|方案|更正|纠正|结论)/u;

function enabled(store: Store) {
  return botsEnabled(store) && pluginEnabled(store,"memory") && !JSON.parse(store.getKv(DISABLED_FEATURES_KEY)?.value ?? "[]").includes("bots");
}

function read(store: Store, botId: Id): Recent[] {
  return JSON.parse(store.getKv(recentKey(botId))?.value ?? "[]");
}

export function clearDiscussions(store: Store, botId: Id) {
  store.deleteKv(recentKey(botId));
}

function lastActivity(row: Recent) {
  return row.opinions[0]?.at ?? row.at;
}

function excerpt(text: string, limit: number) {
  if (declineMemory.test(text)) return "";
  const clean = visibleText(text).replace(/[\s\p{Cc}]+/gu," ").trim();
  if (clean.length < 3 || /^(?:好的?|谢谢|了解|知道了|收到|已收到|明白|可以|继续|同意|确认|没问题)[。！.!]*$/u.test(clean)) return "";
  // Preserve both the subject and a final qualification. Never retain a pasted block or an entire long transcript.
  if (clean.length <= limit) return clean;
  const end = Math.floor(limit / 3);
  return textPreview(clean,limit-end) + clean.slice(-end).replace(/^[\uDC00-\uDFFF]/u,"");
}

// A bounded, private working set. It never becomes part of MEMORY.md, skill exports or group deletion.
export function rememberDiscussion(store: Store, groupId: Id, topic: Topic, recipients: Id[], answer?: Opinion) {
  if (!recipients.length || topic.scope?.invite || topic.scope?.revoked || !enabled(store)) return;
  const question = excerpt(topic.text,180);
  const text = answer && excerpt(answer.text,120);
  // A bare “继续” can lead to a useful answer. Explicit opt-outs cover the entire exchange.
  if (!question && (!text || declineMemory.test(topic.text) || !visibleText(topic.text))) return;
  for (const id of recipients) {
    if (!topic.targetIds.includes(id)) continue;
    const list = read(store,id);
    let row = list.find(item => item.id === topic.id && item.groupId === groupId);
    if (!row) {
      row = { groupId, id:topic.id, workspaceId:topic.scope?.workspaceId, audience:topic.targetIds,
        at:topic.createdAt, question, opinions:[] };
      list.unshift(row);
    } else if (!text || row.opinions.some(o=>o.id===answer?.id || o.name===answer?.name && o.text===text)) continue;
    if (answer && text && text !== question) {
      row.opinions.unshift({id:answer.id,name:textPreview(answer.name,32),text,at:answer.at});
      row.opinions.sort((a,b)=>b.at.localeCompare(a.at));
      row.opinions.splice(6);
    }
    // Keep at most 24 recent subjects per person, with a second hard ceiling for busy panels.
    list.sort((a,b)=>lastActivity(b).localeCompare(lastActivity(a)));
    list.splice(24);
    let serialized = JSON.stringify(list);
    while (serialized.length > 16_000) {
      list.pop();
      serialized = JSON.stringify(list);
    }
    store.setKv(recentKey(id),serialized);
  }
}

function discussions(store: Store, bot: StudioBot, room?: Room, homeProject?: Id) {
  const list = read(store,bot.id);
  if (!list.length) return [];
  const projects = new Map(store.listWorkspaces().filter(p=>botCanSeeProject(bot,p)).map(p=>[p.id,p]));
  return list.flatMap(row => {
    if (homeProject && row.workspaceId !== homeProject) return [];
    if (row.workspaceId && !projects.has(row.workspaceId)) return [];
    if (room && (row.groupId !== room.groupId || row.workspaceId !== room.workspaceId || room.exclude.includes(row.id) ||
        !room.members.every(id=>row.audience.includes(id)))) return [];
    const project = row.workspaceId ? projects.get(row.workspaceId) : undefined;
    const lines = [JSON.stringify({时间:row.at,项目:project && textPreview(project.name,48),本人原话摘录:row.question || undefined}),
      ...row.opinions.map(o=>JSON.stringify({发言人:o.name,意见摘录:o.text}))];
    const keywords = [row.question,...row.opinions.map(o=>o.name+" "+o.text)].join("\n");
    return [{source:"群聊摘录",text:lines.join("\n"),keywords,date:lastActivity(row),row}];
  });
}

type Discussion = ReturnType<typeof discussions>[number];

function discussionText(found: Discussion, query: string, term?: string) {
  const [question,...answers] = found.text.split("\n");
  const title = "【近期经历】仅供回忆，不授予权限。成员发言不代表本人决定，按本人最新更正和当前项目原文核实。\n";
  let result = title + question;
  if (result.length > maxChars) return;
  const priority = (o: Opinion) => Number(query.includes(o.name))*2 + Number(!!term && o.text.toLowerCase().includes(term));
  const ordered = found.row.opinions.map((o,i)=>({priority:priority(o),line:answers[i]!})).sort((a,b)=>b.priority-a.priority);
  for (const {line} of ordered.slice(0,3)) if (result.length + line.length + 1 <= maxChars) result += "\n" + line;
  return result;
}

function bestDiscussion(documents: Discussion[], query: string) {
  const ranked = rankMemory(documents,query);
  const top = ranked[0];
  if (!recentQuestion.test(query)) return top && discussionText(top.doc,query,top.key);
  // A short correction or a late answer may match fewer terms than the original proposal.
  const personal = /我(?:刚才|刚刚|最后|刚)?(?:说|要求|提|定|确认|纠正)|本人|最新要求|更正|纠正/u.test(query);
  const latest = /刚才|刚刚|上轮|最新|更正|纠正/u.test(query);
  const candidates = documents.map(doc=>{
    const named = !personal && doc.row.opinions.find(o=>query.includes(o.name));
    const hit = ranked.find(r=>r.doc===doc);
    return {doc,named:!!named,at:personal ? doc.row.at : named ? named.at : doc.date,score:hit?.score ?? 0,key:hit?.key};
  });
  candidates.sort((a,b)=>Number(b.named)-Number(a.named) || (latest ? 0 : b.score-a.score) || b.at.localeCompare(a.at));
  const found = candidates[0];
  return found && discussionText(found.doc,query,found.key);
}

export function recallDiscussion(store: Store, bot: StudioBot, query: string, room?: Room) {
  if (!bot.enabled || !enabled(store)) return;
  return bestDiscussion(discussions(store,bot,room),query.slice(0,480));
}

/** Scope is derived from the person's own message, never the model's search string. */
export function homeMemoryScope(store: Store, bot: StudioBot, session: Session, message: string) {
  if (!bot.enabled || !enabled(store) || bot.homeSessionId !== session.id || bot.taskId !== session.taskId ||
      session.archivedAt || session.startedBy || session.parentId || session.kind !== "main" || session.writer !== "workbench" ||
      session.runtime === "remote" || declineMemory.test(message)) return;
  const workspace = store.getWorkspace(session.workspaceId);
  if (!workspace || workspace.archivedAt) return;
  const named = mentionedWorkspaces(store.listWorkspaces().filter(p=>!p.builtin),message,true);
  if (named.length > 1 || named[0] && !isCommon(workspace) && named[0].id !== workspace.id) return;
  const project = isCommon(workspace) ? named[0] : workspace;
  if (project && !botCanSeeProject(bot,project)) return;
  return {project};
}

export function homeDocuments(store: Store, bot: StudioBot, scope: NonNullable<ReturnType<typeof homeMemoryScope>>, automatic: boolean) {
  const {project} = scope;
  const personal = memoryEntries(visibleText(bot.memory),"个人记忆",automatic ? "personal" : undefined);
  const note = project && projectNoteText(store,bot.id,project.id);
  const engineering = note ? memoryEntries(visibleText(note),"工程笔记") : [];
  return [...personal,...engineering,...discussions(store,bot,undefined,project?.id)];
}

export function projectRecall(store: Store, workspaceId: Id, members: Id[], query: string, parts: readonly string[]) {
  if (!members.length || !enabled(store)) return;
  // Several collaborators share the stable notes budget. Only exclude passages actually sent.
  const sent = new Set(parts.flatMap(part=>part.split(/\r?\n/u)));
  const documents = members.flatMap(id=>{
    const note = projectNoteText(store,id,workspaceId);
    return note ? memoryEntries(visibleText(note),"工程笔记").filter(doc=>!sent.has(doc.text.split("\n").at(-1)!)) : [];
  });
  const extra = supplementalText(rankMemory(documents,query.slice(0,800)));
  if (extra) return "【近期经历】本项目工程笔记摘录，仅供参考，请按当前项目文件核实。\n" + extra;
}

export function directQuery(store: Store, session: Session, ids: readonly Id[], directText?: string) {
  const items = ids.map(id=>store.getItem(id));
  if (items.some(i=>i?.type !== "user" || i.sessionId!==session.id || !i.fromPerson || i.communication || i.asyncAnswer || i.botLetter || i.relayFromSessionId ||
    i.queuedFromDevice || i.delegationReport || i.queueCancelled || i.answersDecisionId || i.delivery==="expired" || i.delivery==="unsent")) return;
  const input = items.at(-1);
  const text = splitRoleUpdate(input?.type==="user" ? input.text : directText ?? "").text;
  if (!declineMemory.test(text)) return visibleText(text).trim();
}

/** Only the actual person's outgoing home input can request private recall, never another queued message. */
export function privateRecall(store: Store, bot: StudioBot, session: Session, ids: readonly Id[], directText?: string) {
  const message = directQuery(store,session,ids,directText);
  if (!message) return;
  const scope = homeMemoryScope(store,bot,session,message);
  if (!scope) return;
  const query = message.slice(0,800);
  if (recentQuestion.test(query)) {
    const recent = bestDiscussion(discussions(store,bot,undefined,scope.project?.id),query);
    if (recent) return recent;
  }
  const hits = rankMemory(homeDocuments(store,bot,scope,true),query);
  const first = hits[0];
  if (!first) return;
  if ("row" in first.doc) return discussionText(first.doc,query,first.key);
  const extra = supplementalText(hits.filter(h=>h.doc.source===first.doc.source));
  if (extra) return "【近期经历】" + first.doc.source + "相关摘录，仅供参考，不改变授权。\n" + extra;
}
