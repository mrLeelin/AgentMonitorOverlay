import { useContext, useEffect, useState } from "react";
import type { MessageImage, SessionItem } from "@amo-studio/protocol";
import { call, HostApiError } from "../../host/client.js";
import { Markdown } from "../../lib/markdown.js";
import { showToast } from "../../lib/toast.js";
import { rawFileUrl } from "../../lib/openin.js";
import { AttachLink } from "../../attach/MessageAttachments.js";
import { useFileLinks, viewFile } from "../../files/FileLinks.js";
import { IconChevronDown, IconChevronUp, IconTerminal } from "../icons.js";
import { formatDuration, formatTokens } from "../turns.js";

// Rows for what the CLIs report besides replies and tool calls (stage 12, S12-E): a compaction, the output of a
// command that ran without the model, a notice (with how often it came), and images a tool showed.

type CompactionItem = Extract<SessionItem, { type: "compaction" }>;
type HandoffItem = Extract<SessionItem, { type: "handoff" }>;
type CommandItem = Extract<SessionItem, { type: "command" }>;
type NoticeItem = Extract<SessionItem, { type: "notice" }>;

/** "上下文已压缩（之前约 12k tok）", or the compaction still running, or why it failed. */
export function compactionLabel(item: CompactionItem): string {
  if (item.state === "running") return "正在压缩上下文…";
  if (item.state === "failed") return `上下文压缩失败${item.error ? `：${item.error}` : ""}`;
  const before = item.beforeTokens ? `（之前约 ${formatTokens(item.beforeTokens)} tok）` : "";
  return item.trigger === "auto" ? `上下文快满了，已自动压缩${before}` : `上下文已压缩${before}`;
}

export function CompactionRow({ item }: { item: CompactionItem }) {
  return (
    <div className={`msg-compaction ${item.state}`} data-testid="compaction" data-state={item.state} role={item.state === "failed" ? "alert" : undefined}>
      <span className="msg-compaction-rule" aria-hidden="true" />
      <span className={`msg-compaction-text${item.state === "running" ? " shimmer" : ""}`}>{compactionLabel(item)}</span>
      <span className="msg-compaction-rule" aria-hidden="true" />
    </div>
  );
}

function handoffEndpointLabel(label: string, model?: string): string {
  if (!model) return label;
  const trimmed = model.trim();
  if (!trimmed || trimmed.toLowerCase() === label.toLowerCase()) return label;
  return trimmed;
}

function formatDigestSize(chars: number): string {
  if (chars >= 1000) return `${(chars / 1000).toFixed(1)}k`;
  return `${chars}`;
}

