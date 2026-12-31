import { useEffect, useRef } from "react";
import type { RefsDriveStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { dismissToast, showToast } from "../lib/toast.js";

const key = "refs-drive-protection";

export function refsNotice(d: RefsDriveStatus["drive"]) {
  if (!d) return;
  if (d.state === "cleanup") return "ReFS 虚拟盘已删除，仍有设置待清理。";
  if (d.state !== "mounted") {
    if (d.auto) return `ReFS 虚拟盘 ${d.letter} 未挂载，请检查开机挂载设置。`;
    return;
  }
  const notices = [];
  if (d.optimization === "included") notices.push(`${d.letter} 盘仍在 Windows 自动优化计划中，共享块可能被拆分。`);
  if (d.optimization === "custom" || d.optimization === "unknown") notices.push(`请核对 ${d.letter} 盘的 Windows 自动优化计划。`);
  if (d.auto && d.startupUpgrade) notices.push("ReFS 开机挂载任务需要更新。");
  return notices.join("");
}

// Check once per local Host connection. A notification can only open settings, never request elevation.
export function useRefsNotice(link: HostLink | null, viewing: boolean, open: (target: { page: "refs-drive" }) => void) {
  const checked = useRef<HostLink | null>(null);
  useEffect(() => {
    if (!link) { checked.current = null; return; }
    if (viewing || checked.current === link) return;
    let active = true;
    const notify = (text?: string) => {
      if (!active) return;
      checked.current = link;
      if (text) showToast({ key, text, sticky: true, testId: "refs-drive-notice",
        action: { label: "查看设置", onClick: () => open({ page: "refs-drive" }) } });
    };
    void call(link, "POST /api/internal-plugins/refs-drive", {}, { action: "inspect" })
      .then(status => notify(refsNotice(status.drive)), () => notify("未能检查 ReFS 虚拟盘，请在设置中刷新。"));
    return () => { active = false; dismissToast(key); };
  }, [link, viewing, open]);
}
