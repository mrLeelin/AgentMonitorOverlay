import { useState, type ReactNode } from "react";
import { COMMUNICATION_KINDS, type CommunicationCounts, type CommunicationStats } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { fmtTokens } from "./statsData.js";

const number = (n: number) => n.toLocaleString("zh-CN");
const estimate = (r: CommunicationCounts) => r.estimatedInput + r.estimatedReads;
const tabs = { kinds: "消息类型", tasks: "任务", bots: "收件机器人", references: "原文读取", duplicates: "重复送达" };
type Tab = keyof typeof tabs;
type Bot = CommunicationStats["bots"][number];

function nameWithAvatar(bot: Bot) {
  return <span className="stats-mname"><BotAvatar botId={bot.removed ? null : bot.botId} avatar={bot.avatar} name={bot.name} size={18} />{bot.name}</span>;
}

export function CommunicationUsage({ stats, range }: { stats?: CommunicationStats; range: string }) {
  const [tab, setTab] = useState<Tab>("kinds");
  if (!stats) return <div className="settings-hint">当前时段还没有协作记录。后台启用统计后，机器人来信、任务派工和原文读取会显示在这里。</div>;
  const data = stats.totals;
  const { turns } = stats;
  const tiles = [
    ["协作输入估算", fmtTokens(estimate(data)), "含原文读取 · Token"],
    ["已送达", number(data.delivered), "同条重试只记一次"],
    ["仅在聊天展示", number(data.silent), "未唤醒收件方"],
    ["原文读取", number(data.reads), number(data.readChars) + " 字符"],
  ];
  const botAt = new Map(stats.bots.map(b => [b.botId, b]));
  const rows: { id: string; label: ReactNode; counts: CommunicationCounts; title?: string }[] =
    tab === "kinds" ? stats.kinds.map(r => ({ id: r.kind, label: COMMUNICATION_KINDS[r.kind], counts: r })) :
    tab === "bots" ? stats.bots.map(r => ({ id: r.botId, label: nameWithAvatar(r), counts: r })) :
    tab === "tasks" ? stats.tasks.map(r => {
      const bot = r.botId && botAt.get(r.botId);
      return { id: r.taskId ?? "topic", label: bot ? nameWithAvatar(bot) : r.title, counts: r, title: [r.title, r.taskId].filter(Boolean).join(" · ") };
    }) : [];
  const peak = Math.max(1, estimate(rows[0]?.counts ?? data));
  return <div className="stats-communication" data-testid="communication-stats">
    <div className="stats-note">{range} · 自启用起记录。按文本估算，实际用量见「模型用量」。</div>
    <div className="stats-tiles">
      {tiles.map(([label, value, note]) => <div className="stats-tile" key={label}>
        <span className="stats-tile-k">{label}</span><span className="stats-tile-v">{value}</span><span className="stats-tile-d">{note}</span>
      </div>)}
    </div>
    <div className="stats-communication-volume">
      <span>业务原文 <b>{number(data.originalChars)}</b> 字符</span>
      <span>自动送入 <b>{number(data.projectedChars)}</b> 字符</span>
      <span>含角色和版本提示 <b>{number(data.inputChars)}</b> 字符</span>
    </div>
    {!!turns.linked && <div className="stats-note" data-testid="communication-turns">
      关联 {number(turns.linked)} 轮，{number(turns.metered)} 轮报告用量。整轮输入 {number(turns.input)}（含缓存 {number(turns.cached)}），输出 {number(turns.output)} Token。
      已结束 {number(turns.finished)} 轮，累计 {(turns.elapsedMs / 1000).toFixed(1)} 秒，失败或中断 {number(turns.failed)} 轮。
    </div>}
    <div className="stats-filters">
      <span className="stats-seg" role="group" aria-label="协作明细">
        {(Object.keys(tabs) as Tab[]).map(k => <button type="button" key={k} onClick={() => setTab(k)} aria-pressed={tab === k}>{tabs[k]}</button>)}
      </span>
      <span className="stats-note">{tab === "references" ? "按读取字符数列出前 20 项" : tab === "duplicates" ? "按重复字符数列出前 20 项" : "按估算 Token 从高到低排列"}</span>
    </div>
    <div key={tab} className="stats-table-wrap">
      {tab === "duplicates" ? stats.duplicates.length ? <table className="stats-table">
        <thead><tr><th>来源</th><th>消息编号示例</th><th>重复次数</th><th>字符</th></tr></thead>
        <tbody>{stats.duplicates.map(r => <tr key={r.ref}><td>{COMMUNICATION_KINDS[r.kind]}</td>
          <td className="stats-communication-ref" title={r.ref}><code>{r.ref}</code></td><td>{number(r.repeats)}</td><td>{number(r.chars)}</td></tr>)}</tbody>
      </table> : <span className="stats-note">当前时段没有重复送达的消息。</span> : tab === "references" ? stats.references.length ? <table className="stats-table">
        <thead><tr><th>来源</th><th>引用编号</th><th>读取次数</th><th>字符</th></tr></thead>
        <tbody>{stats.references.map(r => <tr key={r.kind + r.ref}><td>{COMMUNICATION_KINDS[r.kind]}</td>
          <td className="stats-communication-ref" title={r.ref}><code>{r.ref}</code></td><td>{number(r.reads)}</td><td>{number(r.readChars)}</td></tr>)}</tbody>
      </table> : <span className="stats-note">当前时段没有读取记录。</span> : rows.length ? <table className="stats-table">
        <thead><tr><th>{tabs[tab]}</th><th>送达</th><th>仅展示</th><th>重复</th><th>超预算</th><th>读取</th><th>估算 Token</th></tr></thead>
        <tbody>{rows.map(({ id, label, counts: r, title }) => <tr key={id}><td title={title}>{label}</td>
          <td>{number(r.delivered)}</td><td>{number(r.silent)}</td><td>{number(r.repeated)}</td><td>{number(r.overBudget)}</td><td>{number(r.reads)}</td>
          <td><span className="stats-share"><i style={{ width: 100 * estimate(r) / peak + "%" }} /></span>{number(estimate(r))}</td></tr>)}</tbody>
      </table> : <span className="stats-note">当前时段没有机器人收件记录。</span>}
    </div>
    <div className="stats-hint">重复按同一会话、同一模型上下文收到的相同业务文本计数。超预算包含为保留完整指令而送入的长消息。估算不含系统提示、工具定义、图片和模型历史重放。</div>
  </div>;
}
