import { createHash } from "node:crypto";
import { existsSync, openSync, readSync, closeSync } from "node:fs";
import { basename } from "node:path";
import { activeWorkSession, type CheckLine, type SessionItem, type Task, type TaskRehearsal, type TaskResult, type WorkCheck } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { callPlugin } from "../../plugins/ports.js";
import type { FailureStep } from "../../plugins/automation.js";

type Host = FeatureHost<"attachments">;
export const fingerprint = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type Signal = Pick<WorkCheck, "key" | "resultId" | "at" | "lines" | "related">;
const short = (value: string) => value.replace(/\s+/gu, " ").trim().slice(0, 500);

function criteria(result: TaskResult) {
  return (result.acceptanceChecks ?? []).map(({ criterion, detail, status }) => ({ criterion, detail, status }));
}

export async function deliverySignal(host: Host, result: TaskResult, verify: () => void): Promise<Signal> {
  const lines = await callPlugin(host.store, "automation", "automation.delivery", () => {
    verify();
    return { criteria: criteria(result), verification: short(result.verification) };
  });
  return { key: "result:" + result.id, at: result.updatedAt, resultId: result.id, lines };
}

// Read only the header of a frozen delivery attachment. A file name alone cannot establish pixel dimensions.
function pngSize(path: string) {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(24);
    if (readSync(fd, b, 0, 24, 0) === 24 && b.toString("hex", 0, 8) === "89504e470d0a1a0a")
      return b.readUInt32BE(16) + "×" + b.readUInt32BE(20);
  } finally { closeSync(fd); }
}

export async function screenSignal(host: Host, task: Task, result: TaskResult, verify: () => void): Promise<Signal | undefined> {
  const lines = await callPlugin(host.store, "automation", "automation.screen", () => {
    verify();
    const snapshots: { name: string; size?: string }[] = [];
    for (const v of JSON.parse(host.store.getKv("outcomes:" + task.id)?.value ?? "[]")) {
      if (v.removed || v.workspaceId !== task.workspaceId || v.resultId !== result.id || v.kind !== "image" || !v.blob) continue;
      try {
        const file = host.attachments.get(v.blob);
        if (existsSync(file.path)) snapshots.push({ name: basename(v.path), size: pngSize(file.path) });
      } catch { /* Missing snapshots remain unverified. */ }
    }
    return { criteria: criteria(result), title: task.title, summary: result.summary, verification: result.verification, snapshots };
  });
  return lines.length ? { key: "result:" + result.id, resultId: result.id, at: result.updatedAt, lines } : undefined;
}

// Only opaque step identifiers and status reach the worker. Tool arguments and errors stay with the Host.
export function stepsOf(items: SessionItem[]) {
  const steps: (FailureStep & { id: string; error?: string; at?: string; last?: string })[] = [];
  let recent = "";
  for (const i of items) {
    if (i.type === "tool") {
      recent = short(i.summary);
      const step = fingerprint(i.name + " " + recent);
      if (i.status === "failed") steps.push({ kind: "failed", id: i.id, step, error: short(i.detail || i.summary), at: i.createdAt, last: recent });
      else if (i.status === "completed") steps.push({ kind: "completed", id: i.id, step });
    }
    if (i.type === "turn" && i.state === "failed" && i.error) steps.push({ kind: "failed", id: i.id, step: fingerprint(short(i.error)), error: short(i.error), at: i.endedAt, last: recent || short(i.error) });
    if (i.type === "turn" && i.state === "completed") steps.push({ kind: "reset", id: i.id, step: "" });
  }
  return steps;
}

export function failureSteps(host: Host, task: Task) {
  const session = host.store.listSessions({ taskId: task.id }).filter(s => activeWorkSession(s) && s.kind === "main")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!session) return [];
  const turns = host.store.findItems(session.id, "turn", {}, { newest: true, limit: 64 });
  const tools = host.store.findItems(session.id, "tool", {}, { newest: true, limit: 128 });
  return stepsOf([...turns, ...tools].sort((a, b) => a.seq - b.seq));
}

export async function failureSignal(host: Host, steps: ReturnType<typeof failureSteps>, verify: () => void): Promise<Signal | undefined> {
  if (!steps.length) return;
  const run = await callPlugin(host.store, "automation", "automation.failures", () => {
    verify();
    return { steps: steps.map(({ kind, step }) => ({ kind, step })) };
  });
  if (!run) return;
  const first = steps[run.first], last = steps[run.last];
  if (first?.kind !== "failed" || last?.kind !== "failed" || first.step !== last.step || run.last - run.first + 1 < run.count)
    throw new Error("连续失败检查的记录无效。");
  return { key: "failure:" + first.id, at: first.at, lines: [
    { title: "首个错误", state: "有问题", detail: first.error! },
    { title: "最近尝试 · 连续 " + run.count + " 次", state: "有问题", detail: last.last + " · " + last.error },
    { title: "下一步", state: "未验证", detail: "先核对失败步骤的输入、环境和权限，修正原因后再决定是否重试。" },
  ] };
}

export async function parallelSignal(host: Host, taskId: string, report: TaskRehearsal, verify: () => void): Promise<Signal | undefined> {
  const indices = await callPlugin(host.store, "automation", "automation.parallel", () => {
    verify();
    // The rule compares file identities. Never send the working directory, patches or task titles.
    const files = new Map<string, number>();
    return { parts: report.parts.map(p => {
      if (!files.has(p.path)) files.set(p.path, files.size);
      return { file: files.get(p.path)!, status: p.status, own: p.sources.some(s => s.taskId === taskId) };
    }) };
  });
  const affected = indices.map((index, i) => {
    if (!report.parts[index] || i && index <= indices[i - 1]!) throw new Error("并行修改检查的记录无效。");
    return report.parts[index]!;
  });
  if (report.unchanged && !affected.length) return;
  const related = [...new Map(affected.flatMap(p => p.sources.map(s => [s.taskId, { taskId: s.taskId, title: s.title }] as const))).values()];
  const lines: CheckLine[] = affected.slice(0, 30).map(p => ({
    title: (p.status === "other" ? "同文件不同片段" : p.status === "overlap" ? "片段重叠" : "记录已过期") + " · " + p.path + " 行 " + p.line,
    state: p.status === "overlap" ? "有问题" : "未验证", detail: p.sources.map(s => s.title).join("、") + "\n" + p.patch.slice(0, 600),
  }));
  if (!report.unchanged) lines.push({ title: "预演已过期", state: "未验证", detail: "核对时工作区已变化，请重新预演。" });
  return { key: "git:" + fingerprint([report.root, report.head, report.unchanged, affected.map(p => [p.path, p.line, p.patch, p.sources.map(s => s.taskId).sort()])]), related, lines };
}
