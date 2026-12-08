import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { GitBaseMode, GitBranches, GitBranchRef } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { formatWhen } from "../attach/refs.js";
import { markWords, queryWords, shortSha } from "./history.js";

// Base branch picker for Git Review's "本分支全部" range: search local & remote branches, pick merge-base vs direct
// comparison, or reset back to the repository's auto-detected default base branch.
const cache = new Map<string, GitBranches>();
const reading = new Map<string, Promise<GitBranches>>();

const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export type BranchScope = "all" | "local" | "remote";

const SCOPES: readonly { id: BranchScope; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "local", label: "本地" },
  { id: "remote", label: "远程" },
];

const MODES: readonly { id: GitBaseMode; label: string; hint: string }[] = [
  { id: "merge-base", label: "分叉点", hint: "对比本分支从目标分支分叉（merge-base）以来的改动，与 PR Diff 一致" },
  { id: "direct", label: "直接对比", hint: "直接对比当前工作区与目标分支最新提交之间的完整差异" },
];

/** Default base first, then other local branches (current last among local), then remote branches (newest first within each). */
export function orderedBranches(branches: readonly GitBranchRef[], defaultBase: string | null): GitBranchRef[] {
  const rank = (b: GitBranchRef) => {
    if (defaultBase && b.name === defaultBase) return 0;
    if (b.kind === "local" && !b.current) return 1;
    if (b.kind === "remote") return 2;
    return 3; // current local branch last
  };
  return branches
    .map((b, index) => ({ b, index, r: rank(b) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((x) => x.b);
}

/** Filters branches by scope and space-separated words across name, short sha, subject and local/remote label. */
export function filterBranches(branches: readonly GitBranchRef[], query: string, scope: BranchScope = "all"): GitBranchRef[] {
  const words = queryWords(query);
  return branches.filter((b) => {
    if (scope !== "all" && b.kind !== scope) return false;
    if (!words.length) return true;
    const kindWord = b.kind === "local" ? "本地 local" : "远程 remote";
    const hay = `${b.name}\n${b.sha}\n${b.subject}\n${kindWord}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** Reads the repository's branches; keeps the cached copy until the fresh list arrives. */
export function readBranches(link: HostLink, workspaceId: string, worktree?: string): Promise<GitBranches> {
  const key = worktree ?? workspaceId;
  const pending = reading.get(key);
  if (pending) return pending;
  const read = call(link, "GET /api/workspaces/:id/git/branches", { id: workspaceId }, undefined, worktree ? { worktree } : undefined)
    .then((b) => {
      cache.set(key, b);
      return b;
    })
    .finally(() => reading.delete(key));
  reading.set(key, read);
  return read;
}

export function BaseBranchPicker({
  link,
  workspaceId,
  worktree,
  activeBase,
  initialMode = "merge-base",
  isCustom = false,
  onPick,
  onReset,
  onClose,
}: {
  link: HostLink;
  workspaceId: string;
  worktree?: string;
  /** The base branch name currently compared against (default or custom). */
  activeBase: string | null;
  initialMode?: GitBaseMode;
  /** True when the user (or an external open) chose a non-default base, so "恢复默认" is offered. */
  isCustom?: boolean;
  onPick(ref: string, mode: GitBaseMode): void;
  onReset(): void;
  onClose(): void;
}) {
  const key = worktree ?? workspaceId;
  const [data, setData] = useState<GitBranches | null>(() => cache.get(key) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<BranchScope>("all");
  const [mode, setMode] = useState<GitBaseMode>(initialMode);
  const [highlight, setHighlight] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => input.current?.focus(), []);

  useEffect(() => {
    let live = true;
    readBranches(link, workspaceId, worktree)
      .then((b) => live && setData(b))
      .catch((err: unknown) => {
        if (!live) return;
        cache.delete(key);
        setData(null);
        setError(err instanceof HostApiError ? err.message : String(err));
      });
    return () => {
      live = false;
    };
  }, [link, workspaceId, worktree, key]);

  const words = useMemo(() => queryWords(query), [query]);
  const ordered = useMemo(() => (data ? orderedBranches(data.branches, data.defaultBase) : []), [data]);
  const rows = useMemo(() => filterBranches(ordered, query, scope), [ordered, query, scope]);
  const startAt = useMemo(() => {
    if (query.trim() || !activeBase) return 0;
    const i = rows.findIndex((b) => b.name === activeBase);
    return i >= 0 ? i : 0;
  }, [rows, query, activeBase]);

  useEffect(() => setHighlight(startAt), [startAt, scope]);

  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>(`[data-index="${highlight}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [highlight, rows.length]);

  const pick = (i: number) => {
    const b = rows[i];
    if (!b) return;
    onPick(b.name, mode);
    onClose();
  };
  const move = (by: 1 | -1) => rows.length && setHighlight((h) => (h + by + rows.length) % rows.length);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(highlight);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const marked = (text: string) => markWords(text, words).map((r, k) => (r.hit ? <mark key={k}>{r.text}</mark> : <span key={k}>{r.text}</span>));
  const localCount = useMemo(() => ordered.filter((b) => b.kind === "local").length, [ordered]);
  const remoteCount = ordered.length - localCount;

  return (
    <div className="file-picker-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="file-picker branch-picker" role="dialog" aria-label="选择对比分支" data-testid="base-branch-picker" onKeyDown={onKeyDown}>
        <input
          className="file-picker-input"
          ref={input}
          value={query}
          placeholder="搜索本地或远程分支（空格分开多个词）"
          aria-label="搜索分支"
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="branch-picker-bar">
          <div className="gr-seg small" role="group" aria-label="分支范围">
            {SCOPES.map((s) => (
              <button key={s.id} type="button" aria-pressed={scope === s.id} onClick={() => setScope(s.id)} data-testid={`branch-scope-${s.id}`}>
                {s.label}
                {data && <span className="branch-scope-count">{s.id === "all" ? ordered.length : s.id === "local" ? localCount : remoteCount}</span>}
              </button>
            ))}
          </div>
          <span className="spacer" />
          <div className="gr-seg small" role="group" aria-label="对比方式">
            {MODES.map((m) => (
              <button key={m.id} type="button" aria-pressed={mode === m.id} title={m.hint} onClick={() => setMode(m.id)} data-testid={`branch-mode-${m.id}`}>
                {m.label}
              </button>
            ))}
          </div>
          {isCustom && (
            <button
              type="button"
              className="file-picker-mark"
              onClick={() => {
                onReset();
                onClose();
              }}
              title={data?.defaultBase ? `切回自动检测的默认基准分支（${data.defaultBase}）` : "切回自动检测的默认基准分支"}
              data-testid="branch-reset-default"
            >
              恢复默认
            </button>
          )}
        </div>
        <div className="file-picker-list" role="listbox" aria-label="分支" ref={list}>
          {rows.map((b, i) => {
            const isActive = !!activeBase && b.name === activeBase;
            const isDefault = !!data?.defaultBase && b.name === data.defaultBase;
            return (
              <button
                key={`${b.kind}:${b.name}`}
                type="button"
                role="option"
                data-index={i}
                data-testid="branch-row"
                data-branch={b.name}
                aria-selected={i === highlight}
                aria-current={isActive || undefined}
                className={[i === highlight ? "hl" : "", isActive ? "current" : ""].filter(Boolean).join(" ") || undefined}
                title={`${b.name}\n${b.sha}${b.date ? `\n${fullDate.format(new Date(b.date))}` : ""}${b.subject ? `\n\n${b.subject}` : ""}`}
                onMouseMove={() => setHighlight(i)}
                onClick={() => pick(i)}
              >
                <span className={`branch-kind ${b.kind}`}>{b.kind === "local" ? "本地" : "远程"}</span>
                <span className="branch-name">{marked(b.name)}</span>
                {isActive && <span className="branch-tag active">当前对比</span>}
                {isDefault && <span className="branch-tag">默认</span>}
                {b.current && <span className="branch-tag">当前分支</span>}
                <span className="branch-sha">{marked(shortSha(b.sha))}</span>
                {b.subject && <span className="branch-subject">{marked(b.subject)}</span>}
                {b.date && <span className="file-row-meta when">{formatWhen(b.date)}</span>}
              </button>
            );
          })}
          {!data && !error && <div className="file-picker-empty">正在读取分支…</div>}
          {data && !rows.length && <div className="file-picker-empty">{query.trim() ? "没有匹配的分支" : "没有可选分支"}</div>}
          {error && <div className="file-picker-empty error">{error}</div>}
        </div>
        <div className="file-picker-foot">
          <span>
            {data
              ? query.trim() || scope !== "all"
                ? `${rows.length} / ${ordered.length} 个分支`
                : data.truncated
                  ? `最近 ${ordered.length} 个分支`
                  : `${ordered.length} 个分支`
              : "正在读取…"}
          </span>
          <span className="spacer" />
          <span>{mode === "merge-base" ? "按两分支的分叉点对比" : "直接对比目标分支最新提交"} · ↑↓ 选择 · Enter 确认 · Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
