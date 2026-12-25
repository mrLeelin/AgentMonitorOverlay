import { useEffect, useMemo, useRef, useState } from "react";
import type { StateSnapshot, StudioBot, WorkHit } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { WorkSearch } from "./WorkSearch.js";
import { relativeTime } from "../lib/status.js";
import { markParts, searchAll, searchTokens, type SearchHit } from "./search.js";

/**
 * 搜索 (stage 14), left of "+ 新任务": finds a task or a session by name, project or topic and opens it. Ctrl K from
 * anywhere puts the cursor here; ↑ ↓ choose, Enter opens, Esc clears and leaves.
 */
export function SearchBox({ state, onOpen, disabled = false, deep }: { state: StateSnapshot | null; onOpen(hit: SearchHit): void; disabled?: boolean; deep?: {link: HostLink; bots: readonly StudioBot[]; jump(hit: WorkHit): void} }) {
  const [expanded, expand] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const hits = useMemo(() => (state && open ? searchAll(state, query, 20, deep?.bots) : []), [state, open, query, deep?.bots]);
  const tokens = searchTokens(query);
  const selected = Math.min(active, Math.max(0, hits.length - 1));

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (disabled || expanded || e.defaultPrevented || e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [disabled, expanded]);
  // A click elsewhere closes the list.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const pick = (hit: SearchHit | undefined) => {
    if (!hit) return;
    onOpen(hit);
    setOpen(false);
    setQuery("");
    input.current?.blur();
  };

  return (
    <div className="search-box" ref={box}>
      <svg className="search-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" />
        <path d="M10.5 10.5 14 14" />
      </svg>
      <input
        ref={input}
        className="search-input"
        type="search"
        value={query}
        disabled={disabled}
        placeholder="全局搜索"
        aria-label="全局搜索"
        title="全局搜索任务、会话、项目、专题和机器人（Ctrl K）"
        role="combobox"
        aria-expanded={open && hits.length > 0}
        aria-controls="search-results"
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(i + 1, Math.max(hits.length - 1, 0)));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            pick(hits[selected]);
          } else if (e.key === "Escape") {
            e.preventDefault();
            if (query) setQuery("");
            else {
              setOpen(false);
              input.current?.blur();
            }
          }
        }}
        data-testid="search-input"
      />
      <kbd className="search-kbd" aria-hidden="true">
        Ctrl K
      </kbd>
      {deep && state && expanded && <WorkSearch {...deep} state={state} initial={query} close={() => expand(false)} jump={hit => { expand(false); deep.jump(hit); }} />}
      {open && state && (
        <div className="search-pop" id="search-results" role="listbox" aria-label="搜索结果" data-testid="search-results">
          {deep && <button className="search-row" onClick={() => { setOpen(false); expand(true); }}>全局搜索 · 全文、产出、决定与经验</button>}
          {!tokens.length && hits.length > 0 && <div className="search-heading">最近</div>}
          {hits.map((hit, i) => (
            <button
              key={`${hit.kind}:${hit.id}`}
              type="button"
              role="option"
              aria-selected={i === selected}
              className={hit.archived ? "search-row is-archived" : "search-row"}
              data-index={i}
              data-kind={hit.kind}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(hit)}
              data-testid="search-row"
            >
              <span className="search-kind">{hit.kind === "task" ? "任务" : hit.kind === "session" ? "会话" : hit.where}</span>
              <span className="search-main">
                <span className="search-title">
                  {hit.kind === "bot" && <BotAvatar botId={hit.id} name={hit.title} avatar={hit.avatar} size={20} />}
                  {markParts(hit.title, tokens).map((p, k) => (p.hit ? <mark key={k}>{p.text}</mark> : <span key={k}>{p.text}</span>))}
                </span>
                <span className="search-where">
                  {[hit.kind === "session" ? hit.owner : "", hit.updatedAt ? hit.where : ""].filter(Boolean).join(" · ")}
                </span>
              </span>
              <span className="search-side">{hit.archived ? "已归档" : hit.updatedAt ? relativeTime(hit.updatedAt) : "打开"}</span>
            </button>
          ))}
          {tokens.length > 0 && hits.length === 0 && <div className="search-empty">没有找到「{query.trim()}」</div>}
          {!tokens.length && hits.length === 0 && <div className="search-empty">还没有任务</div>}
        </div>
      )}
    </div>
  );
}
