import type { SessionItem, ToolKind, TurnUsage } from "@amo-studio/protocol";
import { readExecutionPlan, type ExecutionPlan } from "./execution-plan.js";

// How a session's items read as a conversation, after DSH's chat (ui-chat conversation-nodes):
// each turn is the person's message, the work (thinking and tool calls, foldable), the final answer and a footer.
// Work between two replies forms a group; a group's title summarises what it did ("已读取文件并执行了命令").

export type TurnItem = Extract<SessionItem, { type: "turn" }>;
export type AgentItem = Extract<SessionItem, { type: "agent" }>;
export type ToolItem = Extract<SessionItem, { type: "tool" }>;
export type ReasoningItem = Extract<SessionItem, { type: "reasoning" }>;
export type ApprovalItem = Extract<SessionItem, { type: "approval" }>;
/** Rows that live inside a work group. A pending approval is not one: it stands on its own until answered. */
export type ProcessMember = ReasoningItem | ToolItem | Extract<SessionItem, { type: "subagent" }> | ApprovalItem;

export type Row = { kind: "group"; key: string; members: ProcessMember[]; closed: boolean } | { kind: "item"; key: string; item: SessionItem; plan?: ExecutionPlan };

export interface Segment {
  key: string;
  /** Includes an explicit empty update, even though it has no visible card. */
  planUpdate?: { item: SessionItem; plan: ExecutionPlan };
  turn: TurnItem | null;
  /** The message(s) that opened the turn. */
  inputs: SessionItem[];
  /** Work and in-between replies: what folding hides. */
  rows: Row[];
  /** The turn's final reply (still streaming while the turn runs). */
  answer: AgentItem | null;
  /** Errors and notices at the end, always shown. */
  tail: SessionItem[];
  running: boolean;
  /** The person wrote again after work had begun: the turn's parts stay in order and do not fold as one. */
  interleaved: boolean;
}

export const turnIdOf = (item: SessionItem): string | undefined => (item.type === "turn" ? item.turnId : item.raw?.turnId);

const isMember = (item: SessionItem): item is ProcessMember =>
  item.type === "reasoning" || item.type === "tool" || item.type === "subagent" || (item.type === "approval" && item.state !== "pending");

/** Thinking that ended with no visible text (encrypted reasoning), or an empty reply, has nothing to show. */
const isEmpty = (item: SessionItem) => (item.type === "reasoning" && !item.streaming && !item.text.trim()) || (item.type === "agent" && !item.streaming && !item.markdown.trim());

/** Items that are not rows: a turn's metadata, background commands (listed above the composer), suggestions. */
const isRowless = (item: SessionItem) => item.type === "turn" || item.type === "background" || item.type === "suggestion";

/** What always shows at the end of a turn, folded or not: errors, notices, a compaction, a handoff, a command's output. */
const isTail = (item: SessionItem) => item.type === "error" || item.type === "notice" || item.type === "compaction" || item.type === "handoff" || item.type === "command";

/** Work and replies: what an orphan stretch (below) is made of. Errors and notices without a turn stay with the turn before. */
const isWork = (item: SessionItem) => item.type === "reasoning" || item.type === "tool" || item.type === "subagent" || item.type === "agent";

type SegmentCache = WeakMap<SessionItem, { items: readonly SessionItem[]; segment: Segment }>;

/** Cache each segment's derived rows for as long as its original items are used. */
export function createTranscriptBuilder() {
  const cache: SegmentCache = new WeakMap();
  return (items: readonly SessionItem[], sessionRunning: boolean) => buildTranscript(items, sessionRunning, cache);
}

