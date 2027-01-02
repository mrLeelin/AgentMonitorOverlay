import { useId, useState, type ReactNode } from "react";
import type { Session } from "@amo-studio/protocol";
import { PinButton } from "./FocusWorking.js";
import { StatusAnchor, StatusWord, type Tone } from "./StatusWord.js";
import type { Owner } from "./owners.js";

export type FocusItem = {
  id: string;
  word: string;
  tone: Tone;
  detail?: string;
  open(): void;
  session?: Session;
  test?: string;
  reminder?: boolean;
  meta?: ReactNode;
  inline?: ReactNode;
};
export type OwnerRowData = {
  owner: Owner;
  title: string;
  avatar?: ReactNode;
  pin?: string;
  pinned: string[];
  actions: FocusItem[];
  running: Map<string, FocusItem>;
  messages: FocusItem[];
  info: FocusItem[];
};

export function OwnerRow({ row, toggle }: { row: OwnerRowData; toggle(): void }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const { owner, title, avatar, actions, running, messages, info, pinned } = row;
  const first = actions[0] ?? messages[0] ?? info[0] ?? running.values().next().value!;
  const multiple = actions.length > 1;
  const tone = first.tone;
  const status = multiple ? actions.length + " 待处理" : first.tone === "run" && running.size > 1 ? running.size + " 进行中" : first.word;
  const details = [
    running.size && (actions.length || messages.length || info.length) ? running.size + " 进行中" : "",
    actions.length && messages.length ? messages[0]!.word : "",
    ...info.filter(i => i !== first && !i.reminder).map(i => i.word),
  ].filter(Boolean);
  const labels = new Map<string, number>();
  for (const a of actions) labels.set(a.word, (labels.get(a.word) ?? 0) + 1);
  if (multiple) details.unshift(...Array.from(labels, ([label,n]) => n + " " + label));
  const test = pinned.length ? "focus-pinned" : owner.kind === "order" ? "focus-plane-bot" : owner.kind === "group" ? "focus-team-reply" :
    first.test ?? (owner.root?.lead ? "focus-working-lead" : "focus-working-entry");
  return <div className={"focus-entry focus-owner" + (pinned.length ? " pinned" : "")} data-testid={test} data-tone={tone} data-owner={owner.key}>
    <div className="focus-row-line">
      <button type="button" className="focus-row" aria-expanded={multiple ? expanded : undefined} aria-controls={multiple ? id : undefined}
        onClick={() => multiple ? setExpanded(v => !v) : first.open()} title={multiple ? "查看待办" : first.detail || title}>
        {avatar ? <span className="focus-avatar-wrap">{avatar}<span className={"focus-avatar-badge " + tone} aria-hidden="true"/></span> : <StatusAnchor tone={tone}/>}
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{title}</span>
            <span className="focus-row-right">{tone === "reply" ? <span className="focus-reply-label">{status}</span> : <StatusWord tone={tone} word={status}/>}{multiple && <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>}</span>
          </span>
          {owner.kind === "task" && owner.root?.lead && <span className="focus-meta">总主控</span>}
          {!multiple && first.detail && first.detail !== title && <span className="focus-sub">{first.detail}</span>}
          {details.length > 0 && <span className="focus-owner-info">{details.join(" · ")}</span>}
          {!multiple && first.meta}
          {info.filter(i => i !== first && i.reminder).map(i => <span key={i.id} className="focus-reminder-chip" data-testid="focus-merged-reminder">提醒我 · {i.detail}</span>)}
        </span>
      </button>
      {row.pin && <span className="focus-row-controls"><PinButton pinned={!!pinned.length} onToggle={toggle}/></span>}
    </div>
    {multiple && expanded && <div id={id} className="focus-actions" data-testid="focus-actions">
      {actions.map((a, i) => <div key={a.id}>
        <button className="focus-row" type="button" onClick={a.open} title={a.detail}>
          <span className="focus-action-index">{i + 1}</span>
          <span className="focus-row-text"><span className="focus-row-head">
            <span className="focus-title">{a.detail || title}</span><StatusWord tone={a.tone} word={a.word}/>
          </span>{a.meta}</span>
        </button>
        {a.inline}
      </div>)}
    </div>}
    {!multiple && first.inline}
  </div>;
}
