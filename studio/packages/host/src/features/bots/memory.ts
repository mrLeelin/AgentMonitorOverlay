import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botCanSeeProject, isCommon, splitAnnotationRefs, splitFileRefItems, splitHandoffContext, splitRoleUpdate, type SessionItem, type StudioBot } from "@amo-studio/protocol";
import { personsMessage } from "../../runtime/items.js";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { canvasMemoryEnvelope, declineMemory, memoryCredential as credential } from "../../core/memory-privacy.js";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import type { Store } from "../../store/store.js";
import { personalChatContact } from "../../store/responsibility.js";
import { updateBotFiles } from "../botdata/files.js";
import { appendLines, lessonLines, localDay } from "../botdata/lessons.js";
import { cardMemory } from "../botdata/memory-card.js";
import { citesRequest } from "../botdata/group-dispatch.js";

const maxMemory = 32_000;
const maxSources = 20;
const maxChatChars = 6_000;
const maxEntries = 20;
const memorySourceKey = (botId: string) => `bots.memorySource:${botId}:`;
const pastedOrCode = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content>|$)|(?:`{3,}|~{3,})[\s\S]*?(?:(?:`{3,}|~{3,})|$)|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu;

type UserItem = Extract<SessionItem, { type: "user" }>;
type Source = { id: string; user: string; reply?: string };

const direct = (item: UserItem,forContext:boolean) => personsMessage(item) && !canvasMemoryEnvelope(item) && item.fromPerson!==false && !item.botLetter && !item.relayFromSessionId && !item.answersDecisionId &&
  !item.communication && !item.queuedFromDevice && !item.queueCancelled && !item.delegationReport && !item.replyRef && !item.asyncAnswer &&
  !item.reportSources?.length && !item.responsibilityFollowUp && (!item.delivery || forContext && (item.delivery==="held" || item.delivery==="waiting")) &&
  (!item.messagePurpose || item.messagePurpose==="work");
export const safeBotMaterial = (text: string) => text.replace(pastedOrCode, "").split(/\r?\n/u)
  .filter((line) => !credential.test(line)).join("\n").trim();
export const visibleText = (text: string) => safeBotMaterial(text).split("\n").filter(line => !/^\s*>/u.test(line)).join("\n").trim();
const spaces = (text: string) => text.replace(/\s+/gu, " ").trim();

/** The native handoff digest, file references and annotations never count as the current person's words. */
export function memoryOriginal(text:string) {
  return splitFileRefItems(splitAnnotationRefs(splitRoleUpdate(splitHandoffContext(text).text).text).text).text;
}

export function personalMemoryInput(store:Store,item:UserItem,forContext=false) {
  // Context is prepared just before a held input is dispatched. Saving a note
  // or collecting background sources still requires completed delivery.
  if (!direct(item,forContext)) return "";
  // Earlier device-created chats omitted queuedFromDevice. Verify first-message
  // provenance against the persisted request, owner and destination session.
  const requestId=item.id.startsWith("bot-chat:") ? item.id.slice("bot-chat:".length) :
    item.id.startsWith("bot-request:") ? item.id.slice("bot-request:".length) : undefined;
  if (requestId!==undefined && !store.db.prepare(`SELECT 1 FROM studio_bot_requests r
    JOIN sessions s ON s.id=r.session_id JOIN studio_bots b ON b.id=r.bot_id AND b.task_id=s.task_id
    WHERE r.id=? AND r.session_id=? AND json_extract(r.data,'$.direct')=1 AND json_extract(r.data,'$.directOrigin')='desktop'`)
    .get(requestId,item.sessionId)) return "";
  return memoryOriginal(item.text);
}

function sourceText(store:Store,item:UserItem) {
  const text=personalMemoryInput(store,item);
  return declineMemory.test(text) ? "" : visibleText(text);
}