// The inbox updates the original row in place. Merge only dispatched follow-ups into the transcript,
// leaving pagination, inline steering and synthetic notices (which can have seq 0) in their original order.
function placeFollowups(items: readonly SessionItem[], turns: ReadonlyMap<string, TurnItem>): readonly SessionItem[] {
  const moved = new Map<SessionItem, number>();
  for (const item of items) {
    if (item.type !== "user" || !item.fromPerson || !item.afterTurn || item.queueCancelled || (item.delivery && item.delivery !== "waiting")) continue;
    // Older Codex histories have only the turn that actually consumed the message.
    const turn = item.raw?.turnId ? turns.get(item.raw.turnId) : undefined;
    const after = item.dispatchAfterSeq ?? turn?.seq;
    if (after !== undefined && after > item.seq) moved.set(item, after);
  }
  if (!moved.size) return items;
  const pending = [...moved].sort((a, b) => a[1] - b[1]);
  const ordered: SessionItem[] = [];
  let next = 0;
  for (const item of items) {
    while (next < pending.length && pending[next]![1] < item.seq) ordered.push(pending[next++]![0]);
    if (!moved.has(item)) ordered.push(item);
  }
  while (next < pending.length) ordered.push(pending[next++]![0]);
  return ordered;
}

export function buildTranscript(items: readonly SessionItem[], sessionRunning: boolean, cache?: SegmentCache): Segment[] {
  const turns = new Map<string, TurnItem>();
  for (const i of items) if (i.type === "turn") turns.set(i.turnId, i);

  // A new segment starts at a message from the person once the current one has more than messages, unless the
  // message belongs to the same turn (steering), and wherever the turn changes.
  // Orphans (2026-11-03, 问题 #13): a DSH goal goes on by itself after the turn the person started has ended, and
  // Studio until this fix recorded those rounds with no turn. Work without a turn after a finished turn is its own
  // stretch (else the finished turn's answer had work after it and folded away); in it, a reply followed straight by
  // thinking or another reply (no tool between) ends a round, as a DSH turn ends on a message without tool calls.
  type Part = { turnId: string | undefined; items: SessionItem[]; orphan?: boolean };
  const parts: Part[] = [];
  let cur: Part | null = null;
  for (const item of placeFollowups(items, turns)) {
    if (isRowless(item)) continue;
    const tid = turnIdOf(item);
    const prev = cur as Part | null;
    const curTurn = prev?.turnId ? turns.get(prev.turnId) : undefined;
    const ended = !!curTurn && curTurn.state !== "running";
    const orphan = !tid && isWork(item) && (ended || (!!prev?.orphan && prev.items.at(-1)?.type === "agent" && (item.type === "reasoning" || item.type === "agent")));
    const fresh =
      !cur ||
      orphan ||
      (item.type === "user" && cur.items.some((i) => i.type !== "user") && (!tid || tid !== cur.turnId)) ||
      (!!tid && !!cur.turnId && tid !== cur.turnId) ||
      (!!tid && !!cur.orphan);
    if (fresh) {
      cur = { turnId: tid, items: [], ...(orphan ? { orphan: true } : {}) };
      parts.push(cur);
    } else if (!cur!.turnId && tid) cur!.turnId = tid;
    cur!.items.push(item);
  }

  return parts.map((part, index) => {
    const turn = (part.turnId && turns.get(part.turnId)) || null;
    const running = index === parts.length - 1 && sessionRunning && (!turn || turn.state === "running");
    const first = part.items[0]!;
    const cached = cache?.get(first);
    if (cached && cached.segment.turn === turn && cached.segment.running === running &&
        cached.items.length === part.items.length && part.items.every((item, i) => item === cached.items[i])) {
      return cached.segment;
    }
    let start = 0;
    while (start < part.items.length && part.items[start]!.type === "user") start++;
    const inputs = part.items.slice(0, start);
    // A proposal or review can arrive before the final reply. Keep both outside folded work.
    const pinned: SessionItem[] = [];
    const body = part.items.slice(start).filter(i => {
      if (i.type === "notice" && (i.leadPatch || i.key === "managed-review")) { pinned.push(i); return false; }
      return !isEmpty(i);
    });
    let end = body.length;
    while (end > 0 && isTail(body[end - 1]!)) end--;
    const tail = pinned.concat(body.slice(end));
    const work = body.slice(0, end);
    const plans = new Map<SessionItem, ExecutionPlan>();
    let firstPlan: SessionItem | undefined;
    let lastPlan: SessionItem | undefined;
    for (const item of work) {
      const plan = readExecutionPlan(item);
      if (!plan) continue;
      plans.set(item, plan);
      if (plan.steps.length) firstPlan ??= item;
      lastPlan = item;
    }
    const currentPlan = lastPlan && plans.get(lastPlan);
    const handback = handbackReply(work.at(-1));
    if (handback) work.pop();
    const lastWork = work.at(-1);
    const answer = handback ?? (lastWork?.type === "agent" && !plans.has(lastWork) ? (work.pop() as AgentItem) : null);

    const rows: Row[] = [];
    let group: Extract<Row, { kind: "group" }> | null = null;
    let began = false;
    let interleaved = false;
    for (const item of work) {
      // Codex updates one record in place; other channels can append a new one.
      // Keep the checklist where it first appeared so events around it do not jump.
      if (item === firstPlan && currentPlan?.steps.length) {
        group = null;
        began = true;
        rows.push({ kind: "item", key: item.id, item, plan: currentPlan });
        continue;
      }
      // Tool calls outside the checklist stay in the work history. Standalone updates only refresh the checklist.
      if (plans.has(item) && item.type === "agent") continue;
      if (isMember(item)) {
        if (!group) {
          group = { kind: "group", key: `g-${item.id}`, members: [], closed: true };
          rows.push(group);
        }
        group.members.push(item);
        began = true;
        continue;
      }
      group = null;
      if (item.type === "user" && began) interleaved = true;
      if (item.type === "agent") began = true;
      rows.push({ kind: "item", key: item.id, item });
    }
    // Only the last group of a running turn is still open; a reply or anything else after a group ends it.
    // (An approval it is waiting on does not end it.)
    const lastGroup = rows.findLastIndex((r) => r.kind === "group");
    const waiting = rows.slice(lastGroup + 1).every((r) => r.kind === "item" && (r.item.type === "approval" || r.item.type === "question") && r.item.state === "pending");
    if (running && !answer && lastGroup >= 0 && waiting) (rows[lastGroup] as Extract<Row, { kind: "group" }>).closed = false;
    const segment = { key: first.id, turn, inputs, rows, answer, tail, running, interleaved,
      ...(lastPlan && currentPlan ? { planUpdate: { item: lastPlan, plan: currentPlan } } : {}) };
    cache?.set(first, { items: part.items, segment });
    return segment;
  });
}

