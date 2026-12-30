import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { CircleArrowUp } from "lucide-react";
import { compareVersions } from "../../../updates/src/updates.js";
import { showError } from "../lib/toast.js";
import type { ReleaseCatalog, ReleaseJob, ReleasePreview, ReleaseRequest, VersionStatus } from "../../../app/src/version-view.js";
import { IconArrowUp, IconBranch, IconCheck, IconEnvironment, IconRotateCcw, IconX } from "../chat/icons.js";
import { readStored, writeStored } from "../lib/stored.js";
import { CliUpdates, type useCliUpdates } from "./CliUpdates.js";
import { copyVersionText, ReleaseActions, ReleaseHistory, ReleaseLog, ReleaseProgress } from "./ReleaseProgress.js";
import { ToolUpdateCard } from "./ToolUpdate.js";
import "./tool-versions.css";

const seenKey = (channel: string, id: string) => `amo.updates.seen.${channel}.${id}`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

export function useToolVersions(settingsOpen: boolean) {
  const [status, setStatus] = useState<VersionStatus | null>(null);
  const [error, setError] = useState("");
  const [seen, setSeen] = useState<Record<string, string>>({});
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const api = window.amo?.versions;
    if (!api) return;
    const request = ++sequence.current;
    try {
      const result = await api.status();
      if (request !== sequence.current) return;
      setStatus((prev) => JSON.stringify(prev) === JSON.stringify(result) ? prev : result);
      setError("");
    } catch (err) {
      if (request === sequence.current) setError(message(err));
    }
  }, []);
  const interval = status?.job?.state === "running" ? 1000 : settingsOpen ? 2500 : 30000;
  useEffect(() => {
    if (!window.amo?.versions) return;
    void refresh();
    const unsubscribe = window.amo.versions.onChange?.(() => void refresh());
    const timer = window.setInterval(refresh, interval);
    window.addEventListener("focus", refresh);
    return () => { unsubscribe?.(); clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [interval, refresh]);

  const channel = `${status?.updates?.repository ?? "offline"}.${status?.updates?.channel ?? "stable"}`;
  const unseen = status?.pending.filter((tool) => {
    const key = seenKey(channel, tool.id);
    return status?.updates?.dismissed !== tool.available && (seen[key] ?? readStored(key)) !== tool.available;
  }) ?? [];
  function acknowledge() {
    const next = { ...seen };
    for (const tool of unseen) {
      const key = seenKey(channel, tool.id);
      writeStored(key, tool.available);
      next[key] = tool.available;
      if (status?.updates) void window.amo?.versions?.update({ action: "dismiss", channel: status.updates.channel, version: tool.available }).catch(() => undefined);
    }
    setSeen(next);
  }
  return { status, error, refresh, unseen, acknowledge };
}

export type Versions = ReturnType<typeof useToolVersions>;
export const ToolVersionContext = createContext<Versions | null>(null);

export function VersionDot() {
  return <span className={useContext(ToolVersionContext)?.status?.pending.length ? "version-dot" : "settings-foot-dot"} aria-hidden="true" />;
}

export function TopBarUpdate({ versions: { status, refresh } }: { versions: Versions }) {
  const [waiting, setWaiting] = useState(false);
  const u = status?.updates;
  if (status?.mode !== "standalone" || u?.id !== "studio" || u.channel !== "stable") return null;
  const target = u.restart ? u.installed : u.downloaded;
  const ready = target && compareVersions(target, status.version) > 0 &&
    (u.restart || (u.state === "online" && target === u.available && !u.progress));
  if (!waiting && !ready) return null;
  const apply = async () => {
    if (!target || waiting || !window.amo?.versions) return;
    setWaiting(true);
    try { await window.amo.versions.update({ action: u.restart ? "restart" : "apply", version: target }); }
    catch (err) { showError(message(err)); }
    finally { await refresh(); setWaiting(false); }
  };
  return <button type="button" className="tb-update" disabled={waiting || !!u.progress || u.state === "checking"}
    title={waiting ? "正在更新 Studio" : `${u.restart ? "重启并使用" : "更新并重启至"} Studio ${target}`} onClick={apply}>
    <CircleArrowUp size={15} aria-hidden="true" />{waiting ? "更新中" : "更新"}
  </button>;
}

export function UpdateNotice({ versions, open }: { versions: Versions; open(): void }) {
  const { unseen, acknowledge } = versions;
  const first = unseen[0];
  if (!first) return null;
  return <aside className="version-notice" role="status" data-testid="version-notice">
    <span className="version-symbol"><IconArrowUp /></span>
    <div>
      <strong>{unseen.length > 1 ? `${unseen.length} 个工具有更新` : `${first.name} 有新版本`}</strong>
      <div className="version-notice-detail">{unseen.length > 1 ? unseen.map((t) => t.name.replace(/^AMO /, "")).join("、") : `${first.installed ?? versions.status?.version} → ${first.available}`}</div>
      <button type="button" className="version-link" onClick={() => { acknowledge(); open(); }}>查看更新</button>
    </div>
    <button type="button" className="version-close" aria-label="关闭更新提示" onClick={acknowledge}><IconX /></button>
  </aside>;
}

export function ToolVersionsSection({ cli, active }: { cli: ReturnType<typeof useCliUpdates>; active: boolean }) {
  const versions = useContext(ToolVersionContext);
  const status = versions?.status;
  useEffect(() => { if (active && versions?.unseen.length) versions.acknowledge(); }, [active, versions]);
  return <>
    {versions?.error && <div className="form-error" role="alert">{versions.error}</div>}
    {status ? <ToolUpdateCard status={status} bundled={status.bundled} invoke={action => window.amo!.versions!.update(action)} onCheck={() => void cli.check()} />
      : <span className="settings-hint">{window.amo?.versions ? "正在读取工具版本…" : "请在新版 Studio 桌面窗口查看工具版本。"}</span>}
    <CliUpdates cli={cli} />
  </>;
}

const actions = { zip: "确认生成 ZIP", test: "确认公开发布", promote: "确认转为正式版" };
const nextPatch = (base: string) => base.replace(/\d+$/, (v) => String(Number(v) + 1));
export function Distribution({ status, refresh, active }: { status: VersionStatus; refresh(): Promise<void>; active: boolean }) {
  const api = window.amo!.versions!;
  const [catalog, setCatalog] = useState<ReleaseCatalog | null>(null);
  const [revision, setRevision] = useState(0);
  const [id, setId] = useState("studio");
  const [action, setAction] = useState<ReleaseRequest["action"]>("test");
  const [stamp, setStamp] = useState<string | null>(null);
  const [androidStamp, setAndroidStamp] = useState<string | null>(null);
  const [preview, setPreview] = useState<ReleasePreview | null>(null);
  const [agreed, setAgreed] = useState(false);
  useEffect(() => () => { if (preview) void api.cancel(preview.token).catch(() => undefined); }, [api, preview]);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<ReleaseJob[]>([]);
  const [editing, setEditing] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [failedCheck, setFailedCheck] = useState<ReleaseJob | null>(null);
  const { job } = status;
  const tool = catalog?.tools.find((t) => t.id === id);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void api.catalog().then((list) => { if (live) setCatalog(list); }, (err) => { if (live) setError(message(err)); });
    return () => { live = false; };
  }, [api, active, job?.state, revision]);
  useEffect(() => {
    if (!active || !api.history) return;
    let live = true;
    void api.history().then((items) => { if (live) { setHistory(items); setHistoryError(""); } }, (e) => { if (live) setHistoryError(message(e)); });
    return () => { live = false; };
  }, [api, active, job?.id, job?.state, revision]);
  const showingJob = !!job && (job.state === "running" || !editing);
  const running = busy || job?.state === "running";
  const blocked = action !== "zip" && (!catalog?.repository || (action === "test" && !catalog.branch));
  const android = catalog?.tools.find((t) => t.id === "android");
  const canCombine = android && id === "studio" && action !== "zip";
  const combined = canCombine && androidStamp !== null;
  function suggested(toolId: string, current: string) {
    const latest = [job, ...history].find(item => item?.tool === toolId && item.state === "done" && item.action !== "zip" && item.repository === catalog?.repository);
    if (action === "promote") return latest?.prerelease?.version ?? "";
    const base = latest && latest.version.localeCompare(current, "en", { numeric: true }) > 0 ? latest.version : current;
    return action === "zip" ? current : nextPatch(base);
  }
  const version = stamp ?? suggested(id, tool?.version ?? "");
  function editJob() {
    setAndroidStamp(null);
    setEditing(true);
    setError("");
    setFailedCheck(null);
    setRevision((n) => n + 1);
    if (job) {
      setId(job.tool);
      setAction(job.action);
      setStamp(job.state === "failed" ? job.version : null);
      if (job.state === "done") setNotes("");
    }
  }
  function preparePromotion(release: { tool: string; version: string }) {
    editJob();
    setId(release.tool);
    setAction("promote");
    setStamp(release.version);
    setError("");
    setNotes("");
  }
  async function prepare() {
    setError("");
    setBusy(true);
    setAgreed(false);
    setFailedCheck(null);
    const at = Date.now();
    try {
      const info = await api.prepare({ tool: id, action, version, ...(combined ? { androidVersion: androidStamp } : {}), ...(action === "test" ? { notes } : {}) });
      setPreview(info);
    } catch (err) {
      setError(message(err));
      const items = await api.history?.().catch(() => []);
      setFailedCheck(items?.find((item) => item.preflight && item.startedAt >= at && item.tool === id && item.version === version) ?? null);
    }
    finally { setRevision((n) => n + 1); setBusy(false); }
  }
  async function publish() {
    if (!preview || (!agreed && preview.action !== "zip") || running) return;
    setError("");
    setBusy(true);
    try {
      await api.start(preview.token);
      setEditing(false);
      await refresh();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); setPreview(null); }
  }
  return <>
    {catalog && <section className="settings-section maint-repo" aria-label="发布来源">
      <div className="version-flex">
        <IconBranch /><strong>GitHub origin · {(showingJob ? job?.repository : catalog.repository) ?? "未识别"}</strong>
        <span className="spacer" />
        {showingJob && !running && <button type="button" className="btn-ghost small" onClick={editJob}>{job?.state === "failed" ? "返回修改" : "新建发布"}</button>}
        {!showingJob && !preview && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setError(""); setFailedCheck(null); setRevision((n) => n + 1); }}><IconRotateCcw />刷新分支状态</button>}
      </div>
      <div className="version-flex settings-hint">
        <code>{(showingJob ? job?.branch : catalog.branch) ?? "未检出分支"}</code>
        <code>{(showingJob ? job?.commit : catalog.commit)?.slice(0, 10)}</code>
        {preview && preview.action !== "zip" && <span className="maint-verified"><IconCheck />预检通过</span>}
      </div>
    </section>}
    {!showingJob && <section className="settings-section version-build" id="version-build" aria-label="打包与分发">
      <div className="version-flex"><strong>{preview ? (preview.action === "zip" ? "确认打包内容" : "确认发布内容") : "创建发布"}</strong>
        <span className="settings-hint version-step">{preview ? "2 / 2" : "1 / 2"}</span>
      </div>
      {preview ? <>
        <div className="version-info version-preview"><strong>{preview.title}</strong><div>{preview.detail}</div></div>
        {preview.action !== "zip" && <label className="version-agree">
          <input type="checkbox" checked={agreed} disabled={busy} onChange={(e) => setAgreed(e.target.checked)} />
          {preview.action === "test" ? "我已核对仓库、版本和说明，确认允许所有人下载。" : "我已验收此版本，确认分发给稳定通道用户。"}
        </label>}
        <div className="version-flex">
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => { setPreview(null); setAgreed(false); }}>返回修改</button>
          <button type="button" className="btn-primary" disabled={running || (!agreed && preview.action !== "zip")} onClick={() => void publish()}>{actions[preview.action]}</button>
        </div>
      </> : catalog && tool ? <>
        <div role="group" aria-label="分发方式" className="release-methods">
          {(["test", "promote", "zip"] as const).map((key) => <button type="button" key={key} disabled={running || (key === "zip" && !tool.portable)}
            aria-pressed={action === key} onClick={() => { setAction(key); setStamp(null); setAndroidStamp(null); setError(""); setFailedCheck(null); }}>
            {{ test: "发布测试版", promote: "转为正式版", zip: "本地 ZIP" }[key]}
          </button>)}
        </div>
        <div className="release-fields">
        <label>选择工具<select className="field" disabled={running} value={id} onChange={(e) => {
          const next = catalog.tools.find((t) => t.id === e.target.value)!;
          setId(next.id); setStamp(null); setAndroidStamp(null); setNotes(""); setError(""); setFailedCheck(null);
          if (!next.portable && action === "zip") setAction("test");
        }}>
          {catalog.tools.map((t) => <option key={t.id} value={t.id}>{t.name}　{t.version}</option>)}
        </select></label>
        <label>{action === "promote" ? "已发布版本" : "版本号"}<input className="field" placeholder={action === "promote" ? "填写已验收的测试版本号" : "填写版本号，如 1.2.3"} disabled={running} value={version} onChange={(e) => { setStamp(e.target.value.trim()); setError(""); }} /></label>
        </div>
        <span className="settings-hint">当前源码版本 {tool.version}</span>
        {canCombine && <div className="release-fields">
          <label className="version-agree">
            <input type="checkbox" checked={combined} disabled={running} onChange={e => setAndroidStamp(e.target.checked ? suggested("android", android.version) : null)} />
            {action === "test" ? "同时发布 Android" : "同时将 Android 转为正式版"}
          </label>
          {combined && <label>Android 版本号<input className="field" disabled={running} value={androidStamp} placeholder={action === "promote" ? "填写已验收的测试版本号" : "填写版本号"} onChange={e => { setAndroidStamp(e.target.value.trim()); setError(""); }} /></label>}
        </div>}
        {action === "test" && <label>公开说明<textarea className="field" rows={3} maxLength={4000} value={notes} disabled={running} placeholder="可选，写给下载者看的改动说明" onChange={(e) => setNotes(e.target.value)} /></label>}
        <div className="version-info">
          {action === "zip" ? "打包当前工作区，包含未提交的源码改动。版本号只写入便携包，生成后可直接分享 ZIP。" :
            action === "test" ?
              `将核对分支提交 ${catalog.commit?.slice(0, 10) ?? ""}，测试通过后上传 ${id === "android" ? "签名 APK" : combined ? "ZIP、签名 APK" : "ZIP"} 和校验清单。未提交的改动不会打包。任何人都能下载。请先登录 GitHub CLI。` :
              "将已验收的预发布版改为正式版。稳定通道使用同一份包，无需重新上传。"}
          {combined && <div>先发布 Studio，再发布 Android。两次发布分别记录，Android 失败不会撤回 Studio。</div>}
        </div>
        {blocked && <span className="form-error">{!catalog.repository ? "发布需要唯一的 GitHub origin，拉取和推送地址须指向同一仓库。" : "请先检出要发布的分支。"}</span>}
        {action === "test" && (catalog.ahead > 0 && !error || catalog.changes > 0) && <div className="version-warning" role="status">
          {catalog.changes > 0 && <div>{catalog.changes} 个文件有未提交的改动，这些改动不会进入发布包。</div>}
          {catalog.ahead > 0 && !error && <div>本地比 origin 的跟踪记录领先 {catalog.ahead} 个提交。请先推送，再核对 GitHub 上的实际提交。</div>}
        </div>}
        {error && <div role="alert" className="form-error">{error}</div>}
        {error && failedCheck && <ReleaseLog key={failedCheck.id} job={failedCheck} />}
        <div className="version-flex">
          <button type="button" className="btn-primary" disabled={running || blocked || !version || (combined && !androidStamp)} onClick={() => void prepare()}>{action === "zip" ? "核对便携包" : busy ? "正在核对 GitHub…" : "确认仓库与版本"}</button>
          {job && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setEditing(false)}>查看上次结果</button>}
        </div>
      </> : !error && <span className="settings-hint">正在读取工具清单…</span>}
      {error && (!catalog || !tool || preview) && <div role="alert" className="form-error">{error}</div>}
    </section>}
    {showingJob && job && <section className="settings-section version-result" aria-label="打包结果">
      {job.steps ? <ReleaseProgress key={job.id} job={job} /> : <><strong>{job.text}</strong>
        <span className="settings-hint">当前桌面外壳仅提供最近输出，完整日志需重新打开新版 Studio 后再发布。</span>
        <pre className="version-notes">{(job as { output?: string }).output}</pre></>}
      <ReleaseActions key={`actions-${job.id}`} job={job} promote={preparePromotion} />
      {job.archive && <div className="version-flex">
        <code>{job.archive}</code>
        <button type="button" className="btn-ghost small" onClick={() => void copyVersionText(job.archive!, "ZIP 路径")}>复制路径</button>
      </div>}
    </section>}
    {historyError && <span className="form-error">{historyError}</span>}
    <ReleaseHistory jobs={history} promote={running || !!preview ? undefined : preparePromotion} />
  </>;
}
