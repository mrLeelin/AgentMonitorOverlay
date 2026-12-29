import { EXECUTION_LABELS, type TurnRequest, type TurnTiming } from "@amo-studio/protocol";
import { effortLabel } from "../lib/choices.js";
import { Mark } from "./pickers.js";
import { formatDuration, MIN_SAMPLE_MS, type TurnItem } from "./turns.js";

export function speedDescription(turn?: TurnItem): string {
  if (turn?.decode?.basis === "request") return "子 agent 的速度按整次请求估算，包含等首个 token 的时间。";
  if (turn?.decode?.basis === "stream") return "按能与用量配对的首末输出片段估算，含推理。跨工具、审批或重试的样本不参与测速。";
  if (turn?.raw?.runtime === "codex") return "旧版估算可能包含工具和等待时间。";
  return "按有计时记录的输出 token 和生成时间计算。";
}

/** Only show settings from this turn's RPC receipt. The user may have changed models since then. */
export function RequestRows({ request }: { request: TurnRequest }) {
  const { profileId, channel, model, effort, serviceTier, execution, runtime = "codex" } = request;
  const fast = !serviceTier ? "默认" : serviceTier === "default" ? "关" : serviceTier === "priority" ? "开" : serviceTier;
  const approval = runtime === "codex" && execution?.verified && execution.mode !== "read-only" &&
    (execution.approval === "untrusted" ? "逐条询问" : execution.reviewer === "auto_review" ? "自动审核"
      : execution.approval === "on-request" ? "按需询问" : execution.approval === "never" && execution.mode === "limited" ? "越界直接拒绝" : undefined);
  return <>
    <dt>请求渠道</dt><dd>{channel}</dd>
    <dt>请求模型</dt>
    <dd className="usage-model">
      <Mark profile={{ id: profileId, label: channel, model: model ?? null, provider: null, runtime }} small />
      <span>{model || "默认"} · 思考 {effort ? effortLabel(effort) : "默认"}</span>
    </dd>
    <dt>本轮权限</dt><dd data-testid="turn-execution">{execution?.verified ? EXECUTION_LABELS[execution.mode] : "未核实"}{approval && " · " + approval}</dd>
    {runtime === "codex" && <><dt>Fast 请求</dt><dd title="仅显示发送给 Codex 的请求，服务端实际档位未知。">{fast}</dd></>}
  </>;
}

function duration(ms: number) {
  if (ms < 1000) return `${ms} 毫秒`;
  return ms < 60000 ? `${Number((ms / 1000).toFixed(2))} 秒` : formatDuration(ms);
}

export function TimingBreakdown({ timing, tokens, total }: { timing: TurnTiming; tokens: number; total: number }) {
  const { wallMs, firstOutputMs, decodeMs, toolMs, waitMs, otherMs } = timing;
  const parts = [
    { part: "decode", label: "输出采样", ms: decodeMs, hint: "能与输出 token 配对的流式片段" },
    { part: "tool", label: "工具执行", ms: toolMs, hint: "并行工具的重叠时间只计一次，扣除审批等等待" },
    { part: "wait", label: "已知等待", ms: waitMs, hint: "审批、同步提问、上下文压缩和重试至恢复活动的时间" },
    { part: "other", label: "其他用时", ms: otherMs, hint: "包含无法单独识别的模型等待、网络传输、未配对的输出和其他空档" },
  ];
  const note = decodeMs < MIN_SAMPLE_MS ? "有效采样不足，未计算速度"
    : tokens < total ? `仅 ${tokens.toLocaleString("en-US")} / ${total.toLocaleString("en-US")} 个输出 token 参与测速`
    : timing.incomplete ? "部分计时记录不完整" : null;
  return <section className="usage-timing" aria-label="本轮计时">
    <div className="usage-timing-title"><strong>本轮计时</strong><span>{duration(wallMs)}</span></div>
    <div className="usage-timing-bar" aria-hidden="true">{parts.map(p => <span key={p.part} data-part={p.part} style={{ flexGrow: p.ms }} />)}</div>
    {parts.map(p => <div key={p.part} data-part={p.part} className="usage-timing-row" title={p.hint}><span>{p.label}</span><span>{duration(p.ms)}</span></div>)}
    {firstOutputMs !== undefined && <div className="usage-timing-note" title="从回合开始到首次收到推理、计划或回复片段，已计入本轮用时。">首次输出用时 {duration(firstOutputMs)}</div>}
    {note && <div className="usage-timing-note">{note}</div>}
  </section>;
}
