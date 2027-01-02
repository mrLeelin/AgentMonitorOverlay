// Git Review (stage 11, S11-D): a project's changes as git sees them, line comments on them, and the summary message
// that sends the comments to a session. Shared by the Host (git, storage, sending) and the UI (views, preview).
import type { FileDiff, Id } from "./entities.js";
import type { ReviewBoardRoutes } from "./review-board.js";

/**
 * What a review compares:
 * - `working`: the working tree (staged, unstaged and untracked) against HEAD;
 * - `branch`: everything this branch changes: the working tree against the merge base with the default branch;
 * - `staged`: the index against HEAD.
 */
export type GitRange = "working" | "branch" | "staged";

export const GIT_RANGES: readonly { id: GitRange; label: string; hint: string }[] = [
  { id: "working", label: "工作区改动", hint: "暂存、未暂存和新文件，对比 HEAD" },
  { id: "branch", label: "本分支全部", hint: "本分支的提交加上工作区改动，对比和默认分支的合并基点" },
  { id: "staged", label: "已暂存", hint: "只看暂存区，对比 HEAD" },
];

export const isGitRange = (v: unknown): v is GitRange => GIT_RANGES.some((r) => r.id === v);

/**
 * Where a comment was written: a range of Git Review, or `file` (stage 14, S14-A): the viewer's 文件 mode, the file as
 * it is now, no diff; its lines are the file's (they show as new-side lines in Review too).
 */
export type GitCommentRange = GitRange | "file";


/** How a branch-range review compares against the chosen base ref: its fork point (`merge-base`) or its tip commit (`direct`). */
export type GitBaseMode = "merge-base" | "direct";

export const isGitBaseMode = (v: unknown): v is GitBaseMode => v === "merge-base" || v === "direct";

/** A project folder as git sees it. Paths in a review are relative to the project folder, which may sit inside the repository. */
export interface GitStatus {
  repo: boolean;
  /** Why there is nothing to review when `repo` is false ("不是 git 仓库", git missing…). */
  reason?: string;
  /** The repository's top folder, as git prints it. */
  root?: string;
  /** Current branch; null when HEAD is detached. */
  branch: string | null;
  /** HEAD's commit; null in a repository without commits. */
  head: string | null;
  /** The branch's upstream (e.g. `origin/feature`), if it has one. */
  upstream: string | null;
  /** The default branch `branch` compares with: origin/HEAD, else main or master (or the chosen base branch). */
  base: string | null;
  /** Where this branch left `base` (or the chosen base's tip in `direct` mode); null without a base or commits. */
  mergeBase: string | null;
  /** Whether `mergeBase` is the merge-base with `base` or `base`'s tip commit directly (when a custom base was chosen). */
  baseMode?: GitBaseMode;
}

export type GitFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface GitChangedFile {
  /** Path relative to the project folder, with forward slashes. */
  path: string;
  /** Renames: where it came from. */
  oldPath?: string;
  status: GitFileStatus;
  /** A new file git does not track yet. */
  untracked?: boolean;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** git's empty tree: what a repository without commits is compared with. */
export const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The commit (or tree) a range compares with: HEAD, or the merge base for `branch`. */
export function rangeBase(range: GitRange, status: GitStatus): string {
  const head = status.head ?? GIT_EMPTY_TREE;
  return range === "branch" ? (status.mergeBase ?? head) : head;
}

/** A full object id (SHA-1 or SHA-256), as `?base=` takes it. */
export const isObjectId = (v: unknown): v is string => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);

export interface GitChanges {
  status: GitStatus;
  range: GitRange;
  files: GitChangedFile[];
  /** More files changed than are listed. */
  truncated: boolean;
}

export type GitDiffLineKind = "context" | "add" | "del";

