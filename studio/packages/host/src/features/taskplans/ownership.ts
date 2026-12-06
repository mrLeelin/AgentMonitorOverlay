import { TASK_PLAN_PHASES, type Id, type PlannedTask, type TaskPlanExecutionPermission, type TaskPlanPhase } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { TaskOwnership } from "../../store/task-ownership.js";

export const TASK_PLAN_PHASE_LABELS: Record<TaskPlanPhase, string> = {
  scaffold: "公共底座（scaffold）",
  "test-only": "专项测试（test-only）",
  impl: "常规实现（impl）",
  "prod-fix": "生产缺陷修复（prod-fix）",
  review: "只读复核（review）",
};

export function plannedPhase(value: unknown, what = "phase"): TaskPlanPhase | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const phase = TASK_PLAN_PHASES.find((item) => item === value);
  if (!phase) {
    throw new HostError("bad_request", `${what} 须为 ${TASK_PLAN_PHASES.join(" / ")} 之一。`);
  }
  return phase;
}

/**
 * Normalize project-relative file or directory paths that a card may write.
 * Trailing glob suffixes (`/**`, `/*`) from human docs are stripped; wildcards inside a path are refused.
 */
export function normalizeOwnedPaths(value: unknown, what = "ownedPaths"): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HostError("bad_request", `${what} 必须是项目相对路径数组。`);
  if (!value.length) return undefined;
  if (value.length > 100) throw new HostError("bad_request", `${what} 最多列出 100 个项目内文件或目录。`);
  const normalized = value.map((raw) => {
    if (typeof raw !== "string") throw new HostError("bad_request", `${what} 中的每一项都必须是项目相对路径。`);
    let path = raw.trim().replaceAll("\\", "/");
    if (path.startsWith("/")) {
      throw new HostError("bad_request", `${what} 须使用项目相对路径，不能以斜杠开头：${raw}`);
    }
    while (path.startsWith("./")) path = path.slice(2);
    path = path.replace(/(?:\/\*\*|\/\*|\/)+$/, "");
    if (!path || path.length > 400 || /[*?:\u0000-\u001f]/.test(path) || path.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part) || /[ .]$/.test(part))) {
      throw new HostError("bad_request", `${what} 须是项目内的字面文件或目录路径（不能含通配符、上级目录或 Git 元数据）：${raw}`);
    }
    return path;
  });
  return [...new Set(normalized)].sort();
}

const sameOrNested = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const stripUnityMeta = (path: string) => (path.endsWith(".meta") ? path.slice(0, -5) : path);

/** Case-insensitive path/prefix overlap check, treating Unity `.meta` sidecars as bound to their asset/folder. */
export function pathsOverlap(a: string, b: string): boolean {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  if (sameOrNested(la, lb)) return true;
  const sa = stripUnityMeta(la), sb = stripUnityMeta(lb);
  return !!sa && !!sb && sameOrNested(sa, sb);
}

export function findOverlappingPaths(a: readonly string[], b: readonly string[]): string[] {
  const hits: string[] = [];
  for (const pa of a) {
    for (const pb of b) {
      if (!pathsOverlap(pa, pb)) continue;
      hits.push(pa.toLowerCase() === pb.toLowerCase() ? pa : `${pa} ↔ ${pb}`);
      if (hits.length >= 6) return hits;
    }
  }
  return hits;
}

export interface ActiveWriteTask {
  id: Id;
  title: string;
  directoryKey: string;
  phase?: TaskPlanPhase;
  ownedPaths?: string[];
  executionPermission?: TaskPlanExecutionPermission;
}

export interface OwnershipCheckContext {
  directoryKeyOf: (task: PlannedTask) => string;
  existingEdges: ReadonlyArray<{ from: Id; to: Id }>;
  activeTasks: readonly ActiveWriteTask[];
}

