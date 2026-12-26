import { Box } from "lucide-react";
import type { HostLink } from "../../host/client.js";
import { openSettingsPage } from "../navigation.js";
import { bytes, percent, statusNames, statusTone } from "./format.js";
import { useUnityConsole } from "./useUnityConsole.js";

export function UnityStatusLink({ link, rail }: { link: HostLink; rail: boolean }) {
  const { summary, error } = useUnityConsole(link, false);
  if (!summary || (summary.state === "off" && !summary.pid && !summary.waiting && !summary.paused)) return null;
  const state = error ? "error" : summary.state;
  const label = error ? "状态已过期" : summary.stage || statusNames[state];
  const memory = summary.memoryBytes == null ? undefined : bytes(summary.memoryBytes);
  const title = ["后台 Unity", label, memory && "内存 " + memory, summary.cpuPercent != null && "CPU " + percent(summary.cpuPercent),
    summary.waiting > 0 && "等待 " + summary.waiting + " 项"].filter(Boolean).join(" · ");
  return <button type="button" className={rail ? "nav-rail-btn unity-nav" : "unity-nav"} title={title} aria-label={title}
    data-testid="unity-status-link" data-tone={statusTone(state)} onClick={() => openSettingsPage("unity-verification")}>
    <Box size={15} aria-hidden="true" />
    {!rail && <><strong>Unity</strong><span>{label}</span>{memory && <small>{memory}</small>}{summary.waiting > 0 && <b>{summary.waiting}</b>}</>}
  </button>;
}
