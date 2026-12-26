import { useState } from "react";
import { BotAvatar } from "../bots/BotAvatar.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { COLUMN_NAMES, SESSION_LOOK } from "../lib/status.js";
import { attentionLabels, type Attention, type AttentionGroup, type NavTask } from "./navTasks.js";

interface Actions { current?: string; open(row: NavTask): void }

export function NavTaskRows({ rows, current, open }: Actions & { rows: readonly NavTask[] }) {
  return <div className="nav-task-rows">{rows.map(row => {
    const { task, status, recent } = row;
    const label = status ? SESSION_LOOK[status].label : COLUMN_NAMES[task.column];
    const title = task.title || recent?.title || "未命名任务";
    return <button type="button" key={task.id} className="nav-row" aria-current={current === task.id}
      title={title + " · " + label + "\n" + (recent ? "打开会话 · " + (recent.title || "未命名会话") : "打开任务")}
      data-task-id={task.id} onClick={() => open(row)}>
      <span className="name">{title}</span>
      <span className="nav-task-state" style={{ color: status ? SESSION_LOOK[status].text : undefined }}>{label}</span>
    </button>;
  })}</div>;
}

export function NavAttention({ groups, total, onOpenHome, ...actions }: Actions & { groups: AttentionGroup[]; total: number; onOpenHome?(botId: string): void }) {
  const [expanded, setExpanded] = useState(true);
  const [filter, setFilter] = useState<{ key: string; kind: Attention }>();
  if (!total) return null;
  return <section className="nav-section-box nav-attention" aria-label="主控和机器人待处理任务">
    <div className="nav-head"><button type="button" className="nav-fold" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? <IconChevronDown /> : <IconChevronRight />}待处理任务 <span className="nav-total">{total}</span>
    </button><span className="nav-rule" /></div>
    {expanded && <>
      <div className="nav-attention-grid nav-attention-labels"><span>主控 / 机器人</span>{Object.values(attentionLabels).map(label => <span key={label}>{label}</span>)}</div>
      {groups.map(group => {
        const selected = filter?.key === group.key && group.rows[filter.kind].length ? filter.kind : undefined;
        const title = (group.bot ? "机器人" : "主控") + " · " + group.title;
        return <div key={group.key}>
          <div className="nav-attention-grid">
            <span title={title}>{group.bot ? <BotAvatar botId={group.bot.id} name={group.bot.name} avatar={group.bot.avatar} size={16} onOpenHome={onOpenHome} /> : <span className="nav-lead-mark">主</span>}<span>{group.title}</span></span>
            {(Object.keys(attentionLabels) as Attention[]).map(kind => {
              const count = group.rows[kind].length;
              const label = title + " · " + attentionLabels[kind] + " " + count;
              return <button type="button" key={kind} disabled={!count} aria-label={label} title={label} data-kind={kind}
                aria-pressed={selected === kind} onClick={() => setFilter(selected === kind ? undefined : { key: group.key, kind })}>{count}</button>;
            })}
          </div>
          {selected && <NavTaskRows rows={group.rows[selected]} {...actions} />}
        </div>;
      })}
    </>}
  </section>;
}
