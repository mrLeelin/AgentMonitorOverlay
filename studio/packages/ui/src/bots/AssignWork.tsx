import { useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ClipboardList, Search, SquarePlus, X } from "lucide-react";
import { topicWorkspaceIds, type BotWorkStart, type StudioBot } from "@amo-studio/protocol";
import { IconArrowUp } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { showToast } from "../lib/toast.js";
import { WorkThread } from "./WorkThread.js";
import "./assignWork.css";

type Target = { workspaceId: string; topicId?: string; linkedProject?: boolean };
type Work = NonNullable<React.ContextType<typeof WorkThread>>;

function lastDestination(key: string): Target | undefined {
  const saved = readStoredJson(key);
  if (!saved || typeof saved !== "object" || !("workspaceId" in saved) || typeof saved.workspaceId !== "string" || !saved.workspaceId) return;
  if (!("topicId" in saved)) return { workspaceId: saved.workspaceId };
  if (typeof saved.topicId !== "string" || !saved.topicId || !("linkedProject" in saved) || typeof saved.linkedProject !== "boolean") return;
  return { workspaceId: saved.workspaceId, topicId: saved.topicId, linkedProject: saved.linkedProject };
}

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
  const [query, setQuery] = useState("");
  const terms = query.normalize("NFKC").toLowerCase().trim().split(/\s+/);
  const choices = destinations(work).flatMap(c => {
    const options = c.options.length ? c.options : [undefined];
    return options.map(project => {
      const name = c.topicId && project ? c.name + " / " + project.name : c.name;
      const target = project && { workspaceId: project.id, ...(c.topicId && { topicId: c.topicId, linkedProject: c.linkedProject }) };
      const selected = !!target && initial?.workspaceId === target.workspaceId && initial.topicId === c.topicId;
      return { name, target, selected, topicId: c.topicId };
    });
  }).filter(c => {
    const name = c.name.normalize("NFKC").toLowerCase();
    return terms.every(term => name.includes(term));
  });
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
    node.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    node.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, []);
  return createPortal(<div ref={panel} role="dialog" className="assign-popup" aria-label="创建任务"
    onKeyDown={e => {
      e.stopPropagation();
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); close(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const fields = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input, button:enabled"));
        const index = fields.indexOf(e.target as HTMLElement);
        fields[(index + (e.key === "ArrowDown" ? 1 : -1) + fields.length) % fields.length]?.focus();
      }
    }}>
    <label className="assign-search"><Search size={15} aria-hidden="true"/>
      <input type="search" aria-label="搜索专题或项目" placeholder="搜索专题或项目" value={query} onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          const matches = choices.filter(c => c.target);
          if (matches.length === 1) close(matches[0]!.target);
        }}/>
    </label>
    <div className="assign-options" role="group" aria-label="任务归属">
      {choices.map(({ name, target, topicId, selected }) => <button key={JSON.stringify([topicId, target?.workspaceId])}
        type="button" disabled={!target} aria-pressed={selected} title={target ? name : "没有可用的执行项目，请检查专题关联和机器人工作范围"}
        onClick={() => close(target)}>
        <small data-topic={!!topicId}>{topicId ? "专题" : "项目"}</small><span>{name}</span>
        {!target ? <small>无可用项目</small> : selected && <Check size={15}/>}
      </button>)}
      {!choices.length && <small role="status">{query.trim() ? "没有匹配的专题或项目" : "暂无可用专题或项目"}</small>}
    </div>
  </div>, document.body);
}

export async function startIndependentTask(link: HostLink, botId: string, body: Omit<BotWorkStart, "operationId"> & { attachments: string[] }) {
  // Preserve only the receipt key across reloads. Never put the text or attachment paths into local storage.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([botId, body])));
  const key = "amo.pending-assignment." + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const operationId = localStorage.getItem(key) || crypto.randomUUID();
  const preview = await call(link, "POST /api/bots/:id/work/preview", { id: botId }, { ...body, operationId });
  if (!preview.receipt && preview.candidates.length) return;
  localStorage.setItem(key, operationId);
  const result = await call(link, "POST /api/bots/:id/work/start", { id: botId }, { ...body, operationId });
  localStorage.removeItem(key);
  return result;
}

