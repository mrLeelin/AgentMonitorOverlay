import { inTurn, splitHandoffContext, splitRoleUpdate, type Session, type SessionItem } from "@amo-studio/protocol";

type DelegationItem = Extract<SessionItem, { type: "delegation" }>;
type DelegationSource = Pick<DelegationItem, "id" | "childSessionId" | "title" | "profileId" | "preview" | "raw">;
type InboxItem = Extract<SessionItem, { type: "user" }>;

export interface DelegatedSession {
  item: DelegationSource;
  session?: Session;
  status: string;
  tone?: "running" | "attention" | "error" | "success";
  reports: readonly InboxItem[];
  delivered: boolean;
  awaitingDelivery: boolean;
}

export interface DelegationSummary {
  label: string;
  tone?: DelegatedSession["tone"];
  rows: readonly DelegatedSession[];
}

/** The launch can be pages away. Anchor one row at the first visible follow-up or report until the original loads. */
export function withDelegationHistory(items: readonly SessionItem[], children: readonly Session[]): readonly SessionItem[] {
  if (!children.length) return items;
  const known = new Map(children.map((child) => [child.id, child]));
  const recorded = new Set(items.flatMap((item) => item.type === "delegation" ? [item.childSessionId] : []));
  const additions = new Map<string, DelegationItem>();
  for (const item of items) {
    let childId: string | undefined;
    if (item.type === "user") childId = reportSource(item);
    else if (item.type === "tool" && item.status === "completed" && /(?:^|[_.:/])session_(?:start|send)$/.test(item.name))
      childId = /"sessionId"\s*:\s*"([\w-]+)"/.exec(item.detail ?? "")?.[1];
    if (!childId || recorded.has(childId)) continue;
    const child = known.get(childId);
    if (!child || child.startedBy !== item.sessionId) continue;
    recorded.add(child.id);
    const { sessionId, seq, createdAt, raw } = item;
    additions.set(item.id, { sessionId, seq, createdAt, raw, id: `delegation:${item.id}`, type: "delegation", childSessionId: child.id, title: child.title, profileId: child.profileId });
  }
  return additions.size ? items.flatMap((item) => additions.has(item.id) ? [item, additions.get(item.id)!] : [item]) : items;
}

function reportSource(item: InboxItem): string | undefined {
  if (item.fromPerson || item.queueCancelled) return undefined;
  if (item.delegationReport) return item.delegationReport.childSessionId;
  if (item.raw?.method !== "user/inbox") return undefined;
  return /^【你开的会话「[^\r\n]*?」（([\w-]+)）(?:这一轮做完了|被人停下了|出错停下了)/.exec(item.text)?.[1];
}