/** The latest turn renders its own plan inline. Only carry an earlier checklist forward when it still has unfinished steps. */
export function previousPlan(segments: readonly Segment[], sessionId: string | undefined, earlier?: SessionItem): Segment["planUpdate"] {
  if (!sessionId || segments.at(-1)?.planUpdate) return;
  const hasUnfinished = (plan: { completed: number; steps: readonly unknown[] } | null | undefined) =>
    !!plan && plan.steps.length > 0 && plan.completed < plan.steps.length;
  const update = segments.findLast(segment => segment.planUpdate?.item.sessionId === sessionId)?.planUpdate;
  if (update) return hasUnfinished(update.plan) ? update : undefined;
  if (earlier?.sessionId !== sessionId) return;
  const plan = readExecutionPlan(earlier);
  if (hasUnfinished(plan)) return { item: earlier, plan: plan! };
}

/**
 * A Claude background subagent hands its report back with the SubagentHandback tool, not as a reply (2026-11-03, 问题
 * #13): the report is its answer. Since then the Host records it as a reply; sessions recorded before still have only
 * the call, whose input Studio kept to its first 8,000 characters — a cut one shows what was kept, marked.
 */
export function handbackReply(item: SessionItem | undefined): AgentItem | null {
  if (item?.type !== "tool" || item.name !== "SubagentHandback" || item.status !== "completed" || !item.input) return null;
  const markdown = handbackMessage(item.input);
  if (!markdown) return null;
  const { id, sessionId, seq, createdAt, raw } = item;
  return { id, sessionId, seq, createdAt, ...(raw ? { raw } : {}), type: "agent", markdown, streaming: false };
}

