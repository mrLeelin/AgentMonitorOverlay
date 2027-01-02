import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { splitAnnotationRefs, splitFileRefItems, splitHandoffContext, splitRoleUpdate, type DecisionRequest, type MemoryKind, type SessionItem, type TaskResult, type TopicMemoryEntry, type TopicMemoryQuery } from "@amo-studio/protocol";
import { canvasMemoryEnvelope, declineMemory, memoryCredential as credential } from "../core/memory-privacy.js";

export const normalize = (s: string) => createHash("sha256").update(s.normalize("NFKC").replace(/\s+/gu, " ").replace(/[。.!！]+$/u, "").trim().toLowerCase()).digest("hex");
export const clean = (s: string) => credential.test(s) ? "" : s.replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content>|~~~[\s\S]*?~~~|\x60{3}[\s\S]*?(?:\x60{3}|$)/giu, " ").replace(/\s+/gu, " ").trim();

export function memoryText(item: SessionItem, db: DatabaseSync): string {
  if (item.type === "agent") {
    if (item.streaming || item.phase==="commentary" || declineMemory.test(item.markdown)) return "";
    // A correction can join the same native turn. No reply from that turn may
    // carry private material around a veto on one of its earlier inputs.
    if (item.raw?.turnId) {
      const inputs=db.prepare("SELECT body FROM items WHERE session_id=? AND type='user' AND json_extract(body,'$.raw.turnId')=?")
        .all(item.sessionId,item.raw.turnId);
      if (inputs.length) return inputs.every(row=>memoryText(JSON.parse(String(row.body)) as SessionItem,db)) ? clean(item.markdown) : "";
    }
    // Older runtimes with no turn id have only the preceding input as a source.
    const prior=db.prepare("SELECT body FROM items WHERE session_id=? AND type='user' AND seq<? ORDER BY seq DESC LIMIT 1").get(item.sessionId,item.seq);
    if (prior && !memoryText(JSON.parse(String(prior.body)) as SessionItem,db)) return "";
    return clean(item.markdown);
  }
  if (item.type !== "user" || canvasMemoryEnvelope(item) || item.fromPerson===false || item.queuedFromDevice || item.delivery || item.queueCancelled || item.relayFromSessionId || item.botLetter ||
      item.communication || item.asyncAnswer || item.replyRef || item.reportSources?.length || item.responsibilityFollowUp || item.delegationReport ||
      item.answersDecisionId || item.messagePurpose === "notification" || (item.raw?.method === "user/inbox" && !item.fromPerson)) return "";
  const text = splitFileRefItems(splitAnnotationRefs(splitRoleUpdate(splitHandoffContext(item.text).text).text).text).text;
  return declineMemory.test(text) ? "" : clean(text.split(/\r?\n/u).filter(line=>!/^\s*>/u.test(line)).join("\n"));
}

export interface Origin { topic: string; task: string | null; session: string | null; item?: string; source: TopicMemoryEntry["source"]; ref: string; at: string }
export interface Draft { kind: MemoryKind; text: string; evidence?: string; confirmed?: boolean; pinned?: boolean; conflict?: boolean; statusOnly?:boolean }

