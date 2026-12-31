import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CheckCheck, CircleAlert, CircleCheck, CircleHelp, CircleMinus, Clock3, Layers } from "lucide-react";
import type { ModelProfile } from "@amo-studio/protocol";
import { effortLabel, sessionModel, sessionModelName, storedChoices } from "../lib/choices.js";
import { IconChevronDown, IconChevronRight, IconChevronUp } from "./icons.js";
import { Mark } from "./pickers.js";
import { reportText, type DelegatedSession, type DelegationSummary } from "./delegations.js";
import "./delegations.css";

export const DelegationRows = createContext<{ rows: ReadonlyMap<string, DelegatedSession>; profiles: readonly ModelProfile[] }>({ rows: new Map(), profiles: [] });
const expandedRows = new Set<string>();

function identityFor(row: DelegatedSession, profiles: readonly ModelProfile[]) {
  const profileId = row.session?.profileId ?? row.item.profileId;
  const profile = profiles.find((candidate) => candidate.id === profileId);
  const title = row.session?.title || row.item.title || "未命名子会话";
  const choices = row.session ? storedChoices(row.session.profileId) : null;
  const model = row.session && sessionModelName(choices, row.session.options);
  const selected = choices && row.session && sessionModel(choices, row.session.options);
  const effort = row.session?.options.effort ?? selected?.defaultEffort;
  const strength = !row.session ? "思考强度未知" : selected && !selected.efforts.length ? "不支持思考强度" : effort ? `思考强度 ${effortLabel(effort)}` : "默认思考强度";
  const name = model || profile?.label || "子会话";
  return { profileId, profile, modelId: selected?.id ?? row.session?.options.model, title, name, strength };
}

function Identity({ row, profiles }: { row: DelegatedSession; profiles: readonly ModelProfile[] }) {
  const { profile, name, strength, title } = identityFor(row, profiles);
  return <>
    <span className="delegation-model-mark" aria-hidden="true"><Mark profile={profile} small /></span>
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

function DockModel({ identity }: { identity: ReturnType<typeof identityFor> }) {
  const { profile, name, strength } = identity;
  return <span className="delegation-model" title={`${name} · ${strength}`}>
    <Mark profile={profile} small /><span className="delegation-model-name">{name}</span><span>· {strength}</span>
  </span>;
}

type DockProps = { summary: DelegationSummary; profiles: readonly ModelProfile[]; onOpen(id: string): void };

function DockEntries({ summary, profiles, onOpen }: DockProps) {
  const entries = summary.rows.map(row => ({ row, identity: identityFor(row, profiles) }));
  const first = entries[0]?.identity;
  const shared = first && entries.every(({ identity }) => identity.profileId === first.profileId && identity.modelId === first.modelId && identity.strength === first.strength);
  const delivered = summary.rows.filter(row => row.delivered).length;
  const allWaiting = summary.rows.every(row => row.awaitingDelivery);
  return <>
    <div className="delegation-summary-head">
      {shared ? <DockModel identity={first} /> : <strong>子会话</strong>}
      <span className="delegation-count">已回传 <b>{delivered}</b> / {entries.length}</span>
    </div>
    {entries.map(({ row, identity }) => {
      const status = row.tone === "attention" ? row.session?.status : undefined;
      const action = status === "awaiting-answer" ? "查看问题" : status === "awaiting-review" ? "查看审阅" : status === "awaiting-approval" ? "查看确认" : null;
      const Icon = row.awaitingDelivery ? CircleCheck : row.tone === "success" ? CheckCheck : row.tone === "running" ? Clock3
        : row.tone === "error" ? CircleAlert : row.tone === "attention" ? CircleHelp : CircleMinus;
      const label = row.awaitingDelivery ? "待接收" : action ?? row.status;
      return <button type="button" key={row.item.id} className="delegation-entry" disabled={!row.session}
        title={`${identity.title} · ${row.status}`} data-tone={row.awaitingDelivery ? "success" : row.tone}
        onClick={() => onOpen(row.item.childSessionId)}>
        <Icon size={17} strokeWidth={1.9} aria-hidden="true" />
        <span className="delegation-identity">
          <strong>{identity.title}</strong>
          {!shared && <DockModel identity={identity} />}
        </span>
        <span className={allWaiting ? "delegation-live" : "delegation-label"}>{allWaiting ? row.status : label}</span>
        {row.session && <span className="delegation-chevron" aria-hidden="true"><IconChevronRight /></span>}
      </button>;
    })}
  </>;
}

export function DelegationDock({ summary, profiles, onOpen }: DockProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // Inside the list, wait for the row action to run before unmounting its button.
    const dismiss = (event: MouseEvent) => {
      if (event.target instanceof Node && !trigger.current?.contains(event.target) && !list.current?.contains(event.target)) setOpen(false);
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
      <Layers size={16} strokeWidth={1.7} aria-hidden="true" />{summary.label}<span aria-hidden="true">{open ? <IconChevronDown /> : <IconChevronUp />}</span>
    </button>
    <div ref={list} id={listId} className="delegation-summary" role="group" aria-label="子会话进度" data-testid="delegation-summary-list" hidden={!open} onClick={() => setOpen(false)}>
      {open && <DockEntries summary={summary} profiles={profiles} onOpen={onOpen} />}
    </div>
  </div>;
}
