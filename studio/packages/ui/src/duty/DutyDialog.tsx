import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import type { DutyItem, DutyRun, DutyState, Id, StateSnapshot, StudioBot } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useBots } from "../bots/roster.js";
import { useAutomationAccess } from "../bots/automationAccess.js";
import { IconOpenWindow, IconSearch, IconTerminal, IconX } from "../chat/icons.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { actionText, runMark, scheduleText, when, type DutyCtx } from "../settings/DutyPage.js";
import { dutyTree, setDuty, useDuty } from "./duty.js";
import "./DutyDialog.css";

// 值守弹窗 (2026-10-31; 2026-12-16 重构为「分组 / 时间 / 详情」三视图切换 + 统一精炼行卡片):
// what is on, what each did last and when it runs next, with tasks and sessions a click away.

type DutyViewMode = "grouped" | "timeline" | "inspector";
type CategoryFilter = "all" | "active" | "memory" | "attention";
const VIEW_STORAGE_KEY = "amo.dutyDialogView.v1";
const SIZE_STORAGE_KEY = "amo.dutyDialogSize.v1";
const MIN_DIALOG_W = 640;
const MIN_DIALOG_H = 420;

type DialogSize = { width: number; height: number };

function readDialogSize(): DialogSize | null {
  try {
    const raw = window.localStorage.getItem(SIZE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DialogSize>;
    if (typeof parsed.width === "number" && Number.isFinite(parsed.width) && typeof parsed.height === "number" && Number.isFinite(parsed.height)) {
      return { width: Math.max(MIN_DIALOG_W, parsed.width), height: Math.max(MIN_DIALOG_H, parsed.height) };
    }
  } catch {
    // Ignore storage errors.
  }
  return null;
}

function writeDialogSize(size: DialogSize | null) {
  try {
    if (!size) window.localStorage.removeItem(SIZE_STORAGE_KEY);
    else window.localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(size));
  } catch {
    // Ignore storage errors.
  }
}

function IconExpandToggle({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 9.5h3.5V13M13 6.5H9.5V3M9.5 6.5 13.5 2.5M2.5 13.5l4-4" />
    </svg>
  ) : (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 2.5h3.5V6M6 13.5H2.5V10M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3" />
    </svg>
  );
}

function readViewMode(): DutyViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
    if (raw === "grouped" || raw === "timeline" || raw === "inspector") return raw;
  } catch {
    // Ignore storage errors.
  }
  return "grouped";
}

function writeViewMode(mode: DutyViewMode) {
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors.
  }
}

function isMemoryJob(item: DutyItem): boolean {
  return item.action.kind === "bot" && item.action.job === "memory";
}

function isFailed(run: DutyRun | undefined): boolean {
  return !!run && run.ok === false && !run.skipped;
}

function isTodayIso(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && d.toDateString() === new Date().toDateString();
}

function IconPlay() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
      <polygon points="4.5 3 13 8 4.5 13 4.5 3" />
    </svg>
  );
}

function IconSpinner() {
  return (
    <svg className="duty-spin" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="M13.5 8a5.5 5.5 0 1 1-3.4-5.08" />
    </svg>
  );
}

function IconChatGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 9.8a1.2 1.2 0 0 1-1.2 1.2H5.2L2.5 13.5V3.7a1.2 1.2 0 0 1 1.2-1.2h8.6a1.2 1.2 0 0 1 1.2 1.2z" />
    </svg>
  );
}

function IconBuiltinGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.8" y="2.8" width="10.4" height="10.4" rx="2" />
      <rect x="6" y="6" width="4" height="4" rx=".6" />
    </svg>
  );
}

function DutyBotAvatar({ bot, fallback, size, onOpen }: { bot: StudioBot | undefined; fallback: string; size: number; onOpen?: (id: Id) => void }) {
  const avatar = <BotAvatar botId={onOpen ? null : bot?.id} name={bot?.name ?? fallback} avatar={bot?.avatar} size={size} />;
  if (!bot || !onOpen) return avatar;
  const label = `打开 ${bot.name} 的工位`;
  return (
    <button type="button" className="duty-open-station" title={label} aria-label={label}
      onClick={(event) => { event.stopPropagation(); onOpen(bot.id); }}>
      {avatar}
    </button>
  );
}

