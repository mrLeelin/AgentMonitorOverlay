import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useSelectionPill } from "../lib/selectionPill.js";
import type { Scope } from "../board/Board.js";
import { scratchpadBridge } from "../scratchpad/bridge.js";
import { showToast } from "../lib/toast.js";
import type { AnyViewDef, View } from "./views.js";
import { BackButton, RemoteIcon } from "./BackButton.js";
import { WindowControls } from "./WindowControls.js";
import { TopBarName } from "./TopBarName.js";
import { CopyId } from "../lib/CopyId.js";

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

/** The app's mark and name, at the top of the left column (苹果方向: the sidebar runs the window's full height). */
export function BrandMark({ mark = "./icon.svg", name = true }: { mark?: string | undefined; name?: boolean }) {
  return (
    <>
      <img className={mark.includes("/mascot/") ? "brand-mark mascot" : "wb-brand-mark"} src={mark === "./icon.svg" ? "./workbench-mark.svg" : mark} alt="" aria-hidden="true" data-testid="brand-mark" />
      {name && <span className="brand-name">AMO Studio</span>}
    </>
  );
}

/**
 * The window's one toolbar (苹果方向, 2026-12-11), which is also its title bar: 后退 / 前进, where you are (the scope and
 * its projects), then `children` — the ViewBar with the views' tabs or the task's breadcrumb, the search and "+ 新任务"
 * (shell.css lays its parts out in this row) — then what needs the person, 书签, 值守, 远程, 便签, Focus and the window
 * buttons. The option buttons are icons, their names kept for screen readers and tests; when the row gets narrow they
 * fold into 「⋯」. `standalone`: no left column yet (connecting), so the mark sits here.
 */
export function TopBar({
  onView,
  onMarks,
  nav,
  needs,
  scopeName,
  scopeExtra,
  focus,
  mark = "./icon.svg",
  remote,
  duty,
  standalone = false,
  children,
}: {
  /** 值守 (2026-10-31): shown once there are items — how many are on, ◐ while one runs; opens the 值守 dialog. */
  duty?: { on: number; total: number; running: boolean; open(): void };
  /** 远程 (2026-10-29): the button that opens the remote page (remote/remote.ts remoteButton says what it shows). */
  remote?: { shown: boolean; label: string; waiting: boolean; sync?: { done: number; total: number }; current: boolean; open(): void };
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
  /** 关联项目、项目共享树等挂在当前范围名称旁的入口。 */
  scopeExtra?: ReactNode;
  standalone?: boolean;
  children?: ReactNode;
}) {
  const scratchpad = scratchpadBridge();
  const moreId = useId();
  const openScratchpad = () => void scratchpad?.open().catch((err: unknown) => showToast({ text: err instanceof Error ? err.message : String(err), error: true }));
  const marksIcon = (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 2.5h7a.5.5 0 0 1 .5.5v10.6a.3.3 0 0 1-.48.24L8 11.2l-3.52 2.64A.3.3 0 0 1 4 13.6V3a.5.5 0 0 1 .5-.5Z" />
    </svg>
  );
  const dutyIcon = (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8.5" r="5.5" />
      <path d="M8 5.5v3l2 1.5M6.5 1.5h3" />
    </svg>
  );
  const scratchIcon = (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 2.5h10a.5.5 0 0 1 .5.5v6.3L9.3 13.5H3a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5Z" />
      <path d="M13.5 9.3H10a.7.7 0 0 0-.7.7v3.5M5 5.5h6M5 8h3.5" />
    </svg>
  );
  const focusIcon = (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="10" rx="1.5" />
      <rect className="fill" x="8.3" y="4.3" width="4.4" height="3.4" rx="0.7" />
      <path d="M5.5 14.5h5" />
    </svg>
  );
  const dutyText = `值守${duty?.running ? " ◐" : ""} ${duty && duty.on > 0 ? `${duty.on} 项开着` : "都关着"}`;
  // The same options again, as the rows of 「⋯」, shown when the row is too narrow for the icons.
  const more: { key: string; icon: ReactNode; label: string; pick(): void; on?: boolean }[] = [
    ...(onMarks ? [{ key: "marks", icon: marksIcon, label: "书签", pick: onMarks }] : []),
    ...(duty && duty.total > 0 ? [{ key: "duty", icon: dutyIcon, label: dutyText, pick: duty.open }] : []),
    ...(remote?.shown ? [{ key: "remote", icon: <RemoteIcon />, label: remote.label, pick: remote.open, on: remote.current }] : []),
    ...(scratchpad ? [{ key: "scratchpad", icon: scratchIcon, label: "便签", pick: openScratchpad }] : []),
    ...(focus.available ? [{ key: "focus", icon: focusIcon, label: focus.on ? "Focus（已开）" : "Focus", pick: () => focus.set(!focus.on), on: focus.on }] : []),
  ];
  return (
    <header className={standalone ? "topbar standalone" : "topbar"}>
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
      <div className="brand">
        {standalone && <BrandMark mark={mark} />}
        {scopeName && (
          <>
            {standalone && <span className="brand-sep">/</span>}
            <TopBarName key={scopeName} className="brand-scope" name={scopeName} />
          </>
        )}
        {scopeExtra}
      </div>
      {children}
      <div className="spacer" />
      {needs > 0 && (
        <button type="button" className="needs" onClick={() => onView({ kind: "board" })} data-testid="needs-you">
          <span className="dot" aria-hidden="true" />
          需要你 {needs}
        </button>
      )}
      <div className="tb-opts">
        {onMarks && (
          <button type="button" className="tb-btn" onClick={onMarks} title="书签：按专题记下的文件和对话片段，可以拖进对话（Ctrl+Shift+M）" data-testid="topbar-marks">
            {marksIcon}
            <span className="tb-label">书签</span>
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
            data-running={duty.running || undefined}
          >
            {dutyIcon}
            <span className="tb-label">{dutyText}</span>
            {duty.on > 0 && <span className="tb-pip" aria-hidden="true" />}
          </button>
        )}
        {remote?.shown && (
          <button
            type="button"
            className="tb-btn remote-toggle"
            aria-current={remote.current ? "page" : undefined}
            title={remote.sync ? "远程：正在补同步离开这段时间别的电脑上的进展，补完一次显示" : remote.waiting ? "远程：有配对请求、任务请求或对方的回复等你看" : `${remote.label}：你的其他设备、授权给它们的任务、在别的设备上跑的任务`}
            onClick={remote.open}
            data-testid="topbar-remote"
            data-syncing={remote.sync ? "" : undefined}
            data-state={remote.label.includes("在线") ? "online" : remote.label.endsWith("关") ? "off" : undefined}
          >
            <RemoteIcon />
            <span className="tb-label">{remote.label}</span>
            {remote.sync && (
              <span className="remote-sync-bar" aria-hidden="true" data-testid="topbar-remote-sync">
                <span style={{ width: `${Math.round((remote.sync.done / Math.max(1, remote.sync.total)) * 100)}%` }} />
              </span>
            )}
            {remote.waiting && <span className="settings-dot" aria-label="有请求或回复等你看" data-testid="topbar-remote-dot" />}
          </button>
        )}
        {scratchpad && (
          <button type="button" className="tb-btn" title="打开便签（它是单独的小程序，也可以用它的全局快捷键）" onClick={openScratchpad} data-testid="open-scratchpad">
            {scratchIcon}
            <span className="tb-label">便签</span>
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
            {focusIcon}
            <span className="tb-label">Focus</span>
            <span className="focus-state" aria-hidden="true" />
          </button>
        )}
      </div>
      {more.length > 0 && (
        <>
          <button type="button" className="tb-btn icon tb-more" popoverTarget={moreId} aria-label="更多" title="更多">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <circle className="dot-fill" cx="3.5" cy="8" r="1.2" /><circle className="dot-fill" cx="8" cy="8" r="1.2" /><circle className="dot-fill" cx="12.5" cy="8" r="1.2" />
            </svg>
            {(remote?.waiting || (duty?.on ?? 0) > 0) && <span className="tb-pip" aria-hidden="true" />}
          </button>
          <div id={moreId} className="wb-shortcuts below tb-more-menu" popover="auto" role="menu" aria-label="更多">
            {more.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                aria-current={item.on || undefined}
                onClick={(e) => {
                  (e.currentTarget.parentElement as HTMLElement).hidePopover();
                  item.pick();
                }}
              >
                {item.icon}
                <strong>{item.label}</strong>
              </button>
            ))}
          </div>
        </>
      )}
      {/* 置顶 (stage 14) is gone (2026-10-31, 问题 #4: the workbench never needs to float); the viewer and Git Review keep theirs. */}
      {/* 2026-10-29: × only hides the window; Studio and the sessions go on in the tray (完全退出 is in the tray's menu). */}
      <WindowControls closeTitle="关闭窗口（Studio 留在托盘里，会话继续；完全退出在托盘图标的右键菜单里）" />
    </header>
  );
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
}

