import { useCallback, useEffect, useRef, useState } from "react";
import { Search, Plus } from "lucide-react";
import type { SparseWorktreePreview, SparseWorktreeSearch, SparseWorktreeSelection, StudioWorktreeEntry } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { formatBytes } from "../lib/bytes.js";
import "./sparse-checkout-details.css";

const STATES = { sparse: "未检出", present: "已检出", modified: "本地已修改", deleted: "本地已删除", unverified: "待核对" };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
type Target = { link: HostLink; entry: StudioWorktreeEntry };

function PathList({ label, paths }: { label: string; paths: string[] }) {
  const [visible, setVisible] = useState(0);
  if (!paths.length) return null;
  return <details className="wt-sparse-list" onToggle={event => setVisible(event.currentTarget.open ? 50 : 0)}>
    <summary>{label} · {paths.length}</summary>
    <div>
      {paths.slice(0, visible).map(path => <code key={path}>{path}</code>)}
      {visible < paths.length && <button type="button" className="link-btn primary" onClick={() => setVisible(visible + 50)}>继续显示路径</button>}
    </div>
  </details>;
}

function CommitSearch({ link, entry, picked, onPick, disabled }: Target & { picked: string[]; onPick(path: string): void; disabled: boolean }) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"path" | "text">("path");
  const [result, setResult] = useState<SparseWorktreeSearch>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);

  function reset() {
    request.current++;
    setResult(undefined);
    setLoading(false);
    setError("");
  }
  async function search() {
    if (!query.trim() || loading || disabled) return;
    reset();
    const id = request.current;
    setLoading(true);
    try {
      const next = await call(link, "POST /api/worktrees/:id/sparse-search", { id: entry.id }, { head: entry.head, kind, query });
      if (request.current === id) setResult(next);
    } catch (e) {
      if (request.current === id) setError(errorText(e));
    } finally {
      if (request.current === id) setLoading(false);
    }
  }

  return <div className="wt-sparse-search">
    <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void search(); }}>
      <select className="field" aria-label="搜索方式" value={kind} disabled={disabled} onChange={e => { reset(); setKind(e.target.value === "text" ? "text" : "path"); }}>
        <option value="path">路径</option><option value="text">正文</option>
      </select>
      <input className="field" type="search" aria-label="搜索当前提交" placeholder="搜索当前提交，含未检出的文件" value={query} maxLength={200} disabled={disabled}
        onChange={e => { reset(); setQuery(e.target.value); }} />
      <button className="btn-ghost worktree-action-btn" disabled={disabled || !query.trim() || loading}><Search size={14} aria-hidden="true" />{loading ? "搜索中" : "搜索"}</button>
    </form>
    {error && <div role="alert" className="form-error">{error}</div>}
    {result && <>
      <div className="wt-sparse-note" role="status">
        {result.matches.length ? (result.truncated ? `仅显示前 ${result.matches.length} 项，请缩小搜索范围。` : `找到 ${result.matches.length} 个文件。`) : "当前提交没有匹配文件。"}
        未提交的修改不参与搜索。
      </div>
      <div className="wt-sparse-hits">
        {result.matches.map(({ path, state }) => <div key={path}>
          <code>{path}</code>
          <span>{STATES[state]}</span>
          {state === "sparse" && <button type="button" className="btn-ghost small worktree-action-btn" disabled={disabled || picked.includes(path)}
            aria-label={`加入路径 ${path}`} onClick={() => onPick(path)}><Plus size={12} aria-hidden="true" />{picked.includes(path) ? "已选" : "选择"}</button>}
        </div>)}
      </div>
    </>}
  </div>;
}

