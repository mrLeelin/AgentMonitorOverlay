import { CHAT_IMAGE_FILE, MARKDOWN_LINK, checkingDelivery, embeddedRaster, reopenedCompletion, type Id, type TaskResult } from "@amo-studio/protocol";
import type { Store } from "./store.js";

export const RESULTS_KEY = "task-results:";

// Row identity, unlike updatedAt, distinguishes two writes in the same millisecond and also changes on rollback.
const histories = new WeakMap<NonNullable<ReturnType<Store["cachedKv"]>>, TaskResult[]>();

// Readers may annotate their local results. Copy JSON containers, sharing only immutable primitives (notably long reports).
function copyEvidence<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyEvidence) as T;
  const copy = { ...value };
  for (const key of Object.keys(copy) as (keyof T)[]) {
    if (typeof copy[key] === "object") copy[key] = copyEvidence(copy[key]);
  }
  return copy;
}

/** Only persisted data is shared. Authority, acceptance and dependency freshness are evaluated on every read. */
function storedResults(store: Store, taskId: Id): TaskResult[] {
  const row = store.cachedKv(RESULTS_KEY + taskId);
  if (!row) return [];
  let results = histories.get(row);
  if (!results) {
    results = JSON.parse(row.value) as TaskResult[];
    histories.set(row, results);
  }
  return results;
}

export function taskResults(store: Store, taskId: Id): TaskResult[] {
  return copyEvidence(storedResults(store, taskId));
}

const media = new WeakMap<TaskResult, { summary: string; images: Map<string, string> }>();
const links = new RegExp(/`[^`]+`/.source + "|" + MARKDOWN_LINK.source, "g");

// Only parse the immutable report once. Authorization and version checks stay outside the cache.
function deliveryMedia(report: TaskResult) {
  const cached = media.get(report);
  if (cached) return cached;
  const images = new Map<string, string>();
  function scan(text: string, excerpt: boolean) {
    if (!text.includes("](")) return text;
    let fence = "", offset = 0, start = 0, summary = "";
    for (const line of text.split("\n")) {
      const base = offset;
      offset += line.length + 1;
      if (fence) {
        const end = line.trim();
        if (end.startsWith(fence) && /^(`+|~+)$/.test(end)) fence = "";
        continue;
      }
      fence = /^\s*(`{3,}|~{3,})\s*[\w+#.-]*\s*$/.exec(line)?.[1] ?? "";
      if (fence || !line.includes("](")) continue;
      for (const match of line.matchAll(links)) {
        const src = match.groups?.angleTarget ?? match.groups?.linkTarget;
        if (!src) continue;
        const data = /^data:/i.test(src);
        const local = CHAT_IMAGE_FILE.test(src) && !/^(?:[\\/]{2}|(?!file:|[a-z]:[\\/])[a-z][a-z\d+.-]*:)/i.test(src);
        if (!data && !local) continue;
        const alt = match.groups?.linkLabel ?? "";
        if ((local || embeddedRaster(src)) && !images.has(src)) images.set(src, alt);
        // Strip image bytes before truncation. Leave ordinary file and web links clickable.
        if (excerpt && (data || match[1])) {
          summary += text.slice(start, base + match.index) + (match[1] ? "" : alt);
          start = base + match.index + match[0].length;
        }
      }
    }
    return start ? (summary + text.slice(start)).trim() : text;
  }
  if (report.deliveryBody) scan(report.deliveryBody, false);
  const result = { summary: scan(report.summary, true), images };
  media.set(report, result);
  return result;
}

export function deliveryPictures(store: Store, taskId: Id, resultId: Id, sessionId: Id) {
  const report = storedResults(store, taskId).find(r => r.taskId === taskId && r.id === resultId && r.sessionId === sessionId && !r.managerTaskId);
  return report ? Array.from(deliveryMedia(report).images, ([src, alt]) => ({ src, alt })) : [];
}

// A background badge never needs to inspect markdown, private attachments or previous versions.
export function deliveredVersion(store:Store,taskId:Id) {
  const r=storedResults(store,taskId).at(-1);
  if (!r || r.taskId!==taskId || r.managerTaskId || r.state!=="delivered" || r.withdrawn || r.reopened) return;
  const tree=r.worktrees?.find(t=>t.taskId===taskId && t.sessionId===r.sessionId);
  return {resultId:r.id,createdAt:r.createdAt,workspaceId:tree?.workspaceId ?? r.submissionBasis?.workspaceId ?? r.autoFinish?.workspaceId};
}

/** Extract only immutable scalar fields. Reading an inbox must not clone every worktree, review and check detail. */
export function deliveryRows(store: Store, taskId: Id) {
  const reports = storedResults(store, taskId).filter(r => r.taskId === taskId && !r.managerTaskId);
  return reports.map((r, index) => {
    const checks = r.planeBotVerification?.acceptanceChecks ?? r.acceptanceChecks ?? [];
    const source = r.submissionBasis ?? r.autoFinish;
    const tree = r.worktrees?.find(t => t.taskId === taskId && t.sessionId === r.sessionId);
    const { summary, images } = deliveryMedia(r);
    return {
      id: r.id, taskId, sessionId: r.sessionId, createdAt: r.createdAt, state: r.state,
      ...(r.chatRevision && {chatRevision:true as const}),
      ...(r.recognizedAt && {recognizedAt:r.recognizedAt}),
      ...(r.botDelivery && { botDelivery: { ...r.botDelivery } }),
      workspaceId: tree?.workspaceId ?? source?.workspaceId, cwd: tree?.cwd, turnItemId: source?.turnItemId,
      version: index + 1, latest: index === reports.length - 1, withdrawn: r.withdrawn,
      reopened: r.reopened || reopenedCompletion(r) ? true as const : undefined,
      checking: checkingDelivery(r) ? true as const : undefined,
      botId: r.submittedByBotId ?? r.submittedByLead?.botId,
      botName: r.submittedByLead?.name ?? r.participatingBots?.find(bot => bot.id === r.submittedByBotId)?.name,
      verified: checks.filter(c => c.status === "verified" && c.detail?.trim()).length, total: checks.length,
      ...(index === reports.length - 1 && images.size ? { hasImages: true as const } : {}),
      summary: summary.length > 480 ? summary.slice(0, 480) + "…" : summary,
    };
  });
}
