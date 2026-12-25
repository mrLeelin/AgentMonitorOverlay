import { useState } from "react";
import { useLiveResource } from "../host/live.js";
import { BotAvatar } from "./BotAvatar.js";
import { TestScope, scopeLabel } from "./TestScope.js";
import { Mark } from "../chat/pickers.js";
import type { ModelProfile } from "@amo-studio/protocol";
import { TEAM_ROLES, type TeamBoard, type TeamKind, type TeamRole, type TeamRun, type TeamTrace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import "./team.css";

const fresh = (roles: TeamRole[], name = "界面小组"): TeamRun => ({ name, roles, operation: crypto.randomUUID(), write: [], request: "",
  members: Object.fromEntries(roles.map(r => [r.key, r.candidates[0] ?? ""])) });
const label = (r: TeamRole) => r.key.slice(1) + " · " + TEAM_ROLES[r.kind][0];
const kinds = Object.keys(TEAM_ROLES) as TeamKind[];
const toggle = (ids:string[], id:string) => ids.includes(id) ? ids.filter(x => x !== id) : [...ids,id];
export function Team({ taskId, link, openTask, profiles }: { taskId:string; link:HostLink; profiles:readonly ModelProfile[]; openTask?(id:string):void }) {
  const [open, show] = useState(false), [busy, block] = useState(false);
  const [snapshot, load] = useState<TeamBoard>();
  const [run, set] = useState<TeamRun>(fresh([]));
  const [error, fail] = useState(""), [message, say] = useState("");
  const [tab, view] = useState<"edit" | "preview" | "history">("edit");
  const [confirm, ask] = useState<TeamTrace["correction"]>();
  const watching = open && tab === "history" && !busy;
  const [current] = useLiveResource<TeamBoard | undefined>({
    initial: undefined, reset: true, reloadDelay: 180,
    load: watching ? () => call(link, "POST /api/tasks/:id/team", {id:taskId}, {action:"board"}) : null,
    reloadOn: e => e.type === "task.upserted" || e.type === "session.upserted" || e.type === "bots.changed" || e.type === "canvas.updated",
    onError: () => fail("未能刷新复验进度，请重新打开原卡与验收记录。"),
  }, [watching, taskId, link.url, link.token]);
  const board = watching && current ? current : snapshot;
  async function act(action:"board"|"save"|"preview"|"run"|"return"|"stop-recheck", reset = false, correction = confirm) {
    if (busy) return;
    block(true); fail(""); say("");
    try {
      const next = await call(link,"POST /api/tasks/:id/team",{id:taskId},{action,run,revision:board?.revision,correction});
      load(next); ask(undefined);
      if (reset) { set(fresh(next.draft)); view("edit"); }
      if (action === "save") say("已保存小组，本次委托、材料与授权没有存入模板。");
      if (action === "preview") view("preview");
      if (action === "return") say(correction?.repeat ? "已退回原卡，修复通过后将通知原检查员复验一次。" : "已退回原卡，修正通过后请由主控退回原检查卡复验。");
      if (action === "stop-recheck") say("已停止自动复验，原检查记录保留。");
      if (next.receipt) { say("已派发 · " + next.receipt.slice(-8)); set(fresh(run.roles, run.name)); view("history"); }
    } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
    finally { block(false); }
  }
  const change = (r:TeamRole, patch:Partial<TeamRole>, extra:Partial<TeamRun> = {}) =>
    set({ ...run, ...extra, roles:run.roles.map(t => t === r ? { ...r, ...patch } : t) });
  const name = (id: string) => board?.people.find(p => p.id === id)?.name ?? "待选";
  const member = (text: string) => {
    const person = board?.people.find(p => p.name === text);
    return person ? <span className="tm-member"><BotAvatar botId={person.id} name={text} avatar={person.avatar} size={18}/>{text}</span> : text;
  };
  const capability = (id: string) => {
    const person = board?.people.find(p => p.id === id);
    const profile = profiles.find(p=>p.id===person?.profileId);
    return person && <span className="tm-member">{person.capability} {profile && <Mark profile={profile} small/>}
      {person.model || profile?.model || "默认模型"} · {person.effort || "默认强度"}</span>;
  };
  const edit = tab === "edit";
  return <>
    <button className="btn-ghost small" onClick={() => { show(true); load(undefined); void act("board",true); }}>固定小组</button>
    {open && <Modal label="固定机器人小组" portal busy={busy} className="tm-dialog" backdropClassName="tm-layer" onClose={() => show(false)}>
      <header><strong>固定机器人小组</strong><span>{board?.project} · 直属验收 {board && member(board.manager)} · 最终由人验收</span>
        <button className="btn-ghost" disabled={busy} onClick={() => show(false)}>关闭</button></header>
      <nav><button disabled={busy} className="btn-ghost" onClick={() => { view("edit"); ask(undefined); }}>分工设置</button>
        <button disabled={busy} className="btn-ghost" onClick={() => { view("history"); void act("board"); }}>原卡与验收记录</button>
        {busy && <span role="status">正在核对…</span>}</nav>
      {error && <p role="alert" className="form-error">{error}</p>}
      {message && <p role="status">{message}</p>}
      {board && <div className="tm-scroll"><fieldset disabled={busy}>
        {tab === "history" ? board.history.map(t => <article key={t.taskId}>
          <header><strong>{t.title}</strong> {member(t.owner)} {t.changed && <b>前置已变化，需复验</b>}
            {t.taskId !== taskId && <button className="btn-ghost" onClick={() => { show(false); openTask ? openTask(t.taskId) : void window.amo?.openInWorkbench?.({taskId:t.taskId}); }}>打开原卡</button>}</header>
          {t.needs.length > 0 && <small>依赖 {t.needs.join("、")}</small>}
          {t.versions.map((v,i) => <details key={v.id}><summary>交付 {i+1} · {v.id.slice(-8)} · {member(v.owner)} · {v.state}</summary>
            <pre>{[v.summary,v.verification,v.basis.length && "依据 " + v.basis.join("、"),v.review].filter(Boolean).join("\n")}</pre></details>)}
          {t.recheck && <div className="tm-recheck"><strong>{t.recheck.status}</strong>
            <small>原交付 {t.recheck.source.slice(-8)}{t.recheck.target && " → " + t.recheck.target.slice(-8)}</small>
            {t.recheck.canStop && <button className="btn-ghost small" onClick={() => void act("stop-recheck", false, t.recheck)}>停止续验</button>}
          </div>}
          {t.correction && (confirm?.check === t.correction.check ?
            <div className="tm-recheck">
              <p>退回原交付 {confirm.source.slice(-8)}。选择复验后，修复版经主控验收将通知原检查员只读复验一次。</p>
              <button className="btn-ghost" onClick={() => ask(undefined)}>取消</button>
              <button className="btn-ghost" onClick={() => void act("return")}>确认退回原交付（仅退回）</button>
              <button className="btn-primary" onClick={() => void act("return", false, {...confirm, repeat:true})}>退回并安排复验</button>
            </div> :
            <button className="btn-ghost" onClick={() => ask(t.correction)}>按独立检查退回原卡 {t.correction.source.slice(-8)}</button>)}
        </article>) : <>
          {edit ? <><nav><select aria-label="套用小组" className="field" value="" onChange={e => {
            const t = board.templates.find(x => x.id === e.target.value); set(fresh(t?.roles ?? board.draft,t?.name)); say("");
          }}><option value="">套用小组…</option><option value="current">重新提取当前分工</option>
            {board.templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
            <input className="field" aria-label="小组名称" value={run.name} onChange={e => set({...run,name:e.target.value})}/>
            <button className="btn-ghost" onClick={() => void act("save")}>另存为小组</button></nav>
            <small>从直属执行卡提取候选与依赖。输入和产出使用通用要求，保存前请核对。每次启动重新授权。</small>
            <textarea className="field" aria-label="本次委托" placeholder="本次委托与验收要求，仅用于本次派工" value={run.request} onChange={e => set({...run,request:e.target.value})}/></> :
            <><h3>核对分工 · {run.name}</h3><pre>{run.request}</pre>{board.issues?.map((issue,i) => <p className="form-error" role="alert" key={i}>{issue}</p>)}</>}
          {run.roles.map(r => {
            const who = run.members[r.key] ?? "";
            const target = run.roles.find(x => x.key === r.returnTo);
            return <article key={r.key}>
              {edit ? <>
                <nav><b>{r.key.slice(1)}</b><select className="field" aria-label={"岗位 " + r.key} value={r.kind} onChange={e => {
                  const kind = e.target.value as TeamKind;
                  change(r, {kind,input:TEAM_ROLES[kind][1],output:TEAM_ROLES[kind][2],returnTo: kind==="check" ? r.needs.at(-1) ?? "" : r.key}, {write:run.write.filter(x => x !== r.key)});
                }}>{kinds.map(k => <option key={k} value={k}>{TEAM_ROLES[k][0]}</option>)}</select>
                {who && <BotAvatar botId={who} name={name(who)} avatar={board.people.find(p=>p.id===who)?.avatar} size={20}/>}
                <select aria-label={"本次成员 " + r.key} className="field" value={who} onChange={e => {
                  const id = e.target.value; change(r,{candidates: [...new Set([id,...r.candidates].filter(Boolean))]}, {members:{...run.members,[r.key]:id}});
                }}><option value="">选择成员</option>{board.people.map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}{p.available ? "" : " · 不可用"}</option>)}</select>
                {r.kind !== "check" && <label><input type="checkbox" checked={run.write.includes(r.key)} onChange={() => set({...run,write:toggle(run.write,r.key)})}/>本次可写</label>}
                <TestScope value={r.testScope} change={testScope => change(r,{testScope})}/>
                <button className="btn-ghost" onClick={() => set({...run,roles:run.roles.filter(x => x !== r).map(x => ({...x,needs:x.needs.filter(k => k !== r.key)})),write:run.write.filter(x => x !== r.key)})}>移除岗位</button></nav>
                <details><summary>候选成员 · {r.candidates.length ? r.candidates.map(id=><span key={id}>{member(name(id))} </span>) : "待选"}</summary>{board.people.map(p =>
                  <label key={p.id}><input type="checkbox" checked={r.candidates.includes(p.id)} onChange={() => change(r,{candidates:toggle(r.candidates,p.id)})}/>{member(p.name)} · {capability(p.id)}</label>)}</details>
                <div><input aria-label={"输入 " + r.key} className="field" value={r.input} onChange={e => change(r,{input:e.target.value})}/>
                  <input aria-label={"产出 " + r.key} className="field" value={r.output} onChange={e => change(r,{output:e.target.value})}/></div>
                <nav>前置 {run.roles.filter(x => x !== r).map(x => <label key={x.key}><input type="checkbox" checked={r.needs.includes(x.key)}
                  onChange={() => change(r,{needs:toggle(r.needs,x.key)})}/>{label(x)}</label>)}
                  {r.kind === "check" && <select aria-label="退回去向" className="field" value={r.returnTo} onChange={e => change(r,{returnTo:e.target.value})}>
                    <option value="">选择退回去向</option>{run.roles.filter(x => r.needs.includes(x.key)).map(x => <option key={x.key} value={x.key}>{label(x)}</option>)}</select>}</nav>
              </> : <><b>{label(r)} · {member(name(who))} · {run.write.includes(r.key) ? "工作区可写" : "只读"}</b>
                <p>{capability(who)}</p>
                <p>输入 · {r.input}</p><p>产出 · {r.output}</p>
                <p>测试范围 · {r.testScope ? scopeLabel[r.testScope] : "常规检查"}{r.testScope === "dynamic-ui" && "，核对正式入口两组输入的预期与实际显示"}</p>
                <small>前置 {run.roles.filter(x => r.needs.includes(x.key)).map(label).join("、") || "无"} · 退回 {target ? label(target) : "原卡"}</small></>}
            </article>;
          })}
        </>}
      </fieldset></div>}
      {board && tab !== "history" && <footer>{edit ? <><button disabled={busy || run.roles.length >= 20} className="btn-ghost" onClick={() => {
        const key = "r" + (Math.max(0,...run.roles.map(r => Number(r.key.slice(1))))+1);
        set({...run, roles:[...run.roles,{key,kind:"build",needs:[],candidates:[],returnTo:key,input:TEAM_ROLES.build[1],output:TEAM_ROLES.build[2]}]});
      }}>添加岗位</button><button className="btn-primary" disabled={busy || !run.request.trim()} onClick={() => void act("preview")}>预览本次分工</button></> :
      <><button className="btn-ghost" disabled={busy} onClick={() => view("edit")}>返回修改</button>
        <button className="btn-primary" disabled={busy || !!board.issues?.length || !board.revision} onClick={() => void act("run")}>确认分工并派发</button></>}</footer>}
    </Modal>}
  </>;
}
