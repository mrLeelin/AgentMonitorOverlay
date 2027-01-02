import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Square } from "lucide-react";
import type { BotGroupPost, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { showError } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { BOT_REQUEST_STATUS } from "./BotRequests.js";
import { coordinationLabels } from "./groupRouting.js";
import type { GroupSelection } from "./GroupWork.js";
import { PostTools, type PostProps } from "./GroupPolicy.js";

export function GroupCoordination({ link, groupId, root, stages, members, onAdopt, onContinue, reload, projectTools, localProgress, showProgressReply }: {
  localProgress?: ReactNode; showProgressReply: boolean;
  projectTools?: PostProps;
  link: HostLink; groupId: string; root: BotGroupPost; stages: BotGroupPost[]; members: readonly StudioBot[];
  onAdopt?: (selection: GroupSelection) => void; onContinue?: (text: string, ids: string[]) => void; reload(): void;
}) {
  const [stopping, setStopping] = useState(false);
  const [expanded, setExpanded] = useState<boolean>();
  const [showMeta, setShowMeta] = useState(false);
  const { stopped, issue, organized, acting, directReply, hostId } = root.coordination!;
  const summary = stages.find(p => p.coordination?.stage === "summary");
  const result = summary?.replies.find(r => r.status === "completed" && r.result?.trim());
  const answer = result?.result;
  const mode = root.coordination!.mode;
  const review = stages.find(p => p.coordination?.stage === "review");
  const active = !stopped && !issue && !answer;
  const inspection = root.coordination?.resolution === "inspection";
  const solo = organized && (root.targetIds.length === 1 || !!root.coordination?.resolution && (!inspection || mode==="discuss"));
  const status = issue ? "未完成" : stopped ? "已停止" : answer ? solo ? "已回复" : "方案已汇总" :
    root.coordination?.resolution==="dispatch" ? "正在安排成员" : inspection && !summary && !root.replies.length ? "正在查询项目" : solo ? directReply ? "回复中" : "正在分析" : summary ? "汇总中" : review ? "交叉补充中" : "收集意见中";
  const details = stages.filter(p => p !== summary && (!organized || p.replies.length > 0));
  const count = details.flatMap(p => p.replies).filter(r => r.status === "completed").length;
  const brief = !!root.coordination?.rule && !solo && !!answer && !stopped && !issue && count > 0 &&
    details.every(stage=>stage.replies.every(r=>r.status==="completed" && !!r.result && r.result.length<=150));
  const showDetails = expanded ?? brief;
  async function stop() {
    setStopping(true);
    try {
      await call(link, "POST /api/bot-groups/:id/posts/:postId/stop-coordination", { id: groupId, postId: root.coordination!.rootId });
      reload();
    } catch (e) { showError(e instanceof Error ? e.message : String(e)); }
    finally { setStopping(false); }
  }
  function identity(id: string, saved?: string, size = 22) {
    const bot = members.find(b => b.id === id);
    const name = bot?.name ?? saved ?? "原群成员";
    return <span className="gc-person"><BotAvatar botId={bot?.id ?? null} name={name} avatar={bot?.avatar} size={size}/>{name}</span>;
  }
  const allowActions = !stopped && !issue && !root.coordination?.resolution;
  const adopt = allowActions && onAdopt && summary && result && answer && members.some(b=>b.id===result.botId) ? () => onAdopt({
    postId: summary.id, replyId: result.id, botId: result.botId, botName: result.botName, text: answer,
    coordination: mode === "discuss" ? undefined : mode, fromSummary: true, request: root.text,
  }) : undefined;
  const resume = allowActions && onContinue && answer ? () => onContinue(answer,root.targetIds) : undefined;
  const label = root.coordination?.resolution==="recognize" ? "交付反馈" : root.coordination?.resolution==="revision" ? "修改意见" : root.coordination?.resolution==="append" ? "追加要求" :
    root.coordination?.resolution==="progress" ? "任务进展" : inspection || root.coordination?.resolution === "directories" ? "只读查看" : root.coordination?.resolution ? "项目消息" : coordinationLabels[mode];
  const route = organized && (acting ? "临时代管" : directReply ? "点名回复" : "自动组织");
  const speaker = result ? identity(result.botId, result.botName, 32) : organized && identity(hostId, undefined, 32);
  const panel = (more?:ReactNode) => <section className="gc-panel" aria-label="群聊协作进度" data-speaker={!!speaker} data-active={active}>
    <header className="gc-line">
      {speaker}
      <button type="button" className="gc-meta" aria-expanded={showMeta} onClick={() => setShowMeta(!showMeta)}>
        <strong>{label}</strong><ChevronDown size={13}/>
      </button>
      <span role="status" className={answer && solo && !issue && !stopped && !root.scope?.batch && !showMeta ? "gc-complete" : undefined}>{status}</span>
      {showMeta && route && <span>{route}</span>}
      {active && <button type="button" className="link-btn" disabled={stopping} onClick={() => void stop()}><Square size={12}/>{stopping ? "正在停止…" : "停止讨论"}</button>}
      {more}
    </header>
    {showMeta && <div className="gc-facts">{result && (solo ? "成员回复" : "汇总回复")}<time dateTime={root.createdAt}>{new Date(root.createdAt).toLocaleString()}</time></div>}
    {details.length > 0 && <details open={showDetails}>
      <summary onClick={e=>{e.preventDefault();setExpanded(!showDetails);}}><ChevronRight size={14}/>讨论过程 · {count} 条意见</summary>
      {details.map(p => <div key={p.id} className="gc-stage">
        <strong>{p.coordination?.stage === "review" ? "交叉补充" : "成员意见"}</strong>
        {organized && p.coordination?.stage === "review" && <p>{p.text}</p>}
        {(organized ? p.replies.map(r => r.botId) : p.targetIds).map(id => {
          const reply = p.replies.find(r => r.botId === id);
          return <div key={id}>
            <div className="gc-line">{identity(id, reply?.botName)}<small>{reply ? BOT_REQUEST_STATUS[reply.status] : active ? "等待中" : "未执行"}</small></div>
            {reply?.result && <Markdown source={reply.result}/>}
          </div>;
        })}
      </div>)}
    </details>}
    {issue && <p className="form-error" role="alert">{issue}</p>}
    {summary && result && answer && <>
      {showDetails && details.length > 0 && <div className="gc-line">{identity(result.botId, result.botName)}<small>汇总回复</small></div>}
      {localProgress && showProgressReply && <Markdown source={answer}/>}
      {typeof localProgress==="string" ? <div className="gw-answer"><Markdown source={localProgress}/></div> : localProgress ?? <Markdown source={answer}/>}
      {!projectTools && (adopt || resume) && <footer>
        {adopt && <button type="button" className="btn-primary small" onClick={adopt}>预览交办</button>}
        {resume && <button type="button" className="btn-ghost small" onClick={resume}>继续讨论</button>}
      </footer>}
    </>}
  </section>;
  return projectTools ? <PostTools {...projectTools} answer={answer} adopt={adopt} resume={resume} panel={panel}/> : panel();
}