/** The toolbar's middle (苹果方向: not a row of its own any more; TopBar holds it and shell.css lays its parts out in that row): the views' tabs (or the task's back/breadcrumb when inside a task), the search box (stage 14) and "+ 新任务". */
export function ViewBar({
  views,
  view,
  scope,
  onView,
  onNew,
  search,
  taskBar,
  disabled = false,
}: {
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
}) {
  const tabs = useRef<HTMLElement>(null);
  useSelectionPill(tabs, ".view-tabs", "[aria-current=\"page\"]", [!!taskBar]);
  return (
    <div className={taskBar ? "viewbar viewbar-task" : "viewbar"}>
      {taskBar ? (
        <div className="viewbar-crumbs" aria-label="任务导航">
          <BackButton label={taskBar.backLabel} onClick={taskBar.onBack} />
          <nav className="viewbar-siblings" aria-label="视图">
            {views.map((def) => {
              const target = def.tab?.open(scope, view);
              if (!def.tab || !target || def.kind === taskBar.backKind) return null;
              return (
                <button
                  key={def.kind}
                  type="button"
                  className="view-tab viewbar-sibling"
                  onClick={() => (def.kind === "canvas" && taskBar.onOpenTopicCanvas ? taskBar.onOpenTopicCanvas() : onView(target))}
                  disabled={disabled}
                >
                  {def.tab.label}
                </button>
              );
            })}
          </nav>
          <span className="viewbar-slash" aria-hidden="true">/</span>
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
          <CopyId id={taskBar.id} label="任务" className="viewbar-id" testId="viewbar-task-id" />
        </div>
      ) : (
        <nav className="view-tabs" aria-label="视图" ref={tabs}>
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
      <div className="spacer" />
      {search}
      <button type="button" className="btn-primary" onClick={onNew} disabled={disabled} title="新建任务（Ctrl N 在任何页面打开快速启动条）">
        + 新任务
      </button>
    </div>
  );
}
