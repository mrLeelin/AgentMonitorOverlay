import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import { Lightbox } from "../attach/MessageAttachments.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import "./operation-receipt.css";

type Source = { link: HostLink; workspaceId?: string; sessionId?: string; groupId?: string; operation: { id: string; image?: true; taskId?: string } };

// Keep heavy evidence local to the visible component. Closing the record drops its data and unsubscribes it.
function Evidence({ source, part }: { source: Source; part: "image" | "detail" }) {
  const { link, workspaceId, groupId, sessionId, operation: { id, taskId } } = source;
  const [busy, setBusy] = useState(true);
  const [zoom, setZoom] = useState(false);
  const [value, setValue, reload] = useLiveResource<string | null>({
    initial: null, reset: true, reloadDelay: 160,
    load: async () => {
      const response = await call(link, "GET /api/bot-operations/:id/detail", { id }, undefined, { part });
      if (part === "detail") return response.detail;
      return response.image && /^data:image\/(?:jpeg|png);base64,/i.test(response.image) ? response.image : null;
    },
    reloadOn: e => e.type === "data.purged" || e.type === "settings.updated" || e.type === "bots.changed" || e.type === "profiles.updated" ||
      e.type === "bot-groups.changed" && !!groupId || e.type === "workspace.upserted" && e.workspace.id === workspaceId ||
      e.type === "workspace.removed" && e.workspaceId === workspaceId || e.type === "session.upserted" && e.session.id === sessionId ||
      !!taskId && (e.type === "task.upserted" && e.task.id === taskId || e.type === "bot-lead.changed" && e.taskId === taskId ||
        e.type === "session.upserted" && e.session.taskId === taskId || e.type === "topic.upserted" && !!e.topic.archivedAt),
    onLoading: loading => {
      setBusy(loading);
      if (loading) { setZoom(false); setValue(null); }
    },
  }, [id, part, link.url, link.token, workspaceId, groupId, sessionId, taskId]);
  if (busy) return <small role="status">{part === "image" ? "正在读取截图…" : "正在读取操作记录…"}</small>;
  if (value === null) return <span className="bot-operation-missing" role="status">
    {part === "image" ? "截图暂时不可用" : "操作记录暂时不可用"}
    <button type="button" className="link-btn" data-testid="bot-operation-retry" onClick={reload}>重试</button>
  </span>;
  if (part === "detail") return <pre data-testid="bot-operation-details">{value || "没有更多记录。"}</pre>;
  return <>
    <button type="button" className="bot-operation-image" data-testid="bot-operation-preview" aria-label="放大查看截图" onClick={() => setZoom(true)}>
      <img src={value} alt="操作截图" onError={() => { setValue(null); setZoom(false); }}/>
    </button>
    {zoom && createPortal(<Lightbox src={value} onClose={() => setZoom(false)}/>, document.body)}
  </>;
}

function Preview({ source }: { source: Source }) {
  const frame = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = frame.current!;
    const observer = new IntersectionObserver(entries => setVisible(!!entries.at(-1)?.isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return <div className="bot-operation-frame" ref={frame}>{visible && <Evidence source={source} part="image"/>}</div>;
}

export function OperationReceipt(source: Source) {
  const [open, setOpen] = useState(false);
  const section = useId();
  return <section className="bot-operation" data-testid="bot-operation" aria-label="操作结果">
    {source.operation.image && <Preview source={source}/>}
    <button type="button" className="bot-operation-toggle" data-testid="bot-operation-toggle" aria-controls={section} aria-expanded={open} onClick={() => setOpen(!open)}>
      <ChevronRight size={14} aria-hidden="true"/>{open ? "收起操作记录" : "查看操作记录"}
    </button>
    <div id={section} hidden={!open}>{open && <Evidence source={source} part="detail"/>}</div>
  </section>;
}
