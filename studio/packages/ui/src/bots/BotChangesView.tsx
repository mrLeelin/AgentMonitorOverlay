import { movableDialog } from "../lib/dialogMove.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { isCommon, type Session, type SessionItem, type Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconOpenWindow } from "../chat/icons.js";
import { fileName, folderOf } from "../files/paths.js";
import { gitStatus, openReview } from "../gitreview/open.js";
import type { HostLink } from "../host/client.js";
import { useSessionItems } from "../host/useSessionItems.js";
import {
  buildBotReviewSummary,
  formatTurnLabel,
  markBotReviewSeen,
  miniDiffPreview,
  onBotReviewSeen,
  readLastReviewedTurn,
  type BotChangeFile,
  type BotReviewScope,
  type BotReviewSummary,
} from "./botReviewChanges.js";
import "./BotChangesView.css";

function IconDiffFile() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 2.5h5.5L13 6v7.5H4z" />
      <path d="M9.5 2.5V6H13" />
      <path d="M6.5 9.5h3M8 8v3" />
    </svg>
  );
}

function IconGitBranch() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4.5" cy="4" r="1.5" />
      <circle cx="11.5" cy="4" r="1.5" />
      <circle cx="4.5" cy="12" r="1.5" />
      <path d="M4.5 5.5v5M11.5 5.5c0 3-7 2-7 5" />
    </svg>
  );
}

/** Tracks which candidate workspaces are actual Git repositories (cached by gitStatus). */
export function useGitWorkspaces(link: HostLink, candidates: readonly Workspace[]): Workspace[] {
  const key = candidates.map((w) => w.id).join(",");
  const [gitIds, setGitIds] = useState<string[]>([]);
  useEffect(() => {
    if (!link.url || !candidates.length) {
      setGitIds([]);
      return;
    }
    let live = true;
    void Promise.all(
      candidates.map((ws) => gitStatus(link, ws.id).then((status) => (status?.repo ? ws.id : null))),
    ).then((ids) => {
      if (live) setGitIds(ids.filter((id): id is string => !!id));
    });
    return () => {
      live = false;
    };
  }, [link, key]);
  return useMemo(() => candidates.filter((ws) => gitIds.includes(ws.id)), [candidates, gitIds]);
}

/** Subscribes to lastReviewedTurnId for a session across components in the same window. */
export function useBotReviewSeen(sessionId: string | null | undefined): string | null {
  const [seen, setSeen] = useState<string | null>(() => readLastReviewedTurn(sessionId));
  useEffect(() => {
    setSeen(readLastReviewedTurn(sessionId));
    if (!sessionId) return;
    return onBotReviewSeen((detail) => {
      if (detail.sessionId === sessionId) setSeen(detail.turnItemId);
    });
  }, [sessionId]);
  return seen;
}

export interface BotChangesViewProps {
  link: HostLink;
  session: Session | null;
  summary: BotReviewSummary;
  workspaces: readonly Workspace[];
  /** "popover" for the floating capsule dropdown, "panel" for the Bot sidebar tab. */
  variant: "popover" | "panel";
  onOpened?: () => void;
}

