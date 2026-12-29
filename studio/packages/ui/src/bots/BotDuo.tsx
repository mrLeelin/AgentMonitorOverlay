import { UserPlus, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { acceptsBotMessages, type BotGroup, type StudioBot } from "@amo-studio/protocol";
import { IconX } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import "./botDuo.css";

type DuoProps = {
  link: HostLink; bots: readonly StudioBot[]; groups: readonly BotGroup[]; initialIds: string[];
  onInvite?(ids: string[]): void; onBusy(value: boolean): void; onGroup(id: string): void;
};
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
function unavailable(bot?: StudioBot) {
  return !bot ? "已移除" : !bot.enabled ? "已暂停" : !acceptsBotMessages(bot) ? "已关闭消息" : "";
}

export function BotDuo({ link, bots, groups, initialIds, onGroup, onBusy, onInvite }: DuoProps) {
  const [ids, setIds] = useState(() => [...new Set(initialIds)]);
  const [name, setName] = useState<string>();
  const [busy, updateBusy] = useState(false);
  function setBusy(value: boolean) { updateBusy(value); onBusy(value); }
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const groupName = name ?? ids.map(id => byId.get(id)?.name).join(" × ").slice(0, 40);
  const nameTaken = groups.some(group => group.name.normalize("NFKC").toLowerCase() === groupName.trim().normalize("NFKC").toLowerCase());
  const ready = ids.length >= 2 && ids.length <= 30 && ids.every(id => acceptsBotMessages(byId.get(id)));
  async function createGroup() {
    if (busy || !ready || !groupName.trim() || nameTaken) return;
    setBusy(true); setError("");
    try {
      const saved = await call(link, "POST /api/bot-groups", {}, { name: groupName.trim(), memberIds: ids, startWithPlan:true });
      if (mounted.current) onGroup(saved.id);
    } catch (err) { setError(failure(err)); }
    finally { setBusy(false); }
  }
  const existing = groups.filter(group => group.memberIds.includes(initialIds[0]!));
  return <div className="station-groups">
    <section className="bot-duo orbit-pane"><h3><UserPlus/>创建团队</h3>
    <div className="duo-roster" aria-label="团队成员" role="group">
      {ids.map(id => {
        const bot = byId.get(id);
        const title = bot?.name ?? "机器人";
        return <div key={id} className="duo-row">
          <BotAvatar botId={id} name={title} avatar={bot?.avatar} size={30} />
          <div className="duo-bio"><b>{title}</b><p title={bot?.purpose}>{unavailable(bot) || bot?.purpose}</p></div>
          <button className="bot-icon-button" type="button" aria-label={`移出${title}`} disabled={busy} onClick={() => setIds(ids.filter(item => item !== id))}><IconX /></button>
        </div>;
      })}
    </div>
    {ids.length < 30 && bots.some(bot => !ids.includes(bot.id)) && <select className="field" aria-label="添加团队成员" value="" disabled={busy} onChange={event => setIds([...ids, event.target.value])}>
      <option value="" disabled>＋ 添加成员</option>
      {bots.filter(bot => !ids.includes(bot.id)).map(bot => <option key={bot.id} value={bot.id} disabled={!acceptsBotMessages(bot)}>{bot.name}{unavailable(bot) && ` · ${unavailable(bot)}`}</option>)}
    </select>}
    {!ready && <p className={ids.length < 2 ? "settings-hint" : "form-error"}>请选择 2 至 30 位可以接收消息的机器人。</p>}
    <label>团队名称<input disabled={busy} className="field" value={groupName} maxLength={40} onChange={event => setName(event.target.value)} /></label>
      {nameTaken && <p>已有同名团队，请换个名称。</p>}
    {error && <div role="alert" className="form-error">{error}</div>}
    <div className="duo-row duo-footer">
      <button className="btn-primary" type="button" disabled={busy || !ready || !groupName.trim() || nameTaken}
        onClick={() => void createGroup()}>创建并打开群聊</button>
    </div>
    </section>
    <section className="orbit-pane"><h3><Users/>团队 <small>{existing.length} 个</small></h3>
      {existing.map(group => <div key={group.id} className="station-group">
        <button type="button" className="station-row" aria-label={`打开 ${group.name}`} disabled={busy} onClick={() => onGroup(group.id)}>
          <span>{group.name}</span><small>{group.memberIds.length} 人 · 打开</small>
        </button>
        <p>{group.memberIds.map(id => byId.get(id)?.name ?? "已移除").join("、")}</p>
        {onInvite && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onInvite(group.memberIds)}>分别发消息</button>}
      </div>)}
      {!existing.length && <p className="settings-hint">还没有团队。创建后，可以在这里打开群聊或分别发消息。</p>}
    </section>
  </div>;
}
