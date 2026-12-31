import { useLeadCommandFrame } from "./useLeadCommandFrame.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ModelProfile, ProfileChoices, Task } from "@amo-studio/protocol";
import { relativeTime } from "../lib/status.js";
import { TaskModels } from "../lib/TaskModels.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { LEAD_BUCKET_META, LEAD_BUCKET_ORDER, type LeadBucket, type LeadChildItem, type RootLeadSummary } from "./leadTree.js";
import { leadCommandViewMode, setLeadCommandViewMode, type LeadCommandViewMode } from "./prefs.js";
import { playCommandCloseMotion, playCommandOpenMotion, shouldAnimateLeadCommand, type CloseFlightController, type FlightController, type RectBox } from "./leadCardMotion.js";

export interface LeadCommandModalProps {
  summary: RootLeadSummary;
  sourceRect?: RectBox | null;
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
  waitingByTask: ReadonlyMap<string, string[]>;
  onOpenTask(task: Task): void;
  onOpenCanvas?(task: Task): void;
  onClose(recalled?: boolean): void;
}

type SortMode = "priority" | "updated";

export function LeadSegBar({ counts, height = 6 }: { counts: RootLeadSummary["counts"]; height?: number }) {
  if (!counts.total) return null;
  const pct = (n: number) => `${((n / counts.total) * 100).toFixed(2)}%`;
  const title = `完成 ${counts.done} · 待审 ${counts.review} · 进行中 ${counts.doing} · 阻塞 ${counts.blocked} · 待办 ${counts.todo}`;
  return (
    <div className="lead-seg-bar" style={{ height }} title={title} aria-label={title}>
      {counts.done > 0 && <span className="lead-seg done" style={{ width: pct(counts.done) }} />}
      {counts.review > 0 && <span className="lead-seg review" style={{ width: pct(counts.review) }} />}
      {counts.doing > 0 && <span className="lead-seg doing" style={{ width: pct(counts.doing) }} />}
      {counts.blocked > 0 && <span className="lead-seg blocked" style={{ width: pct(counts.blocked) }} />}
      {counts.todo > 0 && <span className="lead-seg todo" style={{ width: pct(counts.todo) }} />}
    </div>
  );
}

/**
 * Secondary command modal for a root lead (2026-12-14): switches seamlessly between
 * V3 (sidebar sub-lead tree + card grid) and V8 (collapsible status swimlanes) via a single toggle or `V`.
 */
