import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, Columns2, FileCode2, GitPullRequest, RefreshCw, Rows3 } from "lucide-react";
import { composeGitReviewMessage, isCommitRef, isObjectId, rangeBase, type FileDiff, type GitChangedFile, type GitFileDiff, type GitReviewComment, type Task, type TaskResult, type TaskWorktreeEvidence } from "@amo-studio/protocol";
import { groupRecordedChanges } from "../files/changes.js";
import { recordedDiffRows, turnDiff } from "../gitreview/turnDiff.js";
import { call, copyText, loadState, type HostLink } from "../host/client.js";
import { formalCommitFiles, projectDeliveryFiles } from "../teamtasks/planeDeliveryFiles.js";
import { commentsChanged, useReviewComments } from "../gitreview/comments.js";
import { DiffView } from "../gitreview/DiffView.js";
import { dropDraft, editDraftKey, newDraftKey } from "../gitreview/drafts.js";
import { diffRows, draftCounts, placeComments } from "../gitreview/logic.js";
import { openReview } from "../gitreview/open.js";
import { revealRow } from "../gitreview/reveal.js";
import { useDiffTokens, useRecordedTokens } from "../gitreview/tokens.js";
import { showToast } from "../lib/toast.js";

interface Scope {
  link: HostLink;
  workspaceId: string;
  worktree?: string;
  commit?: string;
  base?: string;
  /** 仓库相对路径。空清单仍为空，不能退化为展示全部差异。 */
  filter?: { paths: string[]; project?: string };
  recorded?: { taskId: string; resultId: string };
}
interface Listing { files: GitChangedFile[]; base: string; sha?: string; truncated: boolean; root?: string; patches?: Map<string,FileDiff[]> }
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function recordedReview(tree?: TaskWorktreeEvidence) {
  return tree && isObjectId(tree.baseCommit) && isCommitRef(tree.headCommit) && tree.baseCommit !== tree.headCommit
    ? { commit: tree.headCommit, base: tree.baseCommit } : null;
}

// 冻结提交和实时工作区分别读取。读取提交失败时不能悄悄拿当前改动替代。
async function listFiles({ link, workspaceId: id, worktree, base, commit, filter, recorded }: Scope): Promise<Listing> {
  if (recorded) {
    // 项目原目录可能同时有别的工作，只能展示该版会话实际记录的补丁。
    const edits = await call(link, "GET /api/team-board/local/:id/bot/review-files/:resultId",
      { id: recorded.taskId, resultId: recorded.resultId }, undefined, { workspace: id });
    const groups = groupRecordedChanges(edits);
    return {
      base: "", truncated: false, patches: new Map(groups.map(g => [g.path,g.patches])),
      files: groups.map(g => ({ path: g.path, additions: g.added, deletions: g.removed, binary: false,
        status: g.change === "add" ? "added" : g.change === "delete" ? "deleted" : "modified" })),
    };
  }
  if (commit && base) {
    const data = await call(link, "GET /api/workspaces/:id/git/commit", { id }, undefined, { ...(worktree ? {worktree} : {}), base, sha: commit });
    if (data.base !== base || !data.commit.sha.startsWith(commit)) throw new Error("提交范围与交付记录不一致。");
    let files = data.files;
    if (filter) {
      const status = await call(link,"GET /api/workspaces/:id/git/status",{id});
      const project = filter.project ?? (await loadState(link)).workspaces.find(w => w.id === id)?.path;
      if (!status.root || !project) throw new Error("无法确认项目目录，暂不显示文件差异。");
      files = formalCommitFiles(files,projectDeliveryFiles(status.root,project,filter.paths));
    }
    return { files, base: data.base, sha: data.commit.sha, truncated: data.truncated };
  }
  if (commit || base || filter) throw new Error("缺少交付提交范围。");
  const data = await call(link, "GET /api/workspaces/:id/git/changes", { id }, undefined, { ...(worktree ? { worktree } : {}), range: "working" });
  if (!data.status.repo) throw new Error(data.status.reason || "当前工作区没有 Git 仓库。");
  return { files: data.files, base: rangeBase("working", data.status), truncated: data.truncated, root: data.status.root };
}

