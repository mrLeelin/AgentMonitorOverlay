import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Columns2, Copy, GitCompareArrows, Rows3 } from "lucide-react";
import { composeGitReviewMessage, type FileDiff, type GitReviewComment } from "@amo-studio/protocol";
import { DiffView } from "../gitreview/DiffView.js";
import { dropDraft, newDraftKey, useDraftAnchor } from "../gitreview/drafts.js";
import { DIFF_LAYOUTS, nextDiffLayout, type DiffLayout } from "../gitreview/layouts.js";
import { diffText, typingIn, useSelectAll } from "../gitreview/selectAll.js";
import { useRecordedTokens } from "../gitreview/tokens.js";
import { recordedDiffRows, turnDiff } from "../gitreview/turnDiff.js";
import { copyText } from "../host/client.js";
import { showToast } from "../lib/toast.js";

type Note = GitReviewComment & { rowKey: string };
type Props = {
  file: FileDiff;
  scope: string;
  workspaceId: string;
  sessionId?: string;
  taskTitle: string;
  modeSwitch: ReactNode;
};

const layoutIcons = { unified: Rows3, split: Columns2, rider: GitCompareArrows };

export function OutcomeReview({ file, scope, workspaceId, sessionId, taskTitle, modeSwitch }: Props) {
  const [preferred, saveLayout] = useDraftAnchor<DiffLayout>("outcome/review-layout");
  const layout = preferred ?? "unified";
  const [active, setActive] = useState<number | null>(null);
  const [draftAt, setDraftAt] = useDraftAnchor<string>(scope + "/line");
  const [saved, setSaved] = useDraftAnchor<Note[]>(scope + "/notes");
  const comments = saved ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  const diffs = useMemo(() => [turnDiff(file)], [file.path, file.change, file.diff]);
  const diff = diffs[0]!;
  const rows = useMemo(() => recordedDiffRows(diffs), [diffs]);
  const counts = useMemo(() => diff.lines.reduce((n, line) => {
    if (line.kind === "add") n.add++;
    if (line.kind === "del") n.del++;
    return n;
  }, { add: 0, del: 0 }), [diff]);
  const tokens = useRecordedTokens(diffs);
  const placed = new Map<string, Note[]>();
  for (const c of comments) placed.set(c.rowKey, [...(placed.get(c.rowKey) ?? []), c]);
  const draftKey = (row: string) => newDraftKey(scope, file.path, row);
  useSelectAll(!!rows.length, () => scroller.current?.querySelector(".gr-lines") ?? null, () => diffText(rows));
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || typingIn(event.target) || event.ctrlKey || event.metaKey || event.altKey || !scroller.current?.offsetWidth) return;
      if (event.key.toLowerCase() === "e") { event.preventDefault(); saveLayout(nextDiffLayout(layout)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [layout, saveLayout]);
  async function copy() {
    try {
      await copyText("【产出批注】\n" + composeGitReviewMessage(comments, taskTitle));
      showToast({ text: "已复制批注" });
    } catch (e) { showToast({ text: String(e), error: true }); }
  }
  return <section className="gr-diff outcome-review" aria-label="产出差异">
    <div className="outcome-review-controls">
      {modeSwitch}
      <div className="gr-seg outcome-layout" role="group" aria-label="显示方式">
        {DIFF_LAYOUTS.map(({ id, label, hint }) => {
          const Icon = layoutIcons[id];
          return <button type="button" key={id} title={hint} aria-pressed={layout === id} onClick={() => saveLayout(id)}><Icon size={14} aria-hidden="true"/>{label}</button>;
        })}
      </div>
      <span className="outcome-stats"><span>+{counts.add || file.added}</span>
        <span>−{counts.del || file.removed}</span></span>
    </div>
    <div className="gr-scroll-wrap"><div className="gr-scroll" ref={scroller} onKeyDown={e => {
      if (e.key === "Escape" && draftAt) e.stopPropagation();
    }} onClick={event => {
      if (!(event.target instanceof Element) || !event.target.closest(".gr-no") || !event.target.textContent) return;
      const key = event.target.closest<HTMLElement>("[data-line]")?.dataset.line;
      if (key) setDraftAt(draftAt === key ? null : key);
    }}>
      {!rows.length ? <div className="gr-notice">已记录文件改动，但没有保存差异内容。</div> :
        <DiffView diff={diff} rows={rows} layout={layout} tokens={tokens} placed={placed} elsewhere={[]} showSent={false} busy={false}
          draftAt={draftAt} active={active} draftKey={draftKey} onDraft={setDraftAt} onActivate={setActive}
          onAdd={(row, note) => {
            setSaved([...comments, { id: crypto.randomUUID(), workspaceId, range: "working", path: file.path, side: row.side,
              line: row.number, lineText: row.line.text, note, state: "draft", sessionId: sessionId ?? null, createdAt: "", updatedAt: "", sentAt: null, rowKey: row.key }]);
            dropDraft(draftKey(row.key));
            setDraftAt(null);
          }}
          onEdit={(id, note) => setSaved(comments.map(c => c.id === id ? { ...c, note } : c))}
          onDelete={id => setSaved(comments.filter(c => c.id !== id))} onLocate={() => undefined}/>}
    </div></div>
    <div className="outcome-review-controls outcome-notes">
      <span>批注 {comments.length} 条</span>
      <span className="outcome-review-hint">点击行号添加批注　<kbd>E</kbd> 切换显示方式</span>
      <button type="button" className="btn-ghost small" disabled={!comments.length} onClick={() => void copy()}><Copy size={14} aria-hidden="true"/>复制批注</button>
    </div>
  </section>;
}