export function BotChangesView({ link, session, summary, workspaces, variant, onOpened }: BotChangesViewProps) {
  const defaultScope: BotReviewScope = summary.latest.fileCount > 0 ? "latest" : "all";
  const [scope, setScope] = useState<BotReviewScope>(defaultScope);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [gitPickerOpen, setGitPickerOpen] = useState(false);
  const gitWorkspaces = useGitWorkspaces(link, summary.candidateWorkspaces);

  useEffect(() => {
    setScope(summary.latest.fileCount > 0 ? "latest" : "all");
    setExpandedPath(null);
    setGitPickerOpen(false);
  }, [session?.id]);

  const active = scope === "latest" ? summary.latest : scope === "unreviewed" ? summary.unreviewed : summary.all;
  const reviewWorkspaceId =
    session?.workspaceId ||
    summary.candidateWorkspaces[0]?.id ||
    workspaces.find(isCommon)?.id ||
    workspaces[0]?.id ||
    null;

  function markSeen() {
    if (session && summary.latestTurn) markBotReviewSeen(session.id, summary.latestTurn.turnItemId);
  }

  function openTurnReview(filePath?: string, workspaceId = reviewWorkspaceId) {
    if (!session || !workspaceId) return;
    markSeen();
    if (active.turnItemId) {
      openReview({ workspaceId, sessionId: session.id, turnItemId: active.turnItemId, ...(filePath ? { file: filePath } : {}) });
    } else {
      openReview({ workspaceId, sessionId: session.id, sessionChanges: true, ...(filePath ? { file: filePath } : {}) });
    }
    onOpened?.();
  }

  function openGitReview(workspaceId: string) {
    if (!session) return;
    markSeen();
    openReview({
      workspaceId,
      sessionId: session.id,
      ...(session.cwd && workspaceId === session.workspaceId ? { worktreeSessionId: session.id } : {}),
    });
    setGitPickerOpen(false);
    onOpened?.();
  }

  function handleGitButton() {
    if (!session) return;
    if (session.cwd && session.workspaceId) {
      openGitReview(session.workspaceId);
      return;
    }
    if (gitWorkspaces.length === 1) {
      openGitReview(gitWorkspaces[0]!.id);
      return;
    }
    if (gitWorkspaces.length > 1) {
      setGitPickerOpen((prev) => !prev);
    }
  }

  const canGitReview = !!session && (!!session.cwd || gitWorkspaces.length > 0);
  const canTurnReview = !!session && !!reviewWorkspaceId && active.fileCount > 0;
  const subtitle =
    active.fileCount === 0
      ? summary.turnsWithChanges.length
        ? "当前范围无新增改动"
        : "还没有文件编辑记录"
      : scope === "latest" && summary.latestTurn
        ? `第 ${summary.latestTurn.turnNumber} 轮 · ${active.groups.length} 组`
        : scope === "unreviewed"
          ? `自上次审阅 · ${active.turnCount} 轮`
          : `全部 ${summary.totalTurns} 轮累计`;

  return (
    <div className={`bot-changes-view is-${variant}`} data-testid={`bot-changes-${variant}`}>
      {variant === "popover" && (
        <div data-dialog-grip="" className="bot-changes-head">
          <span className="bot-changes-title">
            <IconDiffFile />
            <span>会话改动</span>
          </span>
          <span className="bot-changes-sub">{subtitle}</span>
        </div>
      )}

      {summary.turnsWithChanges.length > 0 && (
        <div className="bot-changes-scopes" role="tablist" aria-label="改动范围">
          <button
            type="button"
            role="tab"
            className="bot-changes-scope"
            aria-selected={scope === "latest"}
            onClick={() => setScope("latest")}
            data-testid="bot-changes-scope-latest"
          >
            <span>最近一轮</span>
            <span className="bot-changes-badge">{summary.latest.fileCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="bot-changes-scope"
            aria-selected={scope === "unreviewed"}
            onClick={() => setScope("unreviewed")}
            data-testid="bot-changes-scope-unreviewed"
          >
            <span>自上次审阅</span>
            <span className="bot-changes-badge">{summary.unreviewed.fileCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="bot-changes-scope"
            aria-selected={scope === "all"}
            onClick={() => setScope("all")}
            data-testid="bot-changes-scope-all"
          >
            <span>全部</span>
            <span className="bot-changes-badge">{summary.all.fileCount}</span>
          </button>
        </div>
      )}

      <div className="bot-changes-body">
        {active.groups.length === 0 ? (
          <div className="bot-changes-empty">
            <IconDiffFile />
            <strong>{summary.turnsWithChanges.length ? "已审阅到最新改动" : "这个聊天还没有文件编辑记录"}</strong>
            <p>
              {summary.turnsWithChanges.length
                ? "切到「最近一轮」或「全部」可以回看之前的改动。"
                : canGitReview
                  ? "如果机器人是通过终端命令改的代码，可以直接打开 Git Review 查看工作区改动。"
                  : "机器人用文件工具修改代码后，改动会汇总在这里。"}
            </p>
          </div>
        ) : (
          active.groups.map((group) => {
            const isGitGroup = !!group.workspaceId && gitWorkspaces.some((ws) => ws.id === group.workspaceId);
            return (
              <section key={group.key} className="bot-changes-group">
                <div className="bot-changes-group-head">
                  <span className="bot-changes-group-name">{group.label}</span>
                  {isGitGroup && group.workspaceId && (
                    <button
                      type="button"
                      className="bot-changes-git-link"
                      onClick={() => openTurnReview(group.files[0]?.path, group.workspaceId)}
                      title={`查看 ${group.label} 的${active.turnItemId ? "本轮" : "会话"}改动记录`}
                    >
                      Git Diff →
                    </button>
                  )}
                </div>
                {group.files.map((file) => (
                  <BotChangeFileRow
                    key={file.path}
                    file={file}
                    expanded={expandedPath === file.path}
                    onToggle={() => setExpandedPath((cur) => (cur === file.path ? null : file.path))}
                    onOpen={() => openTurnReview(file.path)}
                  />
                ))}
              </section>
            );
          })
        )}
      </div>

      <div className="bot-changes-foot">
        <div className="bot-changes-git-wrap">
          {canGitReview && (
            <button
              type="button"
              className="btn-ghost small bot-changes-git-btn"
              onClick={handleGitButton}
              data-testid="bot-changes-git-review"
            >
              <IconGitBranch />
              <span>Git Review</span>
              {!session?.cwd && gitWorkspaces.length > 1 && <IconChevronDown />}
            </button>
          )}
          {gitPickerOpen && gitWorkspaces.length > 1 && (
            <div className="bot-changes-git-menu" role="menu" aria-label="选择要查看 Git Review 的项目">
              {gitWorkspaces.map((ws) => (
                <button key={ws.id} type="button" role="menuitem" onClick={() => openGitReview(ws.id)}>
                  {ws.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn-primary small bot-changes-open-btn"
          disabled={!canTurnReview}
          onClick={() => openTurnReview()}
          data-testid="bot-changes-open-review"
        >
          <span>{active.turnItemId ? "打开本轮 Review" : "打开会话 Review"}</span>
          <IconOpenWindow />
        </button>
      </div>
    </div>
  );
}

function BotChangeFileRow({
  file,
  expanded,
  onToggle,
  onOpen,
}: {
  file: BotChangeFile;
  expanded: boolean;
  onToggle: () => void;
  onOpen: () => void;
}) {
  const dir = folderOf(file.displayPath);
  const statusChar = file.change === "add" ? "A" : file.change === "delete" ? "D" : "M";
  const preview = useMemo(() => (expanded ? miniDiffPreview(file, 6) : []), [expanded, file]);

  return (
    <div className="bot-changes-item">
      <div className={`bot-changes-row${expanded ? " expanded" : ""}`}>
        <button
          type="button"
          className="bot-changes-row-main"
          aria-expanded={expanded}
          title={`${file.path}\n点击展开预览 · 双击在 Review 里打开`}
          onClick={onToggle}
          onDoubleClick={onOpen}
          data-testid="bot-change-row"
        >
          <span className={`bot-changes-status is-${statusChar}`} aria-hidden="true">{statusChar}</span>
          <span className="bot-changes-info">
            <span className="bot-changes-name">{fileName(file.displayPath)}</span>
            {dir && <span className="bot-changes-dir">{dir}</span>}
          </span>
          <span className="bot-changes-meta">
            <span className="bot-changes-stat">
              {file.added > 0 && <span className="add">+{file.added}</span>}
              {file.removed > 0 && <span className="del">−{file.removed}</span>}
            </span>
            {file.turns.length > 0 && <span className="bot-changes-turn">{formatTurnLabel(file.turns)}</span>}
          </span>
        </button>
        <button
          type="button"
          className="bot-changes-row-open"
          aria-label={`在 Review 中打开 ${fileName(file.displayPath)}`}
          title="在 Review 里打开此文件"
          onClick={onOpen}
        >
          <IconOpenWindow />
        </button>
      </div>
      {expanded && preview.length > 0 && (
        <div className="bot-changes-mini-diff" data-testid="bot-change-mini-diff">
          {preview.map((row, idx) => (
            <div key={idx} className={`bot-changes-diff-line is-${row.kind}`}>
              <span>{row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}</span>
              <span>{row.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Floating review shortcut beside reply navigation. */
export function BotReviewCapsule({
  link,
  session,
  items,
  partial,
  workspaces,
  botWorkspaceId,
}: {
  link: HostLink;
  session: Session;
  items: readonly SessionItem[];
  partial?: boolean;
  workspaces: readonly Workspace[];
  botWorkspaceId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lastSeen = useBotReviewSeen(session.id);
  const { items: history } = useSessionItems(link, open && partial ? session.id : null);
  const reviewItems = history.length ? history : items;
  const summary = useMemo(
    () =>
      buildBotReviewSummary(reviewItems, workspaces, {
        sessionWorkspaceId: session.workspaceId,
        botWorkspaceId,
        lastReviewedTurnId: lastSeen,
      }),
    [reviewItems, workspaces, session.workspaceId, botWorkspaceId, lastSeen],
  );
  const gitWorkspaces = useGitWorkspaces(link, summary.candidateWorkspaces);
  const canShow = summary.all.fileCount > 0 || !!session.cwd || gitWorkspaces.length > 0;

  useEffect(() => {
    setOpen(false);
  }, [session.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!canShow) return null;

  const hasChanges = summary.latest.fileCount > 0;
  return (
    <div className="bot-review-capsule-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`bot-review-capsule${open ? " open" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={hasChanges ? "查看机器人改动并打开 Review" : "打开 Git Review"}
        onClick={() => setOpen((prev) => !prev)}
        data-testid="bot-review-capsule"
      >
        {summary.hasUnreviewed && <span className="bot-review-unread-dot" aria-hidden="true" />}
        {hasChanges ? <IconDiffFile /> : <IconGitBranch />}
        {hasChanges ? (
          <>
            <span className="bot-review-count">{summary.latest.fileCount} 个文件</span>
            {(summary.latest.added > 0 || summary.latest.removed > 0) && (
              <span className="bot-changes-stat">
                {summary.latest.added > 0 && <span className="add">+{summary.latest.added}</span>}
                {summary.latest.removed > 0 && <span className="del">−{summary.latest.removed}</span>}
              </span>
            )}
          </>
        ) : (
          <span className="bot-review-count">Review</span>
        )}
        <IconChevronDown />
      </button>

      {open && (
        <div ref={movableDialog} className="bot-review-popover" role="dialog" aria-label="机器人改动速览" data-testid="bot-review-popover">
          <BotChangesView
            link={link}
            session={session}
            summary={summary}
            workspaces={workspaces}
            variant="popover"
            onOpened={() => setOpen(false)}
          />
        </div>
      )}
    </div>
  );
}
