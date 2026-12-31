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
  /** The only free-form inputs eligible for extracting labelled background are from other agents. */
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

/** Keep explicitly stated restrictions and gaps even if they occur after the normal excerpt. */
export function businessPreview(text: string, limit: number) {
  const head = textPreview(text, limit);
  if (head === text) return text;
  const flags: string[] = [];
  for (const sentence of text.matchAll(/[^。！？\n]+[。！？]?/gu)) {
    if (sentence.index + sentence[0].length < head.length) continue;
    if (/用户授权|未经授权|未获授权|未批准|仅允许|不得|禁止|绝不|不能|仍失败|验证失败|未验证|尚未验证|未测试|未通过|待确认|存在风险|\b(?:must not|do not|unauthorized|unverified|not tested|verification failed|needs-human)\b/iu.test(sentence[0])) {
      flags.push(sentence[0].trim());
    }
  }
  if (!flags.length) return head;
  const preview = head + "\n" + flags.join("\n");
  return preview.length < text.length ? preview : text;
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

// Never guess where an unstructured assignment ends. Restrict folding to explicitly labelled material.
const background = /^(?:#{1,6}\s+|【)(?:背景(?:材料|资料)?|参考(?:信息|资料|材料)|附录|日志|原始日志|堆栈|命令输出|参考代码|background|logs?|trace|appendix|reference)(?:】|\s*[:：]?\s*$)/i;
const protectedLine = /授权|批准|权限|必须|不得|禁止|不能|不允许|不要|不可|只读|仅限|需要|约束|边界|要求|验收|不通过|失败|风险|阻塞|待确认|未(?:测|验证|完成|覆盖)|用户|请(?!求)|务必|严禁|别改|仅做|务须|暂不|勿|\b(?:must|never|shall|only|not|failed|unverified|blocked|permission|authorization|approval|constraint|requirement|needs-human|don't|avoid|mustn't)\b/i;

function foldBackground(text: string, budget: number, same: boolean) {
  const lines = text.split("\n");
  const kept: string[] = [];
  let section = false, omitted = false;
  for (const line of lines) {
    if (/^(?:#{1,6}\s+|【)/.test(line)) {
      section = background.test(line) && !protectedLine.test(line);
      kept.push(line);
      omitted = false;
    } else if (!line.trim()) {
      section = false;
      omitted = false;
      kept.push(line);
    } else if (!section || protectedLine.test(line) || /^\[AMO_|^\s*(?:[-*]|\d+[.、])\s/.test(line)) {
      kept.push(line);
      omitted = false;
    } else if (!omitted) {
      kept.push(same ? "（背景同前）" : textPreview(line, Math.min(100, Math.floor(budget / 4))) + "（背景节选）");
      omitted = true;
    }
  }
  return kept.join("\n");
}

/** Bound at creation, so a queued message keeps its own body even across restarts. */
export function prepareCommunication(text: string, spec: CommunicationSpec, id: Id = "i-" + randomUUID(), same = false) {
  const { kind, sender, compact } = spec, budget = messageBudgets[kind];
  let projected = text;
  let original: string | undefined;
  if (text.length > budget && (compact || spec.agentText)) {
    const brief = compact?.summary ?? text.replace(spec.agentText!, () => foldBackground(spec.agentText!, budget, same));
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
  // Repeat the actionable instructions. Only the unchanging background can be replaced by a shorter pointer.
  const prior = knownCommunication(store, session, ready.communication.digest);
  if (!prior || prior === ready.communication.id) return ready;
  return prepareCommunication(text, spec, ready.communication.id, true);
}
