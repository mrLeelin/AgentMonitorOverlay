import { useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ClipboardList, SquarePlus, X } from "lucide-react";
import { topicWorkspaceIds, type StudioBot, type TaskTestScope } from "@amo-studio/protocol";
import { TestScope } from "./TestScope.js";
import { IconArrowUp } from "../chat/icons.js";
import { call } from "../host/client.js";
import { showToast } from "../lib/toast.js";
import { WorkThread } from "./WorkThread.js";
import "./assignWork.css";

type Target = { workspaceId: string; topicId?: string; linkedProject?: boolean; testScope?: TaskTestScope };
type Work = NonNullable<React.ContextType<typeof WorkThread>>;

function destinations(work: Work) {
  const projects = work.projects ?? [];
  const available = new Map(projects.map(p => [p.id, p]));
  const fallback = available.get(work.defaultProject ?? "") ?? (projects.length === 1 ? projects[0] : undefined);
  return [
    ...work.topics.filter(t => !t.archivedAt).map(t => {
      const ids = topicWorkspaceIds(t, work.tasks, work.workspaces);
      const options = ids.length ? projects.filter(p => ids.includes(p.id)) : fallback ? [fallback] : [];
      return { name: t.title, topicId: t.id, options, linkedProject: !!ids.length };
    }),
    ...projects.map(project => ({ name: project.name, topicId: undefined, options: [project], linkedProject: false })),
  ];
}