/** Quiet in-place cross-runtime handoff divider; clicking the digest pill reveals what context was carried over. */
export function HandoffRow({ item }: { item: HandoffItem }) {
  const [open, setOpen] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const fromName = handoffEndpointLabel(item.fromLabel, item.fromModel);
  const toName = handoffEndpointLabel(item.toLabel, item.toModel);
  const hasDigest = item.digestChars > 0 && (item.recentTurns > 0 || item.editedFiles > 0 || !!item.initialRequest);
  return (
    <div className="msg-handoff" data-testid="handoff-divider">
      <div className="msg-handoff-row">
        <span className="msg-compaction-rule" aria-hidden="true" />
        <div className="msg-handoff-pill">
          <span className="msg-handoff-tag">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M3 5.5h10M10.5 3 13 5.5 10.5 8M13 10.5H3M5.5 8 3 10.5 5.5 13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            上下文交接
          </span>
          <span className={`msg-handoff-ep rt-${item.fromRuntime}`} title={`${item.fromLabel}${item.fromModel ? ` · ${item.fromModel}` : ""}`}>
            <span className="msg-handoff-dot" aria-hidden="true" />
            {fromName}
          </span>
          <span className="msg-handoff-arrow" aria-hidden="true">→</span>
          <span className={`msg-handoff-ep rt-${item.toRuntime}`} title={`${item.toLabel}${item.toModel ? ` · ${item.toModel}` : ""}`}>
            <span className="msg-handoff-dot" aria-hidden="true" />
            {toName}
          </span>
          {hasDigest && (
            <>
              <span className="msg-handoff-sep" aria-hidden="true">·</span>
              <button
                type="button"
                className="msg-handoff-toggle"
                aria-expanded={open}
                onClick={() => setOpen((v) => !v)}
                data-testid="handoff-digest-toggle"
              >
                已携带 {formatDigestSize(item.digestChars)} 前情
                {open ? <IconChevronUp /> : <IconChevronDown />}
              </button>
            </>
          )}
        </div>
        <span className="msg-compaction-rule" aria-hidden="true" />
      </div>
      {open && hasDigest && (
        <div className="msg-handoff-card" data-testid="handoff-digest-card">
          <div className="msg-handoff-card-head">
            <span>已自动隐藏注入给 {item.toLabel}{item.toModel ? ` · ${item.toModel}` : ""}</span>
            {item.omittedTurns > 0 && <span>已省略更早 {item.omittedTurns} 轮</span>}
          </div>
          <div className="msg-handoff-chips">
            {item.initialRequest && <span className="msg-handoff-chip"><strong>初始需求</strong> ×1</span>}
            {item.recentTurns > 0 && <span className="msg-handoff-chip"><strong>近期对话</strong> 最近 {item.recentTurns} 轮</span>}
            {item.editedFiles > 0 && <span className="msg-handoff-chip"><strong>改动文件</strong> {item.editedFiles} 个</span>}
            <span className="msg-handoff-chip"><strong>已剔除</strong> 思考过程 / 原始工具态</span>
          </div>
          {item.digestText && (
            <div className="msg-handoff-raw-wrap">
              <button type="button" className="msg-handoff-raw-btn" onClick={() => setShowRaw((v) => !v)}>
                {showRaw ? "收起完整前情文本" : "查看完整前情文本"}
              </button>
              {showRaw && <pre className="msg-handoff-raw">{item.digestText}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Output with Markdown structure (headings, tables) renders; columns of plain text stay aligned. */
const looksMarkdown = (text: string) => /^#{1,4} |\n\|.*\|/m.test(text);

export function CommandRecord({ item }: { item: CommandItem }) {
  const lines = item.output.split("\n").length;
  const [open, setOpen] = useState(lines <= 16);
  return (
    <div className="msg-command" data-testid="command-output">
      <button type="button" className="msg-command-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <IconTerminal />
        <span className="msg-command-name">{item.name ? `/${item.name}` : "命令"} 的输出</span>
        <span className="msg-command-chev" aria-hidden="true">
          {open ? <IconChevronUp /> : <IconChevronDown />}
        </span>
      </button>
      {open &&
        (item.output.trim() ? (
          looksMarkdown(item.output) ? (
            <div className="msg-command-body md-body">
              <Markdown source={item.output} />
            </div>
          ) : (
            <pre className="msg-command-body">{item.output}</pre>
          )
        ) : (
          <div className="msg-command-body empty">（没有输出）</div>
        ))}
    </div>
  );
}

export function NoticeRow({ item }: { item: NoticeItem }) {
  return (
    <div className={item.level === "warning" ? "msg-notice warning" : "msg-notice"} data-testid="msg-notice">
      <span className={`state-dot ${item.level === "warning" ? "warn" : "info"}`} aria-hidden="true" />
      <span>{item.message}</span>
      {item.count && item.count > 1 ? (
        <span className="msg-notice-count" title={`出现了 ${item.count} 次`}>
          ×{item.count}
        </span>
      ) : null}
      {item.action?.kind === "folder-access" && <FolderAccessButton item={item} />}
    </div>
  );
}

/** 「修复文件夹权限」 (2026-10-23): DSH's write sandbox needs the person's full control of the session's folder. */
function FolderAccessButton({ item }: { item: NoticeItem }) {
  const link = useContext(AttachLink);
  const [sent, setSent] = useState(false);
  const state = item.action?.state;
  useEffect(() => setSent(false), [state]);
  if (!link || (state !== "offered" && state !== "failed" && state !== "running")) return null;
  const running = state === "running" || sent;
  return (
    <button
      type="button"
      className="btn-ghost small msg-notice-action"
      disabled={running}
      title="给你自己加上这个文件夹（含子文件夹）的 Windows 完全控制权限，原来的权限先备份；DSH 沙箱的防护不变"
      onClick={() => {
        setSent(true);
        call(link, "POST /api/sessions/:id/folder-access", { id: item.sessionId }).catch((err: unknown) => {
          setSent(false);
          showToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
        });
      }}
      data-testid="notice-folder-access"
    >
      {running ? "正在修复…" : state === "failed" ? "再试一次" : "修复文件夹权限"}
    </button>
  );
}

/** Thumbnails of the images a tool read, viewed or made; a click opens the separate viewer window. */
export function ToolImages({ images }: { images: readonly MessageImage[] }) {
  const link = useContext(AttachLink);
  const files = useFileLinks();
  if (!images.length || !link) return null;
  return (
    <div className="pr-images" data-testid="tool-images">
      {images.map((img) => {
        const url = rawFileUrl(link, { path: img.path });
        return (
          <button key={img.path} type="button" className="msg-image" title={`${img.path}\n查看大图`} onClick={() => viewFile({ file: { path: img.path } }, files?.workspaceId ?? null, files?.sessionId)}>
            <img src={url} alt={img.path.split(/[\\/]/).at(-1) ?? ""} loading="lazy" />
          </button>
        );
      })}
    </div>
  );
}

/** How long a running call has run, once it has run a while ("12秒"). */
export function Elapsed({ since, after = 3000 }: { since: string; after?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const ms = now - Date.parse(since);
  if (!(ms >= after)) return null;
  return <span className="pr-elapsed">{formatDuration(ms)}</span>;
}
