import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppWindow } from "lucide-react";
import { IconBranch, IconCheck, IconChevronDown, IconCopy, IconFolder, IconHash } from "../chat/icons.js";
import { copyText } from "../host/client.js";
import type { Scope } from "../board/Board.js";
import { scratchpadBridge } from "../scratchpad/bridge.js";
import { showToast } from "../lib/toast.js";
import type { AnyViewDef, View } from "./views.js";
import { BackButton } from "./BackButton.js";
import { WindowControls } from "./WindowControls.js";
import { TopBarName } from "./TopBarName.js";
import { CopyId, shortId } from "../lib/CopyId.js";

/** Focus window on/off, mirrored from the Electron shell (absent in a plain browser). */
export function useFocusToggle(): { on: boolean; available: boolean; set(on: boolean): void } {
  const api = window.amo?.focus;
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!api) return;
    void api.get().then(setOn);
    return api.onChange(setOn);
  }, [api]);
  return { on, available: !!api, set: (next) => void api?.set(next) };
}

export function TopBar({
  bar,
  onView,
  onMarks,
  nav,
  needs,
  scopeName,
  scopeExtra,
  computer,
  focus,
  mark = "./icon.svg",
  duty,
}: {
  bar?: ViewBarProps | undefined;
  /** 值守 (2026-10-31): shown once there are items — how many are on, ◐ while one runs; opens the 值守 dialog. */
  duty?: { on: number; total: number; running: boolean; open(): void };
  /** The top-left icon: 「AMO 娘」's while she is the 桌宠 (focus/mascot.ts), else the app's viewfinder. */
  mark?: string | undefined;
  /** 后退 / 前进 (2026-10-19). */
  nav?: { canBack: boolean; canForward: boolean; go(dir: -1 | 1): void };
  onView(view: View): void;
  focus: { on: boolean; available: boolean; set(on: boolean): void };
  /** 书签 (文件标记 before 2026-10-19): the bookmarks window. */
  onMarks?: () => void;
  needs: number;
  scopeName: string;
  /** 专题名称和关联项目。 */
  scopeExtra?: ReactNode;
  computer?: ReactNode;
}) {
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = header.current!;
    const spacer = el.querySelector<HTMLElement>(":scope > .spacer")!;
    // Measure the actual title, branch, visible tabs and notification count, reserving draggable space.
    const fit = () => {
      el.dataset.fold = "";
      for (const step of ["meta", "short", "search", "compact", "views", "minimal"]) {
        if (spacer.offsetWidth >= (el.clientWidth < 1200 ? 76 : 96)) break;
        el.dataset.fold += " " + step;
      }
      for (const button of el.querySelectorAll<HTMLButtonElement>(".tb-info, .tb-views")) {
        if (!button.offsetWidth && button.popoverTargetElement instanceof HTMLElement) button.popoverTargetElement.hidePopover();
      }
    };
    const resize = new ResizeObserver(fit);
    resize.observe(el);
    const changes = new MutationObserver(records => {
      if (records.some(({ target }) => !(target instanceof Element ? target : target.parentElement)?.closest(".search-box, [popover], .topbar-name-tip"))) fit();
    });
    changes.observe(el, { subtree: true, childList: true, characterData: true });
    document.fonts.addEventListener("loadingdone", fit);
    fit();
    return () => { resize.disconnect(); changes.disconnect(); document.fonts.removeEventListener("loadingdone", fit); };
  }, []);
  const scratchpad = scratchpadBridge();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const canRestart = !!window.amo?.restart;
  const hasUpperTools = !!(onMarks || duty?.total || scratchpad || focus.available);
  const hasTools = hasUpperTools || canRestart;
  const viewBar = bar && <ViewBar {...bar} />;
  const tabsFirst = !!scopeExtra && !bar?.taskBar;
  return (
    <header ref={header} className="topbar">
      <div className="brand">
        <img className={mark.includes("/mascot/") ? "brand-mark mascot" : "wb-brand-mark"} src={mark === "./icon.svg" ? "./workbench-mark.svg" : mark} alt="" aria-hidden="true" data-testid="brand-mark" />
        <span className="brand-name">AMO Studio</span>
        {computer}
        {nav && (
          <div className="tb-nav" role="group" aria-label="后退和前进">
            <button type="button" className="tb-btn icon" disabled={!nav.canBack} onClick={() => nav.go(-1)} title="后退（Alt+←）" aria-label="后退" data-testid="nav-back">
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button type="button" className="tb-btn icon" disabled={!nav.canForward} onClick={() => nav.go(1)} title="前进（Alt+→）" aria-label="前进" data-testid="nav-forward">
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        )}
        {tabsFirst && viewBar}
        <div className="tb-context">
          {!scopeExtra && scopeName && <TopBarName key={scopeName} className="brand-scope" name={scopeName} />}
          {scopeExtra}
        </div>
      </div>
      {!tabsFirst && viewBar}
      <div className="spacer" />
      {needs > 0 && (
        <button type="button" className="needs" onClick={() => onView({ kind: "board" })} data-testid="needs-you">
          <span className="dot" style={{ background: "var(--attention)", width: 7, height: 7 }} />
          需要你 {needs}
        </button>
      )}
      {bar?.search}
      {!!hasTools && <>
        <button type="button" className="tb-btn tb-more" aria-label="更多工具" title="更多工具" popoverTarget={menuId} aria-expanded={open}
          data-active={focus.on || duty?.running || undefined}>
          <span aria-hidden="true">•••</span>
        </button>
        <div id={menuId} className="tb-tools" popover="auto" role="group" aria-label="更多工具" onToggle={e => setOpen(e.newState === "open")}
          onClick={e => { if ((e.target as Element).closest("button")) e.currentTarget.hidePopover(); }}>
          {onMarks && (
            <button type="button" className="tb-btn" onClick={onMarks} title="书签：按专题记下的文件和对话片段，可以拖进对话（Ctrl+Shift+M）" data-testid="topbar-marks">
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.5 2.5h7a.5.5 0 0 1 .5.5v10.6a.3.3 0 0 1-.48.24L8 11.2l-3.52 2.64A.3.3 0 0 1 4 13.6V3a.5.5 0 0 1 .5-.5Z" />
              </svg>
              书签
            </button>
          )}
          {duty && duty.total > 0 && (
            <button
              type="button"
              className="tb-btn duty-toggle-btn"
              title={duty.running ? "值守：有一项正在运行。点开看每一项上次做了什么、下次什么时候" : "值守：到点自动做事的项。点开看每一项上次做了什么、下次什么时候"}
              onClick={duty.open}
              data-testid="topbar-duty"
              data-on={duty.on > 0 || undefined}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="8" cy="8.5" r="5.5" />
                <path d="M8 5.5v3l2 1.5M6.5 1.5h3" />
              </svg>
              值守{duty.running ? " ◐" : ""} {duty.on > 0 ? `${duty.on} 项开着` : "都关着"}
            </button>
          )}
          {scratchpad && (
            <button type="button" className="tb-btn" title="打开便签（它是单独的小程序，也可以用它的全局快捷键）" onClick={() => void scratchpad.open().catch((err: unknown) => showToast({ text: err instanceof Error ? err.message : String(err), error: true }))} data-testid="open-scratchpad">
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3 2.5h10a.5.5 0 0 1 .5.5v6.3L9.3 13.5H3a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z" />
                <path d="M13.5 9.3H10a.7.7 0 0 0-.7.7v3.5M5 5.5h6M5 8h3.5" />
              </svg>
              便签
            </button>
          )}
          {focus.available && (
            <button
              type="button"
              className="tb-btn focus-toggle"
              aria-pressed={focus.on}
              title={focus.on ? "Focus 已开：桌面角落的悬浮窗，只列需要你处理的会话。点击关闭" : "打开 Focus：桌面角落的悬浮窗，只列需要你处理的会话"}
              onClick={() => focus.set(!focus.on)}
              data-testid="focus-toggle"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <rect x="1.5" y="2.5" width="13" height="10" rx="1.5" />
                <rect className="fill" x="8.3" y="4.3" width="4.4" height="3.4" rx="0.7" />
                <path d="M5.5 14.5h5" />
              </svg>
              Focus（{focus.on ? "已开" : "已关"}）
              <span className="focus-state" aria-hidden="true" />
            </button>
          )}
          {canRestart && (
            <>
              {hasUpperTools && <div className="tb-tools-sep" role="separator" />}
              <button
                type="button"
                className="tb-btn"
                title="重启 AMO Studio（会话继续；源码版会重新构建）"
                onClick={() => void window.amo?.restart?.().catch((err: unknown) => showToast({ text: err instanceof Error ? err.message : String(err), error: true }))}
                data-testid="topbar-restart"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M13 8a5 5 0 1 1-1.46-3.54L13 5.8" />
                  <path d="M13 2.6v3.2H9.8" />
                </svg>
                重启 AMO
              </button>
            </>
          )}
        </div>
      </>}
      {bar && <button type="button" className={bar.destination ? "btn-primary pc-new" : "btn-primary"} onClick={bar.onNew} disabled={bar.disabled || bar.disableNew}
        title={bar.destination ? "在 " + bar.destination + " 上新建任务（Ctrl N）" : "新建任务（Ctrl N 在任何页面打开快速启动条）"}>+ 新任务{bar.destination && " · " + bar.destination}</button>}
      {/* 置顶 (stage 14) is gone (2026-10-31, 问题 #4: the workbench never needs to float); the viewer and Git Review keep theirs. */}
      <WindowControls closeTitle="关闭窗口（会话继续，右键托盘图标可退出 Studio 或停止后台）" />
    </header>
  );
}

