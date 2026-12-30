import { useState } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Clock3, GitFork, ListChecks, Users } from "lucide-react";
import type { ResponsibilityBot } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Markdown } from "../lib/markdown.js";
import type { Branch, responsibilityBranches } from "./responsibilityProjection.js";

type Tree = ReturnType<typeof responsibilityBranches>;
function Identity({ bot }: { bot: ResponsibilityBot }) {
  return <span className="rc-entry"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={20}/>{bot.name}</span>;
}
const kind = (row: Branch) => row.work ? row.work.nodes[0]?.lead ? "主控任务" : "独立执行卡"
  : row.request ? row.request.workId ? "@ 交办" : "@ 咨询" : row.type === "group" ? "群组" : "机器人";

export function ResponsibilityBranches({ tree, selected, select }: { tree: Tree; selected?: string; select(id: string): void }) {
  const [folded, setFolded] = useState(new Set<string>());
  const parents = [...tree.children.keys()].filter((id): id is string => !!id);
  const visible = (parent?: string, level = 0): React.ReactNode => tree.children.get(parent)?.map(row => {
    const hasChildren = tree.children.has(row.id);
    const hidden = folded.has(row.id);
    const Icon = row.type === "group" ? Users : row.work?.nodes[0]?.lead ? GitFork : ListChecks;
    const done = /已(完成|回复|验收|交付)/u.test(row.status ?? "");
    const blocked = /待你|等你|需关注|失败|待补验/u.test(row.status ?? "");
    const Status = done ? CheckCircle2 : blocked ? CircleAlert : Clock3;
    return <li key={row.id}>
      <div className="rc-branch-row" data-testid={row.work ? "responsibility-root" : "responsibility-" + row.type}
        data-selected={row.id === selected} style={{ paddingInlineStart: Math.min(4, level) * 14 }}>
        {hasChildren ? <button type="button" className="rc-fold" aria-label={(hidden ? "展开" : "收起") + row.title} aria-expanded={!hidden} onClick={() => {
          const next = new Set(folded); hidden ? next.delete(row.id) : next.add(row.id); setFolded(next);
        }}>{hidden ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}</button> : <i/>}
        <button type="button" className="rc-branch-item" title={row.title} aria-current={selected === row.id} onClick={() => select(row.id)}>
          {row.bot ? <BotAvatar botId={row.bot.id} name={row.bot.name} avatar={row.bot.avatar} size={21}/> : <Icon size={16}/>}
          <span><small>{kind(row)}</small><b>{row.title}</b>{row.request && <small title={row.request.text} className="rc-branch-question">{row.request.text}</small>}</span>
          {row.status && <small className="rc-branch-status" data-tone={blocked ? "warn" : done ? "done" : "normal"}><Status size={12}/>{row.status}</small>}
        </button>
      </div>
      {hasChildren && !hidden && <ol>{visible(row.id, level + 1)}</ol>}
    </li>;
  });
  return <nav className="rc-branches" aria-label="交办的工作">
    <header><strong>负责与分工</strong>{!!parents.length && <button type="button" className="link-btn" onClick={() => setFolded(new Set(folded.size ? [] : parents))}>{folded.size ? "全部展开" : "全部收起"}</button>}</header>
    <ol>{visible()}</ol>
  </nav>;
}

export function BranchDetail({ row, tree, select, onOpen }: { row: Branch; tree: Tree; select(id: string): void; onOpen(id: string, sessionId?: string): void }) {
  const request = row.request, chat = request?.conversation;
  const work = request?.workId ? tree.rows.get(request.workId) : undefined;
  const children = tree.children.get(row.id) ?? [];
  return <div className="rc-detail">
    <div className="rc-intro"><h3>{kind(row)}</h3><div className="rc-line">
      {request?.sender && <><Identity bot={request.sender}/> → </>}
      {row.bot ? <Identity bot={row.bot}/> : row.title}
      {request && <small>{request.status} · {new Date(request.createdAt).toLocaleString("zh-CN")}</small>}
    </div></div>
    {request && <>
      <section><h4>原请求</h4><div className="rc-goal">{request.text}</div></section>
      <section><h4>回复</h4>{request.result ? <Markdown source={request.result}/> : <span>{request.status}</span>}</section>
      {chat && <button type="button" className="btn-ghost small" onClick={() => onOpen(chat.taskId, chat.sessionId)}>打开原会话 <ArrowUpRight size={13}/></button>}
    </>}
    {children.length > 0 && <section><h4>{request ? "关联工作与协作" : row.type === "group" ? "负责人及工作" : "工作与协作"}</h4>
      {children.map(child => <button key={child.id} className="rc-receipt" type="button" onClick={() => select(child.id)}>
        <small>{kind(child)}</small>{child.bot ? <Identity bot={child.bot}/> : <span>{child.title}</span>} {child.status}<ChevronRight size={13}/>
      </button>)}</section>}
    {work && !children.includes(work) && <button type="button" className="link-btn" onClick={() => select(work.id)}>查看关联工作 · {work.title}</button>}
  </div>;
}
