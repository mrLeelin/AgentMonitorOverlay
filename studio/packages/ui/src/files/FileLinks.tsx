import { createContext, useCallback, useContext, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { isCommitRef, remoteFileKind, type FileDiff } from "@amo-studio/protocol";
import { copyText, HostApiError, type HostLink } from "../host/client.js";
import { ActionMenu } from "../lib/ActionMenu.js";
import { MarkdownFileLinks, type MarkdownFileLinkProps } from "../lib/markdown.js";
import { isWebPage, openInApps, openInDefault, openInEditor, rawFileUrl, revealInExplorer, type FileRef } from "../lib/openin.js";
import { openReview } from "../gitreview/open.js";
import { markOrShow } from "../marks/open.js";
import { openViewer } from "../viewer/open.js";
import { useExistingCommit, useExistingPath } from "./exists.js";
import { showToast } from "../lib/toast.js";
import { fileName, parseInlinePath, parseLinkTarget } from "./paths.js";
import { IconFileSolid, IconFolderSolid } from "../attach/icons.js";
import { IconCopy } from "../chat/icons.js";
import { botSurface } from "../bots/botSurface.js";
import { commitMaterial } from "../chat/materials.js";
import { worktreeKey, worktreeTitle, type WorktreeLocations } from "../worktrees/locations.js";

// Files named in the conversation become links (stage 12, S12-C). Stage 13: a click opens the file in the viewer
// window (查看器; a change of this turn still opens in the quick look beside the conversation), Ctrl+click opens VS
// Code, and a right click offers 在查看器中打开 / 在侧栏预览 / 在 Review 里看 / 用 VS Code 打开 / 在资源管理器中显示 /
// 复制路径 / 复制名称 / 加书签, each with a letter (2026-10-28). A web page opens in the viewer too (2026-10-28; in the browser
// from 10-26), 用浏览器打开 on the menu. An explicit Markdown link to a local directory opens Explorer.
// The page wraps its conversation in <FileLinks>; outside it, plain text.

/** The path to open and any line range or change to preview (本轮改动). */
export interface PreviewTarget {
  file: FileRef;
  /** An existing local directory opens in Explorer. */
  dir?: true;
  line?: number;
  endLine?: number;
  column?: number;
  diff?: FileDiff;
  /** An item in the finished turn whose recorded changes Review should show. */
  turnItemId?: string;
  /** Where a relative name starts (a tool call's working directory), for a remote task's file (远程 step 3). */
  cwd?: string;
}

interface FileLinksValue {
  link: HostLink;
  workspaceId: string | null;
  sessionId: string | null;
  cwd?: string | undefined;
  worktreeLocations?: WorktreeLocations;
  vscode: boolean;
  /** A click: the viewer, the quick look for this turn's changes, or Explorer for a directory. */
  open(target: PreviewTarget): void;
  preview(target: PreviewTarget): void;
  editor(target: PreviewTarget): void;
  menu(e: MouseEvent, target: PreviewTarget): void;
  /** 远程 (step 2): the conversation's files are on another computer. */
  remote?: boolean;
  /** …this remote task's (远程 Reviewer, 2026-11-02: its 查看包 and Review open from there too). */
  remoteTask?: string;
}

const Ctx = createContext<FileLinksValue | null>(null);

/** The surrounding <FileLinks>, or null outside one. */
export const useFileLinks = () => useContext(Ctx);

type Menu = { x: number; y: number; target: PreviewTarget } | null;

const message = (err: unknown) => (err instanceof HostApiError ? err.message : String(err));

function copySource(path: string) {
  void window.amo?.copyFile?.(path).then(
    () => showToast({ key: "copy-source", text: `已复制源文件「${fileName(path)}」，可在支持粘贴文件的应用中按 Ctrl+V` }),
    () => showToast({ key: "copy-source", error: true, text: "复制失败，请确认文件在本机、路径不含重定向且剪贴板可用" }),
  );
}

/** The viewer window at the file (and its line or range); relative names start from `workspaceId`'s folder. */
export function viewFile(t: PreviewTarget, workspaceId: string | null, sessionId: string | null = null): void {
  const ws = t.file.workspaceId ?? workspaceId;
  openViewer({
    path: t.file.path,
    ...(ws ? { workspaceId: ws } : {}),
    ...(t.line ? { line: t.line, ...(t.endLine ? { endLine: t.endLine } : {}) } : {}),
    // The conversation it was opened from: comments written in the viewer go back there by default (S14-A).
    ...(sessionId ? { sessionId } : {}),
  });
}

/**
 * 远程 step 3 (2026-10-29): a file of a remote task opens in the viewer, which fetches it from the computer the task
 * runs on — text, HTML, Markdown and images (2026-10-29: text too, as A's viewer opens what a page links to); a program or
 * another binary file says so here (that computer checks again, by the content).
 */
export function viewRemoteFile(t: PreviewTarget, taskId: string, sessionId: string | null = null): void {
  if (!remoteFileKind(t.file.path)) {
    showToast({ text: "远程任务不能看程序和二进制文件，只能看文本、HTML、Markdown 和图片；这个文件要在运行任务的那台电脑上打开。" });
    return;
  }
  openViewer({
    path: t.file.path,
    remote: taskId,
    ...(t.cwd ? { cwd: t.cwd } : {}),
    ...(t.line ? { line: t.line, ...(t.endLine ? { endLine: t.endLine } : {}) } : {}),
    ...(sessionId ? { sessionId } : {}),
  });
}

/** Whether this machine has VS Code (false until known). */
export function useVsCode(link: HostLink): boolean {
  const [vscode, setVscode] = useState(false);
  useEffect(() => {
    if (!link.url) return;
    let live = true;
    openInApps(link)
      .then((a) => live && setVscode(a.vscode))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [link]);
  return vscode;
}

export function FileLinks({
  link,
  workspaceId,
  sessionId = null,
  cwd,
  worktreeLocations,
  onPreview,
  onError,
  remoteTask,
  children,
}: {
  link: HostLink;
  /** Relative names start from this project's folder. */
  workspaceId: string | null;
  /** The conversation's session (Review opened from a turn's changes sends comments back to it). */
  sessionId?: string | null;
  /** An isolated checkout: even fuzzy path matches stay in this checkout. */
  cwd?: string | undefined;
  /** Only directory references verified against this delivery's execution sessions. */
  worktreeLocations?: WorktreeLocations;
  onPreview(target: PreviewTarget): void;
  onError?(text: string): void;
  /**
   * 远程 (2026-10-29): the conversation is a copy of another computer's session (this remote task), whose files are
   * there — a click opens one in the viewer, which fetches it first (step 3); the menu also offers 复制路径 and 复制名称.
   */
  remoteTask?: string;
  children: ReactNode;
}) {
  const vscode = useVsCode(link);
  const [menu, setMenu] = useState<Menu>(null);
  const remote = useMemo<FileLinksValue | null>(() => {
    if (!remoteTask) return null;
    const open = (t: PreviewTarget) => viewRemoteFile(t, remoteTask, sessionId);
    return { link, workspaceId, sessionId, vscode: false, remote: true, remoteTask, open, preview: open, editor: open, menu: (e, target) => setMenu({ x: e.clientX, y: e.clientY, target }) };
  }, [remoteTask, link, workspaceId, sessionId]);

  const fail = useCallback((err: unknown) => onError?.(message(err)), [onError]);
  const editor = useCallback(
    (t: PreviewTarget) => {
      if (!vscode) return viewFile(t, workspaceId, sessionId);
      openInEditor(link, t.file, t.line, t.column).catch(fail);
    },
    [vscode, link, workspaceId, sessionId, fail],
  );
  const browse = useCallback(
    (t: PreviewTarget) => {
      const ws = t.file.workspaceId ?? workspaceId;
      openInDefault(link, ws ? { path: t.file.path, workspaceId: ws } : { path: t.file.path }).catch(fail);
    },
    [link, workspaceId, fail],
  );
  // A web page too opens in the viewer (2026-10-28): rendered there, its passages take comments; the browser is on the menu.
  const reveal = useCallback((t: PreviewTarget) => void revealInExplorer(link, t.file).catch(fail), [link, fail]);
  const open = useCallback((t: PreviewTarget) => {
    if (t.dir) reveal(t);
    else if (t.diff) onPreview(t);
    else viewFile(t, workspaceId, sessionId);
  }, [reveal, onPreview, workspaceId, sessionId]);
  const value = useMemo<FileLinksValue>(
    () => ({ link, workspaceId, sessionId, cwd, worktreeLocations, vscode, open, preview: onPreview, editor, menu: (e, target) => setMenu({ x: e.clientX, y: e.clientY, target }) }),
    [link, workspaceId, sessionId, cwd, worktreeLocations, vscode, open, onPreview, editor],
  );

  const t = menu?.target;
  const reviewIn = t ? (t.file.workspaceId ?? workspaceId) : null;
  const rendered = t && /\.(md|markdown|html?)$/i.test(t.file.path);
  const copyName = t && { label: "复制名称", key: "N", run: () => void copyText(fileName(t.file.path)) };

  if (remote)
    return (
      <Ctx.Provider value={remote}>
        <MarkdownFileLinks.Provider value={MentionLink}>{children}</MarkdownFileLinks.Provider>
        {menu && t && remoteTask && (
          <ActionMenu
            label="文件"
            at={menu}
            testId="file-menu"
            onClose={() => setMenu(null)}
            groups={[
              [{ label: "在查看器中打开", key: "O", title: "从运行任务的电脑取过来再打开（文本、HTML、Markdown 和图片）", run: () => viewRemoteFile(t, remoteTask, sessionId) }],
              [{ label: "复制路径", key: "C", title: "那台电脑上的路径", run: () => void copyText(t.file.path) }, copyName],
            ]}
          />
        )}
      </Ctx.Provider>
    );
  return (
    <Ctx.Provider value={value}>
      <MarkdownFileLinks.Provider value={MentionLink}>{children}</MarkdownFileLinks.Provider>
      {menu && t && (
        // 2026-10-28: ways to look at it, then Explorer, then the path and 书签; a letter for each.
        <ActionMenu
          label={t.dir ? "目录" : "文件"}
          at={menu}
          testId="file-menu"
          onClose={() => setMenu(null)}
          groups={[
            t.dir ? [] : [
              {
                label: "在查看器中打开",
                key: "O",
                title: rendered ? "单独的窗口，渲染显示，可以选中文字写批注（单击文件名也是这样打开）" : "单独的窗口，可以按行写批注（单击文件名也是这样打开）",
                run: () => viewFile(t, workspaceId, sessionId),
              },
              { label: "在侧栏预览", key: "P", title: "在对话右边打开，不离开这段对话", run: () => onPreview(t) },
              !!t.turnItemId && {
                label: "在 Review 里看",
                key: "R",
                disabled: !reviewIn || !sessionId,
                title: "查看这一轮记录的文件改动",
                run: () => reviewIn && sessionId && openReview({ workspaceId: reviewIn, sessionId, turnItemId: t.turnItemId!, file: t.diff?.path ?? t.file.path }),
              },
              {
                label: "查看未提交的改动",
                key: "D",
                disabled: !reviewIn,
                title: reviewIn ? "在这个项目的 Git Review 里看这个文件还没提交的改动" : "这段对话不属于任何项目",
                run: () => reviewIn && openReview({
                  workspaceId: reviewIn,
                  ...(sessionId ? { sessionId } : {}),
                  ...(cwd && sessionId && reviewIn === workspaceId && !remoteTask ? { worktreeSessionId: sessionId } : {}),
                  file: t.file.path,
                }),
              },
              vscode && { label: "用 VS Code 打开", key: "V", title: "Ctrl+单击文件名也是这样打开", run: () => void openInEditor(link, t.file, t.line, t.column).catch(fail) },
              isWebPage(t.file.path) && { label: "用浏览器打开", key: "W", title: "在系统默认浏览器里打开", run: () => browse(t) },
            ],
            [{ label: t.dir ? "在资源管理器中打开" : "在资源管理器中显示", key: "E", run: () => reveal(t) }],
            [
              !t.dir && !!window.amo?.copyFile && {
                label: "复制源文件", key: "F", title: "复制后可在支持粘贴文件的应用中按 Ctrl+V",
                run: () => copySource(t.file.path),
              },
              { label: "复制路径", key: "C", run: () => void copyText(t.file.path) },
              copyName,
              !t.dir && { label: "加书签", key: "B", run: () => void markOrShow(link, t.file, t.line, sessionId ?? undefined).catch(fail) },
            ],
          ]}
        />
      )}
    </Ctx.Provider>
  );
}

/**
 * A path that becomes a link once the Host confirms it exists. Explicit Markdown links may also link to directories.
 * `nested` renders a span for use inside a button (a tool row).
 */
export function FileLink({
  path,
  directoryEntry,
  line,
  endLine,
  column,
  cwd,
  nested,
  allowDirectory = false,
  offerCopy = false,
  showIcon = false,
  refKind,
  className,
  fallback,
  testId = "file-link",
  children,
}: {
  path: string;
  directoryEntry?: string;
  line?: number | undefined;
  /** The last line of a range (`a.cs:12-20`): the viewer marks them all. */
  endLine?: number | undefined;
  column?: number | undefined;
  /** Where a relative name starts, when not the project folder (a tool call's working directory). */
  cwd?: string | undefined;
  nested?: boolean;
  allowDirectory?: boolean;
  offerCopy?: boolean;
  showIcon?: boolean;
  /** Unified inline link skinning ("file" | "folder"); auto-enabled when showIcon is set. */
  refKind?: "file" | "folder";
  className?: string;
  fallback?: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  const ctx = useFileLinks();
  const checked = useExistingPath(ctx?.link ?? null, { workspaceId: ctx?.cwd ? null : ctx?.workspaceId ?? null, cwd: cwd ?? ctx?.cwd }, ctx && !ctx.remote ? path : null);
  // A remote session's files are on its own computer: this one cannot tell whether they exist (a click fetches it).
  const found = ctx?.remote ? { path, dir: false } : checked;
  if (!ctx || !found || (found.dir && !allowDirectory)) return <>{fallback ?? children}</>;
  const range = !!line && !!endLine && endLine > line;
  const target: PreviewTarget = found.dir
    ? { file: { path: found.path }, dir: true }
    : { file: { path: found.path }, ...(line ? { line, ...(range ? { endLine } : {}) } : {}), ...(line && column ? { column } : {}), ...(ctx.remote && cwd ? { cwd } : {}) };
  const where = `${found.path}${target.line ? `:${target.line}${target.endLine ? `-${target.endLine}` : target.column ? `:${target.column}` : ""}` : ""}`;
  const openHint = found.dir ? "点击在资源管理器中打开" : `点击在查看器里打开${ctx.vscode ? " · Ctrl+点击用 VS Code 打开" : ""}`;
  const open = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!found.dir && (e.ctrlKey || e.metaKey)) ctx.editor(target);
    else ctx.open(target);
  };
  const effectiveRefKind = refKind ?? (showIcon ? (found.dir ? "folder" : "file") : undefined);
  const props = {
    ...(!ctx.remote && botSurface(() => ({ kind: "file", title: fileName(found.path), text: where, hint: found.dir ? "松手引用目录路径" : "松手引用文件路径" }))),
    className: `file-link${effectiveRefKind ? " amo-ref" : ""}${className ? ` ${className}` : ""}`,
    role: "link",
    "data-testid": testId,
    "data-file-link": "",
    "data-path": found.path,
    ...(effectiveRefKind ? { "data-ref-kind": effectiveRefKind, "data-ref-tag": effectiveRefKind === "folder" ? "目录" : "文件" } : {}),
    title: `${directoryEntry ? worktreeTitle(directoryEntry, where) : where}\n${openHint} · 右键更多`,
    onClick: open,
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      ctx.menu(e, target);
    },
  };
  const content = (
    <>
      {showIcon && (found.dir ? <IconFolderSolid /> : <IconFileSolid />)}
      {children}
    </>
  );
  return nested ? (
    <span {...props}>{content}</span>
  ) : (<>
    <a
      {...props}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter") open(e);
      }}
    >
      {content}
    </a>
    {offerCopy && !ctx.remote && !found.dir && !!window.amo?.copyFile && (
      <button type="button" className="file-link-copy" aria-label={`复制源文件 ${fileName(found.path)}`}
        title={`复制源文件，随后在其他应用中按 Ctrl+V 粘贴\n${found.path}`}
        onClick={e => { e.stopPropagation(); copySource(found.path); }}>
        <IconCopy />
      </button>
    )}
  </>);
}

