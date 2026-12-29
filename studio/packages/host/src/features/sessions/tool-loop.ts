import { createHash } from "node:crypto";
import { classifyToolOutcome, ENDED_STATUSES, type HostEvent, type SessionItem } from "@amo-studio/protocol";

type Tool = Extract<SessionItem, { type: "tool" }>;
type Turn = Extract<SessionItem, { type: "turn" }>;
const reminders = {
  failure: "同一工具连续 3 次以相同参数返回相同错误。请先核对错误原因、参数和前置条件，调整后再试。仍受阻时说明已有证据和缺口。",
  repeat: "最近 12 次查询中有 4 次使用相同参数并得到相同结果。请复用已有信息，缩小查询范围或换一种验证方法。若在等后台任务，请按工具提供的等待方式继续。",
  pagination: "同一份资料已有 3 个不同分页被重复读取，记录的内容没有变化。请复用已读页，按最新的续页标记继续，标记为空时停止翻页。查看图片优先用工具返回的本地文件路径。",
};
type Reason = keyof typeof reminders;
type Window = {
  id: string; turnId: string; floor: number; seen: Set<number>; warned: Set<Reason>;
  failures?: { key: string; count: number };
  recent: string[]; pages: PageHistory;
};
const fingerprint = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const pageField = /^(?:offset|page|pageNumber|pageToken|page_token|cursor|after|before|skip|continuationToken)$/i;
const polling = /(?:^|[._/-])(?:wait|watch|poll|sleep|status|progress|heartbeat|write_stdin|list_processes)(?:$|[._/-])/i;
const queryTool = /(?:^|[._/-])(?:get|read|list|search|find|fetch|lookup|query|log|history|show|inspect|view|describe)(?:$|[._/-])/i;

// A rolling cache alone evicts every matching page just before a second pass over a long log.
// Keep three starting positions per recent source independently of the last 256 other pages.
class PageHistory {
  private readonly starts = new Map<string, Map<string, string>>();
  private readonly recent = new Map<string, string>();
  private replay?: { source: string; pages: Set<string> };

  repeated(source: string, position: string, result: string): boolean {
    const first = this.starts.get(source) ?? new Map<string, string>();
    this.starts.delete(source);
    if (this.starts.size >= 16) this.starts.delete(this.starts.keys().next().value!);
    this.starts.set(source, first);
    const previous = first.get(position) ?? this.recent.get(position);
    this.recent.delete(position);
    if (first.size < 3 || first.has(position)) first.set(position, result);
    else {
      if (this.recent.size >= 256) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(position, result);
    }
    if (previous !== result) {
      this.replay = undefined;
      return false;
    }
    if (this.replay?.source !== source) this.replay = { source, pages: new Set() };
    if (this.replay.pages.size < 3) this.replay.pages.add(position);
    return this.replay.pages.size === 3;
  }
}

function identify(item: Tool, failed: boolean) {
  const input = item.input || item.summary;
  if (!input || input.length > 32_768 || !failed && !item.detail?.trim()) return;
  let args: Record<string, unknown> | undefined;
  if (input.trimStart().startsWith("{")) {
    try { args = JSON.parse(input); } catch { /* A truncated argument list cannot establish a repeated page. */ return; }
  }
  const action = typeof args?.action === "string" ? args.action : "";
  if (!failed && (polling.test(item.name) || polling.test(action) ||
      item.name === "shell" && /\b(?:sleep|Start-Sleep|Wait-Process|Get-Process|Get-Job|Wait-Job|tasklist|git\s+status)\b/i.test(input))) return;
  try {
    const fields = args && Object.entries(args).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const source = !failed && fields?.some(([k]) => pageField.test(k))
      ? fingerprint(item.kind, item.name, item.cwd, fields.filter(([k]) => !pageField.test(k))) : undefined;
    const request = fingerprint(item.kind, item.name, item.cwd, fields ?? input);
    const key = fingerprint(request, item.status, item.exitCode, item.detail);
    return { key, source, request, query: !!source || queryTool.test(action || item.name) };
  } catch { return; } // Deeply nested arguments may exceed the serializer's stack.
}

function reset(w: Window) {
  w.failures = undefined;
  w.recent.length = 0;
  w.pages = new PageHistory();
}

function compare(w: Window, item: Tool): Reason | undefined {
  const outcome = classifyToolOutcome(item);
  const failed = outcome === "failed";
  if (item.status === "declined" || item.scriptWrites?.some(f => f.result === "changed") ||
      !failed && (item.files?.length || item.kind === "edit") || item.kind === "subagent" || item.kind === "plan") {
    reset(w);
    return;
  }
  if (!failed) w.failures = undefined;
  if (!failed && (outcome !== "normal" || item.kind === "command" || !item.kind)) return;
  const call = identify(item, failed);
  if (failed) {
    if (!call || item.kind === "search" && /^(?:no matches found|no files found)\s*$/i.test(item.detail ?? "")) {
      w.failures = undefined;
      return;
    }
    w.failures = { key: call.key, count: w.failures?.key === call.key ? w.failures.count + 1 : 1 };
    return w.failures.count >= 3 ? "failure" : undefined;
  }
  if (!call || (item.kind === "mcp" || item.kind === "other") && !call.query) return;
  const { key, source } = call;
  if (source && w.pages.repeated(source, call.request, key)) return "pagination";
  w.recent.push(key);
  if (w.recent.length > 12) w.recent.shift();
  if (w.recent.filter(k => k === key).length >= 4) return "repeat";
}

/** Live turns only. A notice is advisory and cannot queue work, change permissions or interrupt a tool. */
export class ToolLoopWatch {
  private readonly turns = new Map<string, Window>();
  constructor(private readonly remind: (sessionId: string, turnId: string, reason: Reason, message: string) => boolean) {}

  observe(event: HostEvent) {
    if (event.type === "data.purged") for (const id of event.sessionIds) this.turns.delete(id);
    if (event.type === "session.upserted" && (event.session.archivedAt || ENDED_STATUSES.includes(event.session.status))) this.turns.delete(event.session.id);
    if (event.type !== "item.appended" && event.type !== "item.updated") return;
    const item = event.item, id = item.sessionId, w = this.turns.get(id);
    if (item.type === "turn") {
      if (item.state !== "running") {
        if (w?.id === item.id) this.turns.delete(id);
      } else if (event.type === "item.appended" && item.id !== w?.id) this.start(item);
      return;
    }
    if (!w || item.seq <= w.floor || item.raw?.turnId && item.raw.turnId !== w.turnId) return;
    if (item.type === "user" && !item.delivery || item.type === "question" || item.type === "approval" || item.type === "background") {
      reset(w);
      w.floor = item.seq;
      return;
    }
    if (item.type !== "tool" || item.status === "running" || w.seen.has(item.seq)) return;
    w.seen.add(item.seq);
    if (w.seen.size > 256) {
      const oldest = w.seen.values().next().value!;
      w.floor = Math.max(w.floor, oldest);
      w.seen.delete(oldest);
    }
    const reason = compare(w, item);
    if (!reason || w.warned.has(reason)) return;
    if (this.remind(id, w.id, reason, reminders[reason])) w.warned.add(reason);
  }

  private start(turn: Turn) {
    this.turns.delete(turn.sessionId);
    if (turn.messagePurpose === "notification" || turn.messagePurpose === "inquiry") return;
    this.turns.set(turn.sessionId, { id: turn.id, turnId: turn.turnId, floor: turn.seq, seen: new Set(), warned: new Set(), recent: [], pages: new PageHistory() });
  }
}
