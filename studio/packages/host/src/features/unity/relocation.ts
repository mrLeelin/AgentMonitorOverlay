import { basename, join, relative } from "node:path";
import type { UnityControl, UnityRefsVolume, UnityRelocation } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { pluginGrant } from "../../plugins/ports.js";
import { reserveVolume } from "../../plugins/refs-volumes.js";
import { readAllocation } from "../../plugins/refs-storage.js";
import { PLACEMENTS_KEY, unityProjectKey, type UnityBinding } from "../../store/review-layout.js";
import { readBindings, registeredProject, reviewCheckoutRoot, reviewProjectDirectory, UnityRecordError } from "../../store/review-checkouts.js";
import { reviewRoot } from "../repository/review-repository.js";
import type { Store } from "../../store/store.js";
import { configureStandby, standbyPreference, unitySettings } from "./acceptance-settings.js";
import type { UnityReviewRun as Run } from "./shared-review.js";
import type { WarmProgress } from "./resident-unity.js";
import { standbyProjects } from "./standby.js";
import { prepareRelocation, removeRelocationBackup, verifyRelocationCurrent, type RelocationTree } from "./relocation-files.js";

export type MoveRequest = Extract<UnityControl, { action: "relocate" | "remove-backup" }>;
type Place = { key: string; refs?: UnityRefsVolume };
type Progress = Pick<UnityRelocation, "phase" | "progress" | "message" | "failed">;
// These weights describe milestones, not an estimate of time remaining. Unity reports no import percentage.
const verification = {
  started: [75, "目标工程的 Unity 已启动，正在初始化"],
  refresh: [80, "正在等待 Unity 完成首次资源刷新"],
  refreshed: [86, "资源刷新完成，正在等待 Unity 连接"],
  connected: [89, "已连接 Unity，正在检查工程状态"],
  ready: [92, "Unity 已就绪，正在结束验证"],
} as const;
const conflict = (message: string) => new HostError("conflict", message);
const stale = () => conflict("工程位置或磁盘分配已变化，请刷新后重新确认。");
const directoryOf = (root: string, location: Place) => reviewProjectDirectory(root, location.key, location.refs);
const at = (row: Run, root: string, place: Place): Run => ({
  ...row, key: place.key, refs: place.refs, project: join(directoryOf(root, place), "worktree", row.unityDirectory ?? ""),
});

// Only synthesize the standby target, never a successful verification or a baseline source.
export function activeStandby(rows: Run[], root: string, bindings: UnityBinding[]) {
  const targets = standbyProjects(rows);
  if (!bindings.length) return targets;
  const active = targets.filter(row => {
    const local = registeredProject(row, root)?.local;
    return !bindings.some(b => b.local === local);
  });
  for (const binding of bindings) {
    const current = targets.find(row => row.key === binding.key && row.started! > binding.switchedAt);
    const anchor = rows.find(row => row.id === binding.anchor);
    const original = anchor && standbyProjects([anchor])[0];
    if (!original) throw new UnityRecordError("缺少迁移前的常驻工程版本，请核对验收登记。");
    active.push(current ?? at(original, root, binding));
  }
  return active.sort((a, b) => b.started! - a.started!);
}

// A pre-migration passing run must not seed a different copy after a round trip.
export function baselineRows(rows: Run[], bindings: UnityBinding[], root: string) {
  if (!bindings.length) return rows;
  return rows.filter(row => {
    if (!row.refs) return true;
    const local = registeredProject(row, root)?.local;
    const binding = bindings.find(b => b.local === local);
    return !binding || binding.key === row.key && (row.started ?? 0) > binding.switchedAt;
  });
}

export class UnityRelocations {
  private readonly status = new Map<string, Progress>();
  constructor(private readonly getStore: () => Store) {}

  private plans(rows: Run[], blocked?: string) {
    const store = this.getStore(), root = reviewCheckoutRoot(store), bindings = readBindings(store, rows);
    const settings = unitySettings(store);
    return activeStandby(rows, root, bindings).flatMap(run => {
      const identity = registeredProject(run, root);
      if (!identity) return [];
      const { project: source, local } = identity;
      const binding = bindings.find(b => b.local === local), backup = binding?.backup;
      // Never substitute a different disk for an existing rollback copy.
      const refs = run.refs ? undefined : settings.refs;
      const destination = run.refs || refs ? { key: unityProjectKey(source, root, refs), refs } : undefined;
      const target = destination && (!backup || backup.key === destination.key) ? destination : undefined;
      const info: UnityRelocation = {
        key: run.key, name: basename(source), source, current: directoryOf(root, run), revision: binding?.revision ?? 0,
        target: target && directoryOf(root, target), volume: target?.refs?.id,
        backup: backup && directoryOf(root, backup), backupKey: backup?.key, ...this.status.get(local),
        blocked: blocked || (run.interrupted || !run.tree || run.snapshot || run.cleanup ? "请先用干净提交完成一次后台验收。" : undefined),
      };
      if (!info.phase && !info.message && !target) info.message = backup ?
        "请将新建后台验收工程设为原备份所在卷，或先清理旧备份。" : "选择 ReFS 盘并保存位置后，可以迁移已有工程。";
      return [{ local, run, info, binding, target, root, bindings, repository: identity.source }];
    });
  }

  view(rows: Run[], blocked?: string) { return this.plans(rows, blocked).map(p => p.info); }

