import { movableDialog } from "../lib/dialogMove.js";
import { useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { taskManagement, type ContextSource, type Session, type SharedContext, type SharedContextView, type Task } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { taskInfoSurface } from "../board/botMaterials.js";
import "./context.css";

const SOURCE_LABEL = { user_requirement: "用户明确要求", lead_agreement: "主控约定", suggestion: "可选建议" } as const;
const SOURCE_KINDS: ContextSource["kind"][] = ["user_requirement", "lead_agreement", "suggestion"];
const EMPTY: SharedContextView = { context: null, binding: null, validBinding: false, receipts: [], prerequisiteResultIds: [] };
const DIALOG_SIZE_KEY = "amo-studio.task-context-dialog-size";
const MIN_DIALOG_W = 600;
const MIN_DIALOG_H = 420;

type DialogSize = { width: number; height: number };

function readDialogSize(): DialogSize | null {
  try {
    const raw = window.localStorage.getItem(DIALOG_SIZE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DialogSize>;
    if (typeof parsed.width === "number" && typeof parsed.height === "number" && parsed.width >= MIN_DIALOG_W && parsed.height >= MIN_DIALOG_H) {
      return { width: parsed.width, height: parsed.height };
    }
  } catch { /* ignore storage errors */ }
  return null;
}

function writeDialogSize(size: DialogSize | null) {
  try {
    if (!size) window.localStorage.removeItem(DIALOG_SIZE_KEY);
    else window.localStorage.setItem(DIALOG_SIZE_KEY, JSON.stringify(size));
  } catch { /* ignore storage errors */ }
}

export function contextStatus(view: SharedContextView): string {
  if (!view.binding) return "未绑定共同需求";
  if (!view.validBinding) return "归属待核对";
  const current = view.receipts.filter((r) => r.requirementId === view.binding!.id && r.taskId === view.binding!.taskId && r.contextId === view.binding!.contextId && r.version === view.binding!.version);
  return current.some((r) => r.adoptedAt) ? "已声明采用" : current.some((r) => r.deliveredAt) ? "等待执行者采用" : current.some((r) => r.notifiedAt) ? "已通知，等待读取正文" : current.some((r) => r.queuedAt) ? "更新已排队" : "等待送入会话";
}

function statusTone(state: string): "adopted" | "pending" | "neutral" {
  if (state === "已声明采用") return "adopted";
  if (state === "未绑定共同需求") return "neutral";
  return "pending";
}

function IconDoc() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /></svg>;
}
function IconEdit() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>;
}
function IconClose() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>;
}
function IconChevron() {
  return <svg className="context-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>;
}
function IconPlus() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>;
}
function IconTrash() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6" /><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></svg>;
}
function IconInfo() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>;
}
function IconSave() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><polyline points="17 21 17 13 7 13 7 21" /></svg>;
}
function IconSend() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" /></svg>;
}
function IconMaximize({ maximized }: { maximized: boolean }) {
  return maximized
    ? <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" /><line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" /></svg>
    : <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" /></svg>;
}

