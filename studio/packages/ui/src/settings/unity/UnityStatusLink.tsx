import { useMovableRef } from "../../lib/dialogMove.js";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Box, Pause, RefreshCw, Unplug } from "lucide-react";
import type { UnityConsole, UnityControl, UnitySummary, Workspace } from "@amo-studio/protocol";
import type { HostLink } from "../../host/client.js";
import { ConfirmDialog } from "../../lib/ConfirmDialog.js";
import { useMenuDismiss } from "../../lib/ContextMenu.js";
import { openSettingsPage } from "../navigation.js";
import { bytes, duration, percent, projectLabel, projectPathKey, runMode, sourceNames, statusNames, statusTone } from "./format.js";
import { useRunConfirmation } from "./UnityRuns.js";
import { useUnityConsole } from "./useUnityConsole.js";

interface ReleaseTarget {
  runId?: string;
  pid?: number;
  startedAt?: number;
  running: boolean;
}

export function unitySummaryLabel(summary: UnitySummary, error?: string): { state: UnitySummary["state"]; label: string } {
  const state: UnitySummary["state"] = error ? "error" : summary.state;
  const label = error ? "状态已过期" : state === "off" ? "验收记录" : summary.stage || statusNames[state];
  return { state, label };
}

export function unitySummaryTitle(summary: UnitySummary, error?: string): string {
  const { label } = unitySummaryLabel(summary, error);
  const memory = summary.memoryBytes == null ? undefined : bytes(summary.memoryBytes);
  return ["后台 Unity", label, memory && "内存 " + memory, summary.cpuPercent != null && "CPU " + percent(summary.cpuPercent),
    summary.waiting > 0 && "等待 " + summary.waiting + " 项"].filter(Boolean).join(" · ");
}

/**
 * Standalone Unity status trigger (2026-12-27):
 * - Collapsed rail (48px): compact rounded Unity pod with cube, geometric status LED bar and corner badges.
 * - Expanded sidebar (224px): compact Unity status row with micro LED bar under the cube, stage, memory and queue count.
 * Kept visually and interactively independent from the Host usage footer below it.
 */