export interface TaskBarGorilla {
  taskId: string;
  label: string;
  title: string;
  expanded: boolean;
  onOpen(): void;
}

export const TaskBarGorillaContext = createContext<((next: TaskBarGorilla | null) => void) | null>(null);

export function useTaskBarGorilla(entry: TaskBarGorilla | null) {
  const set = useContext(TaskBarGorillaContext);
  const taskId = entry?.taskId;
  const label = entry?.label;
  const title = entry?.title;
  const expanded = entry?.expanded;
  const onOpenRef = useRef(entry?.onOpen);
  onOpenRef.current = entry?.onOpen;
  useEffect(() => {
    if (!set) return;
    if (!taskId || !label) { set(null); return; }
    set({ taskId, label, title: title ?? "", expanded: !!expanded, onOpen: () => onOpenRef.current?.() });
    return () => set(null);
  }, [set, taskId, label, title, expanded]);
}

export interface TaskBarMeta {
  id: string;
  title: string;
  backLabel: string;
  backKind: View["kind"];
  onBack(): void;
  projectName?: string;
  remoteLabel?: string;
  branch?: string | null;
  topicId?: string | null;
  onOpenTopicCanvas?(): void;
  /** Bound Gorilla original card (2026-12-23, Variant C): paired with task short id in a split pill. */
  gorilla?: TaskBarGorilla | null;
}