function CommitMention({ target, children, fallback }: MarkdownFileLinkProps) {
  const ctx = useFileLinks();
  const workspaceId = ctx?.workspaceId;
  const commit = target.toLowerCase();
  const exists = useExistingCommit(ctx?.link, workspaceId, commit);
  const drag = botSurface(() => commitMaterial(target, ctx?.cwd));
  if (!workspaceId || !exists) return <span {...drag}>{fallback}</span>;
  return <a role="link" tabIndex={0} {...drag} className="file-link md-link" title="在 Reviewer 中查看提交" onKeyDown={e => { if (e.key === "Enter") e.currentTarget.click(); }} onClick={e => {
    e.stopPropagation();
    openReview({ workspaceId, commit, ...(ctx?.cwd && ctx.sessionId ? { worktreeSessionId: ctx.sessionId } : {}) });
  }}>{children}</a>;
}

function ChatImage({ ctx, path, alt, fallback }: { ctx: FileLinksValue; path: string; alt: string; fallback: ReactNode }) {
  const found = useExistingPath(ctx.link, { workspaceId: ctx.cwd ? null : ctx.workspaceId, cwd: ctx.cwd }, path);
  const [broken, setBroken] = useState(false);
  if (!found || found.dir || broken) return <>{fallback}</>;
  return (
    <FileLink path={found.path} className="chat-image" fallback={fallback}>
      <img loading="lazy" data-testid="md-image" src={rawFileUrl(ctx.link, { path: found.path })} alt={alt || fileName(path)} onError={() => setBroken(true)} />
    </FileLink>
  );
}

