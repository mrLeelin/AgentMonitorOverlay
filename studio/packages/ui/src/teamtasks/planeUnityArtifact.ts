import type { HostLink } from "../host/client.js";
import type { PlaneUnityEvidenceFile } from "@amo-studio/protocol";

export function planeUnityArtifactUrl(link: HostLink, taskId: string, runId: string, kind: "image" | "video" | "log" | "capture" | PlaneUnityEvidenceFile) {
  return `${link.url}/api/team-board/local/${encodeURIComponent(taskId)}/bot/unity-review/${encodeURIComponent(runId)}/${kind}?token=${encodeURIComponent(link.token)}`;
}
