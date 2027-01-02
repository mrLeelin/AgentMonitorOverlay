import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, CircleCheck, CircleDot, Clock3 } from "lucide-react";
import type { GroupWorkCard, StudioBot } from "@amo-studio/protocol";
import { BotAvatar } from "./BotAvatar.js";
import { groupCardStatus } from "./groupCardStatus.js";
import type { useDeliveryTimeline } from "../task/DeliveryInbox.js";

const filters = { all: "全部", running: "执行中", delivered: "已交付", review: "待验收", accepted: "已验收" } as const;
type Filter = keyof typeof filters;

/** 侧栏只在展开后显示原任务卡的进度和操作，和聊天里的任务卡共用同一套权限和回执。 */
export function GroupRelatedTasks({ cards, bots, cardView, reports, pending, accepted }: {
  cards: readonly GroupWorkCard[]; bots: readonly StudioBot[]; cardView(card: GroupWorkCard): ReactNode; pending: number; accepted: number;
  reports: ReturnType<typeof useDeliveryTimeline>["groupReports"];
}) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const rows = cards.map(card => {
    const {activity,status} = groupCardStatus(card);
    const report = reports?.get(card.taskId);
    const owner = bots.find(b=>b.id===card.ownerId);
    const name = card.ownerId ? card.owner ?? owner?.name ?? "原成员" : "本地主控";
    return {card, activity, status: report?.delivered ? report.status : status, report, owner, name};
  }).sort((a,b) => Number(!!b.report?.pending) - Number(!!a.report?.pending));
  const needle = query.trim().toLocaleLowerCase();
  const delivered = rows.filter(row => row.report?.delivered).length;
  const formal = pending > 0 || accepted > 0;
  const visible = all ? rows.filter(({card, activity, report, name}) => {
    const matches = filter === "all" || (filter === "review" ? report?.pending : filter === "accepted" ? report?.accepted : filter === "delivered" ? report?.delivered : activity === "running");
    return matches && [card.work.title, card.work.project, name, card.taskId].some(s => s.toLocaleLowerCase().includes(needle));
  }) : rows.slice(0,3);
  return <section className="gw-related bot-overview-section" aria-label="关联任务">
    <div className="bot-overview-section-head">
      <h3>关联任务</h3>
      <button type="button" className="link-btn" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "收起列表" : "查看全部"}<ChevronDown size={14}/></button>
    </div>
    <dl className="bot-group-stats" aria-label="群内工作概况">
      <div><dt>总计</dt><dd>{cards.length}</dd></div>
      {!formal && <div><dt>执行中</dt><dd>{rows.filter(row => row.activity === "running").length}</dd></div>}
      {(!formal || delivered > 0) && <div><dt>已交付</dt><dd>{delivered}</dd></div>}
      {formal && <div><dt>待验收</dt><dd data-attention={pending > 0}>{pending}</dd></div>}
      {formal && <div><dt>已验收</dt><dd>{accepted}</dd></div>}
    </dl>
    {all && <>
      <input type="search" className="field" aria-label="搜索关联任务" placeholder="搜索任务、项目或负责人" value={query} onChange={e=>setQuery(e.target.value)}/>
      <div className="group-task-filters">{(Object.keys(filters) as Filter[]).filter(key => key === filter || (key === "review" || key === "accepted" ? formal : key !== "delivered" || !formal || delivered)).map(key =>
        <button type="button" className="link-btn" key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{filters[key]}</button>)}</div>
    </>}
    <div className="gw-related-list">
      {visible.map(({card, activity, status, report, owner, name}) => {
        const Icon = activity === "review" ? Clock3 : activity === "accepted" || report?.delivered ? CircleCheck : CircleDot;
        return <details key={card.taskId} className="group-task-row">
          <summary>
            <span className="group-task-summary">
              <strong>{card.work.title}</strong>
              <span className="group-task-owner">{card.ownerId ? <><BotAvatar botId={null} name={name} avatar={owner?.avatar} size={20}/>{name}</> : "本地主控"}
                <span>{card.work.project}</span></span>
            </span>
            <span className="group-task-status" data-activity={activity}><Icon size={13}/>{status}</span>
            <ChevronRight size={14}/>
          </summary>
          {report && <div className="group-task-report">
            <div><span>第 {report.version} 版</span><button type="button" className="link-btn" onClick={report.open}>查看交付<ChevronRight size={14}/></button></div>
            {report.summary && <p>{report.summary}</p>}
          </div>}
          {cardView(card)}
        </details>;
      })}
      {!visible.length && <p className="bot-overview-empty">没有匹配的任务。</p>}
    </div>
  </section>;
}
