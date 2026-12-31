import { useEffect, useMemo, useState } from "react";
import type { FileDiff, GitChangedFile } from "@amo-studio/protocol";
import { TitleMark, WindowControls, WindowPlaceholder } from "../shell/WindowControls.js";
import { DiffView } from "./DiffView.js";
import { FileList, FileListHead, Splitter, useFileFolders } from "./FileList.js";
import { fileOrder, type ListLayout } from "./filetree.js";
import { DIFF_LAYOUTS, nextDiffLayout, type DiffLayout } from "./layouts.js";
import { typingIn } from "./selectAll.js";
import { useRecordedTokens } from "./tokens.js";
import { recordedDiffRows, turnDiff } from "./turnDiff.js";

type Snapshot = { files: FileDiff[]; index: number };
const noop = () => undefined;

export function ReportReview() {
  const [snapshot, setSnapshot] = useState<Snapshot | null | undefined>();
  const [layout, setLayout] = useState<DiffLayout>("split");
  const [list, setList] = useState<ListLayout>("flat");
  const [width, setWidth] = useState(310);
  const [active, setActive] = useState<number | null>(null);
  const shown = snapshot?.files[snapshot.index];
  const { closed, toggleFolder } = useFileFolders(shown?.path ?? null, list);
  const files = useMemo<GitChangedFile[]>(() => (snapshot?.files ?? []).map(f => ({
    path: f.path, status: f.change === "add" ? "added" : f.change === "delete" ? "deleted" : "modified",
    additions: f.added, deletions: f.removed, binary: false,
  })), [snapshot?.files]);
  const diffs = useMemo(() => shown ? [turnDiff({ ...shown, hunksOnly: true })] : [], [shown]);
  const rows = useMemo(() => recordedDiffRows(diffs), [diffs]);
  const tokens = useRecordedTokens(diffs);
  const select = (path: string) => {
    const index = files.findIndex(f => f.path === path);
    if (snapshot && index >= 0) setSnapshot({ ...snapshot, index });
  };

  useEffect(() => {
    let version = 0;
    const bridge = window.amo as { readReport?(): Promise<Snapshot | null> } | undefined;
    async function load() {
      const id = ++version;
      const value = await bridge?.readReport?.().catch(() => null);
      if (id === version) setSnapshot(value ?? null);
    }
    void load();
    window.addEventListener("hashchange", load);
    return () => { version++; window.removeEventListener("hashchange", load); };
  }, []);
  useEffect(() => {
    document.title = (shown?.path ?? "交付报告") + " · AMO Reviewer";
    setActive(null);
  }, [shown]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === "e") setLayout(nextDiffLayout);
      else if (["j", "k", "arrowdown", "arrowup"].includes(key)) {
        const order = fileOrder(files, list);
        const i = order.findIndex(f => f.path === shown?.path);
        const next = order[i + (key === "j" || key === "arrowdown" ? 1 : -1)];
        if (next) select(next.path);
      } else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!shown || !diffs[0]) return <WindowPlaceholder title="交付报告">{snapshot === undefined ? "正在读取报告…" : "报告内容不可用，请从原报告重新打开。"}</WindowPlaceholder>;
  return <div className="gr-app" data-testid="report-review">
    <header className="gr-head titlebar">
      <TitleMark /><span className="gr-title">Review</span><span className="gr-project">交付报告</span>
      <span className="gr-scope">只读快照</span><span className="spacer" />
      <div className="gr-seg" role="group" aria-label="显示方式">
        {DIFF_LAYOUTS.map(item => <button key={item.id} type="button" aria-pressed={layout === item.id} onClick={() => setLayout(item.id)}>{item.label}</button>)}
      </div>
      <WindowControls />
    </header>
    <div className="gr-body">
      <nav className="gr-files gr-report-files" aria-label="报告中的文件" style={{ width }}>
        <FileListHead summary={files.length + " 个文件"} layout={list} onChange={setList} />
        <div className="gr-files-hint gr-dim">↑ / ↓ 切换文件，E 切换显示方式</div>
        <div className="gr-report-list">
          <FileList files={files} layout={list} selected={shown.path} perFile={new Map()} closed={closed} onToggle={toggleFolder} onSelect={select} onMenu={noop} />
        </div>
      </nav>
      <Splitter width={width} onChange={setWidth} />
      <section className="gr-diff" aria-label="交付报告差异">
        <div className="gr-file-head"><code title={shown.path}>{shown.path}</code><span className="spacer" />
          <span className="add">+{shown.added}</span><span className="del">−{shown.removed}</span>
        </div>
        <div className="gr-scroll-wrap"><div className="gr-scroll" key={shown.path}>
          <DiffView diff={diffs[0]} rows={rows} layout={layout} tokens={tokens} placed={new Map()} elsewhere={[]} showSent={false}
            draftAt={null} active={active} busy={false} readOnly draftKey={() => ""} onDraft={noop} onActivate={setActive}
            onAdd={noop} onEdit={noop} onDelete={noop} onLocate={noop} />
        </div></div>
      </section>
    </div>
  </div>;
}