export function SparseCheckoutDetails({ link, entry, working, onWorking, refresh }: Target & {
  working: boolean; onWorking(value: boolean): void; refresh(): Promise<void>;
}) {
  const { id, head } = entry;
  const [scope, setScope] = useState<SparseWorktreePreview>();
  const [preview, setPreview] = useState<SparseWorktreePreview>();
  const [text, setText] = useState("");
  const [groups, setGroups] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const request = useRef(0);
  const paths = [...new Set(text.split(/\r?\n/).map(path => path.trim()).filter(Boolean))];
  const selection: SparseWorktreeSelection = { head, ...(paths.length && { paths }), ...(groups.length && { groups }) };
  const selected = paths.length > 0 || groups.length > 0;
  const busy = working || loading;
  const current = preview ?? scope;
  const applied = new Set(current?.appliedPaths);
  const included = preview && !preview.files && !preview.pending.length && !preview.missing.length;

  const inspect = useCallback(async (input: SparseWorktreeSelection, initial: boolean) => {
    const token = ++request.current;
    setLoading(true);
    setPreview(undefined);
    setError("");
    try {
      const next = await call(link, "POST /api/worktrees/:id/sparse-preview", { id }, input);
      if (token !== request.current) return;
      if (initial) setScope(next);
      else setPreview(next);
    } catch (e) {
      if (token === request.current) {
        setSuccess(false);
        setError(errorText(e));
      }
    } finally {
      if (token === request.current) setLoading(false);
    }
  }, [id, link]);

  useEffect(() => {
    void inspect({ head }, true);
    return () => { request.current++; };
  }, [inspect, head]);

  // Changing the draft invalidates the receipt, including one still in flight.
  function edit(next: string, names = groups) {
    request.current++;
    setLoading(false);
    setPreview(undefined);
    setText(next);
    setGroups(names);
    setError("");
    setSuccess(false);
  }
  async function expand() {
    if (!preview || preview.blocked || included || busy) return;
    onWorking(true);
    try {
      await call(link, "POST /api/worktrees/:id/sparse-expand", { id }, { ...selection, revision: preview.revision });
      edit("", []);
      setSuccess(true);
      setScope(undefined);
      await inspect({ head }, true);
    } catch (e) {
      setPreview(undefined);
      setError(errorText(e));
    } finally {
      onWorking(false);
      void refresh();
    }
  }

  const limits = [current?.maxFiles && `${current.maxFiles.toLocaleString()} 个文件`, current?.maxMiB && `${current.maxMiB.toLocaleString()} MiB`].filter(Boolean);
  return <section aria-label="按需检出" className="wt-sparse-details">
    <div className="wt-sparse-heading">
      <strong>按需检出</strong>
      {limits.length > 0 && <span className="wt-sparse-note">整树上限 {limits.join(" · ")}</span>}
    </div>
    {current && <div className="wt-sparse-scope">
      {!current.blocked && !current.pending.length && <span className="wt-sparse-note">
        当前范围 {(current.totalFiles - current.files).toLocaleString()} 个文件 · {scope?.unknown && "至少 "}{formatBytes(current.totalBytes - current.bytes)}
      </span>}
      <PathList label="已登记路径" paths={current.appliedPaths} />
      <PathList label="待核对路径" paths={current.pending} />
      {!!current.pending.length && <button type="button" className="link-btn primary" disabled={busy}
        onClick={() => edit([...new Set([...paths, ...current.pending])].join("\n"))}>把待核对路径加入预览</button>}
    </div>}
    <CommitSearch key={scope?.revision} link={link} entry={entry} disabled={working || !scope} picked={paths} onPick={path => edit([...paths, path].join("\n"))} />
    {!!scope?.groups.length && <div className="wt-sparse-groups" role="group" aria-label="文件组">
      <span>文件组</span>
      {scope.groups.map(name => <label key={name}>
        <input type="checkbox" checked={groups.includes(name)} disabled={working}
          onChange={event => edit(text, event.target.checked ? [...groups, name] : groups.filter(group => group !== name))} />{name}
      </label>)}
    </div>}
    <label className="wt-sparse-editor">追加路径
      <textarea className="field" rows={3} placeholder="每行一个文件或目录，填写项目相对路径" spellCheck={false} value={text}
        disabled={working || !scope} onChange={e => edit(e.target.value)} />
    </label>
    {preview && !preview.blocked && <div className="wt-sparse-preview">
      {included ? <strong>所选路径已在检出范围内</strong> : <strong>预计新增 {preview.files.toLocaleString()} 个文件 · {formatBytes(preview.bytes)}</strong>}
      <span className="wt-sparse-note">检出后共 {preview.totalFiles.toLocaleString()} 个文件 · {formatBytes(preview.totalBytes)}。按 Git 内容估算，未计额外下载。</span>
      {preview.unknown && <span className="wt-sparse-warn">部分文件体积未知，实际用量可能更高。</span>}
      <PathList label="申请的路径" paths={preview.paths.filter(path => !applied.has(path))} />
      <PathList label="已包含的路径" paths={preview.existing.filter(path => !applied.has(path))} />
      <PathList label="自动补齐的仓库相对路径" paths={preview.automatic} />
      <PathList label="当前提交中不存在，仅登记路径" paths={preview.missing} />
    </div>}
    {(error || current?.blocked) && <div className="form-error" role="alert">{error || current?.blocked}</div>}
    {success && <span className="wt-sparse-done" role="status">已更新检出范围</span>}
    {entry.sparse?.shared && <span className="wt-sparse-warn">这棵树由多张卡共用，追加的文件对所有卡可见。</span>}
    <div className="wt-sparse-actions">
      {scope && !selected && !success && <span className="wt-sparse-note">先选择文件组或填写路径，再预览。</span>}
      {!scope && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void inspect({ head }, true)}>{loading ? "读取中…" : "重新读取"}</button>}
      {scope && <button type="button" className="btn-ghost small" disabled={!selected || busy} onClick={() => void inspect(selection, false)}>{loading ? "预览中…" : "预览范围"}</button>}
      <button type="button" className="btn-primary small" disabled={busy || !preview || included || !!preview.blocked} onClick={() => void expand()}>
        {working ? "检出中…" : "追加检出"}
      </button>
    </div>
  </section>;
}