export function LeadCommandModal({ summary, sourceRect = null, profiles, choices, waitingByTask, onOpenTask, onOpenCanvas, onClose }: LeadCommandModalProps) {
  const [mode, setMode] = useState<LeadCommandViewMode>(leadCommandViewMode);
  const [bucketFilter, setBucketFilter] = useState<LeadBucket | "all">("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortMode>("priority");
  const [collapsedLanes, setCollapsedLanes] = useState<ReadonlySet<LeadBucket>>(() => new Set());
  const [closing, setClosing] = useState(false);

  const scrimRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const flightLayerRef = useRef<HTMLDivElement>(null);
  const openFlightRef = useRef<FlightController | null>(null);
  const closeFlightRef = useRef<CloseFlightController | null>(null);
  const closingRef = useRef(false);
  const sourceRectRef = useRef<RectBox | null>(sourceRect);

  const cancelOpenFlight = useCallback(() => {
    openFlightRef.current?.cancel();
    openFlightRef.current = null;
  }, []);

  const frame = useLeadCommandFrame(cancelOpenFlight);
  const closeImmediate = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    cancelOpenFlight();
    closeFlightRef.current?.cancel();
    closeFlightRef.current = null;
    onClose(false);
  }, [cancelOpenFlight, onClose]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    cancelOpenFlight();
    if (!shouldAnimateLeadCommand()) {
      onClose(false);
      return;
    }
    setClosing(true);
    const flight = playCommandCloseMotion({
      scrimEl: scrimRef.current,
      modalEl: modalRef.current,
      flightLayerEl: flightLayerRef.current,
      fallbackSourceRect: sourceRectRef.current,
      sourceTaskId: summary.root.id,
    });
    closeFlightRef.current = flight;
    void flight.finished.then(() => {
      if (closeFlightRef.current === flight) {
        closeFlightRef.current = null;
        onClose(true);
      }
    });
  }, [cancelOpenFlight, onClose, summary.root.id]);

  useLayoutEffect(() => {
    const flight = playCommandOpenMotion({
      scrimEl: scrimRef.current,
      modalEl: modalRef.current,
      flightLayerEl: flightLayerRef.current,
      sourceRect: sourceRectRef.current,
      sourceTaskId: summary.root.id,
    });
    openFlightRef.current = flight;
    return () => {
      flight.cancel();
      if (openFlightRef.current === flight) openFlightRef.current = null;
      closeFlightRef.current?.cancel();
      closeFlightRef.current = null;
    };
  }, [summary.root.id]);

  const switchMode = (next: LeadCommandViewMode) => {
    cancelOpenFlight();
    setMode(next);
    setLeadCommandViewMode(next);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
        return;
      }
      if (closingRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "v" || e.key === "V")) {
        e.preventDefault();
        cancelOpenFlight();
        setMode((cur) => {
          const next = cur === "v3" ? "v8" : "v3";
          setLeadCommandViewMode(next);
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancelOpenFlight, requestClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = summary.items.filter((item) => {
      if (bucketFilter !== "all" && item.bucket !== bucketFilter) return false;
      if (mode === "v3" && groupFilter !== "all") {
        if (groupFilter === "__direct__" ? item.subLeadId !== null : item.subLeadId !== groupFilter) return false;
      }
      if (q) {
        const hay = `${item.task.title} ${item.task.id} ${item.subLeadTitle ?? ""} ${item.blockedReason ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (sortBy === "priority") {
      return [...list].sort((a, b) => LEAD_BUCKET_META[a.bucket].rank - LEAD_BUCKET_META[b.bucket].rank || b.task.updatedAt.localeCompare(a.task.updatedAt));
    }
    return [...list].sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt));
  }, [summary.items, bucketFilter, mode, groupFilter, query, sortBy]);

  const activeSubGroup = mode === "v3" && groupFilter !== "all" ? summary.groups.find((g) => g.id === groupFilter) ?? null : null;

  const toggleLane = (bucket: LeadBucket) => {
    cancelOpenFlight();
    setCollapsedLanes((prev) => {
      const next = new Set(prev);
      if (next.has(bucket)) next.delete(bucket);
      else next.add(bucket);
      return next;
    });
  };

  const renderExecCard = (item: LeadChildItem, showGroupBadge: boolean) => {
    const waiting = item.task.column === "todo" ? (waitingByTask.get(item.task.id) ?? []) : [];
    const archivedDone = !!item.task.completionArchived;
    return (
      <button
        key={item.task.id}
        type="button"
        className={`lead-exec-card bucket-${item.bucket}`}
        data-testid="lead-exec-card"
        data-task-id={item.task.id}
        onClick={() => {
          closeImmediate();
          onOpenTask(item.task);
        }}
      >
        <div className="lead-exec-top">
          <span className="lead-exec-tags">
            {showGroupBadge && item.subLeadTitle && <span className="lead-sub-chip">{item.subLeadTitle}</span>}
            {archivedDone && <span className="lead-arch-chip">已归档完成</span>}
          </span>
          <span className={`lead-exec-state bucket-${item.bucket}`}>
            <span className={`dot${item.status === "running" ? " is-running" : ""}`} aria-hidden="true" />
            {LEAD_BUCKET_META[item.bucket].label}
          </span>
        </div>
        <div className="lead-exec-title">{item.task.title || "未命名任务"}</div>
        {item.blockedReason && (
          <div className="lead-exec-callout blocked">{item.blockedReason}</div>
        )}
        {!item.blockedReason && waiting.length > 0 && (
          <div className="lead-exec-callout dep">等待前置：{waiting.join("、")}</div>
        )}
        <div className="lead-exec-foot">
          <TaskModels sessions={item.sessions} profiles={profiles} choices={item.task.remote ? new Map() : choices} planned={item.task.plannedModel} />
          <span className="lead-exec-time">{relativeTime(item.task.updatedAt)}</span>
        </div>
      </button>
    );
  };

  return (
    <div className={`lead-cmd-backdrop${closing ? " is-closing" : ""}`} data-testid="lead-command-modal" data-motion-state={closing ? "closing" : "open"} role="dialog" aria-modal="true" aria-label={`总主控指挥舱：${summary.root.title || "未命名任务"}`}>
      <div ref={scrimRef} className="lead-cmd-scrim" onClick={requestClose} />
      <div ref={modalRef} className="lead-cmd-modal" style={frame.style} onClick={(e) => e.stopPropagation()}>
        <header className="lead-cmd-head" {...frame.grip("move")} onDoubleClick={e => { if (!(e.target as Element).closest("button")) frame.reset(); }}>
          <div className="lead-cmd-head-top">
            <div className="lead-cmd-title-group">
              <span className="lead-badge root-lead-badge">总主控</span>
              <h2 className="lead-cmd-title" title={summary.root.title}>{summary.root.title || "未命名任务"}</h2>
              <span className={`lead-headline tone-${summary.headline.tone}`}>
                <span className={`dot${summary.headline.pulse ? " is-running" : ""}`} aria-hidden="true" />
                {summary.headline.text}
              </span>
            </div>

            <div className="lead-cmd-actions">
              <div className="lead-view-switch" role="tablist" aria-label="指挥舱视图切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "v3"}
                  className={`lead-view-btn${mode === "v3" ? " active" : ""}`}
                  data-testid="lead-view-v3"
                  title="左侧按二级主控分组 + 右侧卡片网格（快捷键 V）"
                  onClick={() => switchMode("v3")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="3" y="3" width="7" height="18" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></svg>
                  <span>分组网格</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "v8"}
                  className={`lead-view-btn${mode === "v8" ? " active" : ""}`}
                  data-testid="lead-view-v8"
                  title="按阻塞/进行中/待审阅/待办/已完成分泳道铺开（快捷键 V）"
                  onClick={() => switchMode("v8")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1" /><rect x="3" y="10" width="18" height="4" rx="1" /><rect x="3" y="16" width="18" height="4" rx="1" /></svg>
                  <span>状态泳道</span>
                  <kbd className="lead-kbd">V</kbd>
                </button>
              </div>

              {onOpenCanvas && summary.root.topicId && !summary.root.remote && (
                <button
                  type="button"
                  className="bar-btn"
                  onClick={() => {
                    closeImmediate();
                    onOpenCanvas(summary.root);
                  }}
                >
                  画布定位
                </button>
              )}
              <button
                type="button"
                className="bar-btn primary"
                data-testid="lead-open-root"
                onClick={() => {
                  closeImmediate();
                  onOpenTask(summary.root);
                }}
              >
                与总主控对话
              </button>
              <button type="button" className="bar-btn" data-testid="lead-cmd-close" onClick={requestClose}>
                关闭
              </button>
            </div>
          </div>
          <LeadSegBar counts={summary.counts} height={6} />
        </header>

        <div className="lead-cmd-toolbar">
          <input
            type="search"
            className="lead-cmd-search"
            placeholder={`搜索 ${summary.counts.total} 张执行卡标题或分组…`}
            value={query}
            onChange={(e) => {
              cancelOpenFlight();
              setQuery(e.target.value);
            }}
            data-testid="lead-cmd-search"
          />
          <button type="button" className={`lead-filter-chip${bucketFilter === "all" ? " active" : ""}`} onClick={() => { cancelOpenFlight(); setBucketFilter("all"); }}>
            全部 ({summary.counts.total})
          </button>
          {LEAD_BUCKET_ORDER.map((b) => {
            const count = summary.counts[b];
            return (
              <button
                key={b}
                type="button"
                className={`lead-filter-chip bucket-${b}${bucketFilter === b ? " active" : ""}`}
                data-testid={`lead-filter-${b}`}
                onClick={() => { cancelOpenFlight(); setBucketFilter(b); }}
              >
                {LEAD_BUCKET_META[b].label} ({count})
              </button>
            );
          })}
          <select className="lead-cmd-sort" aria-label="排序方式" value={sortBy} onChange={(e) => { cancelOpenFlight(); setSortBy(e.target.value as SortMode); }}>
            <option value="priority">异常与活跃优先</option>
            <option value="updated">按最近更新</option>
          </select>
        </div>

        {mode === "v3" ? (
          <div className="lead-v3-body" data-testid="lead-v3-view">
            <aside className="lead-v3-nav" aria-label="管理树分组">
              <div className="lead-nav-sec">管理树分组</div>
              <button
                type="button"
                className={`lead-group-btn${groupFilter === "all" ? " active" : ""}`}
                onClick={() => { cancelOpenFlight(); setGroupFilter("all"); }}
              >
                <div className="lead-group-top">
                  <span className="lead-group-name">
                    <span className={`dot tone-${summary.headline.tone}`} aria-hidden="true" />
                    <span>全部执行卡</span>
                  </span>
                  <span className="lead-group-cnt">{summary.counts.done}/{summary.counts.total}</span>
                </div>
                <LeadSegBar counts={summary.counts} height={4} />
              </button>

              {summary.groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className={`lead-group-btn${groupFilter === g.id ? " active" : ""}`}
                  data-testid={`lead-group-${g.id}`}
                  onClick={() => { cancelOpenFlight(); setGroupFilter(g.id); }}
                >
                  <div className="lead-group-top">
                    <span className="lead-group-name">
                      <span className={`dot bucket-${g.topBucket}`} aria-hidden="true" />
                      <span>{g.title}</span>
                    </span>
                    <span className="lead-group-cnt">{g.counts.done}/{g.counts.total}</span>
                  </div>
                  <LeadSegBar counts={g.counts} height={4} />
                  <div className="lead-group-meta">
                    <span>{g.subLead ? "二级主控" : "直辖执行"}</span>
                    {g.counts.blocked > 0 ? (
                      <span className="lead-meta-blocked">{g.counts.blocked} 阻塞</span>
                    ) : g.counts.doing > 0 ? (
                      <span className="lead-meta-doing">{g.counts.doing} 进行中</span>
                    ) : g.counts.review > 0 ? (
                      <span className="lead-meta-review">{g.counts.review} 待审</span>
                    ) : (
                      <span>{g.counts.total ? "已收口" : "暂无子卡"}</span>
                    )}
                  </div>
                </button>
              ))}
            </aside>

            <div className="lead-v3-main">
              {activeSubGroup?.subLead && (
                <div className="lead-sublead-bar">
                  <div className="lead-sublead-bar-info">
                    <span className="lead-badge">主控</span>
                    <strong>{activeSubGroup.title}</strong>
                  </div>
                  <button
                    type="button"
                    className="bar-btn"
                    onClick={() => {
                      closeImmediate();
                      onOpenTask(activeSubGroup.subLead!);
                    }}
                  >
                    与该二级主控对话 →
                  </button>
                </div>
              )}
              <div className="lead-v3-grid" onScroll={cancelOpenFlight}>
                {filtered.length > 0 ? (
                  filtered.map((item) => renderExecCard(item, groupFilter === "all"))
                ) : (
                  <div className="lead-empty">当前筛选条件下没有执行卡</div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="lead-v8-body" data-testid="lead-v8-view" onScroll={cancelOpenFlight}>
            {LEAD_BUCKET_ORDER.map((bucket) => {
              const items = filtered.filter((i) => i.bucket === bucket);
              if (!items.length) return null;
              const collapsed = collapsedLanes.has(bucket);
              return (
                <section key={bucket} className="lead-lane" data-testid={`lead-lane-${bucket}`}>
                  <button type="button" className={`lead-lane-head bucket-${bucket}`} aria-expanded={!collapsed} onClick={() => toggleLane(bucket)}>
                    {collapsed ? <IconChevronRight /> : <IconChevronDown />}
                    <span className={`dot bucket-${bucket}`} aria-hidden="true" />
                    <span className="lead-lane-title">{LEAD_BUCKET_META[bucket].label}</span>
                    <span className="lead-lane-count">{items.length} 张</span>
                    <span className="lead-lane-hint">{collapsed ? "点击展开" : "点击折叠"}</span>
                  </button>
                  {!collapsed && (
                    <div className="lead-lane-grid">
                      {items.map((item) => renderExecCard(item, true))}
                    </div>
                  )}
                </section>
              );
            })}
            {filtered.length === 0 && <div className="lead-empty">当前筛选条件下没有执行卡</div>}
          </div>
        )}
        {(["n", "s", "e", "w", "ne", "nw", "sw"] as const).map(edge => (
          <div key={edge} className="lead-cmd-edge" data-edge={edge} {...frame.grip(edge)} onDoubleClick={frame.reset} />
        ))}
        <button className="lead-cmd-edge" data-edge="se" type="button" aria-label="调整指挥舱大小"
          title="拖动边角或按方向键调整大小，双击或按回车复位" {...frame.grip("se")} onKeyDown={frame.keySize}
          onDoubleClick={frame.reset} onClick={e => { if (!e.detail) frame.reset(); }} />
      </div>
      <div ref={flightLayerRef} className="lead-cmd-flight-layer" aria-hidden="true" />
    </div>
  );
}