async function loadFile({ link, workspaceId: id, worktree }: Scope, listing: Listing, file: GitChangedFile) {
  const query = { ...(worktree ? { worktree } : {}), base: listing.base, path: file.path, ...(file.oldPath ? { oldPath: file.oldPath } : {}) };
  const data = listing.sha
    ? await call(link, "GET /api/workspaces/:id/git/commit-diff", { id }, undefined, { ...query, sha: listing.sha })
    : await call(link, "GET /api/workspaces/:id/git/diff", { id }, undefined, { ...query, range: "working", untracked: file.untracked ? "1" : "0", ...(listing.root ? { expectedRoot: listing.root } : {}) });
  if (data.path !== file.path || data.commit !== listing.sha) throw new Error("文件版本已变化，请刷新后查看。");
  return data;
}

export function DeliveryGitReview({ result, tasks, link, active, current, children }: {
  result: TaskResult; tasks: readonly Task[]; link: HostLink; active: boolean; current: boolean; children: ReactNode;
}) {
  const trees = result.worktrees ?? [];
  const [index, setIndex] = useState(() => Math.max(0, trees.findIndex(tree => !!recordedReview(tree))));
  const [live, setLive] = useState(false);
  const [basis, setBasis] = useState(false);
  const [visited, setVisited] = useState(active);
  const [session, setSession] = useState<{ worktree?: string }>();
  const [problem, setProblem] = useState("");
  const [resolving, setResolving] = useState(false);
  const [epoch, bump] = useState(0);
  useEffect(() => { if (active) setVisited(true); }, [active]);
  if (!active && !visited) return children;
  const tree = trees[index];
  const owner = tasks.find(task => task.id === (tree?.taskId ?? result.taskId));
  const workspaceId = tree?.workspaceId ?? (!tree ? result.submissionBasis?.workspaceId : undefined) ?? owner?.workspaceId;
  const worktree = tree?.sessionId ?? session?.worktree;
  const recorded = recordedReview(tree);
  const allowLive = current && !!workspaceId && !!(tree?.sessionId ?? result.sessionId) && !owner?.remote && !owner?.archivedAt;
  const working = live && allowLive;
  const target = working ? null : recorded;
  const ready = workspaceId && (working || (target && worktree));
  async function toggleWorking() {
    setProblem("");
    // 无检出记录的普通任务可能直接在主项目运行。只有会话确认了项目和任务，才能省略 worktree 参数。
    if (!tree && !working) {
      setResolving(true);
      try {
        const meta = await call(link, "GET /api/sessions/:id/changes", { id: result.sessionId }, undefined, { scope: "session", gitRange: "working" });
        if (meta.sessionId !== result.sessionId || meta.workspaceId !== workspaceId || meta.taskId !== result.taskId) throw new Error("交付会话与当前项目或任务不一致。");
        setSession(meta.worktreeSessionId ? { worktree: meta.worktreeSessionId } : {});
      } catch (e) { setProblem(message(e)); return; }
      finally { setResolving(false); }
    }
    setBasis(false);
    setLive(!working);
  }
  return <section className="delivery-git" aria-label="Git Review">
    <div className="delivery-git-top"><strong><GitPullRequest size={16} aria-hidden="true" />Git Review</strong>
      {trees.length > 1 && <select className="field" aria-label="选择交付工作树" value={index} onChange={e => { setLive(false); setBasis(false); setIndex(Number(e.target.value)); }}>
        {trees.map((t,i) => <option key={i} value={i}>{t.title || t.cwd}</option>)}
      </select>}
      {target && <span className="delivery-range">提交时 · {target.base.slice(0,8)} → {target.commit.slice(0,8)} · 只读</span>}
      {working && <span className="delivery-range">当前工作区 · 全部未提交改动，可能包含其他任务</span>}
      <div className="delivery-git-tools">
        {ready && <button type="button" className="btn-ghost small" aria-expanded={basis} onClick={() => setBasis(!basis)}>{basis ? "返回差异" : "查看交付依据"}</button>}
        {allowLive && <button type="button" className="btn-ghost small" disabled={resolving} onClick={() => void toggleWorking()}>{resolving ? "核对会话中…" : working ? "返回交付记录" : "Review 当前工作区"}</button>}
        {ready && <>
          <button type="button" className="btn-ghost small" aria-label="刷新代码差异" onClick={() => bump(n => n + 1)}><RefreshCw size={14}/></button>
          <button type="button" className="btn-ghost small" onClick={() => openReview({ workspaceId, ...(worktree ? { worktreeSessionId: worktree } : {}), ...(target ?? { sessionId: tree?.sessionId ?? result.sessionId }) })}>打开 Reviewer <ArrowUpRight size={14}/></button>
        </>}
      </div>
    </div>
    {problem && <p role="alert" className="delivery-empty">{problem}</p>}
    {ready ? <div hidden={basis}><ReviewFiles key={JSON.stringify([workspaceId, worktree, target, epoch])} link={link} workspaceId={workspaceId} worktree={worktree} {...target} /></div>
      : <p className="delivery-empty">{!tree ? "本版未记录工作树或文件改动。" :
        tree.workingTreeDirty ? "提交时含未提交内容，交付记录未保存可对照的提交范围。" :
        tree.headCommit && tree.baseCommit === tree.headCommit ? "本版没有提交之间的代码差异。" : "本版未记录可读取的提交范围。"}</p>}
    {target && tree?.workingTreeDirty && <p className="delivery-empty">提交差异不含当时未提交的改动，请一并核对本版交付证据。</p>}
    {(!ready || basis) && children}
  </section>;
}

