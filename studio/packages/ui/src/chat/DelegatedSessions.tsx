import { createContext, useContext, useId, useRef, useState } from "react";
import type { ModelProfile } from "@amo-studio/protocol";
import { sessionModelName, storedChoices } from "../lib/choices.js";
import { IconChevronDown, IconChevronRight, IconChevronUp } from "./icons.js";
import { Mark } from "./pickers.js";
import type { DelegatedSession, DelegationSummary } from "./delegations.js";
import "./delegations.css";

export const DelegationRows = createContext<{ rows: ReadonlyMap<string, DelegatedSession>; profiles: readonly ModelProfile[] }>({ rows: new Map(), profiles: [] });
const expandedRows = new Set<string>();

function Identity({ row, profiles }: { row: DelegatedSession; profiles: readonly ModelProfile[] }) {
  const profile = profiles.find((candidate) => candidate.id === (row.session?.profileId ?? row.item.profileId));
  const title = row.session?.title || row.item.title || "未命名子会话";
  const model = row.session?.options.model ? sessionModelName(storedChoices(row.session.profileId), row.session.options) : undefined;
  return <>
    <span className="delegation-model-mark" aria-hidden="true"><Mark profile={profile} small /></span>
    <span className="delegation-name" title={`${model || profile?.label || "子会话"} · ${title}`}><strong>{model || profile?.label || "子会话"}</strong><span> · {title}</span></span>
  </>;
}

function Status({ row }: { row: DelegatedSession }) {
  return <span className="delegation-state" data-tone={row.tone}>{row.status}</span>;
}

export function DelegationRow({ itemId, onOpen }: { itemId: string; onOpen(id: string): void }) {
  const { rows, profiles } = useContext(DelegationRows);
  const row = rows.get(itemId);
  if (!row) return null;
  return <details className="delegation-row" data-item-id={itemId} data-testid="delegation-row" open={expandedRows.has(itemId)} onToggle={(event) => {
    if (event.currentTarget.open) {
      expandedRows.add(itemId);
      if (expandedRows.size > 200) expandedRows.delete(expandedRows.values().next().value!);
    } else expandedRows.delete(itemId);
  }}>
    <summary className="delegation-entry">
      <Identity row={row} profiles={profiles} />
      <Status row={row} />
      <span className="delegation-chevron" aria-hidden="true"><IconChevronRight /></span>
    </summary>
    <div className="delegation-details">
      {row.item.preview && <p>{row.item.preview}</p>}
      {row.report && <p>{row.report}</p>}
      {row.session && <button type="button" onClick={() => onOpen(row.item.childSessionId)}>打开子会话</button>}
    </div>
  </details>;
}

export function DelegationDock({ summary, profiles, onLocate, onOpen }: { summary: DelegationSummary; profiles: readonly ModelProfile[]; onLocate(id: string): void; onOpen(id: string): void }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const delivered = summary.rows.filter((row) => row.delivered).length;
  return <div className="delegation-dock" onKeyDown={(e) => {
    if (e.key !== "Escape" || !open) return;
    e.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <span className="delegation-live" role="status" aria-atomic="true">{summary.label}</span>
    <button ref={trigger} type="button" className="delegation-toggle" data-testid="delegation-summary" data-tone={summary.tone} aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
      <span className="delegation-grid" aria-hidden="true" />{summary.label}<span aria-hidden="true">{open ? <IconChevronDown /> : <IconChevronUp />}</span>
    </button>
    <div id={listId} className="delegation-summary" data-testid="delegation-summary-list" hidden={!open}>
      <div className="delegation-summary-head"><strong>子会话进度</strong><span>已回传 {delivered} / {summary.rows.length}</span></div>
      {summary.rows.map((row) => <div className="delegation-summary-line" key={row.item.id}>
        <button type="button" className="delegation-entry" onClick={() => { setOpen(false); onLocate(row.item.id); }}>
          <Identity row={row} profiles={profiles} /><Status row={row} />
          <span className="delegation-chevron" aria-hidden="true"><IconChevronRight /></span>
        </button>
        {row.tone === "attention" && row.session && row.status !== "待回传" && <button className="delegation-review" type="button" onClick={() => onOpen(row.item.childSessionId)}>{row.status === "待你回答" ? "查看问题" : row.status === "待你审阅" ? "查看审阅" : "查看确认"}</button>}
      </div>)}
    </div>
  </div>;
}
