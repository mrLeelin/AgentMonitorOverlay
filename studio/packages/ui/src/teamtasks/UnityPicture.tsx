import { useState } from "react";
import { Download } from "lucide-react";
import type { PlaneUnityRun } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { planeUnityArtifactUrl } from "./planeUnityArtifact.js";
import { RunPictures } from "../settings/unity/RunReport.js";
import "./unity-picture.css";

/** Use the run-specific endpoint so switching submissions never shows another candidate's picture. */
export function UnityPicture({ link, taskId, run }: { link: HostLink; taskId: string; run: PlaneUnityRun }) {
  const [error, setError] = useState(false);
  if (!run.image) return null;
  if (run.visualAudit?.screenshots) return <RunPictures key={run.id} link={link} taskId={taskId} runId={run.id}
    pictures={run.visualAudit.screenshots.map(p => ({ label: p.label, diagnostic: run.state === "failed" }))} />;
  const src = planeUnityArtifactUrl(link, taskId, run.id, "image");
  const format = run.image === "gif" ? "GIF" : "PNG";
  const label = run.state === "failed" ? "本轮 Unity 诊断图片" : "本版 Unity 验收图片";
  return <figure className="unity-picture" data-testid="unity-picture">
    {error ? <div role="status">图片加载失败，请核对本轮运行记录。<button type="button" className="link-btn" onClick={() => setError(false)}>重试</button></div>
      : <img src={src} alt={label} onError={() => setError(true)} />}
    <figcaption>
      <span>{run.image === "gif" ? "GIF 动图" : "运行截图"}</span>
      <a href={src} download={`runtime.${run.image}`}><Download size={14} aria-hidden="true" />下载 {format}</a>
    </figcaption>
  </figure>;
}
