import { movableDialog } from "../lib/dialogMove.js";
import { IndependentToolUpdate } from "../settings/ToolUpdate.js";
import { createPortal as renderUpdateDialog } from "react-dom";
import { GIT_RANGES, type GitChangedFile, type GitCommitChanges, type GitRange, type GitStatus } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { formatWhen } from "../attach/refs.js";
import { MarkButton } from "../marks/MarkButton.js";
import type { FileRef } from "../lib/openin.js";
import { openViewer } from "../viewer/open.js";
import { remoteProjectPath, useRemoteReview } from "../remote/reviewer.js";
import { useEffect, useRef, useState } from "react";
import { useFitWidth } from "../lib/fitWidth.js";
import { THEME_LABELS, type ThemePref } from "../lib/theme.js";
import { inAmo } from "../lib/where.js";
import { TitleMark, WindowControls } from "../shell/WindowControls.js";
import { countLabel, STATUS_NAME, type DiffMode } from "./logic.js";
import { DIFF_LAYOUTS, type DiffLayout } from "./layouts.js";

// The Review window's bars (stage 16 split out of ReviewApp.tsx): the head (what is compared, and how it shows) and
// the head of the file in front.

const MODES: { id: DiffMode; label: string; key: string }[] = [
  { id: "changes", label: "只看改动", key: "A" },
  { id: "full", label: "完整文件", key: "D" },
];

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "");

const NEXT_THEME: Record<ThemePref, ThemePref> = { light: "dark", dark: "system", system: "light" };

/**
 * 主题 of the AMO Reviewer program alone (2026-10-29, the user: every tool both; it has no settings page): one button
 * going 浅色 → 深色 → 跟随系统; the program sets it for all its windows. In Studio the windows follow Studio's 设置.
 */
function ReviewerUpdates() {
  const [open, setOpen] = useState(false);
  if (inAmo() || !window.amoTool) return null;
  return <>
    <button type="button" className="btn-ghost small" onClick={() => setOpen(true)}>版本更新</button>
    {open && renderUpdateDialog(<dialog className="tool-update-dialog" aria-label="Reviewer 版本更新" onClose={() => setOpen(false)}
      ref={el => { if (el && !el.open) el.showModal(); return movableDialog(el); }}>
      <IndependentToolUpdate />
      <div className="version-flex"><span className="spacer" /><button className="btn-ghost small" onClick={() => setOpen(false)}>关闭</button></div>
    </dialog>, document.body)}
  </>;
}

function ThemeButton() {
  const [theme, setTheme] = useState<ThemePref | null>(null);
  useEffect(() => {
    void window.amo?.theme?.().then(setTheme);
  }, []);
  if (inAmo() || !theme || !window.amo?.setTheme) return null;
  const next = NEXT_THEME[theme];
  return (
    <button type="button" className="btn-ghost small" title={`主题：${THEME_LABELS[theme]}，点一下换成${THEME_LABELS[next]}（所有 Reviewer 窗口一起变）`} onClick={() => void window.amo?.setTheme?.(next).then(() => setTheme(next))} data-testid="review-theme">
      {THEME_LABELS[theme]}
    </button>
  );
}

