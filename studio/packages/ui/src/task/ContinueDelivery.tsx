import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { call, type HostLink } from "../host/client.js";

/** Navigation only. Sending the next message still goes through the original session. */
export function ContinueDelivery({ link, taskId, resultId, open, primary = false }: {
  primary?: boolean;
  link: HostLink; taskId: string; resultId: string; open(taskId: string, sessionId: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, [link, taskId, resultId]);
  const resume = async () => {
    const token = ++request.current;
    setBusy(true);
    setError("");
    try {
      const view = await call(link, "GET /api/responsibility/:kind/:id", { kind: "task", id: taskId });
      if (token !== request.current) return;
      const chain = view.chains.find(c => c.rootId === taskId);
      if (chain?.outcome?.id !== resultId) setError("交付已变化，请打开最新版本。");
      else if (!chain.followUp?.reopen) setError("当前无法确定收件会话，请在责任链中核对负责人。");
      else open(taskId, chain.followUp.sessionId);
    } catch {
      if (token === request.current) setError("未能核对原会话，请重试。");
    } finally {
      if (token === request.current) setBusy(false);
    }
  };
  return <>
    <button type="button" className={primary ? "btn-primary delivery-continue" : "link-btn"} disabled={busy} onClick={() => void resume()} title="打开原任务的收件会话">
      <span>{busy ? "正在核对…" : "继续任务"}</span><ArrowUpRight size={primary ? 16 : 13} aria-hidden="true"/>
    </button>
    {error && <span role="alert" className="form-error">{error}</span>}
  </>;
}
