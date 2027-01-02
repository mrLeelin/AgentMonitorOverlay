import type { ReactNode } from "react";
import type { Tone } from "./StatusWord.js";

export function PinButton({ pinned, onToggle }: { pinned: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      className={pinned ? "focus-pin on" : "focus-pin"}
      aria-pressed={pinned}
      aria-label={pinned ? "取消置顶" : "置顶"}
      title={pinned ? "取消置顶" : "置顶：一直放在 Focus 最上面，详情展开"}
      onClick={onToggle}
      data-testid="focus-pin"
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <circle cx="8" cy="6" r="3.4" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 9.6V14.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

const LEAD_BADGE: Partial<Record<Tone, string>> = { att: "!", done: "✓", bad: "!" };

export function LeadHeading({ title, role, status, tone = "run" }: { title: string; role: string; status?: ReactNode; tone?: Tone }) {
  const badge = LEAD_BADGE[tone];
  return (
    <>
      <span className="focus-lead-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="6" y="2" width="4" height="3.2" rx="0.7" />
          <path d="M8 5.2v2.6m-4 2.2v-2.2h8V10" />
          <rect className="focus-lead-node" x="2" y="10" width="4" height="3.2" rx="0.7" />
          <rect className="focus-lead-node" x="10" y="10" width="4" height="3.2" rx="0.7" />
        </svg>
        <span className={`focus-lead-badge ${tone}`}>{badge ?? ""}</span>
      </span>
      <span className="focus-row-text">
        <span className="focus-title">{title}</span>
        <span className="focus-lead-meta"><span>{role}</span>{status}</span>
      </span>
    </>
  );
}
