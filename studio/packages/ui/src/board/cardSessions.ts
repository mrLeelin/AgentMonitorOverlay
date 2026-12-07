import type { ModelProfile, ProfileChoices, Session, SessionStatus } from "@amo-studio/protocol";
import { sessionModelName } from "../lib/choices.js";
import { SESSION_LOOK, type StatusLook } from "../lib/status.js";

export const RUNTIME_LETTERS: Record<Session["runtime"], string> = { claude: "C", codex: "G", dsh: "D", deepseek: "D", pi: "P", antigravity: "A", remote: "R" };

export type CapsuleTone = "attention" | "error" | "running" | "idle";

/** Urgency order for multi-session board capsules: anything needing attention or stopped abnormally leads idle ones. */
const CAPSULE_PRIORITY: readonly SessionStatus[] = ["awaiting-approval", "awaiting-answer", "awaiting-review", "error", "running", "interrupted", "idle", "completed"];

const rank = (status: SessionStatus) => {
  const index = CAPSULE_PRIORITY.indexOf(status);
  return index === -1 ? CAPSULE_PRIORITY.length : index;
};

export function capsuleTone(status: SessionStatus): CapsuleTone {
  if (status === "awaiting-approval" || status === "awaiting-answer" || status === "awaiting-review") return "attention";
  if (status === "error" || status === "interrupted") return "error";
  if (status === "running") return "running";
  return "idle";
}

/** Live main sessions (or live branches if no live main remains), ordered by urgency then recency. */
export function boardCardSessions(sessions: readonly Session[]): Session[] {
  const live = sessions.filter((s) => !s.archivedAt);
  const mains = live.filter((s) => s.kind === "main");
  const pool = mains.length ? mains : live;
  return [...pool].sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export interface BoardStatusCount {
  status: SessionStatus;
  count: number;
  look: StatusLook;
}

export interface BoardStatusSummary {
  quietLabel: string | null;
  items: BoardStatusCount[];
}

/** Multi-session status line: only active/abnormal counts take space; all-quiet tasks collapse to one calm phrase. */
export function boardStatusSummary(orderedSessions: readonly Session[]): BoardStatusSummary {
  const counts = new Map<SessionStatus, number>();
  for (const s of orderedSessions) {
    if (s.status === "idle" || s.status === "completed") continue;
    counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  }
  if (!counts.size) {
    const allCompleted = orderedSessions.length > 0 && orderedSessions.every((s) => s.status === "completed");
    return { quietLabel: allCompleted ? "全部已完成" : "全部空闲", items: [] };
  }
  const items: BoardStatusCount[] = [];
  for (const status of CAPSULE_PRIORITY) {
    const count = counts.get(status);
    if (count) items.push({ status, count, look: SESSION_LOOK[status] });
  }
  return { quietLabel: null, items };
}

export interface BoardSessionCapsule {
  id: string;
  title: string;
  status: SessionStatus;
  tone: CapsuleTone;
  look: StatusLook;
  runtime: Session["runtime"];
  letter: string;
  profile: ModelProfile | null;
  model: string;
  channel: string;
  tooltip: string;
}

export interface BoardSessionCapsules {
  visible: BoardSessionCapsule[];
  overflow: BoardSessionCapsule[];
  overflowTooltip: string;
}

/** Build per-session mini capsules (version B, 2026-12-07) so multi-session cards are scannable at a glance. */
export function boardSessionCapsules(
  orderedSessions: readonly Session[],
  profiles: readonly ModelProfile[],
  choices: ReadonlyMap<string, ProfileChoices | null>,
  maxVisible = 5,
): BoardSessionCapsules {
  const all: BoardSessionCapsule[] = orderedSessions.map((session) => {
    const offered = choices.get(session.profileId) ?? null;
    const profile = profiles.find((p) => p.id === session.profileId) ?? null;
    const channel = profile?.label ?? "未知渠道";
    const model = sessionModelName(offered, session.options) ?? channel;
    const look = SESSION_LOOK[session.status];
    const title = session.title || "未命名会话";
    return {
      id: session.id,
      title,
      status: session.status,
      tone: capsuleTone(session.status),
      look,
      runtime: session.runtime,
      letter: RUNTIME_LETTERS[session.runtime],
      profile,
      model,
      channel,
      tooltip: `${look.label} · ${model}\n${title}`,
    };
  });
  const visible = all.slice(0, maxVisible);
  const overflow = all.slice(maxVisible);
  const overflowTooltip = overflow.map((c) => `${c.look.label} · ${c.model} · ${c.title}`).join("\n");
  return { visible, overflow, overflowTooltip };
}