function Destination({ work, anchor, initial, close }: { work: Work; anchor: RefObject<HTMLSpanElement | null>; initial?: Target; close(target?: Target, restoreFocus?: boolean): void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState(initial);
  const [testScope, setTestScope] = useState(initial?.testScope);
  const choices = destinations(work);
  const selected = choices.find(c => c.topicId ? c.topicId === picked?.topicId : !picked?.topicId && c.options[0]?.id === picked?.workspaceId);
  const project = selected?.options.find(p => p.id === picked?.workspaceId);
  const target = selected && project && { workspaceId: project.id, ...(testScope && { testScope }), ...(selected.topicId ? { topicId: selected.topicId, linkedProject: selected.linkedProject } : {}) };
  useLayoutEffect(() => {
    const node = panel.current!;
    const chip = anchor.current!;
    function place() {
      const rect = chip.getBoundingClientRect();
      node.style.left = Math.max(8, Math.min(rect.left, innerWidth - node.offsetWidth - 8)) + "px";
      node.style.bottom = innerHeight - rect.top + 9 + "px";
      node.style.maxHeight = Math.max(80, rect.top - 17) + "px";
    }
    function outside(e: PointerEvent) {
      if (!node.contains(e.target as Node) && !chip.contains(e.target as Node)) close(undefined, false);
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(chip);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [anchor, close]);
  useLayoutEffect(() => {
    const node = panel.current!;
    (node.querySelector<HTMLInputElement>("input:checked") ?? node.querySelector<HTMLInputElement>("input:enabled") ?? node).focus({ preventScroll: true });
    node.querySelector("input:checked")?.closest("label")?.scrollIntoView({ block: "nearest" });
  }, []);
  return createPortal(<div ref={panel} role="dialog" tabIndex={-1} className="assign-popup" aria-label="创建任务"
    onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") close(); }}>
    <header><b>创建任务</b><small>专题或项目 · 单选</small></header>
    <div className="assign-options" role="radiogroup" aria-label="任务归属">
      {choices.map(c => <label key={c.topicId ?? c.options[0]!.id} title={c.options.length ? c.name : "没有可用的执行项目，请检查专题关联和机器人工作范围"}>
        <input type="radio" name="assign-destination" disabled={!c.options.length} checked={selected === c}
          onChange={() => setPicked({ workspaceId: c.options.length === 1 ? c.options[0]!.id : picked?.topicId && c.options.some(p => p.id === picked.workspaceId) ? picked.workspaceId : "", topicId: c.topicId })}/>
        <small data-topic={!!c.topicId}>{c.topicId ? "专题" : "项目"}</small><span>{c.name}</span>
        {!c.options.length ? <small>无可用项目</small> : selected === c && <Check size={15}/>}
      </label>)}
      {!choices.length && <small>暂无可用专题或项目</small>}
    </div>
    {selected?.topicId && selected.options.length > 1 && <label className="assign-project">执行项目
      <select value={project?.id ?? ""} onChange={e => setPicked({ topicId: selected.topicId, workspaceId: e.target.value })}>
        <option value="" disabled>请选择执行项目</option>
        {selected.options.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      </select>
    </label>}
    <TestScope standalone value={testScope} change={setTestScope}/>
    {testScope && <small>开启正式验收，{testScope === "dynamic-ui" ? "核对两组输入的预期与实际显示。" : "提交测试隔离和差异检查证据。"}</small>}
    <footer><small>{selected ? !selected.options.length ? "请检查专题关联和机器人工作范围" : !project ? "请选择执行项目" : selected.topicId ? "执行项目 · " + project.name : selected.name : "尚未选择"}</small>
      <button type="button" className="btn-ghost small" onClick={() => close()}>取消</button>
      <button type="button" className="btn-primary small" disabled={!target} onClick={() => close(target)}>确认</button>
    </footer>
  </div>, document.body);
}

export function useAssignWork(focus: () => void) {
  const work = useContext(WorkThread);
  const scope = JSON.stringify([work?.botId, work?.sessionId]);
  const [selection, setSelection] = useState<{ scope: string; target?: Target }>();
  const [picker, setPicker] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const target = selection?.scope === scope ? selection.target : undefined;
  const project = work?.projects?.find(p => p.id === target?.workspaceId);
  const topic = work?.topics.find(t => t.id === target?.topicId && !t.archivedAt);
  const anchor = useRef<HTMLSpanElement>(null);
  const active = selection?.scope === scope;
  const open = picker === scope;
  const valid = !!work?.enabled && !!project && (!target?.topicId || !!topic && destinations(work).some(c => c.topicId === target.topicId && (!target.linkedProject || c.linkedProject) && c.options.some(p => p.id === project.id)));
  const label = valid ? topic ? "专题 · " + topic.title + " / " + project.name : "项目 · " + project.name : target ? "项目已失效，请重新选择" : "选择专题或项目";
  useLayoutEffect(() => {
    if (active && target && !valid && !busy) setPicker(scope);
  }, [active, target, valid, busy, scope]);
  function select() {
    if (pending.current) return;
    if (active) setPicker(scope);
    else { setSelection({ scope }); requestAnimationFrame(focus); }
  }
  function close(next?: Target, restoreFocus = true) {
    if (next) setSelection({ scope, target: next });
    setPicker(undefined);
    if (restoreFocus) requestAnimationFrame(focus);
  }
  async function send(text: string, attachments: string[], duplicate: (title: string) => void) {
    if (pending.current) return false;
    if (!work || !valid || !target) throw new Error("请重新选择可用的项目或专题。");
    const title = Array.from(text.trim().split(/\r?\n/, 1)[0]!).slice(0, 60).join("").slice(0, 100);
    if (!title) throw new Error("请先输入任务要求。");
    const body = { ...target, sessionId: work.sessionId, title, text, attachments };
    pending.current = true;
    setBusy(true);
    try {
      // Preserve only the receipt key across reloads. Never put the text or attachment paths into local storage.
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([work.botId, body])));
      const key = "amo.pending-assignment." + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      const operationId = localStorage.getItem(key) || crypto.randomUUID();
      const preview = await call(work.link, "POST /api/bots/:id/work/preview", { id: work.botId }, { ...body, operationId });
      if (!preview.receipt && preview.candidates.length) {
        duplicate(title);
        return false;
      }
      localStorage.setItem(key, operationId);
      const result = await call(work.link, "POST /api/bots/:id/work/start", { id: work.botId }, { ...body, operationId });
      localStorage.removeItem(key);
      setSelection(undefined);
      work.reload();
      // Older Hosts return only startupFailed; delivered omits state (the default success shape).
      const state = result.state ?? (result.startupFailed ? "failed" : "delivered");
      if (state === "unknown" || state === "started") {
        showToast({ text: (result.status ?? "任务已创建，正在核对送达情况。") + " 可在工作清单查看原卡。" });
      } else if (state === "failed" || state === "carded") {
        showToast({ error: true, text: (result.status ?? "任务已创建，但启动未完成。") + " 可在工作清单打开原卡重试。" });
      } else if (result.repeated) {
        showToast({ text: result.status ?? "已创建任务 · " + title });
      } else {
        showToast({ text: "已创建任务 · " + title });
      }
      return true;
    } catch (err) {
      work.reload();
      if (err instanceof Error && /项目|专题|工作范围|权限/.test(err.message)) setPicker(scope);
      throw err;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const tag = active && <span ref={anchor} className="assign-chip" data-invalid={!valid}>
    <button type="button" disabled={busy} aria-label={"创建任务 · " + label} aria-expanded={open} aria-haspopup="dialog" aria-invalid={!valid}
      title={label} onClick={() => open ? close() : select()}><SquarePlus size={15}/><span>{label}</span><ChevronDown size={13}/></button>
    <button type="button" disabled={busy} aria-label="取消创建任务" onClick={() => { setSelection(undefined); close(); }}><X size={13}/></button>
  </span>;
  const dialog = open && active && work && <Destination work={work} anchor={anchor} initial={target} close={close} />;
  return { action: work?.enabled ? { name: "创建任务", description: "交给当前机器人负责", select } : undefined, tag, dialog, busy, active, blocked: active && (!valid || open), send,
    target, clear: () => { setSelection(undefined); work?.reload(); } };
}

export function DispatchBar({ bot, assignment }: {
  bot: StudioBot; assignment: ReturnType<typeof useAssignWork>;
}) {
  const work = useContext(WorkThread);
  if (!assignment.active || !work?.enabled || work.botId !== bot.id) return null;
  return <div className="bot-dispatch-bar" role="status">
    {assignment.target ? "发送后创建一项任务，由当前机器人负责。" : "选择任务所在的项目或专题。"}
  </div>;
}

/** The primary button always takes the same route as Enter, including the preview and draft checks. */
export function DispatchActions({ recipients, requiresPreview, prepared, disabled, label, title, onPreview, onSend }: {
  recipients: number; requiresPreview: boolean; prepared: boolean; disabled: boolean;
  label: string; title?: string; onPreview(): void; onSend?: () => void;
}) {
  const primary = prepared ? "发送交办" : recipients > 0 && requiresPreview ? "预览交办" : undefined;
  return <>
    {!prepared && recipients > 1 && <span className="dispatch-count" role="status">{requiresPreview ? "交给" : "分别发给"} {recipients} 位</span>}
    {!primary && recipients > 0 && <button type="button" className="dispatch-preview" disabled={disabled} onClick={onPreview}
      title="核对要求后，为每位机器人新建任务或追加到原任务。">
      <ClipboardList size={15} aria-hidden="true" />预览交办
    </button>}
    <button type={onSend ? "button" : "submit"} className={primary ? "round-btn send dispatch-primary" : "round-btn send"}
      disabled={disabled} onClick={onSend} aria-label={primary ?? label} title={disabled ? title : primary ?? title}>
      {primary ?? <IconArrowUp />}
    </button>
  </>;
}
