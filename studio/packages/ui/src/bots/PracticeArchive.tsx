import { useEffect, useState } from "react";
import { botCanSeeProject, projectWorkspaces, type PracticeLibrary, type PracticeScope, type Practice, type ReturnCheck, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { ExperienceLibrary } from "./Experiences.js";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import "./practices.css";

type Run = (operation: () => Promise<void>) => void;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const when = (at: string) => at ? new Date(at).toLocaleString() : "原始笔记";

function Practices({ link, scope, data, run, update, projects }: { link: HostLink; scope: PracticeScope; data: PracticeLibrary; run: Run; update(d: PracticeLibrary): void; projects: Workspace[] }) {
  const [copy, transfer] = useState<{ rule: Practice; destination: string; text: string; revision?: string; applied?: boolean }>();
  const [edit, set] = useState<{ rule?: Practice; personal: boolean; text: string; enabled: boolean; candidate?: ReturnCheck }>();
  function save() {
    if (!edit) return;
    run(async () => {
      const { rule, personal, enabled, text, candidate } = edit;
      update(await call(link, "POST /api/practices/save", {}, { ...scope, text, personal, enabled, candidate, id: rule?.id, revision: data.revision }));
      set(undefined);
    });
  }
  if (copy) return <div className="practice-card">
    <strong>跨项目复用经验</strong>
    <p>来源原文 · {copy.rule.text}</p>
    <label>目标项目<select className="field" disabled={!!copy.revision} value={copy.destination} onChange={e => transfer({ ...copy, destination: e.target.value })}>
      <option value="">请选择另一项目</option>{projects.filter(p => p.id !== scope.workspaceId).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select></label>
    <label>只填写可复用的内容<textarea className="field" disabled={!!copy.revision} value={copy.text} rows={3} onChange={e => transfer({ ...copy, text: e.target.value })}/></label>
    {copy.applied ? <p role="status">已写入目标项目，来源经验保持不变。</p> : copy.revision && <p>仅将上面填写的文字写入目标项目。请确认不含私有信息，原文和退回记录不随之复制。</p>}
    <footer>
      <button type="button" className="btn-ghost" onClick={() => transfer(undefined)}>{copy.applied ? "完成" : "取消"}</button>
      {!copy.applied && <button type="button" className="btn-primary" disabled={!copy.destination || !copy.text.trim()} onClick={() => run(async () => {
        const result = await call(link, "POST /api/practices/copy", {}, { ...scope, id: copy.rule.id, destination: copy.destination, text: copy.text, revision: copy.revision });
        transfer({ ...copy, text: result.text, revision: result.revision, applied: result.applied });
      })}>{copy.revision ? "确认写入目标项目" : "预览目标内容"}</button>}
    </footer>
  </div>;
  if (edit) return <div className="practice-card">
    <strong>{edit.personal ? "个人偏好 · 仅本机此项目和机器人" : "项目经验 · 将同步到该机器人的工程笔记"}</strong>
    {edit.rule && <p>原文 · {edit.rule.text}</p>}
    {edit.candidate && <p>关联退回 · {edit.candidate.text}（{edit.candidate.count} 次）</p>}
    <label>经验内容<textarea className="field" rows={3} maxLength={1500} value={edit.text} onChange={e => set({ ...edit, text: e.target.value })}/></label>
    <label className="practice-check"><input type="checkbox" checked={edit.enabled} onChange={e => set({ ...edit, enabled: e.target.checked })}/>启用</label>
    <footer><button type="button" className="btn-ghost" onClick={() => set(undefined)}>取消</button><button type="button" className="btn-primary" onClick={save}>确认保存经验</button></footer>
  </div>;
  return <>
    <small>个人偏好仅保存在本机，按项目和机器人区分。项目经验写入该机器人的工程笔记。跨项目使用需在档案中另行确认通用经验。</small>
    <div className="practice-actions">{[false, true].map(personal => <button type="button" key={String(personal)} className="btn-ghost" onClick={() => set({ text: "", personal, enabled: true })}>{personal ? "新增个人偏好" : "新增项目经验"}</button>)}</div>
    {data.candidates.map(c => <article key={c.text} className="practice-card"><small>已退回 {c.count} 次 · 任务 {c.taskId.slice(-8)}</small><p>{c.text}</p>
      <button type="button" className="link-btn" onClick={() => set({ text: "", candidate: c, personal: false, enabled: true })}>整理为候选检查项</button></article>)}
    {data.rules.map(r => <article className="practice-card" key={r.id}>
      <small>{r.personal ? "个人偏好" : "项目经验"} · {r.source} · v{r.history.length + 1} · {r.enabled ? "已启用" : "已停用"}</small>
      <p>{r.text}</p>
      {r.reason && <p>关联退回 · {r.reason.text}（{r.reason.count} 次）</p>}
      <div className="practice-actions"><button type="button" className="link-btn" onClick={() => set({ ...r, rule: r })}>更正</button>
        {!r.personal && r.enabled && projects.length > 1 && <button type="button" className="link-btn" onClick={() => transfer({ rule: r, text: "", destination: "" })}>跨项目复用</button>}
        <button type="button" className="link-btn" onClick={() => set({ ...r, rule: r, enabled: !r.enabled })}>{r.enabled ? "停用" : "恢复"}</button>
        {!!r.history.length && <details><summary>历史版本</summary>{r.history.map((v, i) => <p key={i}>{when(v.at)} · {v.text} <button type="button" className="link-btn" onClick={() => set({ ...r, ...v, rule: r })}>回退到 v{r.history.length - i}</button></p>)}</details>}
      </div>
    </article>)}
  </>;
}

type Props = { link: HostLink; bot: StudioBot; workspaces: Workspace[] };

function Dialog({ link, bot, workspaces, close }: Props & { close(): void }) {
  const projects = projectWorkspaces(workspaces).filter(w => botCanSeeProject(bot, w));
  const [scope, setScope] = useState<PracticeScope>({ workspaceId: projects.find(w => w.id === bot.workspaceId)?.id ?? "", botId: bot.id });
  const [data, setData] = useState<PracticeLibrary>();
  const [busy, block] = useState(false);
  const [error, fail] = useState("");
  const run: Run = async fn => {
    if (busy) return;
    block(true); fail("");
    try { await fn(); } catch (e) { fail(message(e)); } finally { block(false); }
  };
  useEffect(() => {
    let live = true;
    setData(undefined);
    if (scope.workspaceId && scope.botId) void call(link, "POST /api/practices/library", {}, scope)
      .then(d => { if (live) setData(d); }, e => { if (live) fail(message(e)); });
    return () => { live = false; };
  }, [link, scope]);
  const title = "经验档案";
  return <Modal portal label={title} busy={busy} onClose={close} backdropClassName="practice-layer" className="practice-modal">
    <header><strong>{title}</strong><button type="button" className="btn-ghost small" onClick={close} disabled={busy}>关闭</button></header>
    {busy && <small role="status">正在处理，请稍候…</small>}
    {error && <div className="form-error" role="alert">{error}</div>}
    <div className="practice-scroll"><fieldset disabled={busy} aria-busy={busy}>
      <label>执行项目<select className="field" value={scope.workspaceId} onChange={e => { fail(""); setScope({ ...scope, workspaceId: e.target.value }); }}>
        <option value="">请选择项目</option>{projects.map(w => <option value={w.id} key={w.id}>{w.name}</option>)}
      </select></label>
      {scope.workspaceId && <ExperienceLibrary key={scope.workspaceId} link={link} workspaceId={scope.workspaceId} botId={scope.botId}/>}
      {data ? <Practices key={scope.workspaceId} link={link} scope={scope} data={data} run={run} update={setData} projects={projects}/> :
        !error && <small>{scope.workspaceId ? "正在读取…" : "选择项目查看经验。"}</small>}
    </fieldset></div>
  </Modal>;
}

export function PracticeArchive(props: Props) {
  const [open, set] = useState(false);
  const label = "经验档案";
  return <>
    <button type="button" className="btn-ghost small practice-open" title={label} onClick={() => set(true)}>{label}</button>
    {open && <Dialog {...props} close={() => set(false)}/>}
  </>;
}
