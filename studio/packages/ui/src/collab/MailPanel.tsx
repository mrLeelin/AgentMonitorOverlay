import { useMemo, useState } from "react";
import type { MailMessage, Session, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { upsertById, useLiveResource } from "../host/live.js";

/** Mail left for a task or any of its sessions, kept live. */
export function useTaskMail(link: HostLink, task: Task, sessions: readonly Session[]) {
  const sessionIds = sessions.filter((s) => s.taskId === task.id).map((s) => s.id).join(",");
  const mine = new Set(sessionIds.split(",").filter(Boolean));
  const forThisTask = (m: MailMessage) => (m.to.kind === "task" ? m.to.taskId === task.id : m.to.kind === "session" && mine.has(m.to.sessionId));
  const [mail] = useLiveResource<readonly MailMessage[]>(
    {
      load: () => call(link, "GET /api/mail", {}, undefined, { forTask: task.id }),
      initial: [],
      onEvent: (cur, e) => (e.type === "mail.upserted" && forThisTask(e.mail) ? upsertById(cur, e.mail) : cur),
    },
    [link, task.id, sessionIds],
  );

  return mail;
}

interface MailPanelProps {
  mail: readonly MailMessage[];
  sessions: readonly Session[];
  tasks: readonly Task[];
  /** The session in view: task mail is forwarded into it. */
  current: Session | null;
  busy: boolean;
  onForward(mail: MailMessage, sessionId: string): void;
  onDismiss(mail: MailMessage): void;
  onDismissMany?(mails: readonly MailMessage[]): void;
}

interface MailGroup {
  key: string;
  primary: MailMessage;
  items: MailMessage[];
  isReceipt: boolean;
  tag: string;
}

const DEFAULT_VISIBLE = 3;

function isSystemReceipt(m: MailMessage): boolean {
  if (m.fromSessionId) return false;
  return true;
}

function receiptTag(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("传话已") || trimmed.includes("正在做的这一轮")) return "传话回执";
  if (trimmed.startsWith("已按你的分工") || trimmed.includes("建了 ") && trimmed.includes("个任务")) return "派工回执";
  return "系统回执";
}

