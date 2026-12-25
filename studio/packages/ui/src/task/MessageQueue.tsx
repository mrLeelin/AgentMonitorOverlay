import { useState } from "react";
import { splitAnnotationRefs, splitFileRefItems, splitHandoffContext, splitRoleUpdate, type SessionItem } from "@amo-studio/protocol";
import { splitMentionRefs } from "../attach/mentions.js";
import { inlineMessage } from "../attach/InlineMessage.js";
import { FileLink, FileLinks, viewFile } from "../files/FileLinks.js";
import { IconEdit, IconTrash } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";

type QueueProps = { sessionId: string; link: HostLink; remote: boolean; onSend(id: string): Promise<boolean>; onError?: (text: string) => void };
type QueueItem = Extract<SessionItem, { type: "user" }>;

export function MessageQueue({ items, ...props }: QueueProps & { items: readonly SessionItem[] }) {
  const [drag, setDrag] = useState<{ id: string; original: string[]; target: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const rows = items.filter((item): item is QueueItem => item.type === "user" && !!item.fromPerson && !!item.afterTurn && item.delivery === "held")
    .sort((a, b) => (a.queueOrder ?? a.seq) - (b.queueOrder ?? b.seq));
  if (!rows.length) return null;
  const ids = rows.map(row => row.id);
  const movable = !props.remote && !saving && !sending && ids.length > 1;
  const send = async (id: string) => {
    if (sending || saving) return false;
    setSending(id);
    try { return await props.onSend(id); }
    finally { setSending(null); }
  };
  const move = async (original: string[], id: string, target: string) => {
    setDrag(null);
    if (!movable || id === target || !original.includes(target)) return;
    const order = original.filter(key => key !== id);
    order.splice(original.indexOf(target), 0, id);
    setSaving(true);
    try { await call(props.link, "PATCH /api/sessions/:id/queue", { id: props.sessionId }, { original, order }); }
    catch (error) { props.onError?.(error instanceof Error ? error.message : String(error)); }
    finally { setSaving(false); }
  };
  return <div className="queued-messages" aria-label="排队消息列表">
    {rows.map((item, i) => <div key={item.id} data-testid="queued-message"
      className={`queued-message${drag?.target === item.id && drag.id !== item.id ? " drop-target" : ""}`}
      onDragOver={e => {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
        if (drag.target !== item.id) setDrag({ ...drag, target: item.id });
      }}
      onDrop={e => {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        void move(drag.original, drag.id, item.id);
      }}>
      <button type="button" className="queued-message-icon" disabled={!movable} draggable={movable}
        aria-label="调整排队顺序" title={props.remote ? "远程消息暂不支持排序" : "拖动排序，或按上下方向键调整"}
        onDragStart={e => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("application/x-amo-queue", item.id);
          setDrag({ id: item.id, original: ids, target: item.id });
        }}
        onDragEnd={() => setDrag(null)}
        onKeyDown={e => {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          e.stopPropagation();
          const target = ids[i + (e.key === "ArrowUp" ? -1 : 1)];
          if (target) void move(ids, item.id, target);
        }}>
        <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true" fill="currentColor">{[3, 8, 13].map(y => <g key={y}><circle cx="4" cy={y} r="1.2"/><circle cx="8" cy={y} r="1.2"/></g>)}</svg>
      </button>
      <QueuedMessage {...props} item={item} onSend={send} sending={sending} saving={saving} />
    </div>)}
  </div>;
}

function QueuedMessage({ item, sessionId, link, remote, onSend, onError, sending, saving }: QueueProps & { item: QueueItem; sending: string | null; saving: boolean }) {
  const own = splitRoleUpdate(splitHandoffContext(item.text).text).text;
  const annotations = splitAnnotationRefs(own);
  const files = splitFileRefItems(annotations.text);
  const mention = splitMentionRefs(files.text);
  const inline = inlineMessage(mention.text, item.images ?? [], files.refs, text => text, (image, token) => {
    const file = <FileLink path={image.path} className="md-link" showIcon>{token}</FileLink>;
    // Remote message images have already been copied to this Host.
    return remote ? <FileLinks link={link} workspaceId={null} sessionId={sessionId} onPreview={target => viewFile(target, null, sessionId)}>{file}</FileLinks> : file;
  });
  const editable = !remote && !item.images?.length && !item.queuedSkillText && !annotations.refs.length && !files.refs.length && !mention.blocks && !own.includes("[AMO_SHARED_CONTEXT:");
  const [editing, setEditing] = useState<{ text: string; originalText: string } | null>(null);
  const [updating, setPending] = useState(false);
  const pending = updating || saving || sending === item.id;
  const update = async (remove: boolean) => {
    setPending(true);
    try {
      if (remove) await call(link, "DELETE /api/sessions/:id/items/:itemId/queued", { id: sessionId, itemId: item.id });
      else if (editing) await call(link, "PATCH /api/sessions/:id/items/:itemId/queued", { id: sessionId, itemId: item.id }, editing);
      setEditing(null);
    } catch (error) { onError?.(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  };
  return (
    <>
      {editing ? <textarea aria-label="编辑排队消息" value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} autoFocus /> : <span className="queued-message-text" title={mention.text}>{mention.text ? inline.parts : (item.images?.length ? `图片 ${item.images.length} 张` : "排队消息")}</span>}
      {editing ? <><button type="button" className="queued-message-send" disabled={pending || !editing.text.trim()} onClick={() => void update(false)}>保存</button><button type="button" className="queued-message-send" disabled={pending} onClick={() => setEditing(null)}>取消</button></> : <>
        <button type="button" className="queued-message-send" disabled={pending || !!sending} onClick={() => void onSend(item.id)} aria-label="立即发送" aria-busy={sending === item.id} title={sending === item.id ? "正在送入当前会话" : "立即送入当前会话"} data-testid="send-now"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true"><path d="M8 1.5 14.5 14 8 11.5 1.5 14Z"/></svg></button>
        <button type="button" className="queued-message-send" disabled={!editable || pending} title={editable ? "编辑消息" : "含附件、引用或远程消息暂不支持编辑"} aria-label="编辑消息" onClick={() => setEditing({ text: own, originalText: item.text })}><IconEdit /></button>
        <button type="button" className="queued-message-send" disabled={remote || pending} title={remote ? "远程消息暂不支持删除" : "删除排队消息"} aria-label="删除排队消息" onClick={() => void update(true)}><IconTrash /></button>
      </>}
    </>
  );
}
