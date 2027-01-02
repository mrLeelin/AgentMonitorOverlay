import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Clock3, GitFork, ListChecks, ListTree, Users } from "lucide-react";
import type { ResponsibilityBot } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Markdown } from "../lib/markdown.js";
import { ResponsibilityMap } from "./ResponsibilityMap.js";
import type { Branch, responsibilityBranches } from "./responsibilityProjection.js";

type Tree = ReturnType<typeof responsibilityBranches>;
function Identity({ bot }: { bot: ResponsibilityBot }) {
  return <span className="rc-entry"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={20}/>{bot.name}</span>;
}
const kind = (row: Branch) => row.work ? row.work.nodes[0]?.lead ? "主控任务" : "独立执行卡"
  : row.request ? row.request.workId ? "@ 交办" : "@ 咨询" : row.type === "group" ? "团队" : "机器人";

export type BranchSelection = { tree: Tree; selected: string; select(id: string): void };
export function ResponsibilityBranches({ tree, selected, select, mode }: BranchSelection & { mode: "tree" | "strip" | "map" }) {
  const [folded, setFolded] = useState(new Set<string>());
  const nav = useRef<HTMLElement>(null);
  const path = new Set<string>();
  for (let id: string | undefined = selected; id && !path.has(id); id = tree.rows.get(id)?.parent) path.add(id);
  function choose(id: string) {
    // 横条展现所有工作，切回树或关系图时要能看见刚选中的分支。
    if (mode === "strip" && folded.size) {
      const next = new Set(folded);
      for (let p = tree.rows.get(id)?.parent; p; p = tree.rows.get(p)?.parent) next.delete(p);
      setFolded(next);
    }
    select(id);
  }
  useLayoutEffect(() => {
    if (mode === "map") return;
    const root = nav.current!;
    const reveal = () => {
      const port = root.parentElement!;
      const item = root.querySelector<HTMLElement>('[data-selected="true"]');
      if (!item || !port.clientWidth) return;
      const a = item.getBoundingClientRect(), b = port.getBoundingClientRect();
      if (a.left < b.left || a.right > b.right) port.scrollLeft += (a.left + a.right - b.left - b.right) / 2;
      if (mode === "tree" && a.top < b.top + 46) port.scrollTop += a.top - b.top - 46;
      else if (a.bottom > b.bottom) port.scrollTop += a.bottom - b.bottom + 9;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(root.parentElement!);
    return () => observer.disconnect();
  }, [selected, folded, mode]);
  const parents = [...tree.children.keys()].filter((id): id is string => !!id);
  const visible = (parent?: string, level = 0): React.ReactNode => tree.children.get(parent)?.map(row => {
    const hasChildren = tree.children.has(row.id);
    const hidden = folded.has(row.id);
    const Icon = row.type === "group" ? Users : row.work?.nodes[0]?.lead ? GitFork : ListChecks;
    const state = row.request?.requestState;
    const showClock = !row.request || !row.request.workId && (state === "queued" || state === "running" || state === "waiting");
    const Status = row.tone === "done" ? CheckCircle2 : row.tone === "warn" ? CircleAlert : showClock ? Clock3 : null;
    return <li key={row.id} data-path={path.has(row.id)} data-open={hasChildren && !hidden}
      style={mode === "tree" ? { paddingLeft: level === 0 ? 0 : level <= 3 ? 17 : 5 } : undefined}>
      <div className="rc-branch-row" data-testid={row.work ? "responsibility-root" : "responsibility-" + row.type}
        data-selected={row.id === selected} data-kind={row.type}>
        {hasChildren ? <button type="button" className="rc-fold" aria-label={(hidden ? "展开" : "收起") + row.title} aria-expanded={!hidden} onClick={() => {
          const next = new Set(folded); hidden ? next.delete(row.id) : next.add(row.id); setFolded(next);
        }}>{hidden ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}</button> : null}
        <button type="button" className="rc-branch-item" title={row.title} aria-current={selected === row.id} onClick={() => choose(row.id)}>
          {row.bot ? <BotAvatar botId={null} name={row.bot.name} avatar={row.bot.avatar} size={26}/> : <span className="rc-branch-icon"><Icon size={18}/></span>}
          <span className="rc-caption"><b>{row.title}</b><small>{kind(row)}</small>{row.request && <small title={row.request.text} className="rc-branch-question">{row.request.text}</small>}</span>
          {row.status && <small className="rc-branch-status" data-tone={row.tone ?? "normal"}>{Status && <Status size={12}/>}{row.status}</small>}
        </button>
      </div>
      {hasChildren && (!hidden || mode === "strip") && <ol>{visible(row.id, level + 1)}</ol>}
    </li>;
  });
  const toggle = !!parents.length && <button type="button" className="rc-all" onClick={() => setFolded(new Set(folded.size ? [] : parents))}>{folded.size ? "全部展开" : "全部收起"}</button>;
  return <nav className={mode === "tree" ? "rc-side-tree" : "rc-branches"} ref={nav} aria-label="交办的工作">
    {mode === "tree" ? <header><ListTree size={16}/><strong>负责与分工</strong>{toggle}</header> : mode === "map" && toggle}
    {mode === "map" ? <ResponsibilityMap selected={selected}>{visible()}</ResponsibilityMap> : <ol>{visible()}</ol>}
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