/** Reading this panel never impersonates an agent's declaration of adoption. */
export function TaskContext({ link, task, tasks, session, onDismiss, variant = "link" }: { link: HostLink; task: Task; tasks: readonly Task[]; session: Session | null; onDismiss?(): void; variant?: "link" | "chain" }) {
  const [open, setOpen] = useState(!!onDismiss);
  const [error, setError] = useState("");
  const [view, , reload] = useLiveResource<SharedContextView>({
    load: () => call(link, "GET /api/tasks/:id/context", { id: task.id }).then((v) => { setError(""); return v; }), initial: EMPTY, reset: true,
    reloadOn: (e) => e.type === "task.upserted", reloadDelay: 80,
    onError: () => setError("共同需求暂时无法读取，请稍后重试。"),
  }, [link, task.id]);
  const root = task.lead && !task.managerTaskId;
  const state = contextStatus(view);
  const tone = statusTone(state);
  const pending = !!view.binding && state !== "已声明采用";
  const version = view.binding?.version;
  const required = view.context?.versions.find((v) => v.version === version);
  const latestPublished = view.context?.currentVersion ? view.context.versions.find((v) => v.version === view.context?.currentVersion) : undefined;
  const previewDoc = required ?? latestPublished;
  const [editing, setEditing] = useState(false);
  const [showAdoption, setShowAdoption] = useState(false);
  const [dialogSize, setDialogSize] = useState<DialogSize | null>(() => readDialogSize());
  const [maximized, setMaximized] = useState(false);
  const [resizing, setResizing] = useState(false);
  const boxRef = useRef<HTMLElement>(null);
  const dismiss = () => { setOpen(false); setEditing(false); setShowAdoption(false); onDismiss?.(); };
  const canEdit = root && !task.archivedAt && !task.remote && session?.kind === "main" && !session.archivedAt && session.writer !== "archived";
  const managedCount = root ? 1 + taskManagement(tasks, task.id).descendants.length : 0;
  const adoptedVersions = [...new Set(view.receipts.filter((r) => r.adoptedAt).map((r) => r.version))];
  const active = !!view.binding || !!view.context?.currentVersion;
  const summary = error ? "共同需求暂不可读" : view.binding ? `共同需求 · 要求第 ${version} 版 · ${state}` :
    root ? `共同需求 · ${view.context?.currentVersion ? "已发布第 " + view.context.currentVersion + " 版" : "未启用"}` : "共同需求 · 未绑定";
  const chainLabel = error ? "暂不可读" : pending ? `第 ${version} 版 · 待采用` : root ? (view.context?.currentVersion ? `已发布第 ${view.context.currentVersion} 版` : "未启用") : view.binding ? `第 ${version} 版 · 已采用` : "未启用";

  function startResize(edge: "left" | "right" | "bottom" | "corner-br" | "corner-bl", event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const box = boxRef.current;
    if (!box) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startRect = box.getBoundingClientRect();
    const maxW = Math.max(MIN_DIALOG_W, Math.floor(window.innerWidth - 32));
    const maxH = Math.max(MIN_DIALOG_H, Math.floor(window.innerHeight - 96));
    let latest: DialogSize = { width: Math.round(startRect.width), height: Math.round(startRect.height) };

    setMaximized(false);
    setResizing(true);
    document.body.style.userSelect = "none";
    document.body.style.cursor =
      edge === "left" || edge === "right" ? "ew-resize"
        : edge === "bottom" ? "ns-resize"
          : edge === "corner-br" ? "nwse-resize" : "nesw-resize";

    const onMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      // Modal is horizontally centered in its flex backdrop, so symmetric dx * 2 keeps the dragged edge locked to the pointer.
      const nextW = edge === "right" || edge === "corner-br"
        ? Math.min(maxW, Math.max(MIN_DIALOG_W, Math.round(startRect.width + dx * 2)))
        : edge === "left" || edge === "corner-bl"
          ? Math.min(maxW, Math.max(MIN_DIALOG_W, Math.round(startRect.width - dx * 2)))
          : latest.width;
      const nextH = edge === "bottom" || edge === "corner-br" || edge === "corner-bl"
        ? Math.min(maxH, Math.max(MIN_DIALOG_H, Math.round(startRect.height + dy)))
        : latest.height;
      latest = { width: nextW, height: nextH };
      setDialogSize(latest);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      setResizing(false);
      writeDialogSize(latest);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const dialogStyle: CSSProperties | undefined = maximized
    ? { width: "min(1360px, calc(100vw - 32px))", height: "calc(100vh - 96px)", maxHeight: "calc(100vh - 96px)" }
    : dialogSize
      ? { width: `${dialogSize.width}px`, height: `${dialogSize.height}px`, maxHeight: "calc(100vh - 96px)" }
      : undefined;

  return <>
    {!onDismiss && (variant === "chain" ? (
      <button type="button" className={`gov-contract-btn${pending ? " is-pending" : active ? " is-active" : " is-idle"}`} data-testid="task-context-toggle" onClick={() => setOpen(true)}
        {...taskInfoSurface(task, "共同需求", summary, "松手引用共同需求状态 · 不变更绑定")}>
        {pending ? (
          <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v4m0 4h.01M10.3 3.9 1.8 18.5A2 2 0 0 0 3.5 21.5h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M8 13h8M8 17h5" /></svg>
        )}
        <span>共同需求 · {chainLabel}</span>
      </button>
    ) : (
      <button type="button" className={`link-btn task-context-toggle${pending ? " context-pending" : active ? "" : " is-idle"}`} data-testid="task-context-toggle" onClick={() => setOpen(true)}
        {...taskInfoSurface(task, "共同需求", summary, "松手引用共同需求状态 · 不变更绑定")}>
        共同需求 · {error ? "暂不可读" : pending ? "待处理更新" : root ? (view.context?.currentVersion ? `已发布第 ${view.context.currentVersion} 版` : "未启用") : view.binding ? `要求第 ${version} 版` : "未绑定"}
      </button>
    ))}
    {open && <Modal movable={!maximized} className={`task-context-dialog${resizing ? " is-resizing" : ""}`} style={dialogStyle} boxRef={boxRef} label="共同需求" testId="task-context" portal onClose={dismiss}>
      <div data-dialog-grip="" className="context-heading">
        <div className="context-heading-left">
          <div className="context-heading-icon"><IconDoc /></div>
          <div className="context-heading-text">
            <span className="context-eyebrow">共同需求 · {view.context?.currentVersion ? `当前已发布第 ${view.context.currentVersion} 版` : "尚未发布版本"}</span>
            <h2>{view.context?.title || "由主控维护的共同需求"}</h2>
          </div>
        </div>
        <div className="context-heading-actions">
          {canEdit && (
            <button type="button" className="btn-ghost small context-edit-trigger" onClick={() => setEditing(true)}>
              <IconEdit /><span>维护草稿</span>
            </button>
          )}
          <button
            type="button"
            className="btn-ghost small context-size-btn"
            title={maximized ? "还原弹窗大小" : "最大化弹窗（也可拖拽边缘自由调整大小）"}
            aria-label={maximized ? "还原弹窗大小" : "最大化弹窗"}
            onClick={() => setMaximized((v) => !v)}
          >
            <IconMaximize maximized={maximized} />
          </button>
          <button type="button" className="btn-ghost small context-close-btn" aria-label="关闭" onClick={dismiss}>
            <IconClose /><span>关闭</span>
          </button>
        </div>
      </div>

      <div className="context-dialog-body">
        {error ? <div role="alert" className="error">{error} <button type="button" className="link-btn" onClick={reload}>重试</button></div> : <>
          {/* 顶部三块紧凑状态速览条（2026-12-29：巡检优先，默认一眼看清状态/版本/管理范围） */}
          <div className={`context-kpi-strip${root ? "" : " is-two-col"}`}>
            <div className={`context-kpi-card context-status is-${tone}`} data-testid="context-status" data-pending={pending}>
              <div className="context-kpi-label">
                <span>当前绑定状态</span>
                <span className={`context-pill is-${tone}`}><span className="context-dot" />{view.binding ? (pending ? "待同步" : "已对齐") : "未绑定"}</span>
              </div>
              <strong className="context-kpi-main">{state}</strong>
              <span className="context-kpi-sub">{view.binding ? `任务要求：第 ${version} 版` : "本任务未绑定，不推测采用版本。"}</span>
              {view.binding && <span className="context-kpi-sub">已声明采用：{adoptedVersions.map((v) => `第 ${v} 版`).join("、") || "尚无声明"}</span>}
              {view.binding && !view.validBinding && <span className="context-kpi-warn">原要求已失效，请由当前主控核对归属并重新安排。</span>}
            </div>

            <div className="context-kpi-card">
              <div className="context-kpi-label"><span>最新发布版本</span></div>
              <strong className="context-kpi-main context-mono">{view.context?.currentVersion ? `第 ${view.context.currentVersion} 版` : "尚未发布"}</strong>
              <span className="context-kpi-sub">{view.context?.versions.length ? `共 ${view.context.versions.length} 次发布 · 历史不可变` : "发布后生成不可变快照"}</span>
            </div>

            {root && (
              <div className="context-kpi-card">
                <div className="context-kpi-label"><span>明确管理范围</span></div>
                <strong className="context-kpi-main context-mono">{managedCount} 项任务</strong>
                <span className="context-kpi-sub">可在下方展开核对各任务采用进展</span>
              </div>
            )}
          </div>

          {/* 规格书级正文卡 或 空状态引导卡 */}
          {previewDoc ? (
            <section className="context-document">
              <div className="context-card-head">
                <strong>{required ? `本任务要求正文 · 第 ${required.version} 版${!view.validBinding ? "（原归属记录）" : ""}` : `最新发布正文 · 第 ${previewDoc.version} 版`}</strong>
                <span className="context-head-hint">目标和变更继续告诉主控，无需逐项同步</span>
              </div>
              <div className="context-card-body">
                <p className="context-prose">{previewDoc.body}</p>
                <Sources sources={previewDoc.sources} />
                <div className="context-change-bar">
                  <IconInfo /><span>变更说明：{previewDoc.changeNote}</span>
                </div>
              </div>
            </section>
          ) : (
            <section className="context-empty-hero">
              <div className="context-empty-icon"><IconDoc /></div>
              <strong>日常无需手动填写，目标和变更直接告诉主控即可</strong>
              <p>主控负责整理、发布共同需求并按需安排受影响任务，你无需逐项同步或确认已读。{!view.binding && !root ? "保持原有任务与交付方式；同专题或画布引用不会自动绑定。" : ""}</p>
              {canEdit && (
                <button type="button" className="btn-primary small" onClick={() => setEditing(true)}>
                  <IconEdit /><span>手动起草草稿</span>
                </button>
              )}
              {root && !canEdit && <span className="context-empty-foot">打开本总主控的本地主会话后，可选查看与维护草稿。</span>}
            </section>
          )}

          {!view.binding && !root && previewDoc && (
            <p className="side-note">保持原有任务与交付方式；同专题或画布引用不会自动绑定。</p>
          )}

          {root && (
            <details className="context-section" data-testid="context-adoption" onToggle={(event) => setShowAdoption(event.currentTarget.open)}>
              <summary>
                <span className="context-summary-title">任务采用情况 · 仅明确管理范围</span>
                <span className="context-summary-meta">
                  <span className="context-pill is-neutral context-mono">{managedCount} 项任务</span>
                  <IconChevron />
                </span>
              </summary>
              <div className="context-section-body">
                {showAdoption && <Adoption link={link} task={task} tasks={tasks} />}
              </div>
            </details>
          )}

          {view.binding && (
            <details className="context-section">
              <summary>
                <span className="context-summary-title">会话接收与采用记录</span>
                <span className="context-summary-meta">
                  <span className="context-pill is-neutral context-mono">{view.receipts.length} 条</span>
                  <IconChevron />
                </span>
              </summary>
              <div className="context-section-body">
                <div className="context-table-wrap">
                  <table>
                    <thead><tr><th>会话 / 版本</th><th>已排队</th><th>引用已送达</th><th>正文已提供</th><th>已声明采用</th></tr></thead>
                    <tbody>
                      {view.receipts.map((r) => (
                        <tr key={`${r.sessionId}:${r.requirementId}`}>
                          <td>{r.sessionId === session?.id ? "当前会话" : r.sessionId} · 第 {r.version} 版{r.requirementId !== view.binding?.id && "（历史）"}</td>
                          <td>{r.queuedAt ? "是" : "—"}</td>
                          <td>{r.notifiedAt ? "是" : "—"}</td>
                          <td>{r.deliveredAt ? "是" : "—"}</td>
                          <td>{r.adoptedAt ? "是" : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </details>
          )}

          {view.context && (
            <details className="context-section" data-testid="context-history">
              <summary>
                <span className="context-summary-title">发布历史 · 当前发布第 {view.context.currentVersion ?? "尚未发布"} 版</span>
                <span className="context-summary-meta">
                  <span className="context-pill is-neutral context-mono">{view.context.versions.length} 版</span>
                  <IconChevron />
                </span>
              </summary>
              <div className="context-section-body">
                <p className="side-note">发布不会自动升级任务。历史正文保持原样，回退也通过发布新版本表达。</p>
                {[...view.context.versions].reverse().map((v) => (
                  <details key={v.version} className="context-version">
                    <summary>
                      <span className="context-version-head">
                        <span className="context-pill is-adopted context-mono">第 {v.version} 版</span>
                        <span className="context-version-note">{v.changeNote}</span>
                      </span>
                      <span className="context-summary-meta">
                        <time>{new Date(v.publishedAt).toLocaleString()}</time>
                        <IconChevron />
                      </span>
                    </summary>
                    <div className="context-version-body">
                      <p className="context-body">{v.body}</p>
                      <Sources sources={v.sources} />
                    </div>
                  </details>
                ))}
              </div>
            </details>
          )}

          {root && !canEdit && previewDoc && (
            <p className="side-note">打开本总主控的本地主会话后，可选查看与维护草稿。</p>
          )}

          {/* 保留 details[data-testid="context-editor"] > summary 语义兼容既有测试，展开时呈现为右侧专注编辑抽屉 */}
          {canEdit && (
            <details className={`context-editor-host${editing ? " is-open" : ""}`} data-testid="context-editor" open={editing} onToggle={(e) => setEditing(e.currentTarget.open)}>
              <summary className="context-editor-summary">
                <span className="context-summary-title"><IconEdit /> 高级 · 查看与维护草稿</span>
                <span className="context-summary-meta">
                  <span className="context-head-hint">打开侧滑编辑器</span>
                  <IconChevron />
                </span>
              </summary>
              {editing && (
                <>
                  <div className="context-drawer-backdrop" onClick={() => setEditing(false)} />
                  <div ref={movableDialog} className="context-drawer" role="region" aria-label="查看与维护草稿">
                    <div data-dialog-grip="" className="context-drawer-head">
                      <div>
                        <span className="context-drawer-eyebrow">高级 · 手动介入</span>
                        <h3>查看与维护共同需求草稿</h3>
                      </div>
                      <button type="button" className="btn-ghost small context-close-btn" aria-label="关闭草稿编辑器" onClick={() => setEditing(false)}>
                        <IconClose />
                      </button>
                    </div>
                    <ContextEditor link={link} task={task} tasks={tasks} sessionId={session!.id} context={view.context} onChange={reload} />
                  </div>
                </>
              )}
            </details>
          )}
        </>}
      </div>

      {/* 5 向自由缩放手柄（2026-12-29：支持拖拽自定义弹窗大小，双击还原默认尺寸） */}
      <div className="context-resize-edge is-left" onMouseDown={(e) => startResize("left", e)} onDoubleClick={() => { setMaximized(false); setDialogSize(null); writeDialogSize(null); }} />
      <div className="context-resize-edge is-right" onMouseDown={(e) => startResize("right", e)} onDoubleClick={() => { setMaximized(false); setDialogSize(null); writeDialogSize(null); }} />
      <div className="context-resize-edge is-bottom" onMouseDown={(e) => startResize("bottom", e)} onDoubleClick={() => { setMaximized(false); setDialogSize(null); writeDialogSize(null); }} />
      <div className="context-resize-corner is-bl" onMouseDown={(e) => startResize("corner-bl", e)} onDoubleClick={() => { setMaximized(false); setDialogSize(null); writeDialogSize(null); }} />
      <div className="context-resize-corner is-br" title="拖拽调整窗口大小（双击还原默认）" onMouseDown={(e) => startResize("corner-br", e)} onDoubleClick={() => { setMaximized(false); setDialogSize(null); writeDialogSize(null); }} />
    </Modal>}
  </>;
}

function Sources({ sources }: { sources: ContextSource[] }) {
  if (!sources.length) return null;
  return (
    <ul className="context-sources">
      {sources.map((s, i) => (
        <li key={i}>
          <span className={`context-source-tag is-${s.kind}`}>{SOURCE_LABEL[s.kind]}</span>
          <span className="context-source-text">{s.source}</span>
        </li>
      ))}
    </ul>
  );
}

function Adoption({ link, task, tasks }: { link: HostLink; task: Task; tasks: readonly Task[] }) {
  const members = [task, ...taskManagement(tasks, task.id).descendants];
  const [data] = useLiveResource<Array<{ task: Task; view: SharedContextView | null }>>({
    // A large tree should not create an unbounded fan-out of HTTP requests.
    load: async () => { const rows: Array<{ task: Task; view: SharedContextView | null }> = []; for (const member of members) { try { rows.push({ task: member, view: await call(link, "GET /api/tasks/:id/context", { id: member.id }) }); } catch { rows.push({ task: member, view: null }); } } return rows; },
    initial: [], reset: true, reloadOn: (e) => e.type === "task.upserted", reloadDelay: 100,
  }, [link, JSON.stringify(members.map((m) => [m.id, m.column]))]);
  return (
    <div className="context-table-wrap">
      <table>
        <thead><tr><th>任务</th><th>要求版本</th><th>进展</th></tr></thead>
        <tbody>
          {data.map(({ task: member, view }) => {
            const st = view ? contextStatus(view) : "暂不可读";
            const t = view ? statusTone(st) : "neutral";
            return (
              <tr key={member.id}>
                <td>{member.title || "未命名任务"}{member.column === "done" && "（已完成）"}</td>
                <td className="context-mono">{view?.binding ? `第 ${view.binding.version} 版` : "未绑定"}</td>
                <td><span className={`context-pill is-${t}`}><span className="context-dot" />{st}</span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ContextEditor({ link, task, tasks, sessionId, context, onChange }: { link: HostLink; task: Task; tasks: readonly Task[]; sessionId: string; context: SharedContext | null; onChange(): void }) {
  const [base, setBase] = useState(context);
  const [title, setTitle] = useState(context?.title ?? "共同需求");
  const [body, setBody] = useState(context?.draft.body ?? "");
  const [note, setNote] = useState(context?.draft.changeNote ?? "");
  const [sources, setSources] = useState<ContextSource[]>(context?.draft.sources ?? [{ kind: "user_requirement", source: "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [applyVersion, setApplyVersion] = useState(context?.currentVersion ?? 0);
  const dirty = title !== base?.title || body !== base?.draft.body || note !== base?.draft.changeNote || JSON.stringify(sources) !== JSON.stringify(base?.draft.sources);
  const changedElsewhere = (context?.revision ?? 0) > (base?.revision ?? 0);
  const candidates = [task, ...taskManagement(tasks, task.id).descendants].filter((t) => !t.archivedAt && !t.remote && t.column !== "done");
  const canSave = !busy && dirty && !changedElsewhere && !!body.trim() && !!note.trim() && !!title.trim() && !sources.some((s) => !s.source.trim());
  const canPublish = !busy && !!base && !dirty && !changedElsewhere;
  const activeStep = dirty || !base ? 1 : base.versions.length && base.currentVersion ? (canPublish ? 2 : 3) : 2;
  const reset = () => { setBase(context); setTitle(context?.title ?? "共同需求"); setBody(context?.draft.body ?? ""); setNote(context?.draft.changeNote ?? ""); setSources(context?.draft.sources ?? [{ kind: "user_requirement", source: "" }]); setError(""); };
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(""); setNotice(""); try { await fn(); onChange(); } catch (err) { setError(err instanceof HostApiError && err.status === 409 ? "共同需求已被其他会话更新。你的编辑仍保留，请核对发布历史后重新读取草稿并合并。" : err instanceof Error ? err.message : "操作未完成，请重试。"); } finally { setBusy(false); } };

  return (
    <div className="context-editor-shell">
      <div className="context-step-bar" aria-label="草稿发布步骤">
        <div className={`context-step${activeStep === 1 ? " is-active" : " is-done"}`}>
          <span className="context-step-num">1</span>
          <div><strong>维护草稿</strong><span>保存不影响任务</span></div>
        </div>
        <div className={`context-step${activeStep === 2 ? " is-active" : activeStep > 2 ? " is-done" : ""}`}>
          <span className="context-step-num">2</span>
          <div><strong>发布新版本</strong><span>冻结为不可变版</span></div>
        </div>
        <div className={`context-step${base?.versions.length ? " is-ready" : ""}${activeStep === 3 ? " is-active" : ""}`}>
          <span className="context-step-num">3</span>
          <div><strong>指定受影响任务</strong><span>按需升级不群发</span></div>
        </div>
      </div>

      {(changedElsewhere || error) && (
        <div className="context-conflict" role="status">
          <span>{error || "共同需求已有新的修改。当前编辑保留，保存前请合并。"}</span>
          <button type="button" className="link-btn" disabled={busy} onClick={reset}>放弃当前编辑并重新读取草稿</button>
        </div>
      )}

      <div className="context-editor-fields">
        <p className="context-editor-note">日常由主控在会话中维护。这里提供可选编辑，保存、发布和指定受影响任务分别操作。</p>

        <label className="stack-field">
          <span className="context-field-head"><span>标题</span><span className="context-field-hint">主控维护的共同需求名称</span></span>
          <input aria-label="共同需求标题" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>

        <label className="stack-field">
          <span className="context-field-head"><span>正文</span><span className="context-field-hint">发布后不可修改，历史正文保持原样</span></span>
          <textarea aria-label="共同需求正文" rows={6} maxLength={100000} placeholder="描述所有执行任务需共同遵守的目标、约束与验收口径…" value={body} onChange={(e) => setBody(e.target.value)} />
        </label>

        <label className="stack-field">
          <span className="context-field-head"><span>变更说明</span><span className="context-field-hint">必填，便于子任务对照修订原因</span></span>
          <textarea aria-label="共同需求变更说明" rows={2} maxLength={10000} placeholder="简述本轮修订原因与主要变化…" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>

        <div className="context-sources-editor">
          <div className="context-field-head">
            <span>来源与依据（{sources.length}）</span>
            <button type="button" className="btn-ghost small context-add-source" disabled={sources.length >= 100 || busy} onClick={() => setSources([...sources, { kind: "lead_agreement", source: "" }])}>
              <IconPlus /><span>添加来源</span>
            </button>
          </div>
          {sources.map((s, i) => (
            <div className="context-source-edit" key={i}>
              <div className="context-source-seg" role="group" aria-label={`来源性质 ${i + 1}`}>
                {SOURCE_KINDS.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    className={`context-seg-btn${s.kind === kind ? " is-active" : ""}`}
                    aria-pressed={s.kind === kind}
                    onClick={() => setSources(sources.map((v, n) => n === i ? { ...v, kind } : v))}
                  >
                    {SOURCE_LABEL[kind]}
                  </button>
                ))}
              </div>
              <input aria-label={`需求来源 ${i + 1}`} maxLength={4000} placeholder="来源或约定依据" value={s.source} onChange={(e) => setSources(sources.map((v, n) => n === i ? { ...v, source: e.target.value } : v))} />
              <button type="button" className="context-remove-source" aria-label="移除" title="移除来源" disabled={sources.length === 1 || busy} onClick={() => setSources(sources.filter((_, n) => n !== i))}>
                <IconTrash />
              </button>
            </div>
          ))}
        </div>

        {base?.versions.length ? (
          <fieldset className="context-apply">
            <legend>指定受影响任务</legend>
            <p className="side-note">只升级勾选的任务。已完成任务保留原依据，需要继续工作时先明确重新开始。</p>
            <select aria-label="应用需求版本" value={applyVersion} onChange={(e) => setApplyVersion(Number(e.target.value))}>
              {base.versions.map((v) => <option key={v.version} value={v.version}>第 {v.version} 版 · {v.changeNote}</option>)}
            </select>
            <div className="context-task-choices">
              {candidates.map((t) => (
                <label key={t.id} className={selected.includes(t.id) ? "is-checked" : ""}>
                  <input type="checkbox" checked={selected.includes(t.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, t.id] : selected.filter((id) => id !== t.id))} />
                  <span>{t.title || "未命名任务"}</span>
                </label>
              ))}
            </div>
            <button type="button" className="btn-ghost small" disabled={busy || !selected.length || !applyVersion || changedElsewhere} onClick={() => void run(async () => { await call(link, "POST /api/shared-context/apply", {}, { sessionId, contextId: base.id, version: applyVersion, taskIds: selected }); setSelected([]); setNotice("已更新所选任务要求，等待执行者接收并声明采用。"); })}>
              更新所选任务要求
            </button>
          </fieldset>
        ) : null}
      </div>

      <div className="context-drawer-footer">
        <div className="context-footer-status" role="status">
          <span className={`context-dot is-${changedElsewhere ? "warn" : dirty ? "pending" : base ? "adopted" : "neutral"}`} />
          <span>{notice || (changedElsewhere ? "检测到外部更新，请先合并或重读" : dirty ? "草稿有未保存修改" : base ? "草稿已保存，可发布新版本" : "填写标题、正文、变更说明与来源后保存")}</span>
        </div>
        <div className="context-actions">
          <button type="button" className="btn-ghost small" disabled={!canSave} onClick={() => void run(async () => { const next = await call(link, "POST /api/shared-context/save", {}, { sessionId, rootTaskId: task.id, baseRevision: base?.revision ?? 0, title, body, changeNote: note, sources }); setBase(next); setNotice("草稿已保存，尚未发布。"); })}>
            <IconSave /><span>保存草稿</span>
          </button>
          <button type="button" className="btn-primary small" disabled={!canPublish} onClick={() => void run(async () => { const next = await call(link, "POST /api/shared-context/publish", {}, { sessionId, contextId: base!.id, baseRevision: base!.revision }); setBase(next); setApplyVersion(next.currentVersion!); setNotice("已发布。任务要求保持原样，下面可指定受影响任务。"); })}>
            <IconSend /><span>发布已保存草稿</span>
          </button>
        </div>
      </div>
    </div>
  );
}