function isReadOnlyTask(task: Pick<PlannedTask, "lead" | "leadBotId" | "phase" | "executionPermission">): boolean {
  return !!task.lead || !!task.leadBotId || task.phase === "review" || task.executionPermission === "read-only";
}

function buildOrderedChecker(tasks: readonly PlannedTask[], existingEdges: ReadonlyArray<{ from: Id; to: Id }>): (a: string, b: string) => boolean {
  const adj = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    let next = adj.get(from);
    if (!next) {
      next = new Set<string>();
      adj.set(from, next);
    }
    next.add(to);
  };
  for (const edge of existingEdges) addEdge(edge.from, edge.to);
  for (const task of tasks) for (const dep of task.dependsOn) addEdge(dep, task.key);
  const reaches = (start: string, target: string): boolean => {
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length) {
      const cur = queue.shift()!;
      for (const next of adj.get(cur) ?? []) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };
  return (a: string, b: string) => reaches(a, b) || reaches(b, a);
}

/**
 * Validate per-card phase/permission/ownedPaths consistency and concurrent write conflicts in shared directories.
 * Legacy proposals that omit both `phase` and `ownedPaths` remain accepted for backward compatibility.
 */
export function validateTaskOwnership(tasks: readonly PlannedTask[], ctx: OwnershipCheckContext): void {
  for (const task of tasks) {
    const hasPaths = !!task.ownedPaths?.length;
    if (task.lead || task.leadBotId) {
      if (hasPaths) throw new HostError("bad_request", `只读主控任务 ${task.key} 不能声明写入路径 ownedPaths。`);
      if (task.phase && task.phase !== "review") throw new HostError("bad_request", `只读主控任务 ${task.key} 不能设为写入阶段 ${task.phase}。`);
      continue;
    }
    if (task.phase === "review") {
      if (hasPaths) throw new HostError("bad_request", `任务 ${task.key} 为只读复核阶段（review），不能声明写入路径 ownedPaths；如需写入文件或报告，请改用 scaffold、test-only、impl 或 prod-fix。`);
      if (task.executionPermission && task.executionPermission !== "read-only") {
        throw new HostError("bad_request", `任务 ${task.key} 为只读复核阶段（review），派工权限应为 read-only（或省略）。`);
      }
      continue;
    }
    if (task.executionPermission === "read-only") {
      if (hasPaths) throw new HostError("bad_request", `任务 ${task.key} 声明了写入路径 ownedPaths，但派工权限为 read-only；请显式设置 permission: "workspace-write"（或移除 ownedPaths）。`);
      if (task.phase) throw new HostError("bad_request", `任务 ${task.key} 的阶段为 ${TASK_PLAN_PHASE_LABELS[task.phase]}，但派工权限为 read-only；请显式设置 permission: "workspace-write"，或改用 phase: "review"。`);
    }
  }

  const writable = tasks.filter((task) => !isReadOnlyTask(task)).map((task) => ({ task, dirKey: ctx.directoryKeyOf(task) }));
  if (!writable.length) return;
  const isOrdered = buildOrderedChecker(tasks, ctx.existingEdges);

  // 1. Pairwise conflicts within the same proposal.
  for (let i = 0; i < writable.length; i++) {
    for (let j = i + 1; j < writable.length; j++) {
      const a = writable[i]!, b = writable[j]!;
      if (a.dirKey !== b.dirKey || isOrdered(a.task.key, b.task.key)) continue;
      const aHas = !!a.task.ownedPaths?.length, bHas = !!b.task.ownedPaths?.length;
      if (aHas && bHas) {
        const overlaps = findOverlappingPaths(a.task.ownedPaths!, b.task.ownedPaths!);
        if (overlaps.length) {
          throw new HostError(
            "bad_request",
            `同目录并行任务 ${a.task.key}（「${a.task.title}」）与 ${b.task.key}（「${b.task.title}」）的写入路径重叠：${overlaps.join("、")}。请在 dependsOn 中将它们排成先后，或拆分为互不重叠的 ownedPaths（如先用 phase: "test-only" 仅写各自测试目录并行，实测复现后再以 phase: "prod-fix" 串行修改共用生产文件）。`,
          );
        }
        continue;
      }
      if (aHas !== bHas) {
        const declared = aHas ? a.task : b.task, missing = aHas ? b.task : a.task;
        throw new HostError(
          "bad_request",
          `同目录并行任务 ${declared.key} 已声明写入路径 ownedPaths，但并行可写任务 ${missing.key}（「${missing.title}」）未声明 ownedPaths。请为 ${missing.key} 补齐 ownedPaths 以校核冲突，或通过 dependsOn 将两者排成先后。`,
        );
      }
      if (a.task.phase || b.task.phase) {
        throw new HostError(
          "bad_request",
          `同目录并行可写任务 ${a.task.key} 与 ${b.task.key} 使用了结构化 phase，须同时声明互不重叠的 ownedPaths，或通过 dependsOn 排成先后。`,
        );
      }
    }
  }

  // 2. Cross-batch conflicts against active unfinished writable tasks sharing the same execution directory.
  const activeWritable = ctx.activeTasks.filter((other) => other.phase !== "review" && other.executionPermission !== "read-only");
  for (const { task, dirKey } of writable) {
    const taskHas = !!task.ownedPaths?.length;
    for (const other of activeWritable) {
      if (other.directoryKey !== dirKey || isOrdered(task.key, other.id)) continue;
      const otherHas = !!other.ownedPaths?.length;
      if (taskHas && otherHas) {
        const overlaps = findOverlappingPaths(task.ownedPaths!, other.ownedPaths!);
        if (overlaps.length) {
          throw new HostError(
            "conflict",
            `新任务 ${task.key}（「${task.title}」）与同目录未完成任务「${other.title}」（${other.id}）的写入路径重叠：${overlaps.join("、")}。请将 ${other.id} 加入 dependsOn，或拆分为互不重叠的 ownedPaths。`,
          );
        }
      } else if (!taskHas && otherHas) {
        throw new HostError(
          "conflict",
          `同目录未完成任务「${other.title}」（${other.id}）已声明写入路径 ownedPaths，新派并行可写任务 ${task.key}（「${task.title}」）未声明 ownedPaths。请为 ${task.key} 补齐不重叠的 ownedPaths，或将 ${other.id} 加入 dependsOn。`,
        );
      } else if (taskHas && !otherHas && (other.executionPermission === "workspace-write" || !!other.phase)) {
        throw new HostError(
          "conflict",
          `同目录未完成的可写任务「${other.title}」（${other.id}）未声明写入路径 ownedPaths，无法校核与新任务 ${task.key}（「${task.title}」）的并发写入冲突。请将 ${other.id} 加入 dependsOn 排成先后。`,
        );
      }
    }
  }
}

export function formatOwnershipRoleLine(ownership: TaskOwnership): string | null {
  const parts: string[] = [];
  if (ownership.phase) parts.push(`阶段「${TASK_PLAN_PHASE_LABELS[ownership.phase]}」`);
  if (ownership.ownedPaths?.length) parts.push(`允许写入路径：${ownership.ownedPaths.join("、")}`);
  if (!parts.length) return null;
  if (ownership.phase === "review") {
    return `- 执行阶段与写入边界：${parts.join("；")}。本任务只读，不修改本地文件。`;
  }
  if (ownership.phase === "test-only") {
    return `- 执行阶段与写入边界：${parts.join("；")}。本卡仅编写和验证测试，禁止修改范围外文件（尤其是共用生产代码）；若复现范围外缺陷，记录证据并在交付中交由主控另派 prod-fix 卡串行修复。`;
  }
  return `- 执行阶段与写入边界：${parts.join("；")}。只修改声明范围内的文件，避免改动范围外的共用文件；确需扩围先向主控汇报。`;
}