function handbackMessage(input: string): string {
  const read = (json: string) => {
    try {
      const v = JSON.parse(json) as { message?: unknown };
      return typeof v?.message === "string" ? v.message.trim() : "";
    } catch {
      return null;
    }
  };
  const whole = read(input);
  if (whole !== null) return whole;
  // Cut at the limit ("…\n…" at the end, maybe inside an escape): close the string where it parses.
  const kept = input.replace(/\n…$/, "");
  for (let drop = 0; drop <= 6 && drop < kept.length; drop++) {
    const part = read(`${kept.slice(0, kept.length - drop)}"}`);
    if (part) return `${part}\n\n…（报告太长，这里只留了前面一部分）`;
  }
  return "";
}

/** Whether the turn's work folds away behind its "已完成" line. */
export function foldable(segment: Segment): boolean {
  if (segment.running || segment.interleaved || segment.rows.length === 0) return false;
  return !segment.turn || segment.turn.state === "completed";
}

// ---- activity ---------------------------------------------------------------------------------------------------

export type Activity = "thinking" | "read" | "search" | "edit" | "commands" | "webSearch" | "webFetch" | "subagents" | "plan" | "review" | "tools";

/** Items recorded before tool kinds existed only have a name. */
function legacyKind(name: string): ToolKind {
  switch (name) {
    case "shell":
      return "command";
    case "edit":
    case "write":
      return "edit";
    case "read":
      return "read";
    case "grep":
    case "glob":
      return "search";
    case "web_search":
    case "web_fetch":
      return "web";
    case "agent":
      return "subagent";
    default:
      return "other";
  }
}

export const toolKind = (tool: ToolItem): ToolKind => tool.kind ?? legacyKind(tool.name);

export function activityOf(member: ProcessMember): Activity | null {
  if (member.type === "subagent") return "subagents";
  if (member.type !== "tool") return null;
  switch (toolKind(member)) {
    case "read":
      return "read";
    case "search":
    case "list":
      return "search";
    case "edit":
      return "edit";
    case "command":
      return "commands";
    case "web":
      return member.name === "web_fetch" ? "webFetch" : "webSearch";
    case "subagent":
      return "subagents";
    case "plan":
      return "plan";
    case "review":
      return "review";
    default:
      return "tools";
  }
}

export const LIVE_TITLE: Record<Activity, string> = {
  thinking: "正在分析请求",
  read: "正在读取文件",
  search: "正在搜索代码",
  edit: "正在编辑文件",
  commands: "正在运行命令",
  webSearch: "正在搜索网页",
  webFetch: "正在访问网页",
  subagents: "正在协调子智能体",
  plan: "正在更新计划",
  review: "正在自动审批",
  tools: "正在调用工具",
};

export const DONE_TITLE: Record<Activity, string> = {
  thinking: "已完成分析",
  read: "已读取文件",
  search: "已搜索代码",
  edit: "修改了文件",
  commands: "执行了命令",
  webSearch: "已搜索网页",
  webFetch: "已访问网页",
  subagents: "已协调子智能体",
  plan: "更新了计划",
  review: "自动审批了操作",
  tools: "已调用工具",
};

