import { useState } from "react";
import type { TeamBoard, TeamTrace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { BotAvatar } from "./BotAvatar.js";
import "./team.css";

export function TaskReviewHistory({ taskId, link, openTask, disabled }: { taskId: string; link: HostLink; openTask(id: string): void; disabled: boolean }) {
  const [open, show] = useState(false), [busy, block] = useState(false);
  const [error, fail] = useState(""), [message, say] = useState("");
  const [confirm, ask] = useState<TeamTrace["correction"]>();
  const [board, load] = useLiveResource<TeamBoard | undefined>({
    initial: undefined,
    load: open && !busy ? () => call(link, "POST /api/tasks/:id/team", {id:taskId}, {action:"board"}) : null,
    reloadDelay: 180,
    reloadOn: e => e.type === "task.upserted" || e.type === "session.upserted" || e.type === "bots.changed" || e.type === "canvas.updated",
    onError: () => fail("未能刷新复验进度，请重新打开原卡与验收记录。"),
  }, [open, busy, taskId, link.url, link.token]);

  async function act(action: "return" | "stop-recheck", correction: TeamTrace["correction"]) {
    if (busy || !correction) return;
    block(true); fail(""); say("");
    try {
      load(await call(link, "POST /api/tasks/:id/team", {id:taskId}, {action, correction}));
      ask(undefined);
      if (action === "return") say(correction.repeat ? "已退回原卡，修复通过后将通知原检查员复验一次。" : "已退回原卡，修正通过后请由主控退回原检查卡复验。");
      else say("已停止自动复验，原检查记录保留。");
    } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
    finally { block(false); }
  }
  const member = (text: string) => {
    const person = board?.people.find(p => p.name === text);
    return person ? <span className="tm-member"><BotAvatar botId={person.id} name={text} avatar={person.avatar} size={18}/>{text}</span> : text;
  };
  return <>
    <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => {
      load(undefined); ask(undefined); fail(""); say(""); show(true);
    }}>原卡与验收记录</button>
    {open && <Modal label="原卡与验收记录" portal busy={busy} className="tm-dialog" backdropClassName="tm-layer" onClose={() => show(false)}>
      <header><strong>原卡与验收记录</strong>{board && <span>{board.project} · 直属验收 {member(board.manager)} · 最终由人验收</span>}
        <button className="btn-ghost" disabled={busy} onClick={() => show(false)}>关闭</button></header>
      {!board && !error && <span role="status">正在读取验收记录…</span>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {message && <p role="status">{message}</p>}
      {board && <div className="tm-scroll"><fieldset disabled={busy}>
        {board.history.map(t => <article key={t.taskId}>
          <header><strong>{t.title}</strong> {member(t.owner)} {t.changed && <b>前置已变化，需复验</b>}
            {t.taskId !== taskId && <button className="btn-ghost" onClick={() => { show(false); openTask(t.taskId); }}>打开原卡</button>}</header>
          {t.needs.length > 0 && <small>依赖 {t.needs.join("、")}</small>}
          {t.versions.map((v,i) => <details key={v.id}><summary>交付 {i+1} · {v.id.slice(-8)} · {member(v.owner)} · {v.state}</summary>
            <pre>{[v.summary,v.verification,v.basis.length && "依据 " + v.basis.join("、"),v.review].filter(Boolean).join("\n")}</pre></details>)}
          {t.recheck && <div className="tm-recheck"><strong>{t.recheck.status}</strong>
            <small>原交付 {t.recheck.source.slice(-8)}{t.recheck.target && " → " + t.recheck.target.slice(-8)}</small>
            {t.recheck.canStop && <button className="btn-ghost small" onClick={() => void act("stop-recheck", t.recheck)}>停止续验</button>}
          </div>}
          {t.correction && (confirm?.check === t.correction.check ?
            <div className="tm-recheck">
              <p>退回原交付 {confirm.source.slice(-8)}。选择复验后，修复版经主控验收将通知原检查员只读复验一次。</p>
              <button className="btn-ghost" onClick={() => ask(undefined)}>取消</button>
              <button className="btn-ghost" onClick={() => void act("return", confirm)}>确认退回原交付（仅退回）</button>
              <button className="btn-primary" onClick={() => void act("return", {...confirm, repeat:true})}>退回并安排复验</button>
            </div> :
            <button className="btn-ghost" onClick={() => ask(t.correction)}>按独立检查退回原卡 {t.correction.source.slice(-8)}</button>)}
        </article>)}
      </fieldset></div>}
    </Modal>}
  </>;
}