function MentionLink({ kind, target, children, fallback }: MarkdownFileLinkProps) {
  const ctx = useFileLinks();
  if (kind === "image") {
    const path = parseLinkTarget(target)?.path;
    if (!ctx || ctx.remote || !path || !/\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(path)) return <>{fallback}</>;
    return <ChatImage key={path} ctx={ctx} path={path} alt={String(children ?? "")} fallback={fallback} />;
  }
  if (ctx?.remote && kind === "path") return <>{fallback}</>;
  if (kind !== "link" && !ctx?.remote && isCommitRef(target.toLowerCase()) && /[a-f]/i.test(target) && /\d/.test(target)) {
    return <CommitMention kind={kind} target={target} fallback={fallback}>{children}</CommitMention>;
  }
  const mention = kind === "link" ? parseLinkTarget(target) : parseInlinePath(target);
  if (!mention) return <>{fallback}</>;
  const physical = mention.line ? undefined : ctx?.worktreeLocations?.get(worktreeKey(mention.path));
  const pathLabel = kind !== "link" || typeof children === "string" && worktreeKey(children) === worktreeKey(mention.path);
  return (
    <FileLink path={physical ?? mention.path} directoryEntry={physical ? mention.path : undefined} line={mention.line} endLine={mention.endLine} column={mention.column} allowDirectory={!mention.line} offerCopy={kind === "link"} showIcon fallback={fallback} className={kind === "code" ? "file-link-code" : "md-link"}>
      {physical && pathLabel ? kind === "code" ? <code className="md-code">{physical}</code> : physical : children}
    </FileLink>
  );
}
