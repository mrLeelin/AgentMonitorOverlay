import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { UnityAcceptanceSettings, UnityConsole, UnityConsoleRun, UnitySummary } from "@amo-studio/protocol";
import { activeEditorVersion, type BackgroundUnity } from "./background.js";
import { needsBackground, type UnityReviewRun as Run } from "./shared-review.js";

/** Older batch failures used a fixed PlayMode prefix even for EditMode. Leave the saved record and the user's test output intact. */
export function runMessage(row: Pick<Run, "mode" | "message">) {
  return row.mode === "editmode" ? row.message?.replace(/^Unity PlayMode 测试(?=退出码为 |超时。)/, "Unity EditMode 测试") : row.message;
}

function stage(row: Run): string {
  if (row.canceled) return row.state === "failed" ? "已取消" : "正在取消";
  if (needsBackground(row)) return "等待选择验收方式";
  switch (row.state) {
    case "queued": return row.screeningAt !== undefined ? "预检中" : row.waitingEditor ? "等待验收树释放" : "排队中";
    case "preparing": return row.importing ? "首次导入工程" : "准备验收树";
    case "opening": return row.mode === "compile" ? "编译中" : row.report?.execution === "batch" ? "批处理运行中" : "等待编辑器就绪";
    case "playing": return row.mode === "editmode" ? "EditMode 验收中" : "运行中";
    case "recording": return "核验画面";
    case "failed": return row.failureStage === "environment" ? "环境异常" : row.report?.nunit === "failed" || row.report?.assertions?.state === "failed" ? "用例失败" :
      row.report?.visual === "failed" || row.report?.nunit === "unverified" || row.report?.assertions?.state === "unverified" ? "证据不足" : "未通过";
    case "ready": return row.reusedFrom ? "已复用" : "已完成";
  }
}

const active = (row: Run) => ["preparing", "opening", "recording", "playing"].includes(row.state);
const ended = (row: Run) => row.state === "ready" || row.state === "failed";

export function summaryView(rows: Run[], runtime: BackgroundUnity, paused: boolean, releasing: boolean): UnitySummary {
  const running = rows.find(active);
  const waiting = rows.filter(row => row.state === "queued");
  const sample = runtime.metrics.snapshot(), pid = runtime.pid ?? sample?.processes.find(p => p.role === "editor")?.pid;
  const state = releasing || runtime.stopping || running?.canceled ? "stopping" : running ? running.state === "preparing" ? "starting" : "busy" :
    paused ? "paused" : waiting.length && waiting.every(r => needsBackground(r) || r.waitingEditor || r.message && r.screeningAt === undefined) ? "blocked" :
    pid ? "idle" : waiting.length ? "starting" : "off";
  const label = { stopping: "正在释放", busy: "运行中", starting: "正在准备", paused: "已暂停接单", blocked: "等待处理", idle: "空闲", off: "未启动" };
  const checking = !running && !paused && !releasing && waiting.some(row => row.screeningAt !== undefined);
  return { state, paused, stage: running && !releasing ? stage(running) : checking ? "预检中" : label[state], pid, waiting: waiting.length,
    ...(!sample?.stale && { memoryBytes: sample?.privateWorkingSetBytes, cpuPercent: sample?.cpuPercent }) };
}

function readOwner(dir: string) {
  try {
    const pid = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")).pid;
    if (Number.isSafeInteger(pid) && pid > 0) return pid as number;
  } catch { /* Process creation may not have completed yet. */ }
}

export function consoleView(rows: Run[], runtime: BackgroundUnity, settings: UnityAcceptanceSettings, paused: boolean, releasing: boolean, directory: (row: Run) => string): UnityConsole {
  const summary = summaryView(rows, runtime, paused, releasing);
  const current = rows.find(active);
  const metrics = runtime.metrics.snapshot(), editor = metrics?.processes.find(p => p.role === "editor");
  const detail = (row: Run): UnityConsoleRun => {
    const { id, item, taskId, commit, state, method, mode, project, editor, buildTarget, timings, failureStage, reusedFrom, image, canceled } = row;
    const path = directory(row);
    return { id, item, taskId, commit, state, method, mode, project, editor, buildTarget, timings, message: runMessage(row) || row.checkNote, failureStage, reusedFrom, image, canceled,
      requested: row.requested ?? "background", actual: row.started || row.backgroundAt || row.requested !== "foreground" ? "background" : undefined,
      ephemeral: row.snapshot?.ephemeral, peakBytes: row.peakBytes, resident: row.resident, report: row.report, warmup: row.warmup, accounting: row.accounting,
      warmupDirectory: row.warmupDirectory && !row.expired && existsSync(row.warmupDirectory) ? row.warmupDirectory : undefined,
      needsBackground: needsBackground(row), stage: stage(row), source: row.requestSource ?? (row.executionSessionId ? "personal" : "team"),
      queuedAt: row.queuedAt ?? row.screeningAt, startedAt: row.started ?? row.preparingAt, finishedAt: row.finishedAt,
      evidenceDirectory: row.started && !row.expired && existsSync(path) ? path : undefined };
  };
  const queue = rows.filter(row => row.state === "queued").sort((a, b) => (a.queuedAt ?? Infinity) - (b.queuedAt ?? Infinity)).map(detail);
  const history = rows.filter(ended).sort((a, b) => (b.finishedAt ?? b.started ?? 0) - (a.finishedAt ?? a.started ?? 0)).slice(0, 100).map(detail);
  const live = runtime.status;
  const previous = live.started && live.cwd ? rows.filter(row => row.instanceSince === live.started && row.project === live.cwd && ended(row)) : [];
  const instance = live.pid && live.cwd && live.editor ? {
    project: live.cwd, editor: live.editor, buildTarget: live.buildTarget ?? rows.findLast(row => row.id === live.runId)?.buildTarget,
    completed: previous.length, idleSince: !current && live.state === "idle" ? previous.at(-1)?.finishedAt : undefined,
  } : undefined;
  return { ...summary, settings, sampledAt: Date.now(), current: current && detail(current), queue, history, metrics,
    instance,
    editorStartedAt: runtime.startedAt ?? editor?.startedAt, runnerPid: current?.started && readOwner(directory(current)),
    editorVersion: activeEditorVersion(runtime.status.cwd ?? current?.project), resident: !!runtime.status.pid,
    residentReason: runtime.reason ?? runtime.status.reason,
    message: releasing ? "本轮结束后释放后台 Unity，恢复接单前不会再启动。" : current?.message ?? queue.find(r => r.message)?.message };
}