  plan(input: MoveRequest, rows: Run[], available: () => boolean) {
    const plan = this.plans(rows).find(p => p.info.key === input.key);
    if (!plan || plan.info.revision !== input.revision) throw stale();
    const { run, local, info, target, binding, root, bindings } = plan;
    const store = this.getStore(), backup = binding?.backup;
    if (info.blocked) throw conflict(info.blocked);
    if (input.action === "relocate" ? !target || target.refs?.id !== input.volume : !backup || backup.key !== input.backupKey) throw stale();
    const moving = input.action === "relocate", other = moving ? target! : backup!;
    const workspace = () => run.workspaceId && store.getWorkspace(run.workspaceId);
    const grant = pluginGrant(store, "unity"), diskGrant = pluginGrant(store, "refs-drive");
    const newDisk = moving && !!other.refs, revision = newDisk ? readAllocation(store).revision : undefined;
    const previous = store.getKv(PLACEMENTS_KEY)?.value;
    const check = () => {
      const ws = workspace();
      if (!available() || !grant() || !ws || ws.archivedAt || relative(ws.path, run.path) ||
          store.getKv(PLACEMENTS_KEY)?.value !== previous || newDisk && (!diskGrant() || readAllocation(store).revision !== revision)) throw stale();
    };
    check();
    const repository = reviewRoot(run.path);
    if (relative(repository, plan.repository) || !run.project ||
        relative(run.project, join(info.current, "worktree", run.unityDirectory ?? ""))) throw stale();
    const tree = (location: Place): RelocationTree => ({ directory: directoryOf(root, location), source: repository,
      unityDirectory: run.unityDirectory ?? "", refs: location.refs });
    const from = tree(run), to = tree(other);
    const steps: { label: string; startedAt: number }[] = [];
    let percent = 0, phaseStartedAt = Date.now();
    let editor: NonNullable<UnityRelocation["progress"]>["editor"];
    const phase = (label: string, value: number, transfer?: { copiedBytes: number; totalBytes: number }) => {
      // Repeated readiness polls or a late log chunk must not restart the clock or move the bar back.
      if (value < percent) return;
      if (steps.at(-1)?.label !== label) {
        phaseStartedAt = Date.now();
        steps.push({ label, startedAt: phaseStartedAt });
      }
      percent = value;
      this.status.set(local, { phase: label, progress: { percent, phaseStartedAt, steps: [...steps], editor, ...transfer } });
    };
    return {
      run,
      start: () => phase("正在释放后台 Editor", 0),
      fail: (error: unknown) => { this.status.set(local, { failed: true, progress: { percent, steps, editor, finishedAt: Date.now() },
        message: (error instanceof Error ? error.message.slice(0, 400) : "操作未完成。") + " 当前工程位置未切换。" }); },
      execute: async (validate: (row: Run, progress: WarmProgress) => Promise<void>) => {
        const locks: (() => void)[] = [];
        try {
          check();
          for (const volume of [run.refs, other.refs]) if (volume) locks.push(reserveVolume(volume.drive));
          const version = info.revision + 1;
          let next: UnityBinding;
          if (moving) {
            phase("正在核对原工作树和目标卷", 5);
            await prepareRelocation(from, { ...to, expectedHead: backup?.commit }, run.commit, check, step => {
              if (step.stage === "scan") phase("正在统计工程和 Library 大小", 10);
              if (step.stage === "checkout") phase("正在准备目标工作树", 20);
              if (step.stage === "copy") {
                const { copiedBytes, totalBytes } = step;
                const fraction = totalBytes ? Math.min(1, copiedBytes / totalBytes) : 0;
                phase("正在复制 Library", 30 + Math.floor(35 * fraction), { copiedBytes, totalBytes });
              }
              if (step.stage === "verify") phase("正在核对复制结果", 66);
            });
            check();
            phase("正在用 Unity 验证目标工程", 70);
            await validate(at(run, root, other), (stage, detail) => {
              if (detail) editor = detail;
              if (stage === "activity") {
                phase(steps.at(-1)!.label, percent);
                return;
              }
              const [value, label] = verification[stage];
              phase(label, value);
            });
            phase("正在复核原工程和目标工程", 95);
            await verifyRelocationCurrent(from, run.commit, check);
            phase("正在复核目标工程", 98);
            await verifyRelocationCurrent(to, run.commit, check);
            check();
            next = { local, key: other.key, refs: other.refs, revision: version, switchedAt: Date.now(), anchor: run.id,
              backup: { key: run.key, refs: run.refs, commit: run.commit } };
          } else {
            phase("正在核对当前工程", 10);
            await verifyRelocationCurrent(from, run.commit, check);
            check();
            phase("正在核对并清理备份工作树", 50);
            await removeRelocationBackup(to, backup!.commit, check);
            next = { ...binding!, backup: undefined, revision: version };
          }
          store.transaction(() => {
            if (moving) check();
            const standby = standbyPreference(store);
            if (moving && standby.projectKey === run.key) configureStandby(store,
              { ...standby, action: "standby", projectKey: next.key }, [next.key]);
            store.setKv(PLACEMENTS_KEY, JSON.stringify([...bindings.filter(b => b.local !== local), next]));
            readBindings(store, rows);
          });
          this.status.set(local, { progress: { percent: 100, steps, editor, finishedAt: Date.now() }, message: moving ? "已通过 Editor 验证并切换位置，原工作树保留为备份。" : "已清理备份工作树，历史证据保留。" });
        } finally { for (const release of locks) release(); }
      },
    };
  }
}
