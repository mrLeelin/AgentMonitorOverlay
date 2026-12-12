import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { RUNTIME_LABELS, type ModelProfile, type Session } from "@amo-studio/protocol";
import { IconSearch } from "../chat/icons.js";
import { Mark } from "../chat/pickers.js";
import { call, type HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { sessionModelName, storedChoices } from "../lib/choices.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import type { Anchor } from "./TaskHead.js";
import "./session-switcher.css";

interface SwitcherProps {
  at: Anchor;
  trigger: HTMLButtonElement;
  link: HostLink;
  taskId: string;
  currentId: string;
  sessions: readonly Session[];
  profiles: readonly ModelProfile[];
  onSelect(id: string): void;
  onClose(): void;
  onNewSession?(): void;
}

function excerpt(text: string, term: string) {
  // Keep the match visible even when it is near the end of a long title or reply.
  const match = term ? text.toLowerCase().indexOf(term) : -1;
  if (match < 0) return text.length > 140 ? text.slice(0, 140) + "…" : text;
  const start = match > 14 ? match - 6 : 0;
  const end = match + term.length;
  return <>{start > 0 && "…"}{text.slice(start, match)}<mark>{text.slice(match, end)}</mark>{text.slice(end, end + 140)}</>;
}

export function SessionSwitcher({ at, trigger, link, taskId, currentId, sessions, profiles, onSelect, onClose, onNewSession }: SwitcherProps) {
  const [query, setQuery] = useState("");
  const [replies, setReplies] = useState<Record<string, string> | null>();
  const search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const revision = sessions.map((session) => session.id + ":" + session.endedAt).join(",");
  useEffect(() => {
    let live = true;
    call(link, "GET /api/tasks/:id/session-replies", { id: taskId }).then(
      (result) => { if (live) setReplies(result); },
      () => { if (live) setReplies(null); },
    );
    return () => { live = false; };
  }, [link.url, link.token, taskId, revision]);

  const entries = useMemo(() => {
    const choices = new Map<string, ReturnType<typeof storedChoices>>();
    return sessions.map((session) => {
      if (!choices.has(session.profileId)) choices.set(session.profileId, storedChoices(session.profileId));
      const profile = profiles.find((p) => p.id === session.profileId);
      const title = session.title || "新会话";
      const model = sessionModelName(choices.get(session.profileId) ?? null, session.options);
      const runtime = RUNTIME_LABELS[session.runtime];
      const reply = (replies?.[session.id] ?? "").replace(/\s+/g, " ").trim();
      const fields = [title, profile?.label, runtime, model, session.options.model].join("\n").toLowerCase();
      const description = [profile?.label ?? runtime, model].filter(Boolean).join(" · ");
      return { session, profile, title, description, fields, reply, searchableReply: reply.toLowerCase() };
    });
  }, [sessions, profiles, replies]);
  const term = query.trim().toLowerCase();
  const results = entries.filter((entry) => entry.fields.includes(term) || entry.searchableReply.includes(term));

  const close = () => {
    if (menu.current?.contains(document.activeElement)) trigger.focus({ preventScroll: true });
    onClose();
  };
  const pick = (id: string) => {
    close();
    onSelect(id);
  };
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.target === search.current) {
      event.preventDefault();
      if (results[0]) pick(results[0].session.id);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input,button"));
    const current = controls.indexOf(document.activeElement as HTMLElement);
    const offset = event.key === "ArrowDown" ? 1 : -1;
    controls[(current + offset + controls.length) % controls.length]?.focus();
  };

  return (
    <ContextMenu at={at} label="切换会话" className="session-switcher-menu" testId="session-switcher-menu" trigger={trigger} boxRef={menu} onClose={close} onKeyDown={navigate}>
      <label className="session-switcher-search">
        <IconSearch />
        <input ref={search} autoFocus type="search" aria-label="搜索会话、模型或最近回复" placeholder="搜索会话、模型或最近回复" value={query} onChange={(event) => setQuery(event.target.value)} />
        <span role="status" aria-label={`匹配 ${results.length} 个，共 ${sessions.length} 个会话`}>{results.length} / {sessions.length}</span>
      </label>
      {replies === null && <div className="session-switcher-hint">最近回复加载失败，仍可搜索标题和模型。</div>}
      <div className="session-switcher-list">
        {results.map(({ session, title, profile, description, reply }) => {
          const current = currentId === session.id;
          const look = SESSION_LOOK[session.status];
          const active = session.status !== "idle" && session.status !== "completed";
          const status = active ? look.label : current ? "当前" : relativeTime(session.endedAt ?? session.updatedAt);
          const modelMatch = term && !title.toLowerCase().includes(term) && description.toLowerCase().includes(term);
          const preview = modelMatch ? [description, reply].filter(Boolean).join(" · ") : reply || (replies === undefined ? "正在读取回复…" : description);
          const detail = [description, status, reply.slice(0, 240)].filter(Boolean).join("\n");
          return (
            <button key={session.id} type="button" role="menuitemradio" className="session-switcher-row" aria-checked={current}
              aria-label={title} aria-description={detail} title={`${title}\n${detail}`} onClick={() => pick(session.id)}>
              <Mark profile={profile} small />
              <span className="session-switcher-copy">
                <strong>{excerpt(title, term)}</strong>
                <span>{excerpt(preview, term)}</span>
              </span>
              <span className="session-switcher-status" style={active ? { color: look.text } : undefined}>
                {active && <i style={{ background: look.dot }} />}{status}
              </span>
            </button>
          );
        })}
        {!results.length && <div className="session-switcher-hint">
          {replies === undefined ? "正在搜索最近回复…" : "没有匹配的会话"}
          {query && <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }}>清空搜索</button>}
        </div>}
      </div>
      {onNewSession && <>
        <div className="menu-sep" role="separator" />
        <button type="button" role="menuitem" onClick={() => { close(); onNewSession(); }}>+ 新会话</button>
      </>}
    </ContextMenu>
  );
}