/** Validate only the selected tool parameter. The original conversation is never parsed as a command. */
export function memoryNoteError(note: string) {
  if (credential.test(note) || /(?:密钥|密码|私钥|口令|令牌|验证码|\b(?:password|api[ _-]?key|access[ _-]?token|authorization|secret)\b)/iu.test(note))
    return "未保存。长期记忆不能包含凭据或验证码。";
  if (!note || note.length > 600 || /[\r\n\p{Cc}]/u.test(note) || note !== visibleText(note) || /^(?:[>#]|[-+*]\s)/u.test(note))
    return "未保存。请用一行不超过 600 字的文字说明要记住的内容。";
}

// The active chat already chose the tool. Ignore literal examples when checking
// its evidence, while keeping an unquoted opt-out a one-way privacy veto.
export function memoryEvidence(text:string,evidence:string) {
  return !declineMemory.test(text.replace(/「[^」]*」|“[^”]*”|『[^』]*』|‘[^’]*’|"[^"]*"|\x60[^\x60]*\x60/gu," ")) && citesRequest(visibleText(text),evidence);
}

function privateSource(store:Store,bot:StudioBot,sessionId:string) {
  const session=store.getSession(sessionId);
  if (!session || session.taskId!==bot.taskId || session.profileId!==bot.profileId || session.writer!=="workbench" ||
      personalChatContact(store,sessionId)?.id!==bot.id) return false;
  const workspace=store.getWorkspace(session.workspaceId);
  if (!workspace || workspace.archivedAt || !isCommon(workspace) && !botCanSeeProject(bot,workspace)) return false;
  return !store.db.prepare(`SELECT 1 FROM studio_bot_requests WHERE session_id=? AND json_extract(data,'$.destination')='new'
    AND (json_extract(data,'$.duty')=1 OR json_extract(data,'$.planningWorkspace') IS NOT NULL) LIMIT 1`).get(sessionId);
}

function collectSources(store: Store, bot: StudioBot, startedAt: string): Source[] {
  if (!bot.taskId) return [];
  const rows = store.db.prepare(`SELECT i.body FROM sessions s JOIN items i ON i.session_id = s.id
    LEFT JOIN kv k ON k.key = ? || i.id
    WHERE s.task_id = ? AND s.profile_id=? AND s.runtime!='remote' AND s.kind = 'main' AND s.parent_id IS NULL AND i.type = 'user'
      AND i.created_at <= ? AND k.key IS NULL AND json_extract(i.body, '$.delivery') IS NULL
    ORDER BY i.created_at, i.session_id, i.seq`).iterate(memorySourceKey(bot.id), bot.taskId, bot.profileId, startedAt) as Iterable<{ body: string }>;
  const sources: Source[] = [];
  let remaining = maxChatChars;
  const includedReplies = new Set<string>();
  const sessions=new Map<string,boolean>();
  for (const { body } of rows) {
    const item = JSON.parse(body) as UserItem;
    if (!sessions.has(item.sessionId)) sessions.set(item.sessionId,privateSource(store,bot,item.sessionId));
    if (!sessions.get(item.sessionId)) continue;
    const content = sourceText(store,item);
    if (!content) continue;
    const user = content.slice(0, 1200);
    const turnId = item.raw?.turnId;
    const replyKey = `${item.sessionId}:${turnId}`;
    let reply: string | undefined;
    if (turnId && !includedReplies.has(replyKey)) {
      const [turn] = store.findItems(item.sessionId, "turn", { turnId }, { limit: 1 });
      if (turn?.type === "turn" && (turn.state === "running" || (turn.endedAt && turn.endedAt > startedAt))) continue;
      if (turn?.type === "turn" && turn.state === "completed"
        && store.findItems(item.sessionId, "user", { "raw.turnId": turnId }).every((message) => message.type === "user" && !!sourceText(store,message))) {
        const [agent] = store.findItems(item.sessionId, "agent", { "raw.turnId": turnId, streaming: false }, { newest: true, limit: 1 });
        if (agent?.type === "agent" && agent.createdAt <= startedAt && !declineMemory.test(agent.markdown))
          reply = visibleText(memoryOriginal(agent.markdown)).slice(0,700);
      }
      includedReplies.add(replyKey);
    }
    // Only returned sources get consumed. Leave the entire next message for the next pass.
    remaining -= user.length + (reply?.length ?? 0);
    if (remaining < 0) break;
    sources.push({ id: item.id, user, ...(reply ? { reply } : {}) });
    if (sources.length === maxSources) break;
  }
  return sources;
}

function readDraft(raw: string, sources: Source[]): {text:string;resident:boolean}[] {
  const invalid = () => new Error("整理结果格式无效，未写入 MEMORY.md，可重新运行。");
  if (raw.length > 24_000) throw invalid();
  let draft: unknown;
  try { draft = JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1")); }
  catch { throw invalid(); }
  if (!Array.isArray(draft) || draft.length > maxEntries) throw invalid();
  return draft.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || !("source" in entry) || !("evidence" in entry) || !("text" in entry)
      || typeof entry.source !== "number" || !Number.isInteger(entry.source)
      || typeof entry.evidence !== "string" || typeof entry.text !== "string") throw invalid();
    const source = sources[entry.source - 1];
    const evidence = spaces(entry.evidence);
    const text = entry.text.trim();
    if (!source || !citesRequest(spaces(source.user),evidence)) throw new Error("整理结果未能对应到聊天原话，未写入 MEMORY.md，可重新运行。");
    if (memoryNoteError(text) || "resident" in entry && typeof entry.resident!=="boolean") throw invalid();
    return {text,resident:"resident" in entry && entry.resident===true};
  });
}

export function organizeBotMemory(
  store: Store, bot: StudioBot, startedAt: string, signal: AbortSignal,
  replyOnly: (input: ReplyOnlyInput) => Promise<string>, currentBot: () => StudioBot | undefined,
) {
  return withPluginWork(store, "memory", () => organize(store, bot, startedAt, signal, replyOnly, currentBot));
}

async function organize(
  store: Store, bot: StudioBot, startedAt: string, signal: AbortSignal,
  replyOnly: (input: ReplyOnlyInput) => Promise<string>, currentBot: () => StudioBot | undefined,
) {
  const sources = collectSources(store, bot, startedAt);
  if (!sources.length) return { ok: true, skipped: true, summary: "没有新的直接聊天消息可整理。" };
  const deadline = AbortSignal.timeout(5 * 60_000);
  const runSignal = AbortSignal.any([deadline, signal]);
  function authorizedBot() {
    runSignal.throwIfAborted();
    if (!pluginEnabled(store, "memory")) throw new Error("智能记忆已停用。");
    const current = currentBot();
    if (!current?.enabled) return;
    if (current.taskId !== bot.taskId || current.profileId !== bot.profileId || current.model !== bot.model || current.effort !== bot.effort)
      throw new Error("机器人的聊天或整理模型已变化，请重新运行。");
    if (current.memory !== bot.memory) throw new Error("整理期间 MEMORY.md 已变化，保留了你的编辑，可重新运行。");
    if (JSON.stringify(collectSources(store,current,startedAt))!==JSON.stringify(sources))
      throw new Error("整理期间来源消息已变化，本次未保存。");
    return current;
  }
  const instructions = [
    botChatWhoami({ id: bot.id, name: visibleText(bot.name), purpose: visibleText(bot.purpose) }, { 本轮工作: "整理本人私聊的长期记忆", 工具: "无" }),
    botChatSkill("memory"),
    await callPlugin(store, "memory", "memory.instructions", () => ({ scope: "bot" })),
    "遵守本人对记录范围、期限和用途的约定。明确拒绝留存或只适用于本次的内容不要写入。",
  ].join("\n\n");
  runSignal.throwIfAborted();
  const memory = cardMemory(visibleText(bot.memory), sources.map(source => source.user).join("\n"));
  const cwd = await mkdtemp(join(tmpdir(), "amo-bot-memory-"));
  let entries: ReturnType<typeof readDraft>;
  try {
    const text = JSON.stringify({
      memory,
      chats: sources.map(({ user, reply }, index) => ({ source: index + 1, user, reply })),
    });
    if (!authorizedBot()) return { ok: true, skipped: true, summary: "Bot 已停用，本次未整理记忆。" };
    entries = readDraft(await replyOnly({
      profileId: bot.profileId, options: { ...(bot.model ? { model: bot.model } : {}), ...(bot.effort ? { effort: bot.effort } : {}) },
      cwd, instructions, text, signal: runSignal,
    }), sources);
    runSignal.throwIfAborted();
  } catch (error) {
    if (deadline.aborted) throw new Error("记忆整理超时，可重新运行。");
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
  runSignal.throwIfAborted();
  const selected = await callPlugin(store, "memory", "memory.additions", () => ({ memory, entries:entries.map(entry=>entry.text) }));
  const candidates = selected.map((index, i) => {
    if (index >= entries.length || (i > 0 && index <= selected[i - 1]!)) throw new Error("整理结果编号无效，未写入 MEMORY.md。");
    return entries[index]!;
  });
  const current = authorizedBot();
  if (!current?.enabled) return { ok: true, skipped: true, summary: "Bot 已停用，本次未写入记忆。" };
  // The model sees a selection. Deduplicate against the full local file before appending to it.
  const day=localDay(new Date(startedAt));
  const ordinary=appendLines(bot.memory,"## 自动整理 · "+day,lessonLines(candidates.filter(row=>!row.resident).map(row=>row.text).join("\n")));
  const resident=appendLines(ordinary.after,"## 常驻约定 · "+day,lessonLines(candidates.filter(row=>row.resident).map(row=>row.text).join("\n")));
  const after=resident.after, additions=[...ordinary.added,...resident.added];
  if (after.length > maxMemory) throw new Error("MEMORY.md 空间不足，本次未写入。");
  updateBotFiles(store, bot.id, { ...current, memory: after }, current, () => store.transaction(() => {
    if (additions.length) store.db.prepare("UPDATE studio_bots SET data = json_set(data, '$.memory', ?) WHERE id = ?").run(after, bot.id);
    for (const source of sources) store.setKv(memorySourceKey(bot.id) + source.id, "1");
  }));
  const added = additions.length;
  return added ? { ok: true, summary: `已写入 ${added} 条长期记忆。`, added } : { ok: true, skipped: true, summary: "暂无新的长期偏好或约定。" };
}

export function clearBotMemorySources(store: Store, botId: string): void {
  store.db.prepare("DELETE FROM kv WHERE key GLOB ?").run(`${memorySourceKey(botId)}*`);
}
