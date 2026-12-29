import { useState } from "react";
import { ChevronRight, MessagesSquare } from "lucide-react";
import type { BotGroupPost, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { showError } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { BOT_REQUEST_STATUS } from "./BotRequests.js";
import { coordinationLabels, suggestedMode } from "./groupRouting.js";
import type { GroupSelection } from "./GroupWork.js";

export function GroupCoordination({ link, groupId, root, stages, members, onAdopt, onContinue, reload }: {
  link: HostLink; groupId: string; root: BotGroupPost; stages: BotGroupPost[]; members: readonly StudioBot[];
  onAdopt?: (selection: GroupSelection) => void; onContinue?: (text: string, ids: string[]) => void; reload(): void;
}) {
  const [stopping, setStopping] = useState(false);
  const { stopped, issue, organized, acting, directReply, hostId } = root.coordination!;
  const summary = stages.find(p => p.coordination?.stage === "summary");
  const result = summary?.replies.find(r => r.status === "completed" && r.result?.trim());
  const answer = result?.result;
  const mode = suggestedMode(root.coordination!, answer);
  const review = stages.find(p => p.coordination?.stage === "review");
  const active = !stopped && !issue && !answer;
  const solo = organized && root.targetIds.length === 1;
  const status = issue ? "未完成" : stopped ? "已停止" : answer ? solo ? "已回复" : "方案已汇总" :
    solo ? directReply ? "回复中" : "正在分析" : summary ? "汇总中" : review ? "交叉补充中" : "收集意见中";
  const details = stages.filter(p => p !== summary && (!organized || p.replies.length > 0));
  const count = details.flatMap(p => p.replies).filter(r => r.status === "completed").length;
  async function stop() {
    setStopping(true);
    try {
      await call(link, "POST /api/bot-groups/:id/posts/:postId/stop-coordination", { id: groupId, postId: root.coordination!.rootId });
      reload();
    } catch (e) { showError(e instanceof Error ? e.message : String(e)); }
    finally { setStopping(false); }
  }
  function identity(id: string, saved?: string) {
    const bot = members.find(b => b.id === id);
    const name = bot?.name ?? saved ?? "原群成员";
    return <span className="gc-person"><BotAvatar botId={bot?.id ?? null} name={name} avatar={bot?.avatar} size={21}/>{name}</span>;
  }
  return <section className="gc-panel" aria-label="群聊协作进度">
    <header><MessagesSquare size={16}/><strong>{coordinationLabels[mode]}</strong><span role="status">{status}</span>
      {organized && <span>{acting ? "临时代管" : directReply ? "点名回复" : "自动组织"}</span>}
      {organized && active && identity(hostId)}
      {active && <button type="button" className="link-btn" disabled={stopping} onClick={() => void stop()}>{stopping ? "正在停止…" : "停止讨论"}</button>}
    </header>
    {details.length > 0 && <details>
      <summary><ChevronRight size={14}/>讨论过程 · {count} 条意见</summary>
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
      <div className="gc-line">{identity(result.botId, result.botName)}<small>{solo ? "回复" : "汇总"}</small></div>
      <Markdown source={answer}/>
      {!stopped && !issue && <footer>
        {onAdopt && members.some(b => b.id === result.botId) && <button type="button" className="btn-primary small" onClick={() => onAdopt({
          postId: summary.id, replyId: result.id, botId: result.botId, botName: result.botName, text: answer,
          coordination: mode === "discuss" ? undefined : mode, fromSummary: true, request: root.text,
        })}>预览交办</button>}
        {onContinue && <button type="button" className="btn-ghost small" onClick={() => onContinue(answer, root.targetIds)}>继续讨论</button>}
      </footer>}
    </>}
  </section>;
}
