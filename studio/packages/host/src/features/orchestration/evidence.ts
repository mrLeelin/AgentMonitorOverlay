import { createHash } from "node:crypto";
import type { Id, Session, TaskAcceptanceCheck, TaskResult } from "@amo-studio/protocol";
import { communicationEpoch } from "../../core/communication.js";
import { HostError, textPage, textPreview } from "../../core/shared.js";
import { CONTEXT_BINDING_PREFIX, CONTEXT_PREREQUISITES_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";

const READ_KEY = "orchestration.evidenceReads:";
const MAX_RECEIPTS = 64;
export const RESULT_SECTIONS = ["brief", "check", "summary", "verification", "review", "acceptanceChecks", "overview", "evidence", "worktrees", "full", "all"] as const;
type Section = typeof RESULT_SECTIONS[number];
export type ResultRead = { sessionId?: Id; section?: Section; checkIndex?: number; offset?: number; limit?: number; refresh?: boolean };
type ReadProgress = { pages: Record<string, number>; complete: string[] };
type Receipt = ReadProgress & { id: Id; revision: string; turn?: ReadProgress & { id: Id } };

// Per-file hints are for git_history, not part of verification or of an identical resubmission.
function evidenceCheck(check: TaskAcceptanceCheck) {
  const source = check.testEvidence?.source;
  if (!check.testEvidence || !source?.fileDigests && !source?.scope) return check;
  return { ...check, testEvidence: { ...check.testEvidence, source: { ...source, changedPaths: source.changedPaths.slice(0, 100), fileDigests: undefined, scope: undefined } } };
}

export function evidenceChecks(rows: TaskAcceptanceCheck[] | undefined) {
  return rows?.map(evidenceCheck);
}

function versions(result: TaskResult) {
  return result.worktrees?.map(({ changedPaths, integrations, ...tree }) => ({
    ...tree, changedCount: changedPaths?.length, integrationCount: integrations?.length,
  }));
}

export function evidenceBody(result: TaskResult) {
  return JSON.stringify({
    id: result.id, taskId: result.taskId, summary: result.summary, verification: result.verification,
    acceptanceChecks: evidenceChecks(result.acceptanceChecks) ?? [],
    contextMismatch: result.contextMismatch, contextResolution: result.contextResolution, review: result.review, userReview: result.userReview,
    worktrees: versions(result),
  });
}

/** A small delivery can include all evidence for less than the cost of a second read round trip. */
export function inlineEvidence(result: TaskResult) {
  if (result.state !== "submitted" || result.contextMismatch || result.contextBasis || result.prerequisiteResultIds?.length || result.worktrees?.length ||
      !result.acceptanceChecks?.length || result.summary.length + result.verification.length > 180 ||
      result.acceptanceChecks.some(c => c.status !== "verified" || c.deferTo || c.testEvidence)) return;
  const body = evidenceBody(result);
  if (body.length > 410) return;
  return "【下级任务提交交付】完整证据（仅供核对）\n" + body;
}

function currentReceipt(store: Store, session: Session, result: TaskResult) {
  const key = READ_KEY + session.id;
  const epoch = communicationEpoch(store, session);
  const binding = store.getKv(CONTEXT_BINDING_PREFIX + result.taskId)?.value;
  const prerequisites = store.getKv(CONTEXT_PREREQUISITES_PREFIX + result.taskId)?.value;
  const revision = createHash("sha256").update(JSON.stringify([
    epoch, session.taskId, session.botLeadTerm, result, binding, prerequisites,
  ])).digest("base64url");
  const previous = readReceipts(store, key);
  const value: Receipt = previous.find(row => row.id === result.id && row.revision === revision) ??
    { id: result.id, revision, pages: {}, complete: [] };
  // Only an exact Host-produced submission sent to this manager counts. Held batches and status summaries never qualify.
  if (session.taskId && result.managerTaskId === session.taskId && !binding && (!prerequisites || prerequisites === "[]") &&
      !value.complete.includes("evidence") && !value.complete.includes("inline")) {
    const text = inlineEvidence(result);
    if (text && store.db.prepare("SELECT 1 FROM communication_events WHERE id=? AND session_id=? AND epoch=? AND digest=? AND kind='report' AND event='input'")
      .get("i-" + result.id + "-submit", session.id, epoch, createHash("sha256").update(text).digest("hex"))) value.complete.push("inline");
  }
  return { value, save: () => store.setKv(key, JSON.stringify([value, ...previous.filter(row => row.id !== result.id)].slice(0, MAX_RECEIPTS))) };
}

// A broken cache should cause a fresh read, never a permanent block on reviewing the delivery.
function validProgress(row: ReadProgress) {
  return Array.isArray(row?.complete) && row.complete.every((s: unknown) => typeof s === "string") &&
    row.pages && typeof row.pages === "object" && !Array.isArray(row.pages) &&
    Object.values(row.pages).every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
}
function readReceipts(store: Store, key: string): Receipt[] {
  try {
    const rows = JSON.parse(store.getKv(key)?.value ?? "[]");
    if (Array.isArray(rows)) return rows.slice(0, MAX_RECEIPTS).filter(row =>
      typeof row?.id === "string" && typeof row.revision === "string" && validProgress(row) &&
      (!row.turn || typeof row.turn.id === "string" && validProgress(row.turn)));
  } catch { /* Discard invalid receipt data. The original result remains authoritative. */ }
  return [];
}

function needed(result: TaskResult, receipt?: ReadProgress) {
  const seen = new Set(receipt?.complete);
  if (seen.has("full") || seen.has("evidence") || seen.has("inline")) return [];
  const missing: string[] = [];
  if (!seen.has("brief")) missing.push("brief");
  for (const field of ["summary", "verification"] as const) if (!seen.has(field)) missing.push(field);
  if (!seen.has("acceptanceChecks")) {
    result.acceptanceChecks?.forEach((_, i) => { if (!seen.has("check:" + (i + 1))) missing.push("check:" + (i + 1)); });
  }
  return missing;
}

/** The brief is stable while it is paged. Reading progress is separate from the JSON and never alters its offsets. */
export function evidenceBrief(result: TaskResult) {
  const pending = result.state === "submitted";
  const returned = result.state === "returned";
  const included: string[] = [];
  const summary = textPreview(result.summary, 260);
  const verification = pending ? textPreview(result.verification, 200) : undefined;
  if (summary === result.summary) included.push("summary");
  if (verification === result.verification) included.push("verification");
  const checks = evidenceChecks(result.acceptanceChecks) ?? [];
  const counts = { verified: 0, failed: 0, unverified: 0, "needs-human": 0 };
  const acceptanceChecks = checks.flatMap((row, index): object[] => {
    const checkIndex = index + 1;
    counts[row.status]++;
    if (!pending && !returned && row.status === "verified" && !row.deferTo) return [];
    if (pending && JSON.stringify(row).length <= 360) {
      included.push("check:" + checkIndex);
      return [{ checkIndex, ...row }];
    }
    const gap = row.status !== "verified" || !!row.deferTo;
    return [{ checkIndex, criterion: textPreview(row.criterion, 160), status: row.status,
      ...(pending || gap ? { preview: textPreview(row.detail, gap ? 240 : 96) } : {}),
      ...(row.deferTo ? { deferTo: row.deferTo } : {}), ...(row.testEvidence ? { testEvidence: true } : {}) }];
  });
  const review = result.review || result.userReview?.review;
  const text = JSON.stringify({
    id: result.id, taskId: result.taskId, state: result.state, updatedAt: result.updatedAt,
    ...(review ? { review: textPreview(review, 800), ...(review.length > 800 ? { readReview: true } : {}) } : {}),
    summary, verification, counts, ...(acceptanceChecks.length ? { acceptanceChecks } : {}),
    contextBasis: result.contextBasis, contextMismatch: result.contextMismatch, contextResolution: result.contextResolution,
    prerequisiteResultIds: result.prerequisiteResultIds, planePlanHash: result.planePlanHash,
    worktrees: pending ? versions(result) : result.worktrees?.map(t => ({ taskId: t.taskId, headCommit: t.headCommit, changeDigest: t.changeDigest })),
    ...(result.reopened ? { reopened: true } : {}), ...(result.withdrawn ? { withdrawn: true } : {}),
  });
  return { text, included };
}

function resultText(result: TaskResult, section: Section, checkIndex?: number): string {
  if (section === "check") return JSON.stringify(evidenceCheck(result.acceptanceChecks![checkIndex! - 1]!));
  if (section === "evidence") return evidenceBody(result);
  if (section === "worktrees") return JSON.stringify(result.worktrees ?? []);
  if (section === "acceptanceChecks") return JSON.stringify(result.acceptanceChecks ?? []);
  if (section === "review") return result.review ?? result.userReview?.review ?? "";
  if (section === "verification" || section === "summary") return result[section];
  if (section === "overview") return JSON.stringify({
    id: result.id, taskId: result.taskId, state: result.state, createdAt: result.createdAt, updatedAt: result.updatedAt,
    summary: result.summary, ...(result.review ? { review: result.review } : {}),
    worktrees: result.worktrees?.map((w) => ({ taskId: w.taskId, cwd: w.cwd, baseCommit: w.baseCommit, headCommit: w.headCommit, changedCount: w.changedPaths?.length ?? 0, workingTreeDirty: w.workingTreeDirty })),
    acceptanceChecks: (result.acceptanceChecks ?? []).map((c) => ({ criterion: c.criterion, status: c.status, ...(c.deferTo ? { deferTo: c.deferTo } : {}), ...(c.videoStep ? { videoStep: c.videoStep } : {}) })),
    ...(result.unityPlayModeTest ? { unityPlayModeTest: result.unityPlayModeTest } : {}),
    ...(result.unityEditModeTest && { unityEditModeTest: result.unityEditModeTest }),
    ...(result.unityEditorMethod ? { unityEditorMethod: result.unityEditorMethod } : {}),
    ...(result.prerequisiteResultIds?.length ? { prerequisiteResultIds: result.prerequisiteResultIds } : {}),
    ...(result.contextBasis ? { contextBasis: result.contextBasis } : {}),
  });
  return JSON.stringify(result);
}

/** The caller's current readable scope must already have resolved the exact result. Never use this cache to resolve an ID. */
export function modelEvidencePage(store: Store, result: TaskResult, options: ResultRead) {
  const session = options.sessionId && store.getSession(options.sessionId);
  const receipt = session && !session.archivedAt && session.runtime !== "remote" ? currentReceipt(store, session, result) : undefined;
  const offset = options.offset ?? 0;
  const requested = options.section ?? (session ? "brief" : "full");
  if (requested === "check") {
    if (!Number.isSafeInteger(options.checkIndex) || !options.checkIndex || options.checkIndex < 1 || options.checkIndex > (result.acceptanceChecks?.length ?? 0)) {
      throw new HostError("bad_request", "请填写本版清单中的 checkIndex，编号从 1 开始。");
    }
  } else if (options.checkIndex !== undefined) throw new HostError("bad_request", '读取单项请用 section="check"。');
  const index = options.checkIndex;
  // Older role cards request evidence for every historical result. Keep an explicit escape hatch and exact full/all.
  const archived = requested === "evidence" && result.state !== "submitted" && !!session && !options.refresh;
  const section = archived ? "brief" : requested;
  const key = section === "check" ? "check:" + index : section === "all" ? "full" : section;
  const prior = receipt?.value.complete ?? [];
  const defaultLimit = section === "evidence" ? 24000 : 6000;
  // Preserve small, explicit ranges for clients paging through an exact slice. Old prompts often specify 30,000.
  const reused = !options.refresh && offset === 0 && (options.limit ?? defaultLimit) >= defaultLimit &&
    (section === "brief" || section === "check" || section === "evidence" || section === "verification" || section === "acceptanceChecks") &&
    (prior.includes(key) || (section === "brief" && prior.includes("inline")));
  const brief = !reused && section === "brief" ? evidenceBrief(result) : undefined;
  const body = reused ? JSON.stringify({ id: result.id, state: result.state, alreadyProvided: key, refresh: true })
    : brief?.text ?? resultText(result, section, index);
  const page = textPage(body, offset, options.limit ?? defaultLimit);
  // A previous turn's cache can avoid rereading evidence for review. It cannot make a preview a work turn.
  const advance = (progress: ReadProgress) => {
    if (progress.complete.includes(key) || offset > (progress.pages[key] ?? 0)) return;
    const end = offset + page.text.length;
    if (end === body.length) {
      progress.complete = [...new Set([...progress.complete, key, ...brief?.included ?? []])];
      delete progress.pages[key];
    } else if (end > (progress.pages[key] ?? 0)) progress.pages[key] = end;
  };
  if (receipt && session && !reused) {
    advance(receipt.value);
    if (result.state === "submitted" && result.managerTaskId === session.taskId) {
      const [turn] = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
      if (turn?.type === "turn" && turn.state === "running" && turn.messagePurpose === "notification") {
        if (receipt.value.turn?.id !== turn.id) receipt.value.turn = { id: turn.id, pages: {}, complete: [] };
        advance(receipt.value.turn);
      }
    }
    receipt.save();
  }
  const missing = result.state === "submitted" && receipt ? needed(result, receipt.value) : undefined;
  return { ...page, section, ...(index ? { checkIndex: index } : {}), ...(reused ? { reused: true } : {}),
    ...(archived ? { note: "该版已处理。核对完整证据用 evidence 加 refresh:true。" } : {}),
    ...(missing ? { missing } : {}) };
}

export function previewReviewTurn(store: Store, session: Session, result: TaskResult) {
  const [turn] = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
  if (turn?.type !== "turn" || turn.state !== "running" || turn.messagePurpose !== "notification" || result.managerTaskId !== session.taskId) return;
  const progress = currentReceipt(store, session, result).value.turn;
  if (progress?.id !== turn.id || needed(result, progress).length) return;
  const inputs = store.db.prepare("SELECT id FROM communication_events WHERE session_id=? AND turn_item_id=? AND kind='mail' AND event='input'").all(session.id, turn.id) as { id: string }[];
  if (inputs.some(({ id }) => {
    const input = store.getItem(id);
    return input?.type === "user" && !input.delivery && !input.queueCancelled && !input.fromPerson && input.sessionId === session.id &&
      input.messagePurpose === "notification" && input.communication?.kind === "mail" && input.communication.sender === result.sessionId;
  })) return turn.id;
}

export function assertEvidenceProvided(store: Store, session: Session, result: TaskResult) {
  const receipt = currentReceipt(store, session, result).value;
  const missing = needed(result, receipt);
  if (!missing.length) return;
  // Give the next exact call, so an interrupted read never forces the lead to fetch the whole report again.
  const key = receipt.pages.evidence ? "evidence" : receipt.pages.full ? "full" :
    receipt.pages.acceptanceChecks && missing[0]?.startsWith("check:") ? "acceptanceChecks" : missing[0]!;
  const [section, check] = key.split(":");
  const next = { resultId: result.id, section, ...(check ? { checkIndex: Number(check) } : {}), ...(receipt.pages[key] ? { offset: receipt.pages[key] } : {}) };
  throw new HostError("conflict", `这版验收依据尚未读齐（${missing.slice(0, 10).join("、")}${missing.length > 10 ? "等" : ""}）。先用 task_read_result(${JSON.stringify(next)})，按 nextOffset 续读并补齐 missing 后再验收。`);
}
