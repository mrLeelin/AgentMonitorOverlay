import { inTurn, splitHandoffContext, splitRoleUpdate, type Session, type SessionItem } from "@amo-studio/protocol";

type DelegationItem = Extract<SessionItem, { type: "delegation" }>;
type InboxItem = Extract<SessionItem, { type: "user" }>;

export interface DelegatedSession {
  item: DelegationItem;
  session?: Session;
  status: string;
  tone?: "running" | "attention" | "error" | "success";
  report?: string;
  delivered: boolean;
}

export interface DelegationSummary {
  label: string;
  tone?: DelegatedSession["tone"];
  rows: readonly DelegatedSession[];
}

/** Older Hosts already recorded the successful tool reply. Link it only to a real session started by this caller. */
export function withDelegationHistory(items: readonly SessionItem[], children: readonly Session[]): readonly SessionItem[] {
  if (!children.length) return items;
  const known = new Map(children.map((child) => [child.id, child]));
  const recorded = new Set(items.flatMap((item) => item.type === "delegation" ? [item.childSessionId] : []));
  const additions = new Map<string, DelegationItem>();
  for (const item of items) {
    if (item.type !== "tool" || item.status !== "completed" || !/(?:^|[_.:/])session_start$/.test(item.name)) continue;
    const child = known.get(/"sessionId"\s*:\s*"([\w-]+)"/.exec(item.detail ?? "")?.[1] ?? "");
    if (!child || recorded.has(child.id)) continue;
    recorded.add(child.id);
    additions.set(item.id, { ...item, id: `delegation:${item.id}`, type: "delegation", childSessionId: child.id, title: child.title, profileId: child.profileId });
  }
  return additions.size ? items.flatMap((item) => additions.has(item.id) ? [item, additions.get(item.id)!] : [item]) : items;
}

function reportSource(item: InboxItem): string | undefined {
  if (item.delegationReport) return item.delegationReport.childSessionId;
  if (item.fromPerson || item.raw?.method !== "user/inbox") return undefined;
  return /^【你开的会话「[^\r\n]*?」（([\w-]+)）(?:这一轮做完了|被人停下了|出错停下了)/.exec(item.text)?.[1];
}

function reportText(item: InboxItem | undefined): string | undefined {
  if (!item) return undefined;
  if (item.delivery === "unsent" || item.delivery === "expired") return item.deliveryReason;
  const { text: sent } = splitRoleUpdate(splitHandoffContext(item.text).text);
  const end = sent.indexOf("\n");
  const text = end < 0 ? "" : sent.slice(end + 1).split(/\n\[AMO_SHARED_CONTEXT:/, 1)[0]!.trim();
  return text ? (text.length > 280 ? `${text.slice(0, 280)}…` : text) : undefined;
}

export function delegationProgress(items: readonly SessionItem[], parent: Session | null, children: readonly Session[]): { rows: ReadonlyMap<string, DelegatedSession>; summary?: DelegationSummary } {
  const rows = new Map<string, DelegatedSession>();
  if (!parent) return { rows };
  const byId = new Map(children.map((child) => [child.id, child]));
  const reports = new Map<string, InboxItem>();
  const runningTurns = new Set<string>();
  const records: DelegationItem[] = [];
  for (const item of items) {
    if (item.type === "delegation") records.push(item);
    else if (item.type === "turn" && item.state === "running") runningTurns.add(item.turnId);
    else if (item.type === "user") {
      const childId = reportSource(item);
      if (childId && byId.has(childId)) reports.set(childId, item);
    }
  }
  if (!records.length) return { rows };
  const activeBatches = new Set<string>();
  let running = 0, awaiting = 0, failed = 0, stopped = 0, queued = 0, expected = 0, processing = false;
  for (const item of records) {
    const session = byId.get(item.childSessionId);
    const childEndedAt = session?.endedAt;
    const active = session && !session.archivedAt && (inTurn(session.status) || session.status === "awaiting-review");
    const lastReport = reports.get(item.childSessionId);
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
    } else if (delivered) { status = "本轮已回传"; tone = "success"; }
    else if (pending) { status = "待回传"; tone = "attention"; queued++; }

    if (session && !session.archivedAt) {
      if (active && hasReport) expected++;
      if (handling) processing = true;
      if (active || pending || missed || handling || unresolvedIssue) {
        activeBatches.add(item.raw?.turnId ?? item.id);
      }
    }
    rows.set(item.id, { item, session, status, tone, delivered, report: reportText(report) });
  }
  const selected = [...rows.values()].filter(({ item }) => activeBatches.has(item.raw?.turnId ?? item.id));
  if (parent.archivedAt || !selected.length) return { rows };
  const waiting = expected > 0 && !inTurn(parent.status) ? " · 等待回传" : "";
  const runningLabel = running ? `${running} 个运行中${waiting}` : "";
  const withRunning = (notice: string) => [notice, runningLabel].filter(Boolean).join(" · ");
  const label = awaiting ? withRunning(`${awaiting} 个需要你`)
    : failed ? withRunning(`${failed} 个出错`)
    : stopped ? withRunning(`${stopped} 个已停止`)
    : queued ? withRunning(`${queued} 个结果待回传`)
    : runningLabel || (processing ? "正在处理回传结果" : "");
  return label ? { rows, summary: { label, tone: awaiting ? "attention" : failed || stopped ? "error" : queued ? "attention" : "running", rows: selected } } : { rows };
}