export function UnityPodTrigger({
  summary,
  error,
  rail,
  expanded,
  onClick,
  buttonRef,
}: {
  summary: UnitySummary;
  error?: string;
  rail: boolean;
  expanded: boolean;
  onClick(el: HTMLButtonElement): void;
  buttonRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const { state, label } = unitySummaryLabel(summary, error);
  const memory = summary.memoryBytes == null ? undefined : bytes(summary.memoryBytes);
  const title = unitySummaryTitle(summary, error);
  const hasAlert = state === "blocked" || state === "error";
  const waitingText = summary.waiting > 9 ? "9+" : String(summary.waiting);

  if (rail) {
    return (
      <button
        ref={buttonRef}
        type="button"
        className="unity-rail-pod unity-nav"
        title={title}
        aria-label={title}
        aria-expanded={expanded}
        data-testid="unity-status-link"
        data-state={state}
        data-tone={statusTone(state)}
        onClick={(e) => onClick(e.currentTarget)}
      >
        <Box size={15} aria-hidden="true" />
        <span className="unity-pod-led" aria-hidden="true"><i /></span>
        {state === "blocked" && <span className="unity-pod-alert warn" aria-hidden="true">!</span>}
        {state === "error" && <span className="unity-pod-alert bad" aria-hidden="true">×</span>}
        {summary.waiting > 0 && (
          <span
            className={`unity-pod-q${state === "paused" || state === "blocked" ? " is-warn" : ""}${hasAlert ? " is-left" : ""}`}
            aria-hidden="true"
          >
            {waitingText}
          </span>
        )}
        {state === "paused" && (
          <span className="unity-pod-pause" aria-hidden="true">
            <Pause size={8} strokeWidth={2.4} />
          </span>
        )}
      </button>
    );
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      className="unity-nav unity-exp-card"
      title={title}
      aria-label={title}
      aria-expanded={expanded}
      data-testid="unity-status-link"
      data-state={state}
      data-tone={statusTone(state)}
      onClick={(e) => onClick(e.currentTarget)}
    >
      <span className="unity-exp-icon" aria-hidden="true">
        <Box size={14} />
        <span className="unity-exp-led"><i /></span>
      </span>
      <strong>Unity</strong>
      <span className="unity-exp-stage">{label}</span>
      {memory && <small>{memory}</small>}
      {summary.waiting > 0 && <b>{summary.waiting}</b>}
    </button>
  );
}

/**
 * Live quick-control body mounted inside the Unity popover ONLY while open,
 * so `/api/unity/console` is polled on demand rather than continuously from the idle sidebar.
 */
export function UnityQuickPanel({
  link,
  projectNames,
  onRequestRelease,
  onClose,
}: {
  link: HostLink;
  projectNames?: ReadonlyMap<string, string>;
  onRequestRelease(target: ReleaseTarget): void;
  onClose(): void;
}) {
  const { summary, detail, busy, error, controlError, reload, control } = useUnityConsole(link, true, true);
  const currentSummary = detail ?? summary;
  if (!currentSummary) {
    return (
      <div className="unity-quick-body" data-testid="unity-quick-panel">
        <div className="usage-note">正在读取后台 Unity 状态…</div>
      </div>
    );
  }

  const { state, label } = unitySummaryLabel(currentSummary, error);
  const disabled = busy || !!error;
  const current = detail?.current;
  const instance = detail?.instance;
  const standby = detail?.standby;
  const pendingConfirm = detail?.queue.filter((r) => r.needsBackground) ?? [];
  const projectPath = current?.project ?? instance?.project;
  const projectName = projectLabel(projectPath, projectNames) ?? "后台 Unity";
  const memBytes = detail?.metrics?.privateWorkingSetBytes ?? currentSummary.memoryBytes;
  const cpuPercent = detail?.metrics?.cpuPercent ?? currentSummary.cpuPercent;
  const elapsed = current ? (current.startedAt ?? current.queuedAt) : undefined;
  const running = !!(current && current.actual !== "foreground" && !current.canceled);
  const canRelease = !!detail && !current?.selfTest && !!(detail.pid || current || detail.runnerPid) && state !== "stopping";
  const standbySelected = standby?.projectKey ? standby.projects.find((p) => p.key === standby.projectKey) : standby?.projects[0];
  const standbyMissing = !!standby?.projectKey && !standbySelected;
  const canRetryStandby = !!standby?.enabled && (standby.phase === "blocked" || standby.phase === "retrying") && !standbyMissing && !currentSummary.paused;
  const canWarmStandby = state === "off" && !!standby && !standby.enabled && !standbyMissing && standby.projects.length > 0;

  const subParts = error
    ? ["状态读取失败，请刷新确认"]
    : [
        currentSummary.pid != null && `PID ${currentSummary.pid}`,
        detail && (standby?.enabled ? "一直常驻" : detail.resident ? "空闲可复用" : "按需启动"),
        detail && current && elapsed != null && `${current.startedAt != null ? "已运行 " : "已等待 "}${duration(detail.sampledAt - elapsed)}`,
        detail && !current && instance?.idleSince != null && `已空闲 ${duration(detail.sampledAt - instance.idleSince)}`,
        detail && !current && instance && instance.idleSince == null && `已完成 ${instance.completed} 轮`,
        !detail && (currentSummary.paused ? "已暂停接单" : "同步详情中…"),
      ].filter(Boolean);

  const openConsole = () => {
    onClose();
    openSettingsPage("unity-verification");
  };

  const requestRelease = () => {
    if (!detail || !canRelease) return;
    onClose();
    onRequestRelease({ runId: current?.id, pid: detail.pid, startedAt: detail.editorStartedAt, running });
  };

  return (
    <div className="unity-quick" data-testid="unity-quick-panel">
      <div className="unity-quick-head">
        <div className="unity-quick-head-row">
          <strong className="unity-quick-title" title={projectPath}>{projectName}</strong>
          <span className="unity-quick-pill" data-state={state} data-tone={statusTone(state)}>{label}</span>
        </div>
        <span className="unity-quick-sub" title={subParts.join(" · ")}>{subParts.join(" · ")}</span>
      </div>

      <div className="unity-quick-body">
        {(error || controlError) && (
          <div className="unity-quick-alert is-bad" role="alert">
            <span>{controlError || error}</span>
            <div className="unity-quick-alert-actions">
              <button type="button" className="usage-action" onClick={reload} disabled={busy}>
                <RefreshCw size={12} aria-hidden="true" />刷新状态
              </button>
            </div>
          </div>
        )}

        {pendingConfirm.map((run) => (
          <div className="unity-quick-alert is-warn" key={run.id} role="region" aria-label="等待确认验收方式">
            <span>
              <strong>等待确认：</strong>
              {run.item}
            </span>
            <small>{run.message || "原工程暂不可用，确认后本次改用后台隔离工程。"}</small>
            <div className="unity-quick-alert-actions">
              <button
                type="button"
                className="unity-quick-btn warn"
                disabled={disabled}
                onClick={() => control({ action: "background", runId: run.id })}
              >
                本次改用后台
              </button>
            </div>
          </div>
        ))}

        {!pendingConfirm.length && canRetryStandby && standby?.message && (
          <div className="unity-quick-alert is-warn" role="status">
            <span>{standby.message}</span>
            <div className="unity-quick-alert-actions">
              <button
                type="button"
                className="unity-quick-btn warn"
                disabled={disabled}
                onClick={() => control({ action: "retry-standby", revision: standby.revision })}
              >
                <RefreshCw size={12} aria-hidden="true" />立即重试
              </button>
            </div>
          </div>
        )}

        {current ? (
          <div className="unity-quick-task">
            <strong>
              {current.stage || label}
              {currentSummary.waiting > 0 && ` · 另有 ${currentSummary.waiting} 项排队`}
            </strong>
            <span title={current.item}>
              {[!current.selfTest && sourceNames[current.source], runMode(current), current.item].filter(Boolean).join(" · ")}
            </span>
          </div>
        ) : detail && detail.queue.length > 0 && !pendingConfirm.length ? (
          <div className="unity-quick-task">
            <strong>排队 {detail.queue.length} 项</strong>
            <span title={detail.queue[0]?.item}>{detail.queue[0]?.item}</span>
          </div>
        ) : detail?.message && detail.message !== label && !error ? (
          <div className="unity-quick-task">
            <strong>{label}</strong>
            <span>{detail.message}</span>
          </div>
        ) : null}

        <div className="unity-quick-metrics">
          <div className="unity-quick-metric">
            <span>私密内存</span>
            <strong>{memBytes != null ? bytes(memBytes) : state === "off" || state === "paused" ? "未运行" : "采样中"}</strong>
          </div>
          <div className="unity-quick-metric">
            <span>CPU / 排队</span>
            <strong>
              {cpuPercent != null ? percent(cpuPercent) : "—"} · {currentSummary.waiting} 项
            </strong>
          </div>
        </div>
      </div>

      <div className="unity-quick-foot">
        {currentSummary.paused ? (
          <button
            type="button"
            className="unity-quick-btn primary"
            disabled={disabled}
            onClick={() => control({ action: "resume" })}
          >
            恢复接单
          </button>
        ) : canWarmStandby ? (
          <button
            type="button"
            className="unity-quick-btn primary"
            disabled={disabled}
            onClick={() => control({
              action: "standby",
              enabled: true,
              revision: standby.revision,
              ...(standby.projectKey && { projectKey: standby.projectKey }),
            })}
          >
            预热常驻
          </button>
        ) : (
          <button
            type="button"
            className="unity-quick-btn"
            disabled={disabled}
            onClick={() => control({ action: "pause" })}
          >
            暂停接单
          </button>
        )}

        {canRelease && (
          <button
            type="button"
            className="unity-quick-btn danger"
            disabled={disabled}
            onClick={requestRelease}
          >
            <Unplug size={12} aria-hidden="true" />
            {running ? "本轮后退出" : "释放内存"}
          </button>
        )}

        <button
          type="button"
          className="unity-quick-link"
          data-testid="unity-open-console"
          onClick={openConsole}
        >
          控制台 →
        </button>
      </div>
    </div>
  );
}

function UnityQuickPopover({
  anchor,
  trigger,
  onClose,
  children,
}: {
  anchor: { left: number; bottom: number };
  trigger: HTMLElement | null;
  onClose(): void;
  children: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  const movableRef = useMovableRef(box);
  useMenuDismiss(box, onClose, { trigger: trigger ?? undefined });
  const style = {
    left: anchor.left,
    bottom: anchor.bottom,
    "--rail-usage-bottom": `${anchor.bottom}px`,
  } as CSSProperties;
  return (
    <section
      ref={movableRef}
      className="usage-panel-nav usage-rail-popover unity-quick-popover"
      role="dialog"
      aria-label="后台 Unity 快捷状态"
      data-testid="unity-quick-popover"
      style={style}
    >
      {children}
    </section>
  );
}

/** Standalone sidebar Background Unity status entry + quick-control popover (independent of Host footer). */
export function UnityStatusLink({
  link,
  rail,
  workspaces = [],
}: {
  link: HostLink;
  rail: boolean;
  workspaces?: readonly Workspace[];
}) {
  const { summary, detail, busy, error, control } = useUnityConsole(link, false, true);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setOpen(false);
  }, [rail]);

  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces) map.set(projectPathKey(ws.path), ws.name);
    return map;
  }, [workspaces]);

  const confirm = useRunConfirmation<ReleaseTarget>((target) => {
    if (busy || !!error) return false;
    const latest: UnityConsole | UnitySummary | undefined = detail ?? summary;
    if (!latest || latest.state === "stopping") return false;
    return target.pid === latest.pid;
  });

  const confirmDialog = confirm.choice ? (
    <ConfirmDialog
      title="退出后台 Unity 并暂停接单？"
      action={confirm.choice.running ? "本轮后退出" : "释放内存"}
      onCancel={confirm.clear}
      onConfirm={() => confirm.submit((target) => {
        const command: UnityControl = {
          action: "release",
          expected: { runId: target.runId, pid: target.pid, startedAt: target.startedAt },
        };
        control(command);
      })}
    >
      <p>如有正在执行的测试，将等它结束再退出。下次需要验收时请手动恢复接单。你的原工程不会被关闭。</p>
    </ConfirmDialog>
  ) : null;

  if (!summary) return confirmDialog;

  const toggle = (el: HTMLButtonElement) => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = el.getBoundingClientRect();
    const railRight = el.closest(".scope-nav")?.getBoundingClientRect().right ?? r.right;
    setAnchor({
      left: Math.round(Math.max(r.right + 12, railRight + 8)),
      bottom: Math.max(8, Math.round(window.innerHeight - r.bottom)),
    });
    setOpen(true);
  };

  return (
    <>
      <UnityPodTrigger
        buttonRef={btnRef}
        summary={summary}
        error={error}
        rail={rail}
        expanded={open}
        onClick={toggle}
      />
      {open && anchor && (
        <UnityQuickPopover anchor={anchor} trigger={btnRef.current} onClose={() => setOpen(false)}>
          <UnityQuickPanel
            link={link}
            projectNames={projectNames}
            onRequestRelease={confirm.request}
            onClose={() => setOpen(false)}
          />
        </UnityQuickPopover>
      )}
      {confirmDialog}
    </>
  );
}