export function useAssignWork(focus: () => void) {
  const work = useContext(WorkThread);
  const scope = JSON.stringify([work?.botId, work?.sessionId]);
  const destinationKey = "amo.lastTaskDestination." + work?.botId;
  const [selection, setSelection] = useState<{ scope: string; target?: Target; tree?: boolean; lead?: boolean; readOnly?: boolean }>();
  const [picker, setPicker] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const selected = selection?.scope === scope ? selection : undefined;
  const target = selected?.target;
  const project = work?.projects?.find(p => p.id === target?.workspaceId);
  const lead = !!selected?.lead;
  const readOnly = !!selected?.readOnly;
  const useWorktree = !!selected?.tree;
  const topic = work?.topics.find(t => t.id === target?.topicId && !t.archivedAt);
  const anchor = useRef<HTMLSpanElement>(null);
  const active = !!selected;
  const open = picker === scope;
  const valid = !!work?.enabled && !!project && (!target?.topicId || !!topic && destinations(work).some(c => c.topicId === target.topicId && (!target.linkedProject || c.linkedProject) && c.options.some(p => p.id === project.id)));
  const label = valid ? topic ? "专题 · " + topic.title + " / " + project.name : "项目 · " + project.name : target ? "项目已失效，请重新选择" : "选择专题或项目";
  useLayoutEffect(() => {
    if (active && target && !valid && !busy) setPicker(scope);
  }, [active, target, valid, busy, scope]);
  function select() {
    if (pending.current) return;
    if (active) setPicker(scope);
    else {
      // Only remember the destination. Normal chat stays in chat mode until the user selects Create Task.
      setSelection({ scope, target: lastDestination(destinationKey) });
      requestAnimationFrame(() => { if (anchor.current?.querySelector('[aria-expanded="false"]')) focus(); });
    }
  }
  function close(next?: Target, restoreFocus = true) {
    if (next) {
      writeStoredJson(destinationKey, next);
      setSelection({ ...selected, scope, target: next });
    }
    setPicker(undefined);
    if (restoreFocus) requestAnimationFrame(focus);
  }
  async function send(text: string, attachments: string[], duplicate: (title: string) => void, prepareTeam: (project: Target) => void) {
    if (pending.current) return false;
    if (!work || !valid || !target) throw new Error("请重新选择可用的项目或专题。");
    const title = Array.from(text.trim().split(/\r?\n/, 1)[0]!).slice(0, 60).join("").slice(0, 100);
    if (!title) throw new Error("请先输入任务要求。");
    if (lead) {
      if (target.topicId && !target.linkedProject) throw new Error("该专题尚未关联项目。请先关联项目，或直接选择项目。");
      prepareTeam(target);
      return false;
    }
    const body = { ...target, sessionId: work.sessionId, title, text, attachments, useWorktree, readOnly };
    pending.current = true;
    setBusy(true);
    try {
      const result = await startIndependentTask(work.link, work.botId, body);
      if (!result) { duplicate(title); return false; }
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
  return { action: work?.enabled ? { name: "创建任务", description: "选择项目、专题和执行方式", select } : undefined, tag, dialog, busy, active, blocked: active && (!valid || open), send,
    lead, target, useWorktree, changeTree: (tree: boolean) => setSelection({ ...selected, scope, tree }),
    changeLead: (lead: boolean) => setSelection({ ...selected, scope, lead }),
    readOnly, changeReadOnly: (readOnly: boolean) => setSelection({ ...selected, scope, readOnly }),
    clear: () => { setSelection(undefined); work?.reload(); } };
}

export function DispatchBar({ bot, assignment }: {
  bot: StudioBot; assignment: ReturnType<typeof useAssignWork>;
}) {
  const work = useContext(WorkThread);
  if (!assignment.active || !work?.enabled || work.botId !== bot.id) return null;
  return <div className="bot-dispatch-bar" role="status">
    <label className="bot-tree-choice"><input type="checkbox" disabled={assignment.busy} checked={assignment.lead}
      onChange={e => assignment.changeLead(e.currentTarget.checked)}/>由它带队分工</label>
    <label className="bot-tree-choice" title="不勾选时沿用现有项目权限"><input type="checkbox" disabled={assignment.busy} checked={assignment.readOnly}
      onChange={e => assignment.changeReadOnly(e.currentTarget.checked)}/>本次只读</label>
    {!assignment.target ? "选择任务所在的项目或专题。" : assignment.lead ? "发送后先核对分支和工作目录。" : <>
      <label className="bot-tree-choice"><input type="checkbox" disabled={assignment.busy} checked={assignment.useWorktree}
        onChange={e => assignment.changeTree(e.currentTarget.checked)}/>创建独立工作树</label>
      {assignment.useWorktree ? "独立执行，从当前提交创建，不含未提交改动。" : "独立执行，使用原目录，含未提交改动。"}
    </>}
  </div>;
}

/** The primary button always takes the same route as Enter, including the preview and draft checks. */
export function DispatchActions({ recipients, delegated, requiresPreview, prepared, disabled, label, title, onPreview, onSend }: {
  recipients: number; delegated?: boolean; requiresPreview: boolean; prepared: boolean; disabled: boolean;
  label: string; title?: string; onPreview(): void; onSend?: () => void;
}) {
  const primary = prepared ? "发送交办" : recipients > 0 && requiresPreview ? "预览交办" : undefined;
  return <>
    {!prepared && recipients > 1 && <span className="dispatch-count" role="status">{requiresPreview ? "交给" : delegated ? "请 AI 协调" : "分别发给"} {recipients} 位</span>}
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