/** One line of a file diff: unchanged lines carry both numbers, added lines only the new one, deleted ones the old. */
export interface GitDiffLine {
  kind: GitDiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/** A block of `lines` around changes ("只看改动"): `[start, end)` indexes, and the @@ numbers it covers. */
export interface GitDiffHunk {
  start: number;
  end: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface GitFileDiff {
  images?: { before?: string; after?: string };
  /** The range of a working-tree diff; a commit's diff (`commit` set) says `working` and means nothing by it. */
  range: GitRange;
  /** A commit's diff (S13-B): the commit's full id. */
  commit?: string;
  path: string;
  oldPath?: string;
  binary: boolean;
  /** Too large to show; `lines` is empty. */
  tooLarge: boolean;
  /** The whole new file, each line unchanged or added, with deleted lines where they were ("完整文件"). */
  lines: GitDiffLine[];
  /** The changes with a few lines around them ("只看改动"). */
  hunks: GitDiffHunk[];
}

/** Lines of context kept around changes in "只看改动". */
export const DIFF_CONTEXT = 3;

/** Groups the changed lines of a full-file diff into hunks with `context` unchanged lines around them. */
export function diffHunks(lines: readonly GitDiffLine[], context = DIFF_CONTEXT): GitDiffHunk[] {
  const spans: { start: number; end: number }[] = [];
  lines.forEach((l, i) => {
    if (l.kind === "context") return;
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length, i + context + 1);
    const last = spans.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  });
  return spans.map(({ start, end }) => {
    const part = lines.slice(start, end);
    const oldCount = part.filter((l) => l.oldLine !== null).length;
    const newCount = part.filter((l) => l.newLine !== null).length;
    // As in unified diff headers: an empty side names the line before it.
    const before = (pick: (l: GitDiffLine) => number | null) => {
      for (let i = start - 1; i >= 0; i--) {
        const n = pick(lines[i]!);
        if (n !== null) return n;
      }
      return 0;
    };
    const oldStart = part.find((l) => l.oldLine !== null)?.oldLine ?? before((l) => l.oldLine);
    const newStart = part.find((l) => l.newLine !== null)?.newLine ?? before((l) => l.newLine);
    return { start, end, oldStart, oldCount, newStart, newCount };
  });
}

/** Which version a commented line belongs to: the new file, or the old one for deleted lines. */
export type GitLineSide = "new" | "old";

/** A comment on one line of a reviewed file. Drafts can be edited; sending freezes them. */
export interface GitReviewComment {
  id: Id;
  workspaceId: Id;
  /** The session's checkout directory, when the comment belongs to a separate worktree. */
  worktree?: string;
  /** The range it was written in (old-side line numbers depend on it); `file` in the viewer (always new side). */
  range: GitCommentRange;
  path: string;
  side: GitLineSide;
  line: number;
  /** The line as it was when commented. */
  lineText: string;
  note: string;
  state: "draft" | "sent";
  /** The session it was sent to. */
  sessionId: Id | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
  /** Written on the file as shown rendered (Markdown, HTML) rather than on a line; `line` is where it starts in the source, best guess. */
  passage?: GitCommentPassage;
}

/**
 * 渲染批注 (2026-10-28): a passage of a file shown rendered in the viewer — Markdown, or HTML in its frame. Its words and
 * up to PASSAGE_CONTEXT characters on each side, as read on screen with whitespace runs as one space; found again by
 * those, so it survives the file being regenerated as long as the words are still there.
 */
export interface GitCommentPassage {
  quote: string;
  prefix: string;
  suffix: string;
  /** Possible source in this project. Finding a file does not establish how the HTML was built. */
  source?: string;
  /** 位置批注 (2026-10-28): a place on an HTML page rather than words; the passage is then the words nearest to it (maybe none). */
  point?: GitCommentPoint;
}

/**
 * A place on an HTML page, right-clicked: the element there and the point inside its box. Found again by the element's
 * id, then its path checked against its text, then the words near it; the comment's `line` is the element's line in
 * the HTML source (the nearest one the source has: a script may have made it).
 */
export interface GitCommentPoint {
  /** Where it is in words, for the reader: the headings it is under, then the element (`「3 风险」 › 表格第 2 行第 1 列「延期」`). */
  where: string;
  /** From <body> down, tag:nth-of-type (`main:1>table:1>tbody:1>tr:2>td:1`). */
  path: string;
  id?: string;
  /** The start of the element's text, to tell it is the same one. */
  text: string;
  /** The point inside the element's box, 0–1 from its left and top. */
  x: number;
  y: number;
}

export const PASSAGE_CONTEXT = 24;

export interface NewGitReviewComment {
  range: GitCommentRange;
  path: string;
  side: GitLineSide;
  line: number;
  lineText: string;
  note: string;
  passage?: GitCommentPassage;
}

/** Longest line kept in the summary message; the rest is elided. */
export const GIT_REVIEW_LINE_LIMIT = 300;

/** Where a comment points, as the message names it: `path:line`, or the old line of a deleted one. */
export const commentWhere = (c: Pick<GitReviewComment, "path" | "side" | "line">): string =>
  c.side === "old" ? `${c.path}（旧版第 ${c.line} 行，已删除）` : `${c.path}:${c.line}`;

/** Comments in message order: by file, then by line (new-side lines first where both sides share a number). */
export function sortComments<T extends Pick<GitReviewComment, "path" | "side" | "line" | "createdAt">>(comments: readonly T[]): T[] {
  return [...comments].sort(
    (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line || (a.side === b.side ? 0 : a.side === "new" ? -1 : 1) || a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * The user message that sends Git Review comments to a session, grouped by file. Shared by Host (sending) and UI
 * (preview). `project` names the reviewed project.
 */
export function composeGitReviewMessage(
  comments: ReadonlyArray<Pick<GitReviewComment, "path" | "side" | "line" | "lineText" | "note" | "createdAt"> & { range?: GitCommentRange; passage?: GitCommentPassage | undefined }>,
  project?: string,
): string {
  const files = new Map<string, typeof comments[number][]>();
  for (const c of sortComments(comments)) files.set(c.path, [...(files.get(c.path) ?? []), c]);
  const parts = [...files].map(([path, list]) => {
    const body = list.map((c) => {
      const raw = (c.passage?.quote ?? c.lineText).replace(/\s+$/, "");
      const text = raw.length > GIT_REVIEW_LINE_LIMIT ? `${raw.slice(0, GIT_REVIEW_LINE_LIMIT)}…` : raw;
      const point = c.passage?.point;
      const where = point ? `${c.path}:${c.line}（位置批注：${point.where}）` : c.passage ? `${c.path}（渲染后的段落，源码约第 ${c.line} 行）` : commentWhere(c);
      return `${where}\n> ${text || (point ? "（附近没有文字）" : "（空行）")}\n${c.note.trim()}`;
    });
    // A matching filename or footer link is only a clue. Keep the person's request in the note itself.
    const sources = new Set(list.flatMap(c => c.passage?.source ? [c.passage.source] : []));
    const from = [...sources].map(path => `候选来源（生成关系未核实） \`${path}\`\n\n`).join("");
    // 位置批注 (2026-10-28): what its line and quote are.
    const points = list.some((c) => c.passage?.point)
      ? "位置批注标在页面上的某一处：行号是那里的元素在这份 HTML 源码里的行（脚本生成的元素取最近的上层元素），`>` 后是离它最近的文字。\n\n"
      : "";
    return `### ${path}\n\n${from}${points}${body.join("\n\n")}`;
  });
  // Only comments written in the viewer's 文件 mode (S14-A): they are on files, not on changes.
  if (comments.length && comments.every((c) => c.range === "file")) {
    const files = project ? `「${project}」的文件` : "文件";
    return `文件批注：我看了${files}，有 ${comments.length} 条批注。\n\n${parts.join("\n\n")}`;
  }
  const where = project ? `「${project}」的改动` : "改动";
  return `Git Review 批注：我看了${where}，有 ${comments.length} 条批注。\n\n${parts.join("\n\n")}`;
}

// ---- commit history (stage 13, S13-B): the branch's commits, and one commit's changes in a window of its own ------

/** A commit of the branch's history. */
export interface GitCommit {
  /** Full id. */
  sha: string;
  /** Full ids; the first is what the commit's changes are shown against (none for a root commit). */
  parents: string[];
  author: string;
  email: string;
  /** Author date, ISO 8601. */
  date: string;
  /** First line of the message. */
  subject: string;
}

/** Commits listed at most (newest first). */
export const GIT_LOG_MAX = 500;

/** One local or remote branch of the repository, for choosing a base branch in Git Review. */
export interface GitBranchRef {
  /** Short branch name (`main`, `origin/main`, `Feature/Lin/MergeGame`). */
  name: string;
  kind: "local" | "remote";
  /** Full commit id the branch currently points to. */
  sha: string;
  /** Tip commit date, ISO 8601. */
  date: string;
  /** First line of the tip commit message. */
  subject: string;
  /** True for the currently checked-out local branch. */
  current: boolean;
}

/** Branches listed at most for the base-branch picker (newest committer date first). */
export const GIT_BRANCHES_MAX = 500;

/** Local and remote branches of a repository, for switching the comparison base in Git Review. */
export interface GitBranches {
  /** Current branch name, or null when HEAD is detached. */
  current: string | null;
  /** The default base branch auto-detected for `本分支全部`, if any. */
  defaultBase: string | null;
  branches: GitBranchRef[];
  /** More branches exist than listed. */
  truncated: boolean;
}

/** HEAD's history, newest first; only the commits that touch the project folder when it sits inside a larger repository. */
export interface GitLog {
  branch: string | null;
  head: string | null;
  commits: GitCommit[];
  /** More commits than listed. */
  truncated: boolean;
}

/** A commit as a window address or a query names it: 7 to 64 hex digits (abbreviated or full). */
export const isCommitRef = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{7,64}$/.test(v);

/**
 * 外部打开 Review (2026-10-18): what another tool asks the open Studio to show. `path` (the project's folder; registered
 * when new) or `workspaceId`; then nothing (the uncommitted changes), `base` (the working tree against it), `commit`
 * (with or without `base`), or `range` (`A..B`, `A...B`). Refs may be branch names, tags, `HEAD~2` or ids.
 */
export interface ReviewOpenRequest {
  path?: string;
  workspaceId?: string;
  base?: string;
  commit?: string;
  range?: string;
  /** `changes` (default): Git Review; `file`: the current file in the viewer, including files without changes. */
  mode?: "changes" | "file";
  /** The file to select: absolute, or relative to the project. Required in `file` mode. */
  file?: string;
  /** 1-based line or range to reveal in `file` mode. */
  line?: number;
  endLine?: number;
  /** Where 发回 sends the comments. */
  sessionId?: string;
}

/** What the review window opens on, refs resolved to full ids. */
export interface ReviewOpenTarget {
  workspaceId: string;
  /** Open without activating the window when requested by an agent. */
  background?: boolean;
  sessionId?: string;
  commit?: string;
  base?: string;
  /** How the caller named the base ("master", "v1.2 的分叉点"). */
  baseLabel?: string;
  file?: string;
  mode?: "changes" | "file";
  line?: number;
  endLine?: number;
  /** 远程 Reviewer (2026-11-02), on B: the project is this remote task's, on the computer it runs on. */
  remote?: string;
}

/** The open request was validated and sent to the workbench; this is not a human review/approval or window acknowledgement. */
export interface ReviewOpenResult {
  target: ReviewOpenTarget;
  /** The folder was not a project yet and was registered. */
  workspaceAdded: boolean;
}

/** One commit's changed files, against its first parent (git's empty tree for a root commit) or a given base. */
export interface GitCommitChanges {
  commit: GitCommit;
  /** What the files are compared with: the first parent, or the empty tree. */
  base: string;
  files: GitChangedFile[];
  truncated: boolean;
}

// ---- Session / task scoped Git net changes (2026-12-22) --------------------------------------------------------

/** Which recorded edits define the file list: the active session alone, or all same-directory sessions of its task. */
export type SessionChangesScope = "session" | "task";

/** Which Git baseline to compare the touched files against: current HEAD (`working`) or the recorded starting HEAD (`since-start`). */
export type SessionGitRange = "working" | "since-start";

export const isSessionChangesScope = (v: unknown): v is SessionChangesScope => v === "session" || v === "task";
export const isSessionGitRange = (v: unknown): v is SessionGitRange => v === "working" || v === "since-start";

export interface SessionChangeScript {
  id: string;
  sessionId: Id;
  createdAt: string;
  command: string;
  result?: "changed" | "unchanged" | "conflict" | "unavailable";
}

export interface SessionChangeFile {
  /** Path relative to the session/workspace root (forward slashes), or original path when `outsideRoot` is true. */
  path: string;
  /** Recorded patches and script leads from this session/task (for "编辑过程" view and non-Git fallback). */
  recorded: {
    change: "add" | "delete" | "update";
    added: number;
    removed: number;
    edits: number;
    patches: FileDiff[];
    scripts: SessionChangeScript[];
  };
  /** Git net change for this file in the effective range, when inside a Git repo and currently changed. */
  git?: GitChangedFile;
  /** Inside the Git repo and recorded as touched, but currently has no net diff in the effective Git range (committed or reverted). */
  gitClean?: boolean;
  /** Outside the session/workspace root (e.g. a temp script path), so Git diff does not apply. */
  outsideRoot?: boolean;
  /** True when the entry comes only from unconfirmed script leads (conflict/unavailable/inferred) or has an ambiguous Git match. */
  unconfirmed?: boolean;
  /** Optional explanation when Git matching was skipped due to path ambiguity (e.g. renamed path recreated). */
  ambiguityNote?: string;
  /** Titles of other tasks in the same working tree that also recorded edits to this file. */
  otherTasks?: string[];
  /** Sessions within the active scope that touched this file. */
  sessionIds: Id[];
}

export interface SessionChangesResponse {
  sessionId: Id;
  taskId: Id | null;
  workspaceId: Id;
  /** Effective working directory used for Git reads. */
  root: string;
  /** Set when the session runs in its own worktree (`session.cwd`), for passing `?worktree=` to Git diff/comment routes. */
  worktreeSessionId?: Id;
  scope: SessionChangesScope;
  /** Number of local sessions of this task sharing the same working directory. */
  taskSessionCount: number;
  gitRange: SessionGitRange;
  gitStatus: GitStatus;
  /** Valid starting commit SHA (or GIT_EMPTY_TREE for a repo started with no commits) for the active scope, or null when unavailable/invalid. */
  baseCommit: string | null;
  /** How `baseCommit` was resolved: a commit SHA, an empty-repo starting baseline, or unavailable/incomplete. */
  baseState?: "commit" | "empty-repo" | "missing";
  /** Commit SHA passed as `?base=` to `GET /api/workspaces/:id/git/diff` (null outside a Git repo). */
  diffBase: string | null;
  /** Git range passed as `?range=` to `GET /api/workspaces/:id/git/diff`. */
  diffRange: GitRange;
  files: SessionChangeFile[];
}

// ---- Host routes (declared here, part of api.ts's HostRoutes) --------------------------------------------------

/**
 * Git Review (S11-D). Paths are relative to the project folder; `?range=` is a GitRange (`working` by default). A
 * folder that is not a git repository answers with `repo: false`, not an error.
 */
/** Local Git reads and comment list/add/copy accept `?worktree=<session id>` to use that session's checkout. */
export interface GitReviewRoutes extends ReviewBoardRoutes {
  /** Session or task touched files paired with their Git net diff status and recorded edit history. */
  "GET /api/sessions/:id/changes": { req: void; res: SessionChangesResponse };
  "GET /api/workspaces/:id/git/status": { req: void; res: GitStatus };
  /** Changed files of a range, sorted by path. */
  "GET /api/workspaces/:id/git/changes": { req: void; res: GitChanges };
  /**
   * One file's diff in a range: `?path=` (and `?oldPath=` for renames). What the list already knows saves git calls:
   * `?base=` is the commit it compared with (rangeBase), `?untracked=1|0` whether git tracks the file.
   */
  "GET /api/workspaces/:id/git/diff": { req: void; res: GitFileDiff };
  /** Line comments of the project, drafts and sent, oldest first. */
  "GET /api/workspaces/:id/review-comments": { req: void; res: GitReviewComment[] };
  "POST /api/workspaces/:id/review-comments": { req: NewGitReviewComment; res: GitReviewComment };
  /** Drafts only (409 once sent). */
  "PATCH /api/review-comments/:id": { req: { note: string }; res: GitReviewComment };
  "DELETE /api/review-comments/:id": { req: void; res: { ok: true } };
  /**
   * 复制注释 (2026-10-23, in place of 发给会话): the drafts (all, or `ids`) as one text grouped by file — what was sent to
   * a session before — for the person to paste; they are marked sent (no session).
   */
  "POST /api/workspaces/:id/review-comments/copy": {
    req: { ids?: Id[] };
    res: { text: string; sent: GitReviewComment[] };
  };
  /** Sends the drafts (all, or `ids`) to a session as one message grouped by file, then marks them sent. */
  "POST /api/workspaces/:id/review-comments/send": {
    req: { sessionId: Id; ids?: Id[] };
    res: { mode: "start" | "steer" | "queue"; sent: GitReviewComment[] };
  };
  // Commit history (stage 13, S13-B): the branch's commits and one commit's changes, read-only.
  /** Local and remote branches, for picking a comparison base in Git Review. */
  "GET /api/workspaces/:id/git/branches": { req: void; res: GitBranches };
  /** HEAD's history, newest first; `?limit=` (default and most GIT_LOG_MAX). */
  "GET /api/workspaces/:id/git/log": { req: void; res: GitLog };
  /** One commit's changed files against its first parent: `?sha=` (7 to 64 hex digits). */
  "GET /api/workspaces/:id/git/commit": { req: void; res: GitCommitChanges };
  "POST /api/review/open": { req: ReviewOpenRequest; res: ReviewOpenResult };
  /** One file of a commit: `?sha=` and `?base=` (full ids, from the commit's listing), `?path=` (and `?oldPath=`). One git call. */
  "GET /api/workspaces/:id/git/commit-diff": { req: void; res: GitFileDiff };
}