export function reportText(item: InboxItem): string {
  const { text: sent } = splitRoleUpdate(splitHandoffContext(item.text).text);
  // The Host appends a tool invocation for the caller. People can open the child directly.
  const text = sent.split(/\n\[AMO_SHARED_CONTEXT:/, 1)[0]!.trim().replace(/\n完整记录见 task_read_reply\(\{itemId:"[\w-]+"\}\)。$/, "");
  if (/^【你开的会话「.*」（[\w-]+）这一轮做完了，它已经用留言把结果发给你】$/.test(text)) return "结果已通过留言发送。";
  if (/^【你开的会话「.*」（[\w-]+）被人停下了，/.test(text)) return "子会话已停止，继续完成后会再次回传。";
  return text.replace(/^【(?:你开的会话「.*?」|子会话回传)[^\r\n]*】\r?\n/, "").trim() || text;
}

export function delegationProgress(items: readonly SessionItem[], parent: Session | null, children: readonly Session[]): { rows: ReadonlyMap<string, DelegatedSession>; inlineReportIds: ReadonlySet<string>; summary?: DelegationSummary } {
  const rows = new Map<string, DelegatedSession>();
  const inlineReportIds = new Set<string>();
  if (!parent) return { rows, inlineReportIds };
  const byId = new Map(children.map((child) => [child.id, child]));
  const reports = new Map<string, InboxItem[]>();
  const runningTurns = new Set<string>();
  const records: DelegationSource[] = [];
  for (const item of items) {
    if (item.type === "delegation") records.push(item);
    else if (item.type === "turn" && item.state === "running") runningTurns.add(item.turnId);
    else if (item.type === "user") {
      const childId = reportSource(item);
      if (childId && byId.has(childId)) {
        const history = reports.get(childId) ?? [];
        history.push(item);
        reports.set(childId, history);
      }
    }
  }
  // A long-running child may have no visible events at all. Keep it in the dock without inventing a transcript position.
  const recorded = new Set(records.map(item => item.childSessionId));
  for (const child of children) {
    if (child.startedBy !== parent.id || child.archivedAt || recorded.has(child.id)) continue;
    if (inTurn(child.status) || child.status === "awaiting-review")
      records.push({ id: `delegation:${child.id}`, childSessionId: child.id, title: child.title, profileId: child.profileId });
  }
  const activeBatches = new Set<string>();
  let running = 0, awaiting = 0, failed = 0, stopped = 0, queued = 0, expected = 0, processing = false;
  for (const item of records) {
    const session = byId.get(item.childSessionId);
    const childEndedAt = session?.endedAt;
    const active = session && !session.archivedAt && (inTurn(session.status) || session.status === "awaiting-review");
    // Keep each round accessible. Only hide bubbles whose delegation record has loaded.
    const history = reports.get(item.childSessionId) ?? [];
    for (const entry of history) inlineReportIds.add(entry.id);
    const lastReport = history.at(-1);
    const report = !active && lastReport && !(childEndedAt && lastReport.createdAt < childEndedAt) ? lastReport : undefined;
    const delivered = !!report && report.delivery === undefined;
    const handling = delivered && inTurn(parent.status) && runningTurns.has(report.raw?.turnId ?? "");
    const hasReport = session?.reportTo === parent.id;
    const missed = report?.delivery === "unsent" || report?.delivery === "expired";
    const error = session?.status === "error" || report?.delegationReport?.outcome === "failed";
    const terminalIssue = error || session?.status === "interrupted" || report?.delegationReport?.outcome === "interrupted";
    const pending = !missed && !delivered && hasReport && (!!report || !terminalIssue && !item.id.startsWith("delegation:"));
    const unresolvedIssue = terminalIssue && !report && (!parent.endedAt || !!childEndedAt && childEndedAt > parent.endedAt);
    let status = "已结束";
    let tone: DelegatedSession["tone"];
    let awaitingDelivery = false;
    if (!session) status = "会话已移除";
    else if (session.archivedAt) status = "已归档";
    else if (session.status === "running") { status = "运行中"; tone = "running"; running++; }
    else if (active) {
      status = session.status === "awaiting-answer" ? "待你回答" : session.status === "awaiting-review" ? "待你审阅" : "待你确认";
      tone = "attention";
      awaiting++;
    } else if (missed) { status = "回传失败"; tone = "error"; failed++; }
    else if (terminalIssue) {
      status = error ? "出错" : "已停止";
      tone = "error";
      if (pending) queued++;
      else if (handling || unresolvedIssue) {
        if (error) failed++;
        else stopped++;
      }
    } else if (delivered) { status = "已回传"; tone = "success"; }
    else if (pending) { status = "已完成 · 等待主会话接收"; tone = "attention"; awaitingDelivery = true; queued++; }

    if (session && !session.archivedAt) {
      if (active && hasReport) expected++;
      if (handling) processing = true;
      if (active || pending || missed || handling || unresolvedIssue) {
        activeBatches.add(item.raw?.turnId ?? item.id);
      }
    }
    rows.set(item.id, { item, session, status, tone, delivered, awaitingDelivery, reports: history });
  }
  const selected = [...rows.values()].filter(({ item }) => activeBatches.has(item.raw?.turnId ?? item.id));
  if (parent.archivedAt || !selected.length) return { rows, inlineReportIds };
  const waiting = expected > 0 && !inTurn(parent.status) ? " · 等待回传" : "";
  const runningLabel = running ? `${running} 个运行中${waiting}` : "";
  const withRunning = (notice: string) => [notice, runningLabel].filter(Boolean).join(" · ");
  const label = awaiting ? withRunning(`${awaiting} 个需要你`)
    : failed ? withRunning(`${failed} 个出错`)
    : stopped ? withRunning(`${stopped} 个已停止`)
    : queued ? withRunning(`${queued} 个结果等待主会话接收`)
    : runningLabel || (processing ? "正在处理回传结果" : "");
  return label ? { rows, inlineReportIds, summary: { label, tone: awaiting ? "attention" : failed || stopped ? "error" : queued ? "attention" : "running", rows: selected } } : { rows, inlineReportIds };
}
