import { useMovableRef } from "../lib/dialogMove.js";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  DecisionRequest,
  ModelProfile,
  PlaneBotAttention,
  ScheduleProposal,
  Session,
  StudioBot,
  Task,
  Topic,
  Workspace,
} from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { usePrerequisites } from "../task/prerequisites.js";
import type { ResponsibilitySignal } from "@amo-studio/protocol";
import { useRunningGroupPref } from "../board/AgentInboxNav.js";
import type { Attention } from "../board/navTasks.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Mark } from "../chat/pickers.js";
import { useChoicesFor } from "../lib/choices.js";
import { relativeTime } from "../lib/status.js";
import { RUNTIME_LETTERS } from "../lib/task-models.js";
import { buildTopBarActivity, type ActivityOwner, type ActivityTarget, type PeerNoticeInput } from "./topBarActivityModel.js";
import "./topbar-activity.css";

export interface TopBarActivityProps {
  link: HostLink;
  tasks: readonly Task[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  decisions: readonly DecisionRequest[];
  proposals: readonly ScheduleProposal[];
  planeJobs: readonly PlaneBotAttention[];
  bots: readonly StudioBot[];
  profiles: readonly ModelProfile[];
  peerNotices?: readonly PeerNoticeInput[];
  paired?: boolean;
  onNavigate(target: ActivityTarget): void;
  focus?: { on: boolean; available: boolean; set(on: boolean): void };
  onOpenDeviceInbox?: () => void;
}

function OwnerMark({ owner, size = 16 }: { owner: ActivityOwner; size?: number }) {
  if (owner.kind === "bot") {
    return <BotAvatar botId={null} name={owner.name} avatar={owner.avatar} size={size} />;
  }
  return (
    <span className="tb-act-lead-mark" style={{ width: size, height: size }} aria-hidden="true">
      主
    </span>
  );
}

/**
 * TopBar unified dual-segment live activity pill + 472px triage command popover (2026-12-27, Version 1).
 * Consolidates pending tasks, approvals/questions/reviews/errors, and running sessions in one place so the
 * expanded left sidebar stays a calm, stable spatial navigator.
 */
export function TopBarActivity({
  link,
  tasks,
  sessions,
  workspaces,
  topics,
  decisions,
  proposals,
  planeJobs,
  bots,
  profiles,
  peerNotices,
  paired = false,
  onNavigate,
  focus,
  onOpenDeviceInbox,
}: TopBarActivityProps) {
  const showRunning = useRunningGroupPref();
  const popoverId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const movableRef = useMovableRef(panelRef);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"pending" | "running">("pending");
  const [kindFilter, setKindFilter] = useState<"all" | Attention>("all");
  const [ownerFilter, setOwnerFilter] = useState<string>("all");

  // Dismiss popover when keyboard shortcuts (like Ctrl+K) move focus elsewhere.
  useEffect(() => {
    if (!open) return;
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) {
        panelRef.current?.hidePopover();
      }
    };
    window.addEventListener("focusin", onFocusIn);
    return () => window.removeEventListener("focusin", onFocusIn);
  }, [open]);

  const runningProfileIds = useMemo(
    () =>
      sessions
        .filter((s) => !s.archivedAt && s.kind !== "sub" && s.status === "running")
        .map((s) => s.profileId),
    [sessions],
  );
  const choices = useChoicesFor(link, runningProfileIds);
  const prerequisites = usePrerequisites(link);

  const [signals] = useLiveResource<ResponsibilitySignal[]>({
    initial: [], reset: true,
    load: link.url ? () => call(link, "GET /api/responsibility/attention") : null,
    reloadDelay: 120, reloadStrategy: "throttle",
    reloadOn: e => e.type === "data.purged" || e.type === "session.upserted" && !!e.session.archivedAt ||
      (e.type === "item.appended" || e.type === "item.updated") && (e.item.type === "question" || e.item.type === "approval" || e.item.type === "notice" && !!e.item.leadOperation),
  }, [link]);

  const data = useMemo(
    () =>
      buildTopBarActivity({
        tasks,
        signals,
        prerequisites,
        sessions,
        workspaces,
        topics,
        decisions,
        proposals,
        planeJobs,
        bots,
        profiles,
        choices,
        peerNotices,
        paired,
        showRunning,
      }),
    [tasks, signals, prerequisites, sessions, workspaces, topics, decisions, proposals, planeJobs, bots, profiles, choices, peerNotices, paired, showRunning],
  );

  const pendingCount = data.pending.length;
  const runningCount = data.running.length;
  const hasIssue = data.counts.issue > 0;
  const effectiveTab: "pending" | "running" =
    tab === "pending" && pendingCount === 0 && runningCount > 0 ? "running" : tab;
  const effectiveOwner = data.owners.some((o) => o.owner.key === ownerFilter) ? ownerFilter : "all";
  const effectiveKind =
    kindFilter === "all" || data.counts[kindFilter] > 0 ? kindFilter : "all";

  const filteredPending = useMemo(
    () =>
      data.pending.filter(
        (item) =>
          (effectiveKind === "all" || item.kinds.includes(effectiveKind)) &&
          (effectiveOwner === "all" || item.owner?.key === effectiveOwner),
      ),
    [data.pending, effectiveKind, effectiveOwner],
  );

  const closePopover = () => panelRef.current?.hidePopover();

  const toggleForTab = (nextTab: "pending" | "running") => {
    const el = panelRef.current;
    if (!el) return;
    if (open && effectiveTab === nextTab) {
      el.hidePopover();
      return;
    }
    setTab(nextTab);
    if (!open) el.showPopover();
  };

  const toggleIdle = () => {
    const el = panelRef.current;
    if (!el) return;
    if (open) el.hidePopover();
    else {
      setTab("pending");
      el.showPopover();
    }
  };

  const pick = (target: ActivityTarget) => {
    closePopover();
    onNavigate(target);
  };

  const isIdle = pendingCount === 0 && runningCount === 0;

  return (
    <div ref={rootRef} className="tb-activity" data-open={open || undefined}>
      {isIdle ? (
        <button
          type="button"
          className="tb-activity-pill is-idle"
          data-testid="topbar-activity-idle"
          aria-label="任务动态：当前全部空闲"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={popoverId}
          title="任务动态：当前没有待处理或进行中的任务"
          onClick={toggleIdle}
        >
          <span className="tb-act-dot is-idle" aria-hidden="true" />
          <span className="tb-act-label">空闲</span>
        </button>
      ) : (
        <div className="tb-activity-pill" data-testid="topbar-activity-pill" data-open={open || undefined}>
          {pendingCount > 0 && (
            <button
              type="button"
              className="tb-act-seg"
              data-testid="needs-you"
              data-active={open && effectiveTab === "pending" ? "true" : undefined}
              aria-label={`待处理 ${pendingCount}`}
              aria-haspopup="dialog"
              aria-expanded={open && effectiveTab === "pending"}
              aria-controls={popoverId}
              title={`待处理 ${pendingCount} 项（点击打开分诊面板）`}
              onClick={() => toggleForTab("pending")}
            >
              <span className={hasIssue ? "tb-act-dot is-issue" : "tb-act-dot is-decision"} aria-hidden="true" />
              <span className="tb-act-label">待处理</span>{" "}
              <span className={hasIssue ? "tb-act-num is-issue" : "tb-act-num is-decision"}>{pendingCount}</span>
            </button>
          )}
          {pendingCount > 0 && runningCount > 0 && <span className="tb-act-sep" aria-hidden="true" />}
          {runningCount > 0 && (
            <button
              type="button"
              className="tb-act-seg"
              data-testid="topbar-activity-running"
              data-active={open && effectiveTab === "running" ? "true" : undefined}
              aria-label={`进行中 ${runningCount}`}
              aria-haspopup="dialog"
              aria-expanded={open && effectiveTab === "running"}
              aria-controls={popoverId}
              title={`进行中 ${runningCount} 个会话（点击查看实时状态）`}
              onClick={() => toggleForTab("running")}
            >
              <span className="tb-act-dot is-running" aria-hidden="true" />
              <span className="tb-act-label">进行中</span>{" "}
              <span className="tb-act-num is-running">{runningCount}</span>
            </button>
          )}
        </div>
      )}

      <div
        id={popoverId}
        ref={movableRef}
        className="tb-activity-popover"
        popover="auto"
        role="dialog"
        aria-label="任务动态"
        data-testid="topbar-activity-popover"
        onToggle={(e) => {
          const next = e.newState === "open";
          setOpen(next);
          if (!next) {
            setKindFilter("all");
            setOwnerFilter("all");
          }
        }}
      >
        <div data-dialog-grip="" className="tb-act-pop-head">
          <div className="tb-act-tabs" role="tablist" aria-label="动态分类">
            <button
              type="button"
              role="tab"
              className="tb-act-tab"
              aria-selected={effectiveTab === "pending"}
              data-testid="topbar-activity-tab-pending"
              onClick={() => setTab("pending")}
            >
              <span>待处理</span>
              <span className={pendingCount ? (hasIssue ? "tb-act-tab-count is-issue" : "tb-act-tab-count is-decision") : "tb-act-tab-count"}>
                {pendingCount}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              className="tb-act-tab"
              aria-selected={effectiveTab === "running"}
              data-testid="topbar-activity-tab-running"
              onClick={() => setTab("running")}
            >
              {runningCount > 0 && <span className="tb-act-dot is-running" aria-hidden="true" />}
              <span>进行中</span>
              <span className={runningCount ? "tb-act-tab-count is-running" : "tb-act-tab-count"}>{runningCount}</span>
            </button>
          </div>
          <div className="tb-act-head-actions">
            {paired && onOpenDeviceInbox && (
              <button
                type="button"
                className="tb-act-link"
                onClick={() => {
                  closePopover();
                  onOpenDeviceInbox();
                }}
              >
                跨设备视图
              </button>
            )}
            {focus?.available && (
              <button
                type="button"
                className="tb-act-link"
                onClick={() => {
                  closePopover();
                  focus.set(!focus.on);
                }}
              >
                {focus.on ? "关闭 Focus" : "打开 Focus ↗"}
              </button>
            )}
          </div>
        </div>

        {effectiveTab === "pending" ? (
          pendingCount > 0 ? (
            <>
              {(data.counts.issue > 0 || data.counts.decision > 0 || data.counts.review > 0 || data.owners.length > 0) && (
                <div className="tb-act-filters">
                  <div className="tb-act-filter-kinds" role="group" aria-label="按紧急类型筛选">
                    <button
                      type="button"
                      className="tb-act-chip"
                      aria-pressed={effectiveKind === "all"}
                      onClick={() => setKindFilter("all")}
                    >
                      全部 {data.counts.all}
                    </button>
                    {data.counts.issue > 0 && (
                      <button
                        type="button"
                        className="tb-act-chip"
                        data-kind="issue"
                        aria-pressed={effectiveKind === "issue"}
                        onClick={() => setKindFilter(effectiveKind === "issue" ? "all" : "issue")}
                      >
                        <span className="tb-act-dot is-issue" aria-hidden="true" />
                        异常 {data.counts.issue}
                      </button>
                    )}
                    {data.counts.decision > 0 && (
                      <button
                        type="button"
                        className="tb-act-chip"
                        data-kind="decision"
                        aria-pressed={effectiveKind === "decision"}
                        onClick={() => setKindFilter(effectiveKind === "decision" ? "all" : "decision")}
                      >
                        <span className="tb-act-dot is-decision" aria-hidden="true" />
                        决策 {data.counts.decision}
                      </button>
                    )}
                    {data.counts.review > 0 && (
                      <button
                        type="button"
                        className="tb-act-chip"
                        data-kind="review"
                        aria-pressed={effectiveKind === "review"}
                        onClick={() => setKindFilter(effectiveKind === "review" ? "all" : "review")}
                      >
                        <span className="tb-act-dot is-review" aria-hidden="true" />
                        审核 {data.counts.review}
                      </button>
                    )}
                  </div>

                  {data.owners.length > 0 && (
                    <div className="tb-act-owners" role="group" aria-label="按主控或机器人筛选">
                      {data.owners.map(({ owner, count }) => (
                        <button
                          key={owner.key}
                          type="button"
                          className="tb-act-owner-btn"
                          aria-pressed={effectiveOwner === owner.key}
                          aria-label={`筛选 ${owner.name}（${count} 项）`}
                          title={`${owner.kind === "bot" ? "机器人" : "主控"} · ${owner.name}（${count} 项）`}
                          onClick={() => setOwnerFilter(effectiveOwner === owner.key ? "all" : owner.key)}
                        >
                          <OwnerMark owner={owner} size={20} />
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="tb-act-list" data-testid="topbar-activity-pending-list">
                {filteredPending.length > 0 ? (
                  filteredPending.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="tb-act-row"
                      data-testid={`topbar-pending-${item.id}`}
                      onClick={() => pick(item.target)}
                    >
                      <span className="tb-act-tag" data-kind={item.kind}>
                        {item.kindLabel}
                      </span>
                      <span className="tb-act-row-main">
                        <span className="tb-act-row-title">{item.title}</span>
                        {item.detail && <span className="tb-act-row-detail">{item.detail}</span>}
                        <span className="tb-act-row-meta">
                          {item.owner && (
                            <span className="tb-act-row-owner">
                              <OwnerMark owner={item.owner} size={15} />
                              <span>{item.owner.name}</span>
                            </span>
                          )}
                          {item.where && (
                            <>
                              {item.owner && <span className="tb-act-sep-dot" aria-hidden="true">·</span>}
                              <span className="tb-act-row-where">{item.where}</span>
                            </>
                          )}
                          {item.updatedAt && (
                            <>
                              {(item.owner || item.where) && <span className="tb-act-sep-dot" aria-hidden="true">·</span>}
                              <span>{relativeTime(item.updatedAt)}</span>
                            </>
                          )}
                        </span>
                      </span>
                      <span className="tb-act-cta">{item.cta} →</span>
                    </button>
                  ))
                ) : (
                  <div className="tb-act-empty">当前筛选条件下没有待处理项</div>
                )}
              </div>
            </>
          ) : (
            <div className="tb-act-empty">当前没有待处理事项</div>
          )
        ) : runningCount > 0 ? (
          <div className="tb-act-list" data-testid="topbar-activity-running-list">
            {data.running.map((item) => (
              <button
                key={item.id}
                type="button"
                className="tb-act-row"
                data-testid={`topbar-running-${item.id}`}
                onClick={() => pick(item.target)}
              >
                <span className="tb-act-dot is-running tb-act-row-live" aria-hidden="true" />
                <span className="tb-act-row-main">
                  <span className="tb-act-row-head">
                    <span className="tb-act-row-title">{item.title}</span>
                    {item.updatedAt && <span className="tb-act-elapsed">{relativeTime(item.updatedAt)}</span>}
                  </span>
                  <span className="tb-act-row-meta">
                    <span className="tb-act-model" data-runtime={item.model.runtime} title={item.model.title}>
                      {item.model.profile ? (
                        <Mark profile={item.model.profile} small />
                      ) : (
                        <span className="task-model-letter" aria-hidden="true">
                          {item.model.runtime ? RUNTIME_LETTERS[item.model.runtime] : "?"}
                        </span>
                      )}
                      <span className="tb-act-model-name">{item.model.name}</span>
                      <span className="tb-act-sep-dot" aria-hidden="true">·</span>
                      <span className="tb-act-model-effort">思考 {item.model.effort}</span>
                    </span>
                    {item.owner && (
                      <span className="tb-act-row-owner">
                        <OwnerMark owner={item.owner} size={14} />
                        <span>{item.owner.name}</span>
                      </span>
                    )}
                    {item.where && (
                      <>
                        {item.owner && <span className="tb-act-sep-dot" aria-hidden="true">·</span>}
                        <span className="tb-act-row-where">{item.where}</span>
                      </>
                    )}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="tb-act-empty">当前没有运行中的会话</div>
        )}

        <div className="tb-act-pop-foot">
          <span>统一汇总待处理任务、会话收件箱与进行中</span>
          <span className="tb-act-kbd">Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