interface ViewBarProps {
  views: readonly AnyViewDef[];
  view: View | null;
  scope: Scope;
  onView(view: View): void;
  onNew(): void;
  /** 搜索 (stage 14), left of "+ 新任务". */
  search?: ReactNode;
  /** Task-page breadcrumb bar (2026-12-04, 1B layout): merges < 看板 / < 画布 + project/branch/id into ViewBar so no thick TaskHeader is needed. */
  taskBar?: TaskBarMeta;
  disabled?: boolean;
  disableNew?: boolean;
  destination?: string;
}

function TaskInfo({ task }: { task: TaskBarMeta }) {
  const id = useId();
  const [copied, setCopied] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const row = (icon: ReactNode, label: string, value: string, text = value) => (
    <button type="button" className="tb-btn" aria-label={"复制" + label} title={value} onClick={() => {
      void copyText(value).then(() => setCopied(label), () => showToast({ text: "复制失败", error: true }));
    }}>{icon}<span>{label}</span><strong>{text}</strong>{copied === label ? <IconCheck /> : <IconCopy />}</button>
  );
  return <>
    <button type="button" className="tb-btn tb-info" popoverTarget={id} aria-label="任务信息" title="任务信息">
      <IconBranch /><span>任务信息</span><IconChevronDown />
    </button>
    <div id={id} className="tb-tools tb-info-menu" popover="auto" role="group" aria-label="当前任务">
      <h2>当前任务</h2>
      {task.remoteLabel ? row(<IconFolder />, "远程", task.remoteLabel) : task.projectName && row(<IconFolder />, "项目", task.projectName)}
      {task.branch && row(<IconBranch />, "分支", task.branch)}
      {row(<IconHash />, "任务 ID", task.id, "#" + shortId(task.id))}
      {task.gorilla && (
        <button
          type="button"
          className="tb-btn tb-info-gorilla"
          title={task.gorilla.title}
          aria-haspopup="dialog"
          aria-expanded={task.gorilla.expanded}
          onClick={(e) => {
            e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
            task.gorilla?.onOpen();
          }}
        >
          <AppWindow size={14} aria-hidden="true" />
          <span>猩球原单</span>
          <strong>{task.gorilla.label}</strong>
        </button>
      )}
    </div>
  </>;
}

