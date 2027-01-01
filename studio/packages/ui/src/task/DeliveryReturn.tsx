import { useEffect, useId, useRef, useState, type ClipboardEvent } from "react";
import { ImagePlus } from "lucide-react";
import { ATTACHMENT_MIMES, MAX_ATTACHMENT_BYTES, type DeliveryReturnTarget, type ModelProfile } from "@amo-studio/protocol";
import { AttachTray } from "../attach/AttachTray.js";
import { useAttachments } from "../attach/useAttachments.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { call, type HostLink } from "../host/client.js";
import { attachable } from "../lib/attachments.js";
import { modelBadge } from "../lib/task-models.js";
import { TaskModelPill } from "../lib/TaskModels.js";
import { showToast } from "../lib/toast.js";

/** Freeze the recipient the person actually saw. A different destination requires a new preview and another click. */
export function DeliveryReturn({ link, taskId, resultId, version, profiles, quick, pending, setPending, disabled, onCancel, onReturned, initial }: {
  link: HostLink; taskId: string; resultId: string; version: number; profiles: readonly ModelProfile[];
  quick?: boolean; disabled?: boolean; pending: boolean; setPending(value: boolean): void; onCancel(): void; onReturned(): void;
  initial?: {text:string;attachments?:string[]};
}) {
  const [target, setTarget] = useState<DeliveryReturnTarget>();
  const [reload, setReload] = useState(0);
  const [review, setReview] = useState(initial?.text??"");
  const [editing,edit]=useState(!initial);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [imageError, setImageError] = useState("");
  const sending = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const attach = useAttachments(link);
  useEffect(()=>{
    if (initial?.attachments?.length) attach.restore({files:[],refs:[],images:initial.attachments.map((id,i)=>({
      id,key:id,name:"图片 "+(i+1),preview:"",state:"ready",
    }))});
  },[]);
  useEffect(() => {
    let active = true;
    setTarget(undefined);
    setPreviewError("");
    void call(link, "GET /api/tasks/:id/workflow/return-target/:resultId", { id: taskId, resultId }).then(
      view => { if (active) setTarget(view); },
      err => { if (active) setPreviewError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { active = false; };
  }, [link, taskId, resultId, reload]);
  const blocked = pending || disabled || !target || attach.uploading || attach.failed || !!(target?.team && !attach.empty);
  const add = (files: File[]) => {
    if (pending || !target || target.team || !files.length) return;
    if (attach.images.length + files.length > 10) return setImageError("最多可附 10 张图片，本次选择未加入。");
    if (!files.every(attachable)) return setImageError("请选择 PNG、JPEG、GIF 或 WebP 图片，每张不超过 " + MAX_ATTACHMENT_BYTES / 1024 / 1024 + " MB。");
    setImageError("");
    attach.addImages(files);
  };
  const paste = (event: ClipboardEvent) => {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    event.stopPropagation();
    add([...event.clipboardData.files]);
  };
  const submit = async () => {
    if (blocked || sending.current || !target) return;
    if (!review.trim()) {
      setError("请先填写修改原因。");
      input.current?.focus();
      return;
    }
    sending.current = true;
    setPending(true);
    setError("");
    try {
      await call(link, "POST /api/tasks/:id/workflow/user-review", { id: taskId }, {
        resultId, review: review.trim(), accept: false,
        ...(!target.team && { returnRevision: target.revision, attachments: attach.images.map(image => image.id!) }),
      });
      showToast({ key: "delivery-review:" + taskId, text: !target.team && target.paused ? "已退回修改，恢复会话后继续处理。" : "已退回修改，原交付记录已保留。" });
      onReturned();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setTarget(undefined);
      setReload(value => value + 1);
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  return <div className={quick ? "root-delivery-quick-reject" : "root-review-return"} data-testid={quick ? "root-delivery-quick-reject" : "root-delivery-modal-reject"}
    onPaste={paste} onKeyDown={event => {
      if (pending || event.nativeEvent.isComposing) return;
      if (event.key === "Escape") { event.stopPropagation(); onCancel(); }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); void submit(); }
    }}>
    <div className="delivery-return-target" data-testid="delivery-return-target">
      {!target ? previewError ? <span role="alert">{previewError} <button type="button" className="link-btn" onClick={() => setReload(value => value + 1)}>重新读取</button></span>
        : <span role="status">正在核对退回去向…</span>
        : target.team ? <span>第 {version} 版将按原团队工单流程退回。</span> : <>
          <div className="delivery-return-owner">
            <strong>第 {version} 版退回{target.lead ? "当前主控" : "原执行卡"}</strong>
            {target.bot && <span className="root-review-identity"><BotAvatar botId={target.bot.id} name={target.bot.name} avatar={target.bot.avatar} size={18}/>{target.bot.name}</span>}
            <TaskModelPill model={modelBadge(target.model, profiles)}/>
          </div>
          {initial ? <details><summary>{target.project} · 查看任务和工作目录</summary><div>{target.title}</div><div>{target.cwd}</div></details> : <>
            <span>{target.title}{!target.lead && target.sessionTitle && target.sessionTitle !== target.title && " · " + target.sessionTitle}</span>
            <span className="dim">{target.project} · {target.cwd}</span>
          </>}
          {target.paused && <span>会话已暂停，恢复后处理修改要求。</span>}
        </>}
    </div>
    <AttachTray attach={attach} disabled={pending}/>
    {imageError && <span className="root-delivery-field-error" role="alert">{imageError}</span>}
    <div className={quick ? "root-delivery-quick-row" : "root-review-action-row"}>
      {editing && <label htmlFor={fieldId} className="sr-only">第 {version} 版退回原因</label>}
      {!editing ? <button className="link-btn" type="button" disabled={pending} onClick={()=>edit(true)}>编辑修改意见</button> :
        quick && !initial ? <input id={fieldId} ref={input} autoFocus type="text" className="field root-delivery-quick-input" value={review}
        maxLength={6000} disabled={pending} placeholder="写明需要修改的地方" aria-invalid={!!error}
        onChange={e => { setReview(e.target.value); setError(""); }} data-testid="root-delivery-quick-reason"/>
        : <textarea id={fieldId} className="field" rows={2} maxLength={20_000} autoFocus={!initial} value={review} disabled={pending}
          onChange={e => { setReview(e.target.value); setError(""); }} placeholder="写明需要修改的地方" data-testid="root-delivery-modal-reason"/>}
      {target && !target.team && editing && <>
        <input hidden type="file" multiple ref={picker} data-testid="delivery-return-images" accept={ATTACHMENT_MIMES.join(",")}
          onChange={event => { add([...event.target.files ?? []]); event.target.value = ""; }}/>
        <button type="button" className="btn-ghost small" disabled={pending || attach.images.length >= 10} onClick={() => picker.current?.click()}><ImagePlus size={14}/>添加图片</button>
      </>}
      {!quick && <span className="side-note">保留本版记录{target && !target.team && target.lead ? "，由主控安排修改和复验。" : "。"}</span>}
      <button type="button" className="btn-ghost small" disabled={pending} onClick={onCancel}>取消</button>
      <button type="button" className="btn-danger small" disabled={blocked || (!quick && !review.trim())} title="Ctrl+Enter 提交"
        data-testid={quick ? "root-delivery-quick-confirm" : "root-delivery-modal-return"} onClick={() => void submit()}>
        {pending ? "正在退回…" : quick ? "确认退回" : "退回修改"}
      </button>
    </div>
    {error && <p className="root-delivery-field-error" role="alert">{error}</p>}
  </div>;
}

/** Keep the human review on its actual delivery version. The chat message only supplies a draft. */
export function ConversationReturn({link,taskId,resultId,version,profiles,text,attachments,onChanged}:{
  link:HostLink;taskId:string;resultId:string;version:number;profiles:readonly ModelProfile[];
  text:string;attachments?:string[];onChanged():void;
}) {
  const [pending,setPending]=useState(false);
  const [editing,edit]=useState(true);
  if (!editing) return <button className="link-btn" type="button" onClick={()=>edit(true)}>用这条意见修改第 {version} 版</button>;
  return <div className="chat-return" data-testid="chat-return">
    <DeliveryReturn key={resultId} quick link={link} taskId={taskId} resultId={resultId} version={version} profiles={profiles}
      initial={{text,attachments}} pending={pending} setPending={setPending} onCancel={()=>edit(false)}
      onReturned={()=>{ edit(false); onChanged(); }}/>
  </div>;
}