export function remember(db: DatabaseSync, origin: Origin, d: Draft): void {
  const text = clean(d.text).slice(0, 600);
  if (!text) return;
  const { topic, task, session, item, source, ref, at } = origin;
  const norm = d.statusOnly ? "status:"+source+":"+ref : d.kind==="candidate" ? "candidate:"+ref : normalize(text) + (source === "result" || source === "decision" ? ":" + ref : "");
  if (source === "manual") db.prepare("DELETE FROM tm_suppressed WHERE topic=? AND norm=?").run(topic, norm);
  if (source!=="manual" && item && db.prepare("SELECT 1 FROM tm_blocked_source WHERE item=?").get(item)) return;
  if (db.prepare("SELECT 1 FROM tm_suppressed WHERE topic=? AND norm=?").get(topic, norm)) return;
  if (db.prepare("SELECT 1 FROM tm_notes WHERE topic=? AND norm=? AND current AND source=? AND ref=?").get(topic, norm, source, ref)) return;
  db.prepare("INSERT INTO tm_notes(topic,task,session,item,source,ref,kind,text,evidence,at,norm,confirmed,pinned,conflict) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(topic, task, session, item ?? null, source, ref, d.kind, text, clean(d.evidence ?? "").slice(0, 320), at, norm, Number(!!d.confirmed), Number(!!d.pinned), Number(!!d.conflict));
}

// Restrict before reading bodies. An item in a task referenced on a second canvas belongs to its real topic only.
export const eligible = " FROM sessions s LEFT JOIN tasks t ON t.id=s.task_id JOIN topics p ON p.id=coalesce(t.topic_id,s.topic_id) LEFT JOIN tm_floor f ON f.session=s.id WHERE p.archived_at IS NULL AND t.remote IS NULL AND s.runtime!='remote' AND s.kind!='sub' AND NOT EXISTS(SELECT 1 FROM studio_bots b WHERE b.task_id=s.task_id) ";
export function enqueueItem(db: DatabaseSync, item: SessionItem): void {
  if (item.type !== "user" && item.type !== "agent") return;
  const owner = db.prepare("SELECT p.id AS topic, s.task_id AS task" + eligible + "AND s.id=? AND ? > coalesce(f.seq,0)").get(item.sessionId, item.seq) as { topic: string; task: string | null } | undefined;
  if (!owner || db.prepare("SELECT 1 FROM tm_blocked_source WHERE item=?").get(item.id)) return;
  const { topic, task } = owner;
  const text = memoryText(item,db);
  const previous = db.prepare("SELECT queued FROM tm_queue WHERE item=?").get(item.id);
  if (previous) db.prepare("DELETE FROM tm_queue WHERE item=?").run(item.id);
  db.prepare("DELETE FROM tm_notes WHERE item=? AND confirmed=0 AND pinned=0").run(item.id);
  if (!text) return;
  db.prepare("INSERT INTO tm_queue(topic,task,session,item,queued,priority) VALUES(?,?,?,?,?,?)")
    .run(topic, task, item.sessionId, item.id, String(previous?.queued ?? new Date().toISOString()), item.type === "user" ? 2 : 1);
}

const resultFields=(r:TaskResult)=>[r.summary,r.verification,r.review,r.userReview?.review,r.deliveryBody];
function restricted(db:DatabaseSync,topic:string|null|undefined,norm:string,texts:(string|null|undefined)[]) {
  return texts.some(text=>text && (declineMemory.test(text) || credential.test(text))) ||
    !!topic && !!db.prepare("SELECT 1 FROM tm_suppressed WHERE topic=? AND norm=?").get(topic,"body:"+norm);
}

// The same delivery can also supply lessons to each participant, even without a topic.
export function canRetainDelivery(db:DatabaseSync,topic:string|null|undefined,result:TaskResult) {
  return !restricted(db,topic,"status:result:"+result.id,resultFields(result));
}

// Reopening or reviewing the same object can bring back an old summary. Pin the
// privacy decision to that object's stable id, including its earlier automatic notes.
function statusOnly(db:DatabaseSync,topic:string,source:"decision"|"result",ref:string,texts:(string|null|undefined)[]) {
  const norm="status:"+source+":"+ref;
  if (!restricted(db,topic,norm,texts)) return false;
  db.prepare("INSERT OR IGNORE INTO tm_suppressed(topic,norm) VALUES(?,?)").run(topic,"body:"+norm);
  db.prepare("UPDATE tm_notes SET text=?,kind='progress',evidence='',norm=? WHERE topic=? AND source=? AND ref=? AND norm<>?")
    .run(source==="decision" ? "问题记录 · 未留存正文" : "交付记录 · 未留存正文",norm,topic,source,ref,norm);
  return true;
}

export function recordDecision(db: DatabaseSync, d: DecisionRequest): void {
  const owner = db.prepare("SELECT p.id AS topic, s.task_id AS task" + eligible + "AND s.id=?").get(d.sessionId) as { topic: string; task: string | null } | undefined;
  if (!owner) return;
  if (owner.task && db.prepare("SELECT 1 FROM tm_detached WHERE task=? AND ref=?").get(owner.task,d.id)) return;
  if (d.state !== "open" && !db.prepare("SELECT 1 FROM tm_notes WHERE topic=? AND source='decision' AND ref=?").get(owner.topic,d.id)) return;
  const hidden=statusOnly(db,owner.topic,"decision",d.id,[d.question,d.detail,d.answer,...(d.options??[])]);
  db.prepare("UPDATE tm_notes SET current=0 WHERE topic=? AND source='decision' AND ref=?").run(owner.topic,d.id);
  if (d.state === "withdrawn") return;
  const answered = d.state === "answered";
  const author=d.answerSource==="plane-requester" ? "猩球原单发起人" : d.routedToTaskId ? "直属主控" : "本机用户";
  const kind=!answered ? "question" : hidden || d.routedToTaskId || d.answerSource ? "progress" : "decision";
  const text=hidden ? (answered ? author+"已答复" : "等待答复")+" · 未留存正文" :
    answered ? author+"答复 · "+d.question.slice(0,220)+" → "+d.answer : d.question;
  remember(db, { ...owner, session: d.sessionId, source: "decision", ref: d.id, at: d.answeredAt ?? d.createdAt },
    {kind,text,statusOnly:hidden,evidence:hidden ? undefined : d.answer ?? d.question});
}

export function recordResult(db: DatabaseSync, r: TaskResult): void {
  const owner = db.prepare("SELECT p.id AS topic" + eligible + "AND s.id=? AND t.id=?").get(r.sessionId, r.taskId);
  if (!owner) return;
  if (db.prepare("SELECT 1 FROM tm_detached WHERE task=? AND ref=?").get(r.taskId,r.id)) return;
  const topic = String(owner.topic);
  const state = r.recheck?.targetResultId ? "依据已更新，待复验" : r.withdrawn ? "已撤回" : { accepted: "已验收", submitted: "已提交，待验收", returned: r.chatRevision ? "聊天中已提出修改" : "已退回", manual: "用户手动完成", delivered: "已交付" }[r.state];
  const hidden=statusOnly(db,topic,"result",r.id,resultFields(r));
  db.prepare("UPDATE tm_notes SET current=0 WHERE task=? AND source='result' AND current=1").run(r.taskId);
  remember(db, { topic, task: r.taskId, session: r.sessionId, source: "result", ref: r.id, at: r.updatedAt },
    {kind:"progress",statusOnly:hidden,text:state+" · "+(hidden ? "未留存正文" : r.state==="returned" ? r.review || r.summary : r.summary),
      evidence:hidden ? undefined : r.state==="accepted" ? r.verification : r.review});
}

const columns = "n.id,n.kind,n.text,n.at,n.source,n.task AS taskId,CASE WHEN n.norm NOT LIKE 'status:%' THEN t.title END AS taskTitle,n.session AS sessionId,n.item AS itemId,n.ref,n.pinned,n.confirmed,n.current,n.conflict,n.evidence";
export function memories(db: DatabaseSync, topic: string, query: TopicMemoryQuery = {}, limit = 40, includeCandidates = false): TopicMemoryEntry[] {
  const where = ["n.topic=?"];
  if (!includeCandidates) where.push("n.kind!='candidate'");
  const args: (number | string)[] = [topic];
  if (!query.history) {
    where.push("n.current=1");
    // Retain independent provenance: if one task moves out, a second valid source can still support the fact.
    where.push("NOT EXISTS (SELECT 1 FROM tm_notes x WHERE x.topic=n.topic AND x.norm=n.norm AND x.current=1 AND (x.pinned,x.confirmed,x.at,x.id)>(n.pinned,n.confirmed,n.at,n.id))");
  }
  if (query.kind) { where.push("n.kind=?"); args.push(query.kind); }
  if (query.q?.trim()) { where.push("instr(lower(n.text || ' ' || coalesce(t.title,'')),lower(?))>0"); args.push(query.q.trim().slice(0,128)); }
  const order = query.history ? "n.at DESC,n.id DESC" : "n.pinned DESC,n.at DESC,n.id DESC";
  const rows = db.prepare("SELECT " + columns + " FROM tm_notes n LEFT JOIN tasks t ON t.id=n.task WHERE " + where.join(" AND ") + " ORDER BY " + order + " LIMIT ? OFFSET ?")
    .all(...args,limit,Math.max(0, Math.floor(Number(query.offset) || 0))) as unknown as TopicMemoryEntry[];
  return rows.map(n => ({ ...n, pinned: !!n.pinned, confirmed: !!n.confirmed, current: !!n.current, conflict: !!n.conflict }));
}