function ViewBar({ views, view, scope, onView, taskBar, disabled }: ViewBarProps) {
  const menu = useId();
  const siblings = taskBar && views.flatMap(def => {
    const target = def.tab?.open(scope, view);
    if (!def.tab || !target || def.kind === taskBar.backKind) return [];
    return [{ kind: def.kind, label: def.tab.label, open() {
      if (def.kind === "canvas" && taskBar.onOpenTopicCanvas) taskBar.onOpenTopicCanvas();
      else onView(target);
    } }];
  });
  return (
    <div className={taskBar ? "viewbar viewbar-task" : "viewbar"}>
      {taskBar ? (
        <div className="viewbar-crumbs" aria-label="任务导航">
          <BackButton label={taskBar.backLabel} onClick={taskBar.onBack} />
          {!!siblings?.length && <>
            <nav className="viewbar-siblings" aria-label="视图">
              {siblings.map(item => <button key={item.kind} type="button" className="view-tab viewbar-sibling" disabled={disabled} onClick={item.open}>{item.label}</button>)}
            </nav>
            <button type="button" className="tb-btn tb-views" title="切换视图" aria-label="切换视图" popoverTarget={menu}>
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" /></svg><IconChevronDown />
            </button>
            <nav id={menu} popover="auto" className="tb-tools tb-view-menu" aria-label="视图">
              {siblings.map(item => <button key={item.kind} type="button" className="tb-btn" disabled={disabled} onClick={e => {
                e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                item.open();
              }}>{item.label}</button>)}
            </nav>
          </>}
          <span className="viewbar-slash" aria-hidden="true" />
          <TaskInfo key={taskBar.id} task={taskBar} />
          {taskBar.remoteLabel ? (
            <span className="viewbar-chip" title={taskBar.remoteLabel}>{taskBar.remoteLabel}</span>
          ) : taskBar.projectName && (
            <span className="viewbar-chip" title={`项目：${taskBar.projectName}`}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z" /></svg>
              <span>{taskBar.projectName}</span>
            </span>
          )}
          {taskBar.branch && (
            <span className="viewbar-chip mono" title={`当前分支：${taskBar.branch}`}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="4" r="1.6" /><circle cx="5" cy="12" r="1.6" /><circle cx="11" cy="6" r="1.6" /><path d="M5 5.6v4.8M11 7.6c0 2-3 2-5.4 3" /></svg>
              <span>{taskBar.branch}</span>
            </span>
          )}
          {taskBar.gorilla ? (
            <span className="viewbar-id-link" data-testid="viewbar-id-link">
              <CopyId id={taskBar.id} label="任务" className="viewbar-id-link-id" testId="viewbar-task-id" />
              <button
                type="button"
                className="viewbar-id-link-gorilla"
                data-testid="session-gorilla-link"
                title={taskBar.gorilla.title}
                aria-haspopup="dialog"
                aria-expanded={taskBar.gorilla.expanded}
                onClick={taskBar.gorilla.onOpen}
              >
                <AppWindow size={12} aria-hidden="true" />
                <span>{taskBar.gorilla.label}</span>
              </button>
            </span>
          ) : (
            <CopyId id={taskBar.id} label="任务" className="viewbar-id" testId="viewbar-task-id" />
          )}
        </div>
      ) : (
        <nav className="view-tabs" aria-label="视图">
          {views.map((def) => {
            const target = def.tab?.open(scope, view);
            if (!def.tab || !target) return null;
            // A page opened from another one (a task from the canvas) keeps that one's tab current.
            const from = view && "back" in view ? view.back : undefined;
            const current = !!view && (view.kind === def.kind || (from ? from.kind === def.kind : !!def.tab.alsoFor?.includes(view.kind)));
            return (
              <button key={def.kind} type="button" className="view-tab" aria-current={current ? "page" : undefined} onClick={() => onView(target)} disabled={disabled}>
                {def.tab.label}
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
