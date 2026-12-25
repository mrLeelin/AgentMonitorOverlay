import type { StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { BotAvatar } from "./BotAvatar.js";

export function capabilityChoices(bots: readonly StudioBot[], workspace?: Workspace) {
  return bots.filter(bot => bot.enabled && (!workspace?.allowedBotIds || workspace.allowedBotIds.includes(bot.id)));
}

export function CapabilityChips({ refs, bots, disabled, onRemove, onAdd }: {
  refs: NonNullable<Task["capabilityBots"]>;
  bots: readonly StudioBot[];
  disabled: boolean;
  onRemove(id: string): void;
  onAdd(id: string): void;
}) {
  if (!refs.length) return null;
  const remaining = bots.filter(bot => !refs.some(ref => ref.id === bot.id));
  return <div className="capability-chips" role="group" aria-label="协作" title="借用职责、经验和技能。沿用当前模型和权限，不另开会话。">
    <span>协作</span>
    {refs.map(ref => {
      const bot = bots.find(candidate => candidate.id === ref.id);
      const name = bot?.name ?? ref.name;
      return <span key={ref.id} className="bot-identity capability-chip" title={bot?.purpose || name}>
        <BotAvatar botId={ref.id} name={name} avatar={bot?.avatar} size={19} />
        <span>{name}{!bot && "（不可用）"}</span>
        <button type="button" className="btn-ghost small" aria-label={`移除${name}`} disabled={disabled} onClick={() => onRemove(ref.id)}>×</button>
      </span>;
    })}
    {!!remaining.length && <label className="capability-add">＋
      <select aria-label="添加协作" value="" disabled={disabled} onChange={e => { if (e.target.value) onAdd(e.target.value); }}>
        <option value="" disabled>添加协作</option>
        {remaining.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select>
    </label>}
  </div>;
}