/** Categories of a group by number of calls, ties in order of first appearance. */
export function activityCounts(members: readonly ProcessMember[]): Array<{ activity: Activity; count: number }> {
  const counts = new Map<Activity, number>();
  for (const m of members) {
    const a = activityOf(m);
    if (a) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  return [...counts].map(([activity, count]) => ({ activity, count })).sort((a, b) => b.count - a.count);
}

/** A finished group's title: up to three categories, joined the way DSH writes them. */
export function closedTitle(members: readonly ProcessMember[]): { title: string; activity: Activity } {
  const ranked = activityCounts(members).map((c) => c.activity);
  if (ranked.length === 0) return { title: DONE_TITLE.thinking, activity: "thinking" };
  const labels = ranked.slice(0, 3).map((a) => DONE_TITLE[a]);
  let title: string;
  if (labels.length === 1) title = labels[0]!;
  else if (labels.length === 2) title = `${labels[0]}并${labels[0]!.startsWith("已") && labels[1]!.startsWith("已") ? labels[1]!.slice(1) : labels[1]}`;
  else title = labels.join("，");
  if (ranked.length > 3) title += "等";
  return { title, activity: ranked[0]! };
}

// Shell adapters also set "failed" when a lookup returns 1. Only soften known
// queries, never a validation piped to a filter or an explicit diagnostic.
export function toolOutcome(item: ToolItem) {
  if (item.status !== "failed" && !item.exitCode) return "normal";
  const kind = toolKind(item);
  if (item.exitCode !== 1 || (kind !== "command" && kind !== "search")) return "failed";
  if (/(?:\berror\b|\bexception\b|traceback|permission denied|access denied|not recognized|not found|no such file|cannot find|错误|异常|拒绝访问|找不到|无法识别)/i.test(item.detail ?? "")) return "failed";
  // Codex shortens search summaries to the query. Only the input retains the actual executable and pipeline.
  const input = item.input ?? (kind === "command" ? item.summary : "");
  if (/[\r\n]|\$\(|\.\.\.|…/.test(input)) return "failed";
  const command = input.replace(/'[^']*'|"[^"]*"/g, "arg").trim();
  if (/[&{}<>]|\|\|/.test(command)) return "failed";
  const parts = command.split(/[;|]/).map(part => part.trim()).filter(Boolean);
  const lookup = /^(?:rg|grep|git\s+grep|Get-Process|Select-String)\s/i;
  const context = /^(?:Set-Location|Get-Content|Get-ChildItem|Select-Object|Sort-Object|Join-Path)\s|^\[System\.Diagnostics\.Process\]::GetCurrentProcess\(\)\.PriorityClass\s*=\s*arg$|^\$\w+\s*=\s*Join-Path\s/i;
  if (!parts.some(part => lookup.test(part)) || !parts.every(part => lookup.test(part) || context.test(part))) return "failed";
  return parts.length === 1 && /^(?:rg|grep|git\s+grep)\s/i.test(command) && !item.detail?.trim() ? "no-match" : "query-exit";
}

/** Use the span of recorded work, since parallel calls can overlap. */
export function processStats(members: readonly ProcessMember[]) {
  let tools = 0, thoughts = 0, failures = 0, noMatches = 0, queryExits = 0;
  let start = Infinity, end = -Infinity;
  for (const item of members) {
    if (item.type === "tool") {
      tools++;
      const outcome = toolOutcome(item);
      if (outcome === "failed") failures++;
      if (outcome === "no-match") noMatches++;
      if (outcome === "query-exit") queryExits++;
    } else if (item.type === "reasoning") thoughts++;
    else continue;
    const at = Date.parse(item.createdAt);
    start = Math.min(start, at);
    end = Math.max(end, at + (item.durationMs ?? 0));
  }
  return { tools, thoughts, failures, noMatches, queryExits, duration: end > start ? end - start : null };
}

/** A running group's title: what it is doing now, and on what. */
export function liveTitle(members: readonly ProcessMember[]): { title: string; detail: string; activity: Activity } {
  const runningTool = [...members].reverse().find((m) => m.type === "tool" && m.status === "running") as ToolItem | undefined;
  if (runningTool) {
    const activity = activityOf(runningTool) ?? "tools";
    return { title: LIVE_TITLE[activity], detail: runningTool.summary, activity };
  }
  return { title: LIVE_TITLE.thinking, detail: "", activity: "thinking" };
}

// ---- numbers ----------------------------------------------------------------------------------------------------

/** "8秒", "1分12秒", "1小时5分" (at least one second, as DSH shows durations). */
export function formatDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}小时${m}分`;
  if (m) return `${m}分${s}秒`;
  return `${s}秒`;
}

/** 950 → "950", 9600 → "9.6k", 1234567 → "1.2M". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function turnDuration(turn: TurnItem | null): number | null {
  if (!turn?.endedAt) return null;
  const ms = Date.parse(turn.endedAt) - Date.parse(turn.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** The fold line of a finished turn. */
export function turnLabel(turn: TurnItem | null): string {
  if (turn?.state === "failed") return "处理失败";
  if (turn?.state === "interrupted") return "已停止";
  const ms = turnDuration(turn);
  return ms === null ? "已完成" : `已完成，用时 ${formatDuration(ms)}`;
}

export const totalTokens = (u: TurnUsage) => u.input + u.output;

/** How full the session's context is: after the latest turn that reported it. */
export interface ContextUse {
  used: number;
  window: number | null;
  /** Share of the window in use (0-100), when the window is known. */
  percent: number | null;
}

/** Session statistics under the composer: turns, tool calls, tokens, cache hits and context use. */
/**
 * A session's totals for the line under the composer. `subTokens`: what its subagents spent themselves (Claude,
 * 2026-10-17), which its own turns do not count.
 */
export function sessionStats(items: readonly SessionItem[]): { turns: number; steps: number; tokens: number; subTokens: number; cacheHit: number | null; context: ContextUse | null } {
  let turns = 0;
  let subTokens = 0;
  let steps = 0;
  let input = 0;
  let cached = 0;
  let tokens = 0;
  let context: ContextUse | null = null;
  for (const i of items) {
    if (i.type === "turn") {
      turns++;
      if (i.usage) {
        input += i.usage.input;
        cached += i.usage.cachedInput;
        tokens += totalTokens(i.usage);
        if (i.usage.context) {
          const window = i.usage.contextWindow ?? null;
          context = { used: i.usage.context, window, percent: window ? Math.min(100, Math.round((i.usage.context / window) * 100)) : null };
        }
      }
    } else if (i.type === "tool") steps++;
    else if (i.type === "subagent" && i.usage) subTokens += totalTokens(i.usage);
  }
  return { turns, steps, tokens, subTokens, cacheHit: input ? Math.round((cached / input) * 100) : null, context };
}

/** Every item of a segment's work (inside groups too). */
export const segmentMembers = (seg: Segment): SessionItem[] => seg.rows.flatMap((r) => (r.kind === "group" ? r.members : [r.item]));

export const MIN_SAMPLE_MS = 300;

/** Only use tokens with a matching time span. In particular, never divide total usage by partial stream time. */
export function outputSpeed(turn: TurnItem | undefined): number | null {
  const d = turn?.decode;
  if (d?.basis === "stream" && turn?.state !== "running" && !turn?.timing) return null;
  if (!d || !d.tokens || !(d.ms >= MIN_SAMPLE_MS)) return null;
  return Math.round((d.tokens / d.ms) * 1000);
}

// ---- the window drawn ---------------------------------------------------------------------------------------------
// A long session is drawn from its last turns (2026-10-24, after dsh-TUI): its earlier turns wait behind 「显示更早的」.
// Measured on a 4,842-item session in 完全展开: 43,000 elements and 1.3 s of a blocked window on each opening.

/** About how many items the turns drawn at first may hold. */
export const TRANSCRIPT_BUDGET = 400;

/** Roughly what a turn costs to draw: its work counts only when it shows (完全展开 shows every turn's). */
export function segmentWeight(seg: Segment, unfoldedWork: boolean): number {
  const work = unfoldedWork || !foldable(seg) ? segmentMembers(seg).length : 1;
  return seg.inputs.length + work + (seg.answer ? 1 : 0) + seg.tail.length;
}

/**
 * Where the drawn turns start, among `segments` before `end`: back from there while they fit `budget`, at least two
 * turns, and never after the turn keyed `keep` (a place to go back to).
 */
export function windowStart(segments: readonly Segment[], unfoldedWork: boolean, end = segments.length, budget = TRANSCRIPT_BUDGET, keep?: string): number {
  const kept = keep ? segments.findIndex((s) => s.key === keep) : -1;
  let start = end;
  let weight = 0;
  while (start > 0) {
    const next = weight + segmentWeight(segments[start - 1]!, unfoldedWork);
    if (next > budget && end - start >= 2) break;
    weight = next;
    start--;
  }
  return kept >= 0 ? Math.min(start, kept) : start;
}
