import { useEffect, useState, type ReactNode } from "react";
import type { DeliveryCounts, DeliveryStats, ModelProfile } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Mark } from "../chat/pickers.js";
import { call, type HostLink } from "../host/client.js";
import { SettingsPageActions } from "./PageActions.js";

const roles = { all: "全部参与", execution: "执行与协作", lead: "主控" };
const dimensions = { bots: "机器人", projects: "项目", models: "模型", routes: "派工路线" };
type Dimension = keyof typeof dimensions;
const count = (row: DeliveryCounts) => row.accepted + row.returned;
const number = (n: number) => n.toLocaleString("zh-CN");
const rate = (row: DeliveryCounts) => count(row) ? (100 * row.accepted / count(row)).toFixed(1) + "%" : "—";

export function DeliveryAnalysis({ link, profiles }: { link: HostLink; profiles: readonly ModelProfile[] }) {
  const [role, setRole] = useState<keyof typeof roles>("all");
  const [dimension, setDimension] = useState<Dimension>("bots");
  const [report, setReport] = useState<DeliveryStats>();
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let current = true;
    setReport(undefined);
    setError("");
    call(link, "GET /api/stats/deliveries", {}, undefined, { role }).then(
      result => { if (current) setReport(result); },
      err => { if (current) setError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { current = false; };
  }, [link, role, revision]);

  return <div className="stats-communication stats-delivery" data-testid="delivery-stats">
    <SettingsPageActions>
      <button type="button" className="btn-ghost small" disabled={!report && !error} onClick={() => refresh(n => n + 1)}>重新统计</button>
    </SettingsPageActions>
    <div className="stats-filters">
      <span className="stats-seg" role="group" aria-label="交付角色">
        {(Object.keys(roles) as (keyof typeof roles)[]).map(k => <button key={k} type="button" aria-pressed={role === k} onClick={() => setRole(k)}>{roles[k]}</button>)}
      </span>
      <span className="stats-note">全部历史 · 每次验收按参与的机器人分别计数</span>
    </div>
    {error ? <span role="alert" className="form-error">{error}</span> : !report ? <span className="stats-note" role="status">正在汇总交付记录…</span> :
      count(report.totals) ? <Breakdown report={report} dimension={dimension} select={setDimension} profiles={profiles} /> :
      <span className="settings-hint">还没有该角色的验收记录。主控或用户通过、退回机器人交付后，结果会显示在这里。</span>}
  </div>;
}

function Breakdown({ report, dimension, select, profiles }: { report: DeliveryStats; dimension: Dimension; select(next: Dimension): void; profiles: readonly ModelProfile[] }) {
  const { totals } = report;
  const tiles = [["验收参与次数", number(count(totals))], ["通过", number(totals.accepted)], ["退回", number(totals.returned)], ["通过率", rate(totals)]];
  const rows: { key: string; label: ReactNode; row: DeliveryCounts }[] =
    dimension === "bots" ? report.bots.map(row => ({ key: row.botId, row, label: <span className="stats-mname">
      <BotAvatar botId={row.botId} name={row.name} avatar={row.avatar} size={18} />{row.name}</span> })) :
    dimension === "projects" ? report.projects.map(row => ({ key: row.workspaceId, row, label: row.name })) :
    dimension === "routes" ? report.routes.map(row => ({ key: row.routeKey ?? "", row, label: !row.routeKey ? "未指定路线" :
      row.routeKey === "fallback" ? "兜底路线" : row.name ?? row.routeKey })) :
    report.models.map(row => {
      const profile = profiles.find(p => p.id === row.profileId);
      return { key: JSON.stringify(row), row, label: <span className="stats-mname">
        {profile ? <Mark profile={profile} small /> : <span aria-hidden="true">◇</span>}
        {row.model === undefined ? "型号未记录" : row.model ?? "默认型号"}
        <small>{profile?.label ?? row.profileId ?? "渠道未记录"} · 思考等级未记录</small>
      </span> };
    });
  return <>
    <div className="stats-tiles">
      {tiles.map(([label, value]) => <div className="stats-tile" key={label}>
        <span className="stats-tile-k">{label}</span><span className="stats-tile-v">{value}</span>
      </div>)}
    </div>
    <div className="stats-filters">
      <span className="stats-seg" role="group" aria-label="交付明细">
        {(Object.keys(dimensions) as Dimension[]).map(k => <button type="button" key={k} onClick={() => select(k)} aria-pressed={dimension === k}>按{dimensions[k]}</button>)}
      </span>
      <span className="stats-note">按参与次数从高到低排列</span>
    </div>
    <div key={dimension} className="stats-table-wrap">
      <table className="stats-table">
        <thead><tr><th>{dimensions[dimension]}</th><th>参与次数</th><th>通过</th><th>退回</th><th>通过率</th></tr></thead>
        <tbody>{rows.map(({ key, label, row }) => <tr key={key}>
          <td>{label}</td><td>{number(count(row))}</td><td>{number(row.accepted)}</td><td>{number(row.returned)}</td>
          <td><span className="stats-share"><i style={{ width: rate(row) }} /></span>{rate(row)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className="stats-hint">仅统计现有机器人的记录，不含系统自动退回。多人协作时，同一交付会计入多位机器人的记录。模型按交付时的渠道和型号归类。</div>
  </>;
}
