import type { ToolKind, WorkActivity } from "@amo-studio/protocol";
import { Clock3, FileCode2, Files } from "lucide-react";
import { useEffect, useState } from "react";
import "./workActivity.css";

const actions: Record<ToolKind, string> = {
  command: "执行命令", read: "读取文件", search: "搜索项目", list: "查看目录", edit: "修改文件", web: "查询网页",
  mcp: "调用工具", subagent: "调用子代理", plan: "更新计划", review: "审阅改动", other: "使用工具",
};

export function ActivityTime({ since }: { since?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);
  if (!since) return null;
  const seconds = Math.floor((now - Date.parse(since)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return <time className="work-elapsed" dateTime={since} title="当前回合运行时间"><Clock3 size={13} aria-hidden/>已运行 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</time>;
}

export function ActivityLine({ live, current, clock }: { live: WorkActivity; current?: string; clock?: boolean }) {
  const { tool } = live;
  const changes = tool?.changes;
  const action = tool && actions[tool.kind];
  const label = !tool || !action || tool.kind === "plan" && current && tool.status === "completed" ? current || "正在处理任务" :
    tool.status === "running" ? "正在" + action : tool.status === "completed" ? "已" + action : action + (tool.status === "failed" ? "失败" : "已拒绝");
  return <span className="work-live">
    <span className="work-live-line">
      <span className="work-levels" aria-hidden><i/><i/><i/><i/><i/></span>
      <span>{label}</span>
      {clock && <ActivityTime since={live.startedAt}/>}
    </span>
    {(tool?.file || changes) && <span className="work-live-file">
      {tool?.file ? <><FileCode2 size={14} aria-hidden/><span>{tool.file}</span></> : <><Files size={14} aria-hidden/>{changes?.files} 个文件</>}
      {changes && <span className="work-live-diff" title="本次工具调用记录的增删行数">+{changes.added} <span>−{changes.removed}</span></span>}
    </span>}
  </span>;
}