function formatRelTime(ts?: string): string {
  if (!ts) return "";
  const ms = Date.now() - new Date(ts).getTime();
  if (Number.isNaN(ms)) return "";
  if (ms < 60_000) return "刚刚";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

/**
 * Messages agents left for this task or its sessions. Nothing enters a conversation until the person forwards it
 * ("转进对话"); "忽略" files it away.
 */
export function MailPanel({ mail, sessions, tasks, current, busy, onForward, onDismiss, onDismissMany }: MailPanelProps) {
  const [hideReceipts, setHideReceipts] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const open = useMemo(() => mail.filter((m) => m.state === "unread" || m.state === "read"), [mail]);
  const receipts = useMemo(() => open.filter(isSystemReceipt), [open]);

  // 合并完全相同的系统回执，避免重复传话回执刷屏（协作留言逐条保留，不合并）。
  const groups = useMemo<MailGroup[]>(() => {
    const filtered = hideReceipts ? open.filter((m) => !isSystemReceipt(m)) : open;
    const out: MailGroup[] = [];
    const receiptMap = new Map<string, MailGroup>();
    for (const m of filtered) {
      const receipt = isSystemReceipt(m);
      if (receipt) {
        const recipientId = m.to.kind === "session" ? m.to.sessionId : m.to.kind === "task" ? m.to.taskId : m.to.topicId;
        const dedupKey = JSON.stringify([m.to.kind, recipientId, m.text.trim()]);
        const existing = receiptMap.get(dedupKey);
        if (existing) {
          existing.items.push(m);
          continue;
        }
        const g: MailGroup = { key: m.id, primary: m, items: [m], isReceipt: true, tag: receiptTag(m.text) };
        receiptMap.set(dedupKey, g);
        out.push(g);
      } else {
        out.push({ key: m.id, primary: m, items: [m], isReceipt: false, tag: "协作留言" });
      }
    }
    return out;
  }, [open, hideReceipts]);

  if (!open.length) return null;

  const sessionTitle = (id: string) => sessions.find((s) => s.id === id)?.title || "会话";
  const from = (m: MailMessage) => {
    if (!m.fromSessionId) return "我";
    const task = tasks.find((t) => t.id === m.fromTaskId);
    return `${task?.title || "未命名任务"} · ${sessionTitle(m.fromSessionId)}`;
  };

  const visibleGroups = showAll ? groups : groups.slice(0, DEFAULT_VISIBLE);
  const hiddenGroupCount = Math.max(0, groups.length - visibleGroups.length);
  const hiddenMailCount = groups.slice(visibleGroups.length).reduce((sum, g) => sum + g.items.length, 0);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const dismissGroup = (g: MailGroup) => {
    if (g.items.length > 1 && onDismissMany) onDismissMany(g.items);
    else onDismiss(g.primary);
  };

  return (
    <section className="mail-panel" aria-label="留言">
      <div className="anno-head mail-panel-head">
        <div className="mail-panel-title">
          <span className="anno-title">留言</span>
          <span className="anno-count" data-testid="mail-count">
            {open.length}
          </span>
        </div>
        {receipts.length > 0 && (
          <div className="mail-panel-tools">
            <button
              type="button"
              className={`mail-tool-btn${hideReceipts ? " is-active" : ""}`}
              aria-pressed={hideReceipts}
              onClick={() => setHideReceipts((v) => !v)}
            >
              {hideReceipts ? "已隐回执" : "隐藏回执"}
            </button>
            {onDismissMany && (
              <button
                type="button"
                className="mail-tool-btn is-danger"
                disabled={busy}
                title={`一键忽略全部 ${receipts.length} 条系统回执`}
                onClick={() => onDismissMany(receipts)}
              >
                清回执 ({receipts.length})
              </button>
            )}
          </div>
        )}
      </div>

      {visibleGroups.length === 0 ? (
        <div className="mail-empty-filtered">
          <span>已隐藏 {receipts.length} 条系统回执，当前没有其他协作留言。</span>
          <button type="button" className="link-btn" onClick={() => setHideReceipts(false)}>显示回执</button>
        </div>
      ) : (
        <div className="mail-list">
          {visibleGroups.map((g) => {
            const m = g.primary;
            const target = m.to.kind === "session" ? m.to.sessionId : current && !current.archivedAt ? current.id : null;
            const hasUnread = g.items.some((item) => item.state === "unread");
            const isLong = m.text.length > 110 || m.text.split("\n").length > 3;
            const expanded = expandedIds.has(m.id);
            const routeText = `来自 ${from(m)} → ${m.to.kind === "session" ? sessionTitle(m.to.sessionId) : "本任务"}`;
            const rel = formatRelTime(m.createdAt);
            return (
              <div key={g.key} className={`mail-card${hasUnread ? " unread" : ""}${g.isReceipt ? " is-receipt" : ""}`} data-testid="mail-card">
                <div className="mail-card-top">
                  <div className="mail-sender">
                    <span className={`mail-kind-tag${g.isReceipt ? " is-sys" : " is-agent"}`}>{g.tag}</span>
                    {!g.isReceipt && (
                      <span className="mail-route" title={routeText}>来自 {from(m)}</span>
                    )}
                    {g.items.length > 1 && (
                      <span className="mail-dup-badge" title={`已合并 ${g.items.length} 条相同内容的回执`}>同类合并 ×{g.items.length}</span>
                    )}
                  </div>
                  {rel && <span className="mail-time">{rel}</span>}
                </div>
                <span className={`mail-text${isLong && !expanded ? " is-clamped" : ""}`}>{m.text}</span>
                <div className="mail-actions">
                  {isLong && (
                    <button type="button" className="link-btn mail-expand-btn" onClick={() => toggleExpand(m.id)}>
                      {expanded ? "收起" : "展开全文"}
                    </button>
                  )}
                  <div className="mail-action-right">
                    <button
                      type="button"
                      className="btn-ghost small"
                      disabled={busy || !target}
                      title={target ? "作为一条消息发进会话" : "先选中这个任务里的一个会话"}
                      onClick={() => target && onForward(m, target)}
                    >
                      转进{m.to.kind === "session" ? "对话" : "当前会话"}
                    </button>
                    <button type="button" className="link-btn" disabled={busy} onClick={() => dismissGroup(g)}>
                      {g.items.length > 1 ? `忽略全部(${g.items.length})` : "忽略"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {hiddenGroupCount > 0 && (
        <button type="button" className="mail-show-more" onClick={() => setShowAll(true)}>
          展开其余 {hiddenMailCount} 条较早留言{hiddenGroupCount !== hiddenMailCount ? `（合并为 ${hiddenGroupCount} 组）` : ""}
        </button>
      )}
      {showAll && groups.length > DEFAULT_VISIBLE && (
        <button type="button" className="mail-show-more" onClick={() => setShowAll(false)}>
          收起较早留言
        </button>
      )}
    </section>
  );
}