/** The window's head: the commit or the branch, 历史, the range, display mode and layout, 刷新. */
export function ReviewHead({
  tools,
  workspaceName,
  worktreePath,
  commit,
  shownCommit,
  status,
  range,
  mode,
  layout,
  onHistory,
  onPickBase,
  onRange,
  onMode,
  onLayout,
  onRefresh,
  titleBar = false,
}: {
  /** The head is the window's title bar (2026-10-29): it drags the window and ends with the window buttons; not
   * inside the viewer, whose own head is. */
  titleBar?: boolean;
  tools?: React.ReactNode;
  workspaceName: string;
  worktreePath?: string;
  /** A commit's window. */
  commit: string | null;
  shownCommit: GitCommitChanges | null;
  status: GitStatus | undefined;
  range: GitRange;
  mode: DiffMode;
  layout: DiffLayout;
  onHistory(): void;
  /** Click the comparison base in "本分支全部" to choose another branch (B). */
  onPickBase?: () => void;
  onRange(range: GitRange): void;
  onMode(mode: DiffMode): void;
  onLayout(layout: DiffLayout): void;
  onRefresh(): void;
}) {
  // 历史 … 刷新 always on one line: the window is not made narrower than they need (2026-10-23).
  const bar = useRef<HTMLElement>(null);
  useFitWidth(bar);
  return (
    <header className={titleBar ? "gr-head titlebar" : "gr-head"} ref={bar}>
      {titleBar && <TitleMark />}
      <span className="gr-title">{commit ? "提交" : "Git Review"}</span>
      <span className="gr-project" title={worktreePath}>{workspaceName}</span>
      {commit && (
        <span className="gr-commit" data-testid="review-commit" title={shownCommit ? `${shownCommit.commit.sha}\n${shownCommit.commit.author} <${shownCommit.commit.email}>` : commit}>
          <code>{short(shownCommit?.commit.sha ?? commit)}</code>
          {shownCommit && (
            <>
              <span className="gr-commit-subject">{shownCommit.commit.subject}</span>
              <span className="gr-dim">
                {shownCommit.commit.author} · {formatWhen(shownCommit.commit.date)}
                {shownCommit.commit.parents.length > 1 ? " · 合并提交，对比第一个父提交" : shownCommit.commit.parents.length === 0 ? " · 第一个提交" : ""}
              </span>
            </>
          )}
        </span>
      )}
      {status?.repo && (
        <span className="gr-branch" data-testid="review-branch" title={status.root}>
          <span className="gr-branch-name">{status.branch ?? `分离的 HEAD ${short(status.head)}`}</span>
          {range === "branch" &&
            (onPickBase ? (
              <>
                <span className="gr-branch-sep" aria-hidden="true">·</span>
                <button
                  type="button"
                  className="gr-base-btn"
                  onClick={onPickBase}
                  title={status.base ? `点击切换对比基准分支（B）· 当前：${status.base}（${status.baseMode === "direct" ? "直接对比" : "分叉点"} ${short(status.mergeBase)}）` : "没有找到默认分支，点击选择要对比的基准分支（B）"}
                  data-testid="review-base-picker"
                >
                  <span className="gr-base-btn-text">
                    {status.base
                      ? status.baseMode === "direct"
                        ? `直接对比 ${status.base}（${short(status.mergeBase)}）`
                        : `对比 ${status.base}（基点 ${short(status.mergeBase)}）`
                      : "选择对比分支"}
                  </span>
                  <span className="gr-base-caret" aria-hidden="true">▾</span>
                </button>
              </>
            ) : status.base ? (
              ` · ${status.baseMode === "direct" ? `直接对比 ${status.base}（${short(status.mergeBase)}）` : `对比 ${status.base}（基点 ${short(status.mergeBase)}）`}`
            ) : (
              " · 没有找到默认分支，同工作区改动"
            ))}
        </span>
      )}
      <span className="spacer" />
      {tools}
      {(commit || status?.repo) && (
        <button type="button" className="btn-ghost small" onClick={onHistory} title="这个分支的提交（H）：搜索说明、hash 或作者，在新窗口查看" data-testid="review-history">
          历史
          <kbd className="gr-key">H</kbd>
        </button>
      )}
      {!commit && (
        <div className="gr-seg" role="group" aria-label="对比范围" title="Q：在这三种范围之间切换">
          {GIT_RANGES.map((r) => (
            <button key={r.id} type="button" aria-pressed={range === r.id} title={`${r.hint}（Q 切换）`} onClick={() => onRange(r.id)}>
              {worktreePath && r.id === "working" ? "工作树改动" : r.label}
            </button>
          ))}
          <kbd className="gr-key gr-seg-key">Q</kbd>
        </div>
      )}
      <div className="gr-seg" role="group" aria-label="显示方式">
        {MODES.map((m) => (
          <button key={m.id} type="button" aria-pressed={mode === m.id} title={`${m.label}（${m.key}）`} onClick={() => onMode(m.id)}>
            {m.label}
            <kbd className="gr-key">{m.key}</kbd>
          </button>
        ))}
      </div>
      <div className="gr-seg" role="group" aria-label="版式" title="按 E 在三种版式间切换">
        {DIFF_LAYOUTS.map((l) => (
          <button key={l.id} type="button" aria-pressed={layout === l.id} title={`${l.hint}（E 切换）`} onClick={() => onLayout(l.id)}>
            {l.label}
          </button>
        ))}
        <kbd className="gr-key gr-seg-key">E</kbd>
      </div>
      {!commit && (
        <button
          type="button"
          className="btn-ghost small"
          onClick={onRefresh}
          title="重新读取改动（R）"
        >
          刷新
          <kbd className="gr-key">R</kbd>
        </button>
      )}
      <ReviewerUpdates />
      <ThemeButton />
      {titleBar && <WindowControls pin />}
    </header>
  );
}

/** The file in front: its path and state, and where else to open it. */
export function FileHead({
  link,
  fileRef,
  file,
  vscode,
  openLine,
  lineChosen,
  onOpen,
}: {
  link: HostLink;
  fileRef: FileRef;
  file: GitChangedFile;
  /** VS Code is on this machine. */
  vscode: boolean;
  /** The line VS Code and the viewer open at. */
  openLine: number;
  /** A line was moved to or clicked (the mark takes it). */
  lineChosen: boolean;
  onOpen(app: "vscode" | "explorer", line?: number): void;
}) {
  // 远程 Reviewer (2026-11-02): a remote task's file opens in the remote viewer (fetched from its computer).
  const remote = useRemoteReview();
  return (
    <div className="gr-file-head" data-testid="review-file-head">
      <span className="gr-path">{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span>
      <span className="gr-dim">{file.untracked ? "未跟踪的新文件" : STATUS_NAME[file.status]}</span>
      <span className="spacer" />
      <span className="gr-dim">{countLabel(file)}</span>
      {/* The viewer first: the way to look at a file (2026-10-28). */}
      {file.status !== "deleted" && (
        <button
          type="button"
          className="btn-ghost small"
          title={`在查看器里看这个文件现在的样子（第 ${openLine} 行）`}
          onClick={() => openViewer(remote ? { path: remoteProjectPath(file.path), remote: remote.taskId, line: openLine } : { ...fileRef, line: openLine })}
          data-testid="review-open-viewer"
        >
          查看文件
        </button>
      )}
      {vscode && (
        <button
          type="button"
          className="btn-ghost small"
          disabled={file.status === "deleted"}
          title={file.status === "deleted" ? "文件已删除" : `在 VS Code 里打开到第 ${openLine} 行`}
          onClick={() => onOpen("vscode", openLine)}
          data-testid="review-open-vscode"
        >
          VS Code 打开
        </button>
      )}
      {!remote && (
        <button
          type="button"
          className="btn-ghost small"
          disabled={file.status === "deleted"}
          title={file.status === "deleted" ? "文件已删除" : "在资源管理器里选中这个文件"}
          onClick={() => onOpen("explorer")}
          data-testid="review-reveal"
        >
          在资源管理器中显示
        </button>
      )}
      {!remote && file.status !== "deleted" && <MarkButton link={link} file={fileRef} line={lineChosen ? openLine : null} />}
    </div>
  );
}
