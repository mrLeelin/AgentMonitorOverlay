import { afterEach, expect, it, vi } from "vitest";
import type { Task, TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import { officeResult, officeSnapshot } from "./evidence.js";

const task: Task = { id: "task", workspaceId: "project", topicId: null, title: "飞行高度表", column: "review", createdAt: "", updatedAt: "", archivedAt: null };
const result: TaskResult = { taskId: task.id, id: "final", managerTaskId: null, sessionId: "s", state: "submitted",
  summary: "交付摘要", verification: "视觉验证", createdAt: "", updatedAt: "" };
const workflow: TaskWorkflow = { rootTaskId: null, results: [result], decisions: [], deliveryIssues: [] };
const link = { url: "http://localhost", token: "test" };
const version = { id: "image", resultId: result.id, kind: "image" };
const group = { taskId: task.id, workspaceId: task.workspaceId, path: "flight.png", versions: [version] };
const source = { taskId: task.id, path: group.path, versionId: version.id };

afterEach(() => vi.unstubAllGlobals());

it("only displays the requested task's active version, never a sibling, superseded result or previous holder's delivery", () => {
  const pending: Task = { ...task, finalDelivery: { mode: "strict", pendingId: result.id } };
  expect(officeResult(pending, { ...workflow, results: [result, { ...result, taskId: "other" }] })).toBe(result);
  expect(officeResult(pending, { ...workflow, results: [result, { ...result, id: "new" }] })).toBeUndefined();
  expect(officeResult(task, { ...workflow, staleResultIds: [result.id] })).toBeUndefined();
  expect(officeResult({ ...task, column: "doing" }, workflow)).toBeUndefined();
  expect(officeResult({ ...task, archivedAt: "now" }, workflow)).toBeUndefined();
  expect(officeResult({ ...task, holderBot: { id: "next", name: "接任", profileId: "a" } },
    { ...workflow, results: [{ ...result, submittedByBotId: "old" }] })).toBeUndefined();
  for (const update of [{ withdrawn: true }, { reopened: true }, { state: "returned" }, { managerTaskId: "other" }] as const) {
    expect(officeResult(task, { ...workflow, results: [result, { ...result, ...update }] })).toBeUndefined();
  }
  const accepted = { ...result, state: "accepted" as const };
  expect(officeResult({ ...task, column: "done" }, { ...workflow, results: [accepted] })).toBe(accepted);
});

it("shows only the current automatic delivery's evidence without granting acceptance", () => {
  const done: Task = { ...task, column: "done", holderGeneration: 2, finalDelivery: { mode: "auto", delivered: true } };
  const autoFinish = { workspaceId: task.workspaceId, topicId: task.topicId, generation: 2 };
  const delivered: TaskResult = { ...result, state: "delivered", autoFinish };
  const current = { ...workflow, results: [delivered] };
  const proof = officeResult(done, current);
  expect(proof).toBe(delivered);
  expect(proof).toMatchObject({ state: "delivered", summary: result.summary, verification: result.verification });
  expect(proof?.userReview).toBeUndefined();
  expect(proof?.reviewedBy).toBeUndefined();
  expect(officeResult(done, { ...current, staleResultIds: [result.id] })).toBeUndefined();
  expect(officeResult(done, { ...current, results: [delivered, result] })).toBeUndefined();
  for (const change of [{ column: "doing" }, { holderGeneration: 3 }, { workspaceId: "moved" }, { topicId: "new" },
    { finalDelivery: { mode: "strict", pendingId: "next" } }] as const) {
    expect(officeResult({ ...done, ...change }, current)).toBeUndefined();
  }
  for (const change of [{ withdrawn: true }, { reopened: true }, { state: "manual" }, { autoFinish: { ...autoFinish, issue: "核对失败" } }] as const) {
    expect(officeResult(done, { ...current, results: [{ ...delivered, ...change }] })).toBeUndefined();
  }
});

it("requests only a matching archived screenshot, without embedding the credential in the texture URL", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json([
    { ...group, workspaceId: "other" }, { ...group, taskId: "other" },
    { ...group, versions: [{ ...version, removed: true }, { ...version, decision: "reject" }, { ...version, resultId: "old" }, version] },
  ])).mockResolvedValueOnce(Response.json({ source, version, image: "attachment" }))
    .mockResolvedValueOnce(new Response("bytes", { headers: { "Content-Type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const image = await officeSnapshot(link, task, result.id, signal);
  expect(image?.type).toBe("image/png");
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual(source);
  expect(fetch).toHaveBeenLastCalledWith("http://localhost/api/attachments/attachment", expect.objectContaining({ signal, redirect: "error" }));
});

it("drops changed versions and cancels subsequent requests when the selection disappears", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json([group]))
    .mockResolvedValueOnce(Response.json({ source, version: { ...version, resultId: "other" }, image: "attachment" }))
    .mockResolvedValueOnce(Response.json([group]));
  vi.stubGlobal("fetch", fetch);
  const ctrl = new AbortController();
  expect(await officeSnapshot(link, task, result.id, ctrl.signal)).toBeUndefined();
  const loading = officeSnapshot(link, task, result.id, ctrl.signal);
  ctrl.abort();
  await expect(loading).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(3);
});
