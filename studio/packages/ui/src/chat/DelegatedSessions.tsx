import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ModelProfile } from "@amo-studio/protocol";
import { effortLabel, sessionModel, sessionModelName, storedChoices } from "../lib/choices.js";
import { IconBranch, IconChevronDown, IconChevronRight, IconChevronUp } from "./icons.js";
import { Mark } from "./pickers.js";
import { reportText, type DelegatedSession, type DelegationSummary } from "./delegations.js";
import "./delegations.css";

export const DelegationRows = createContext<{ rows: ReadonlyMap<string, DelegatedSession>; profiles: readonly ModelProfile[] }>({ rows: new Map(), profiles: [] });
const expandedRows = new Set<string>();

function Identity({ row, profiles, dock = false }: { row: DelegatedSession; profiles: readonly ModelProfile[]; dock?: boolean }) {
  const profile = profiles.find((candidate) => candidate.id === (row.session?.profileId ?? row.item.profileId));
  const title = row.session?.title || row.item.title || "未命名子会话";
  const choices = row.session ? storedChoices(row.session.profileId) : null;
  const model = row.session && sessionModelName(choices, row.session.options);
  const selected = choices && row.session && sessionModel(choices, row.session.options);
  const effort = row.session?.options.effort ?? selected?.defaultEffort;
  const strength = !row.session ? "思考强度未知" : selected && !selected.efforts.length ? "不支持思考强度" : effort ? `思考强度 ${effortLabel(effort)}` : "默认思考强度";
  const name = model || profile?.label || "子会话";
  const mark = <span className="delegation-model-mark" aria-hidden="true"><Mark profile={profile} small /></span>;
  if (dock) return <span className="delegation-identity" title={`${title} · ${name} · ${strength}`}>
    <strong>{title}</strong>
    <span className="delegation-model">{mark}<span>{name}</span><span>· {strength}</span></span>
  </span>;
  return <>
    {mark}
    <span className="delegation-name" title={`${name} · ${strength} · ${title}`}><strong>{name}</strong><span> · {strength} · {title}</span></span>
  </>;
}

function Status({ row }: { row: DelegatedSession }) {
  return <span className="delegation-state" data-tone={row.tone}>{row.status}</span>;
}

export function DelegationRow({ itemId, onOpen, renderDelivery }: { itemId: string; onOpen(id: string): void; renderDelivery(item: DelegatedSession["reports"][number]): ReactNode }) {
  const { rows, profiles } = useContext(DelegationRows);
  const row = rows.get(itemId);
  if (!row) return null;
  const openChild = row.session && <button type="button" onClick={() => onOpen(row.item.childSessionId)}>打开子会话</button>;
  return <details className="delegation-row" data-item-id={itemId} data-testid="delegation-row" open={expandedRows.has(itemId)} onToggle={(event) => {
    if (event.currentTarget.open) {
      expandedRows.add(itemId);
      if (expandedRows.size > 200) expandedRows.delete(expandedRows.values().next().value!);
    } else expandedRows.delete(itemId);
  }}>
    <summary className="delegation-entry" aria-label="展开或收起子会话详情">
      {row.session ? <button type="button" className="delegation-open" title="进入子会话" onClick={() => onOpen(row.item.childSessionId)}>
        <Identity row={row} profiles={profiles} />
      </button> : <Identity row={row} profiles={profiles} />}
      <Status row={row} />
      <span className="delegation-chevron" aria-hidden="true"><IconChevronRight /></span>
    </summary>
    <div className="delegation-details">
      {row.item.preview && <p>{row.item.preview}</p>}
      {row.reports.map((report, index) => <div className="delegation-report" data-item-id={report.id} key={report.id}>
        <strong>回传结果{row.reports.length > 1 && ` · ${index + 1}`}</strong>
        <p>{reportText(report)}</p>
        <div className="delegation-actions">
          {report.delivery && renderDelivery(report)}
          {index === row.reports.length - 1 && openChild}
        </div>
      </div>)}
      {!row.reports.length && openChild}
    </div>
  </details>;
}

export function DelegationDock({ summary, profiles, onOpen }: { summary: DelegationSummary; profiles: readonly ModelProfile[]; onOpen(id: string): void }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const delivered = summary.rows.filter((row) => row.delivered).length;
  const first = summary.rows[0];
  const sharedStatus = first && summary.rows.length > 1 && summary.rows.every(row => row.status === first.status);
  useEffect(() => {
    if (!open) return;
    // Close on the completed click so a child action or the composer still receives it.
    const dismiss = (event: MouseEvent) => {
      if (trigger.current && !event.composedPath().includes(trigger.current)) setOpen(false);
    };
    document.addEventListener("click", dismiss, true);
    return () => document.removeEventListener("click", dismiss, true);
  }, [open]);
  return <div className="delegation-dock" onKeyDown={(e) => {
    if (e.key !== "Escape" || !open) return;
    e.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <span className="delegation-live" role="status" aria-atomic="true">{summary.label}</span>
    <button ref={trigger} type="button" className="delegation-toggle" data-testid="delegation-summary" data-tone={summary.tone} aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
      <IconBranch />{summary.label}<span aria-hidden="true">{open ? <IconChevronDown /> : <IconChevronUp />}</span>
    </button>
    <div id={listId} className="delegation-summary" data-testid="delegation-summary-list" data-shared={sharedStatus || undefined} hidden={!open}>
      <div className="delegation-summary-head">
        <strong>子会话进度</strong>
        {sharedStatus && <Status row={first} />}
        <span>已回传 {delivered} / {summary.rows.length}</span>
      </div>
      {summary.rows.map((row) => <div className="delegation-summary-line" key={row.item.id}>
        <button type="button" className="delegation-entry" disabled={!row.session} onClick={() => onOpen(row.item.childSessionId)}>
          <Identity row={row} profiles={profiles} dock />
          {!sharedStatus && <Status row={row} />}
          <span className="delegation-chevron" aria-hidden="true"><IconChevronRight /></span>
        </button>
        {row.session && (row.session.status === "awaiting-answer" || row.session.status === "awaiting-review" || row.session.status === "awaiting-approval") && <button className="delegation-review" type="button" onClick={() => onOpen(row.item.childSessionId)}>{row.session.status === "awaiting-answer" ? "查看问题" : row.session.status === "awaiting-review" ? "查看审阅" : "查看确认"}</button>}
      </div>)}
    </div>
  </div>;
}
