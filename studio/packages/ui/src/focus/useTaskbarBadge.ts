import { useEffect } from "react";
import { type PlaneBotAttention } from "@amo-studio/protocol";
import type { HostState } from "../host/useHostState.js";
import { useFocusInbox } from "./useFocusInbox.js";
import type { LeadReviewAttention } from "./leadAttention.js";

export function useTaskbarBadge(host: HostState, planeJobs: readonly PlaneBotAttention[], leadReviews: readonly LeadReviewAttention[]): void {
  const { needs } = useFocusInbox(host, planeJobs, leadReviews, true);
  useEffect(() => {
    window.amo?.setTaskbarBadge?.(needs, badgeImage(needs));
  }, [needs]);
}

/** Windows overlays are raster images; draw at twice their nominal size for high DPI taskbars. */
export function badgeImage(count: number): string | null {
  if (count <= 0) return null;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#303238";
  ctx.beginPath();
  ctx.arc(16, 16, 16, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `600 ${count > 99 ? 14 : count > 9 ? 18 : 23}px "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(count > 99 ? "99+" : String(count), 16, 17);
  return canvas.toDataURL("image/png");
}
