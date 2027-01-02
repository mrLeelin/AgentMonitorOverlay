import { createHash, randomUUID } from "node:crypto";
import type { CommunicationInput, CommunicationKind, Id, Session, SessionItem } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { textPreview } from "./shared.js";

/** Only these AMO calls can carry a child session's reply back into the current turn. */
export function replyReadMethod(item: SessionItem | undefined) {
  if (item?.type !== "tool" || item.kind !== "mcp") return;
  return /^(?:amo\.|mcp__amo__)(session_wait|task_read_reply)$/.exec(item.name)?.[1];
}

/** Soft character budgets for business text. Instructions, authorization and safety boundaries always win. */
export const messageBudgets = {
  assignment: 800, relay: 800, inquiry: 200, report: 300, progress: 150, handoff: 1000,
  plan: 800, canvas: 800, continuation: 800, mail: 300, group: 8000, bot: 300, context: 300, attachment: 300, revision: 800, notice: 150,
} satisfies Record<CommunicationKind, number>;

export type CommunicationSpec = {
  kind: CommunicationKind;
  sender?: Id;
  deliveryReturn?: CommunicationInput["deliveryReturn"];
  /** Known structured material only. A producer may also supply a small rendering with mandatory fields. */
  compact?: { summary: string; original?: string; read?: string };
  /** A producer already supplied its own access-controlled reader, e.g. a Bot letter. */
  originalChars?: number;
  /** Exclude routing text and lookup instructions from a producer's own payload budget. */
  payloadChars?: number;
  content?: string;
  /** A peer's original text. Only consecutive verbatim repetition may be folded. */
  agentText?: string;
  /** Static rules chosen by the producer. Substitute a reminder only after this session received the exact rule. */
  reusable?: readonly (readonly [body: string, reminder: string])[];
};

/** Host-only first assignment. JSON callers cannot attest their own message origin. */
export const assignmentContext = Symbol("assignmentContext");

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

export function communicationEpoch(store: Store, session: Session) {
  const compact = store.db.prepare("SELECT id FROM items WHERE type='compaction' AND session_id=? AND body ->> '$.state'='completed' ORDER BY seq DESC LIMIT 1").get(session.id);
  return hash(JSON.stringify([session.runtime, session.runtimeRef, session.profileId, session.options.model, session.cwd, compact?.id]));
}

/** A preview never classifies requirements. Callers supply a reader for the complete record. */
export function businessPreview(text: string, limit: number) {
  if (text.length <= limit || limit < 10) return textPreview(text,limit);
  const tail = Math.floor(limit / 3);
  return textPreview(text,limit-tail-1) + "\n" + text.slice(-tail).replace(/^[\uDC00-\uDFFF]/u, "");
}

/** For comparing traffic only. Approximate punctuation, CJK and symbols individually and ordinary words in chunks. */
export function estimateTextTokens(text: string): number {
  let tokens = 0, word = 0;
  for (const ch of text) {
    if (/[A-Za-z0-9_]/.test(ch)) {
      if (word++ % 4 === 0) tokens++;
    } else {
      word = 0;
      if (ch !== " " && ch !== "\t" && ch !== "\r") tokens++;
    }
  }
  return tokens;
}

// Headings and prose cannot delimit an assignment. Keep every distinct line, including text inside pasted logs.
function foldRepetitions(text: string, same: boolean) {
  const lines=text.split("\n");
  if (lines.length<2) return text;
  const kept:string[]=[];
  for (let i=0;i<lines.length;) {
    const line=lines[i]!,start=i++;
    while (i<lines.length && lines[i]===line) i++;
    const count=i-start;
    let value=line;
    // An exact period, including whitespace, describes the whole line without guessing which words matter.
    if (line.length>200) {
      const period=(line+line).indexOf(line,1);
      if (period>0 && period<line.length) value=line.slice(0,period)+"（该片段连续重复 "+line.length/period+" 次）";
    }
    if (count>1) value+="（该行连续重复 "+count+" 次）";
    if (value.length < line.length*count+count-1) kept.push(value);
    else kept.push(lines.slice(start,i).join("\n"));
  }
  const brief=kept.join("\n");
  return same && brief!==text ? brief+"\n（重复内容同前）" : brief;
}

/** Bound at creation, so a queued message keeps its own body even across restarts. */
export function prepareCommunication(text: string, spec: CommunicationSpec, id: Id = "i-" + randomUUID(), same = false) {
  const { kind, sender, compact } = spec, budget = messageBudgets[kind];
  let projected = text;
  let original: string | undefined;
  if (text.length > budget && (compact || spec.agentText)) {
    const brief = compact?.summary ?? text.replace(spec.agentText!, () => foldRepetitions(spec.agentText!, same));
    const note = compact?.read ?? `完整资料见 task_read_reply({itemId:"${id}"})，涉及执行依据时先核对原文。`;
    const next = `${brief}\n${note}`;
    if (next.length < text.length) {
      projected = next;
      original = compact?.original ?? text;
    }
  }
  const communication: CommunicationInput = { id, kind, ...(sender ? { sender } : {}), ...(original ? { original } : {}),
    ...(kind === "revision" && spec.deliveryReturn ? { deliveryReturn: spec.deliveryReturn } : {}),
    digest: hash(spec.content ?? text), before: spec.originalChars ?? text.length, projected: projected.length, payload: spec.payloadChars ?? projected.length, budget };
  return { text: projected, communication };
}

/** Exact repetition is safe to recognize only within the same confirmed native context. */
export function knownCommunication(store: Store, session: Session, digest: string) {
  return store.db.prepare("SELECT id FROM communication_events WHERE session_id = ? AND epoch = ? AND digest = ? AND event = 'input' LIMIT 1")
    .get(session.id, communicationEpoch(store, session), digest)?.id as Id | undefined;
}

export function prepareForSession(store: Store, session: Session, text: string, spec: CommunicationSpec, id?: Id) {
  if (spec.reusable?.length && session.runtimeRef && !session.pendingHandoff && !spec.compact) {
    const epoch = communicationEpoch(store, session);
    const recent = store.db.prepare(`SELECT json_extract(i.body,'$.text') AS text FROM communication_events c JOIN items i ON c.id=i.id
      WHERE c.session_id=? AND c.epoch=? AND c.event='input' AND c.kind IN ('assignment','handoff','continuation')
      ORDER BY c.at DESC LIMIT 12`).all(session.id, epoch);
    let summary = text;
    for (const [body, reminder] of spec.reusable) {
      if (body && recent.some(row => typeof row.text === "string" && row.text.includes(body))) summary = summary.replace(body, () => reminder);
    }
    if (summary !== text) spec = { ...spec, compact: { summary } };
  }
  const ready = prepareCommunication(text, spec, id);
  if (!spec.agentText || !ready.communication.original || !session.runtimeRef) return ready;
  // An earlier receipt describes delivery, never permission to omit new instructions.
  const prior = knownCommunication(store, session, ready.communication.digest);
  if (!prior || prior === ready.communication.id) return ready;
  return prepareCommunication(text, spec, ready.communication.id, true);
}