function DutyItemAvatar({ item, bots, size, onOpen }: { item: DutyItem; bots: readonly StudioBot[]; size: number; onOpen?: (id: Id) => void }) {
  if (item.action.kind === "bot") {
    const botId = item.action.botId;
    const bot = bots.find((entry) => entry.id === botId);
    return <DutyBotAvatar bot={bot} fallback={item.title} size={size} onOpen={onOpen} />;
  }
  const kind = item.action.kind;
  return (
    <span className={`duty-kind-avatar is-${kind}`} style={{ width: size, height: size }} aria-hidden="true">
      {kind === "command" ? <IconTerminal /> : kind === "session" ? <IconChatGlyph /> : <IconBuiltinGlyph />}
    </span>
  );
}

export function DutyDialog({
  link,
  state,
  onClose,
  onOpenBot,
  onOpenTask,
  onSettings,
}: {
  link: HostLink;
  state: StateSnapshot;
  onClose(): void;
  onOpenBot?: (id: Id) => void;
  onOpenTask(taskId: Id, sessionId?: Id): void;
  onSettings(): void;
}) {
  const duty = useDuty();
  const { pauseReason } = useAutomationAccess(link);
  const bots = useBots(link);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<DutyViewMode>(() => readViewMode());
  const [query, setQuery] = useState("");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [groupedNav, setGroupedNav] = useState<string>("all"); // all | attention | active | memory | bot:<id>
  const [tabFilter, setTabFilter] = useState<CategoryFilter>("all");
  const [inspectorFilter, setInspectorFilter] = useState<CategoryFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialogSize, setDialogSize] = useState<DialogSize | null>(() => readDialogSize());
  const [maximized, setMaximized] = useState(false);
  const [resizing, setResizing] = useState<"left" | "right" | "bottom" | "corner-br" | "corner-bl" | null>(null);
  const boxRef = useRef<HTMLElement>(null);

  const ctx: DutyCtx = {
    profiles: state.profiles.filter((p) => !p.hidden && p.runtime !== "remote"),
    snapshot: state,
    builtins: duty?.builtins ?? [],
    checks: duty?.checks ?? [],
  };

  const act = (run: () => Promise<DutyState>) => {
    setError(null);
    run().then(setDuty, (err: unknown) => setError(err instanceof HostApiError ? err.message : String(err)));
  };

  const live = (id: Id | null | undefined) => !!id && state.tasks.some((t) => t.id === id && !t.archivedAt);

  // On first, then the rest; each group as saved; children right under their parent.
  const entries = useMemo(() => dutyTree(duty?.items ?? [], (a, b) => Number(b.enabled) - Number(a.enabled)), [duty?.items]);
  const runMap = useMemo(() => {
    const map = new Map<string, DutyRun>();
    for (const r of duty?.runs ?? []) {
      if (!map.has(r.itemId)) map.set(r.itemId, r);
    }
    return map;
  }, [duty?.runs]);
  const runningSet = useMemo(() => new Set(duty?.running ?? []), [duty?.running]);
  const nextMap = duty?.next ?? {};

  const isAttention = (item: DutyItem, run: DutyRun | undefined) => !item.enabled || !!pauseReason(item) || isFailed(run);
  const enabledCount = entries.filter(({ item }) => item.enabled && !pauseReason(item)).length;
  const attentionCount = entries.filter(({ item }) => isAttention(item, runMap.get(item.id))).length;
  const activeCount = entries.filter(({ item }) => !isMemoryJob(item)).length;
  const memoryCount = entries.filter(({ item }) => isMemoryJob(item)).length;

  const botGroups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { item } of entries) {
      if (item.action.kind === "bot") counts.set(item.action.botId, (counts.get(item.action.botId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([id, count]) => ({
      id,
      count,
      bot: bots.find((b) => b.id === id),
    }));
  }, [entries, bots]);

  useEffect(() => {
    if (!entries.length) { setSelectedId(null); return; }
    if (!selectedId || !entries.some(({ item }) => item.id === selectedId)) {
      setSelectedId(entries[0]!.item.id);
    }
  }, [entries, selectedId]);

  function changeViewMode(mode: DutyViewMode) {
    setViewMode(mode);
    writeViewMode(mode);
  }

  function resetDialogSize() {
    setMaximized(false);
    setDialogSize(null);
    writeDialogSize(null);
  }

  function startResize(edge: "left" | "right" | "bottom" | "corner-br" | "corner-bl", event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    const box = boxRef.current;
    if (!box) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startRect = box.getBoundingClientRect();
    const maxW = Math.max(MIN_DIALOG_W, Math.floor(window.innerWidth * 0.96));
    const maxH = Math.max(MIN_DIALOG_H, Math.floor(window.innerHeight * 0.92));
    let latest: DialogSize = { width: Math.round(startRect.width), height: Math.round(startRect.height) };

    setMaximized(false);
    setResizing(edge);
    document.body.style.userSelect = "none";
    document.body.style.cursor =
      edge === "left" || edge === "right" ? "ew-resize"
        : edge === "bottom" ? "ns-resize"
          : edge === "corner-br" ? "nwse-resize" : "nesw-resize";

    function onMove(moveEvent: MouseEvent) {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      // Modal is centered inside its flex backdrop, so symmetric * 2 keeps the dragged edge locked to the pointer.
      const nextW = edge === "right" || edge === "corner-br"
        ? Math.min(maxW, Math.max(MIN_DIALOG_W, startRect.width + dx * 2))
        : edge === "left" || edge === "corner-bl"
          ? Math.min(maxW, Math.max(MIN_DIALOG_W, startRect.width - dx * 2))
          : latest.width;
      const nextH = edge === "bottom" || edge === "corner-br" || edge === "corner-bl"
        ? Math.min(maxH, Math.max(MIN_DIALOG_H, startRect.height + dy * 2))
        : latest.height;
      latest = { width: Math.round(nextW), height: Math.round(nextH) };
      setDialogSize(latest);
    }

    function onUp() {
      setResizing(null);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      writeDialogSize(latest);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    }

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const dialogStyle: CSSProperties | undefined = maximized
    ? { width: "min(1320px, 95vw)", height: "90vh" }
    : dialogSize
      ? { width: `${dialogSize.width}px`, height: `${dialogSize.height}px` }
      : undefined;

  function matchesQuery(item: DutyItem): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const run = runMap.get(item.id);
    const action = item.action;
    const botName = action.kind === "bot" ? (bots.find((b) => b.id === action.botId)?.name ?? "") : "";
    return (
      item.title.toLowerCase().includes(q) ||
      (run?.summary ?? "").toLowerCase().includes(q) ||
      botName.toLowerCase().includes(q) ||
      actionText(item.action, ctx).toLowerCase().includes(q)
    );
  }

  function matchesCategory(item: DutyItem, filter: CategoryFilter): boolean {
    if (filter === "active") return !isMemoryJob(item);
    if (filter === "memory") return isMemoryJob(item);
    if (filter === "attention") return isAttention(item, runMap.get(item.id));
    return true;
  }

  const groupedEntries = entries.filter(({ item }) => {
    if (onlyEnabled && (!item.enabled || pauseReason(item))) return false;
    if (!matchesQuery(item)) return false;
    if (groupedNav === "attention") return isAttention(item, runMap.get(item.id));
    if (groupedNav === "active") return !isMemoryJob(item);
    if (groupedNav === "memory") return isMemoryJob(item);
    if (groupedNav.startsWith("bot:")) return item.action.kind === "bot" && item.action.botId === groupedNav.slice(4);
    return true;
  });

  const timelineEntries = entries.filter(({ item }) => matchesQuery(item) && matchesCategory(item, tabFilter));
  const timelineGroups = [
    { key: "attention", label: "需要关注 / 已停用", bad: true, rows: timelineEntries.filter(({ item }) => isAttention(item, runMap.get(item.id))) },
    {
      key: "soon",
      label: "即将运行 · 今天",
      bad: false,
      rows: timelineEntries.filter(({ item }) => !isAttention(item, runMap.get(item.id)) && (runningSet.has(item.id) || isTodayIso(nextMap[item.id]))),
    },
    {
      key: "later",
      label: "每日定时 · 明天及以后",
      bad: false,
      rows: timelineEntries.filter(({ item }) => !isAttention(item, runMap.get(item.id)) && !runningSet.has(item.id) && !isTodayIso(nextMap[item.id])),
    },
  ].filter((group) => group.rows.length > 0);

  const inspectorEntries = entries.filter(({ item }) => matchesCategory(item, inspectorFilter));
  const selectedEntry = entries.find(({ item }) => item.id === selectedId) ?? inspectorEntries[0] ?? entries[0] ?? null;

  function renderCard(
    { item, parent }: { item: DutyItem; parent?: DutyItem | null },
    opts?: { indentChild?: boolean; selectable?: boolean; selected?: boolean },
  ) {
    const run = runMap.get(item.id);
    const running = runningSet.has(item.id);
    const held = !!parent && !parent.enabled && !item.enabled;
    const paused = pauseReason(item);
    const failed = isFailed(run);
    const mark = runMark(run, running);
    const hasSession = !!(run?.sessionId && live(run.taskId));
    const nextText = !paused && item.enabled && nextMap[item.id] && !running ? when(nextMap[item.id]) : "";

    return (
      <div
        key={item.id}
        className={`duty-card${opts?.indentChild && parent ? " is-child" : ""}${failed ? " is-bad" : ""}${!item.enabled ? " is-off" : ""}${opts?.selectable ? " is-selectable" : ""}${opts?.selected ? " is-selected" : ""}`}
        data-testid="duty-dialog-item"
        data-enabled={item.enabled}
        data-parent={parent?.id}
        onClick={opts?.selectable ? () => setSelectedId(item.id) : undefined}
      >
        <label
          className="duty-card-toggle"
          title={held ? `挂在「${parent!.title}」下面，先开「${parent!.title}」` : `开启「${item.title}」`}
          onClick={(event) => event.stopPropagation()}
        >
          <input
            type="checkbox"
            className="duty-card-switch"
            checked={item.enabled}
            disabled={held || (!!paused && !item.enabled)}
            onChange={(event) => act(() => call(link, "PATCH /api/duty/items/:id", { id: item.id }, { enabled: event.target.checked }))}
            aria-label={`开启「${item.title}」`}
          />
        </label>

        <DutyItemAvatar item={item} bots={bots} size={30} onOpen={onOpenBot} />

        <div className="duty-card-main">
          <div className="duty-card-top">
            <strong className="duty-card-title" title={item.title}>{item.title}</strong>
            {paused && <span className="duty-card-tag">{paused}</span>}
            <span className="duty-card-schedule">{scheduleText(item.schedule)}</span>
            {parent && <span className="duty-card-tag" title="父值守关掉时它也跟着关">挂在「{parent.title}」下</span>}
            {item.by === "agent" && <span className="duty-card-tag" title="AI 用 duty_save 建的或最后改的（你批准过）">AI 建的</span>}
          </div>
          <div className="duty-card-sub">
            <span className={`duty-card-mark${running || run?.ok === null ? " on" : failed ? " bad" : ""}`}>{mark}</span>
            {run && (
              <span className="duty-card-summary" title={run.summary || undefined}>
                <span className="duty-card-time">{when(run.startedAt)}</span>
                {run.summary ? ` · ${run.summary}` : ""}
              </span>
            )}
            {nextText && <span className="duty-card-next">· 下次 {nextText}</span>}
            {hasSession && (
              <button
                type="button"
                className="link-btn duty-card-session-link"
                data-testid="duty-dialog-session"
                onClick={(event) => { event.stopPropagation(); onOpenTask(run!.taskId!, run!.sessionId); }}
              >
                看会话
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          className="duty-card-run"
          disabled={running || !!paused}
          title={paused || "立即运行"}
          onClick={(event) => { event.stopPropagation(); act(() => call(link, "POST /api/duty/items/:id/run", { id: item.id })); }}
        >
          {running ? <IconSpinner /> : <IconPlay />}
          <span>{running ? "运行中" : "运行"}</span>
        </button>
      </div>
    );
  }

  function renderInspectorPane() {
    if (!selectedEntry) return null;
    const { item, parent } = selectedEntry;
    const paused = pauseReason(item);
    const run = runMap.get(item.id);
    const running = runningSet.has(item.id);
    const failed = isFailed(run);
    const taskId = item.action.kind === "session" ? item.action.taskId : null;
    const setBySession = item.setBy ? state.sessions.find((s) => s.id === item.setBy) : undefined;
    const hasRunSession = !!(run?.sessionId && live(run.taskId));
    const hasTask = live(taskId);
    const hasSetBy = !!(item.setBy && live(setBySession?.taskId));
    const nextText = !paused && item.enabled && nextMap[item.id] && !running ? when(nextMap[item.id]) : "";

    return (
      <aside className="duty-inspector-pane" aria-label="值守详情">
        <div className="duty-inspector-scroll">
          <div className="duty-inspector-hero">
            <DutyItemAvatar item={item} bots={bots} size={38} onOpen={onOpenBot} />
            <div className="duty-inspector-hero-copy">
              <h3>{item.title}</h3>
              <div className="duty-inspector-meta">
                <span>{scheduleText(item.schedule)}</span>
                <span>·</span>
                <span className={item.enabled && !paused ? "is-on" : ""}>{paused || (item.enabled ? "已开启" : "已停用")}</span>
                {item.builtin && <><span>·</span><span>Studio 自带</span></>}
              </div>
              {parent && <div className="duty-inspector-parent">挂在「{parent.title}」下</div>}
            </div>
          </div>

          <div className="duty-inspector-box">
            <div className="duty-inspector-label">执行说明</div>
            <p>{actionText(item.action, ctx)}</p>
          </div>

          <div className="duty-inspector-box">
            <div className="duty-inspector-label-row">
              <span className="duty-inspector-label">上次运行</span>
              {run && <span className="duty-inspector-time">{when(run.startedAt)}</span>}
            </div>
            <div className={`duty-inspector-status${running || run?.ok === null ? " on" : failed ? " bad" : ""}`}>{runMark(run, running)}</div>
            {run?.summary && <p>{run.summary}</p>}
            {nextText && <div className="duty-inspector-next">下次计划：<span>{nextText}</span></div>}
          </div>
        </div>

        <div className="duty-inspector-foot">
          <button
            type="button"
            className="btn-primary small duty-inspector-run"
            disabled={running || !!paused}
            onClick={() => act(() => call(link, "POST /api/duty/items/:id/run", { id: item.id }))}
          >
            {running ? <IconSpinner /> : <IconPlay />}
            <span>{running ? "正在运行…" : "立即运行一次"}</span>
          </button>
          <div className="duty-inspector-links">
            {hasRunSession && (
              <button type="button" className="btn-ghost small" onClick={() => onOpenTask(run!.taskId!, run!.sessionId)}>
                <span>看它开的会话</span>
                <IconOpenWindow />
              </button>
            )}
            {hasTask && (
              <button type="button" className="btn-ghost small" onClick={() => onOpenTask(taskId!)}>
                <span>打开任务</span>
                <IconOpenWindow />
              </button>
            )}
            {hasSetBy && (
              <button type="button" className="btn-ghost small" title="用 duty_save 设这一项的会话" onClick={() => onOpenTask(setBySession!.taskId!, item.setBy)}>
                <span>设它的会话</span>
                <IconOpenWindow />
              </button>
            )}
            <button type="button" className="btn-ghost small" onClick={onSettings}>去设置编辑</button>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <Modal
      movable={!maximized}
      portal
      boxRef={boxRef}
      style={dialogStyle}
      className={`duty-dialog is-${viewMode}${resizing ? ` is-resizing-${resizing}` : ""}`}
      label="值守"
      testId="duty-dialog"
      onClose={onClose}
    >
      <div className="duty-resize-left" title="拖动调整宽度 · 双击恢复默认" onDoubleClick={resetDialogSize} onMouseDown={(event) => startResize("left", event)} />
      <div className="duty-resize-right" title="拖动调整宽度 · 双击恢复默认" onDoubleClick={resetDialogSize} onMouseDown={(event) => startResize("right", event)} />
      <div className="duty-resize-bottom" title="拖动调整高度 · 双击恢复默认" onDoubleClick={resetDialogSize} onMouseDown={(event) => startResize("bottom", event)} />
      <div className="duty-resize-corner is-bl" title="拖动调整宽高 · 双击恢复默认" onDoubleClick={resetDialogSize} onMouseDown={(event) => startResize("corner-bl", event)} />
      <div className="duty-resize-corner is-br" title="拖动调整宽高 · 双击恢复默认" onDoubleClick={resetDialogSize} onMouseDown={(event) => startResize("corner-br", event)}>
        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="M10 6 6 10M10 2 2 10" />
        </svg>
      </div>

      <div data-dialog-grip="" className="duty-dialog-head">
        <div className="duty-dialog-head-left">
          <span className="modal-title">值守</span>
          {duty && <span className="duty-dialog-count">{enabledCount} / {entries.length} 开启</span>}
        </div>

        <div className="duty-view-switch" role="group" aria-label="切换值守视图">
          <button type="button" aria-pressed={viewMode === "grouped"} onClick={() => changeViewMode("grouped")}>分组</button>
          <button type="button" aria-pressed={viewMode === "timeline"} onClick={() => changeViewMode("timeline")}>时间</button>
          <button type="button" aria-pressed={viewMode === "inspector"} onClick={() => changeViewMode("inspector")}>详情</button>
        </div>

        <div className="duty-dialog-head-right">
          <button type="button" className="link-btn" onClick={onSettings} data-testid="duty-dialog-settings">
            新建、编辑在设置里
          </button>
          <button
            type="button"
            className="bot-workspace-icon"
            onClick={() => setMaximized((v) => !v)}
            aria-label={maximized ? "还原弹窗大小" : "放大弹窗"}
            title={maximized ? "还原弹窗大小" : "放大弹窗"}
          >
            <IconExpandToggle expanded={maximized} />
          </button>
          <button type="button" className="bot-workspace-icon" onClick={onClose} aria-label="关闭值守" title="关闭">
            <IconX />
          </button>
        </div>
      </div>

      {!duty ? (
        <div className="duty-dialog-empty"><span className="settings-hint">读取中…</span></div>
      ) : entries.length === 0 ? (
        <div className="duty-dialog-empty">
          <span className="settings-hint">还没有值守项。在 设置 → 值守 里建，或者让 AI 用「开始维护」这类模板建。</span>
        </div>
      ) : viewMode === "grouped" ? (
        <div className="duty-body-split">
          <aside className="duty-nav-rail" aria-label="值守分类">
            <div className="duty-nav-group">
              <button type="button" className={`duty-nav-btn${groupedNav === "all" ? " is-active" : ""}`} onClick={() => setGroupedNav("all")}>
                <span className="duty-nav-label">全部值守</span><small>{entries.length}</small>
              </button>
              <button type="button" className={`duty-nav-btn${groupedNav === "attention" ? " is-active" : ""}`} onClick={() => setGroupedNav("attention")}>
                <span className="duty-nav-label">异常与停用</span><small className={attentionCount ? "is-bad" : ""}>{attentionCount}</small>
              </button>
              <button type="button" className={`duty-nav-btn${groupedNav === "active" ? " is-active" : ""}`} onClick={() => setGroupedNav("active")}>
                <span className="duty-nav-label">巡检与自动化</span><small>{activeCount}</small>
              </button>
              <button type="button" className={`duty-nav-btn${groupedNav === "memory" ? " is-active" : ""}`} onClick={() => setGroupedNav("memory")}>
                <span className="duty-nav-label">夜间整理记忆</span><small>{memoryCount}</small>
              </button>
            </div>
            {!!botGroups.length && (
              <div className="duty-nav-group is-bots">
                <div className="duty-nav-heading">按 Bot 查看</div>
                {botGroups.map(({ id, count, bot }) => (
                  <div key={id} className={`duty-nav-btn is-bot${groupedNav === `bot:${id}` ? " is-active" : ""}`}>
                    <DutyBotAvatar bot={bot} fallback={id} size={20} onOpen={onOpenBot} />
                    <button type="button" className="duty-bot-filter" onClick={() => setGroupedNav(`bot:${id}`)}>
                      <span className="duty-nav-label">{bot?.name ?? id}</span>
                      <small>{count}</small>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </aside>

          <div className="duty-main-col">
            <div className="duty-toolbar">
              <label className="duty-search">
                <IconSearch />
                <input type="text" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索值守名称、Bot 或最近结果…" aria-label="搜索值守" />
              </label>
              <label className="duty-only-on">
                <input type="checkbox" checked={onlyEnabled} onChange={(event) => setOnlyEnabled(event.target.checked)} />
                <span>仅看开启</span>
              </label>
            </div>
            <div className="duty-card-scroll">
              {groupedEntries.length ? groupedEntries.map((entry) => renderCard(entry, { indentChild: true })) : (
                <div className="duty-dialog-empty"><span className="settings-hint">当前筛选下没有值守项。</span></div>
              )}
            </div>
          </div>
        </div>
      ) : viewMode === "timeline" ? (
        <div className="duty-main-col">
          <div className="duty-toolbar is-timeline">
            <div className="duty-seg-tabs" role="group" aria-label="筛选值守类型">
              {([
                ["all", `全部 (${entries.length})`],
                ["active", `巡检与任务 (${activeCount})`],
                ["memory", `夜间记忆 (${memoryCount})`],
                ["attention", `异常 (${attentionCount})`],
              ] as const).map(([key, label]) => (
                <button key={key} type="button" aria-pressed={tabFilter === key} onClick={() => setTabFilter(key)}>{label}</button>
              ))}
            </div>
            <label className="duty-search is-compact">
              <IconSearch />
              <input type="text" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="过滤…" aria-label="过滤值守" />
            </label>
          </div>
          <div className="duty-card-scroll is-timeline">
            {timelineGroups.length ? timelineGroups.map((group) => (
              <section key={group.key} className="duty-time-group">
                <div className={`duty-time-head${group.bad ? " is-bad" : ""}`}>
                  <span className="duty-time-dot" />
                  <span>{group.label}</span>
                  <small>{group.rows.length}</small>
                  <i />
                </div>
                <div className="duty-time-rows">
                  {group.rows.map((entry) => renderCard(entry, { indentChild: true }))}
                </div>
              </section>
            )) : (
              <div className="duty-dialog-empty"><span className="settings-hint">当前筛选下没有值守项。</span></div>
            )}
          </div>
        </div>
      ) : (
        <div className="duty-body-split is-inspector">
          <div className="duty-main-col">
            <div className="duty-toolbar is-inspector">
              <div className="duty-seg-tabs" role="group" aria-label="筛选值守">
                {([
                  ["all", `全部 (${entries.length})`],
                  ["active", "巡检与命令"],
                  ["memory", "夜间记忆"],
                  ["attention", "异常"],
                ] as const).map(([key, label]) => (
                  <button key={key} type="button" aria-pressed={inspectorFilter === key} onClick={() => setInspectorFilter(key)}>{label}</button>
                ))}
              </div>
            </div>
            <div className="duty-card-scroll">
              {inspectorEntries.length ? inspectorEntries.map((entry) =>
                renderCard(entry, { selectable: true, selected: selectedEntry?.item.id === entry.item.id })
              ) : (
                <div className="duty-dialog-empty"><span className="settings-hint">当前筛选下没有值守项。</span></div>
              )}
            </div>
          </div>
          {renderInspectorPane()}
        </div>
      )}

      {error && <div className="duty-dialog-error"><span className="settings-hint error">{error}</span></div>}
    </Modal>
  );
}