export function ReviewFiles(scope: Scope) {
  const { link, workspaceId, worktree, commit, base } = scope;
  const [listing, setListing] = useState<Listing>();
  const [error, setError] = useState("");
  const [path, setPath] = useState("");
  const [split, setSplit] = useState(false);
  const { filter, recorded } = scope;
  const [seen, setSeen] = useState<Set<string>>(new Set());
  const comments = useReviewComments(link, workspaceId, !commit && !recorded, worktree);
  useEffect(() => {
    let live = true;
    listFiles({ link, workspaceId, worktree, commit, base, filter, recorded }).then(data => { if (live) setListing(data); }, e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [link, workspaceId, worktree, commit, base, filter, recorded]);
  const files = listing?.files;
  const file = files?.find(f => f.path === path) ?? files?.[0];
  if (error) return <p className="delivery-empty" role="alert">无法读取改动 · {error}</p>;
  if (!listing || !files) return <p className="delivery-empty" role="status">正在读取文件列表…</p>;
  if (!file) return <p className="delivery-empty">{recorded ? "这份专题交付没有已记录的文件改动。" : listing.truncated ? "文件列表已截断，当前范围没有可显示的文件。" : filter ? "本组在项目内没有可显示的文件差异。" : commit ? "这两个提交之间没有文件改动。" : "当前工作区没有未提交改动。"}</p>;
  const counts = draftCounts(comments);
  const checked = seen.has(file.path);
  const paths = new Set(files.map(f => f.path));
  const drafts = comments.filter(c => c.state === "draft" && c.range === "working" && paths.has(c.path));
  return <>
    <div className="delivery-git-grid">
      <nav aria-label="变更文件" className="delivery-paths">
        <div>变更文件 · {files.length} <span>已查看 {seen.size} / {files.length}</span></div>
        {listing.truncated && <p className="side-note">文件过多，仅展示前 {files.length} 个。</p>}
        {files.map(f => <button type="button" key={f.path} aria-current={file.path === f.path ? "true" : undefined} title={f.path} onClick={() => setPath(f.path)}>
          {seen.has(f.path) ? <Check size={15} aria-label="已查看"/> : <FileCode2 size={15} aria-hidden="true"/>}
          <span>{f.path}</span>{counts.has(f.path) && <small>{counts.get(f.path)} 条批注</small>}
          {!f.binary && <span className="delivery-stat">+{f.additions} <span>−{f.deletions}</span></span>}
        </button>)}
      </nav>
      <div className="delivery-patch">
        <div className="delivery-file-head"><strong title={file.path}>{file.path}</strong>
          <button type="button" className="btn-ghost small" aria-pressed={!split} onClick={() => setSplit(false)}><Rows3 size={14}/>单栏</button>
          <button type="button" className="btn-ghost small" aria-pressed={split} onClick={() => setSplit(true)}><Columns2 size={14}/>双栏</button>
          <label><input type="checkbox" checked={checked} onChange={() => { const next = new Set(seen); if (checked) next.delete(file.path); else next.add(file.path); setSeen(next); }}/>已查看</label>
        </div>
        {recorded ? <RecordedPatch key={file.path} patches={listing.patches?.get(file.path) ?? []} split={split}/> :
          <FilePatch key={file.path} scope={scope} listing={listing} file={file} comments={comments} split={split}/>}
      </div>
    </div>
    {!commit && !recorded && <div className="delivery-git-bottom"><span>工作区批注 · {drafts.length} 条草稿</span><span>点击行号旁的 + 添加批注</span>
      <button type="button" className="btn-ghost small" disabled={!drafts.length} onClick={() => void copyText(composeGitReviewMessage(drafts))
        .then(() => showToast({ text: "已复制批注，草稿仍保留在 Reviewer 中" }), () => showToast({ text: "复制批注失败", error: true }))}>复制批注</button>
    </div>}
  </>;
}

function RecordedPatch({ patches, split }: { patches: FileDiff[]; split: boolean }) {
  const diffs = useMemo(() => patches.map(turnDiff), [patches]);
  const rows = useMemo(() => recordedDiffRows(diffs), [diffs]);
  const tokens = useRecordedTokens(diffs);
  const [active, setActive] = useState<number | null>(null);
  if (!diffs[0] || !rows.length) return <p className="delivery-empty">已记录文件改动，但没有保存差异内容。</p>;
  return <div className="gr-scroll" tabIndex={0} aria-label="专题文件差异">
    <DiffView diff={diffs[0]} rows={rows} layout={split ? "split" : "unified"} tokens={tokens} placed={new Map()} elsewhere={[]}
      readOnly showSent={false} draftAt={null} active={active} busy={false} draftKey={key => key} onActivate={setActive}
      onDraft={() => {}} onAdd={() => {}} onEdit={() => {}} onDelete={() => {}} onLocate={() => {}}/>
  </div>;
}

function FilePatch({ scope, listing, file, comments, split }: {
  scope: Scope; listing: Listing; file: GitChangedFile; comments: readonly GitReviewComment[]; split: boolean;
}) {
  const { link, workspaceId, worktree, commit, base } = scope;
  const [diff, setDiff] = useState<GitFileDiff | null>(null);
  const [error, setError] = useState("");
  const [full, setFull] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    loadFile({ link, workspaceId, worktree, commit, base }, listing, file).then(d => { if (live) setDiff(d); }, e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [link, workspaceId, worktree, commit, base, listing, file]);
  const rows = useMemo(() => diff ? diffRows(diff, full ? "full" : "changes") : [], [diff,full]);
  const tokens = useDiffTokens(diff);
  const placed = useMemo(() => placeComments(comments, file.path, "working", rows), [comments, file.path, rows]);
  const draftKey = (key: string) => newDraftKey(`${workspaceId}:${worktree}`, file.path, key);
  async function save(change: () => Promise<unknown>, key: string) {
    if (busy || commit) return;
    setBusy(true);
    try {
      await change();
      dropDraft(key);
      setDraft(null);
      commentsChanged(workspaceId);
    } catch (e) { showToast({ text: message(e), error: true }); }
    finally { setBusy(false); }
  }
  return <div className="gr-scroll" ref={scroll} tabIndex={0} aria-label="文件差异">
    {diff ? <DiffView diff={diff} rows={rows} layout={split ? "split" : "unified"} tokens={tokens} {...placed}
      readOnly={!!commit} showSent={false} draftAt={draft} draftKey={draftKey} active={active} busy={busy}
      onDraft={setDraft} onActivate={setActive}
      onAdd={(row, note) => void save(() => call(link, "POST /api/workspaces/:id/review-comments", { id: workspaceId }, {
        range: "working", path: file.path, side: row.side, line: row.number, lineText: row.line.text, note,
      }, worktree ? { worktree } : undefined), draftKey(row.key))}
      onEdit={(id,note) => void save(() => call(link, "PATCH /api/review-comments/:id", { id }, { note }), editDraftKey(id))}
      onDelete={id => void save(() => call(link, "DELETE /api/review-comments/:id", { id }), editDraftKey(id))}
      onLocate={comment => {
        setFull(true);
        const index = diffRows(diff, "full").findIndex(r => r.kind === "line" && r.key === `${comment.side}:${comment.line}`);
        if (index < 0) return;
        setActive(index);
        requestAnimationFrame(() => { if (scroll.current) void revealRow(scroll.current,index).then(node => node?.scrollIntoView({ block: "nearest" })); });
      }}/> : <p className="delivery-empty" role={error ? "alert" : "status"}>{error || "正在读取差异…"}</p>}
  </div>;
}
