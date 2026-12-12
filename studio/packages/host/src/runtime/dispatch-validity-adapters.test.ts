import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostService } from "../service.js";
import { Store } from "../store/store.js";
import { StaticCredentialReader } from "./credentials.js";
import { ClaudeRuntime } from "./claude/claude-runtime.js";
import { newLive } from "./claude/live.js";
import { DshRuntime } from "./dsh/dsh-runtime.js";
import { DshTranscript } from "./dsh/transcript.js";
import type { RuntimeCore } from "./runtime.js";

let folder: string, store: Store;
afterEach(() => { vi.restoreAllMocks(); store?.close(); if (folder) removeTempDir(folder); });

function nativeSession(kind: "dsh" | "claude") {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-native-dispatch-"));
  store = new Store(join(folder, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: kind, provider: null, model: "test" }];
  const credentials = new StaticCredentialReader({});
  const runtime = kind === "dsh" ? new DshRuntime({ store, profiles, credentials, dir: join(folder, "dsh"), folderAccess: null }) : new ClaudeRuntime({ store, profiles, credentials, providers: {}, claudeHome: join(folder, "claude"), localClaudeHome: join(folder, "local-claude") });
  const service = new HostService(store, runtime, profiles, { commonDir: join(folder, "common") });
  const workspace = store.addWorkspace({ name: "项目", path: folder });
  const task = store.createTask({ title: "执行", workspaceId: workspace.id });
  const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: kind, profileId: "test", workspaceId: workspace.id, title: "执行", status: "idle", writer: "workbench", runtimeRef: "saved-runtime-ref" });
  service.sessions.inbox.pause(session.id);
  return { runtime, service, session };
}

it.each(["dsh", "claude"] as const)("links a held child report to the %s turn processing it", async (kind) => {
  const { runtime, service, session } = nativeSession(kind);
  const id = "i-delegation-report-child-result";
  const delegationReport = { childSessionId: "child", turnId: "result", outcome: "completed" as const };
  await service.sessions.inbox.put(session.id, "子会话回传", undefined, id, { purpose: "notification", delegationReport });
  if (runtime instanceof DshRuntime) {
    const internal = runtime as unknown as { makeCore(): RuntimeCore; ensureLive(): Promise<unknown>; applyOptions(): Promise<void> };
    const transcript = new DshTranscript(internal.makeCore(), session.id);
    vi.spyOn(internal, "ensureLive").mockResolvedValue({ transcript, conn: { request: () => new Promise(() => {}) }, turnSeq: 0 });
    vi.spyOn(internal, "applyOptions").mockResolvedValue(undefined);
  } else {
    const internal = runtime as unknown as { live: Map<string, unknown>; ensureLive(): ReturnType<typeof newLive> };
    const live = newLive(vi.fn(), vi.fn());
    internal.live.set(session.id, live);
    vi.spyOn(internal, "ensureLive").mockReturnValue(live);
  }
  await service.sessions.resend(session.id, id);
  const [turn] = store.findItems(session.id, "turn", { state: "running" });
  if (turn?.type !== "turn") throw new Error("Expected parent review turn");
  await vi.waitFor(() => expect(store.getItem(id)).toMatchObject({ delegationReport, raw: { method: "user/inbox", turnId: turn.turnId } }));
});

it.each(["dsh-resume", "dsh-options", "claude-closing", "claude-ready"] as const)("keeps terminal inbox expiry across the native %s transport barrier", async (seam) => {
  const { runtime, service, session } = nativeSession(seam.startsWith("dsh") ? "dsh" : "claude");
  await service.sessions.inbox.put(session.id, "冻结旧消息", undefined, "i-native-old");
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const atGate = new Promise<void>((resolve) => { entered = resolve; });
  const transport = vi.fn();
  if (runtime instanceof DshRuntime) {
    const internal = runtime as unknown as { ensureLive(session: Session): Promise<unknown>; applyOptions(id: string, live: unknown): Promise<void> };
    const live = { inflight: false, auto: null, idleTimer: null, transcript: { openTurn: vi.fn() }, conn: { request: transport } };
    vi.spyOn(internal, "ensureLive").mockImplementation(async () => { if (seam === "dsh-resume") { entered(); await gate; } return live; });
    vi.spyOn(internal, "applyOptions").mockImplementation(async () => { if (seam === "dsh-options") { entered(); await gate; } });
  } else {
    const internal = runtime as unknown as { closing: Map<string, Promise<void>>; live: Map<string, unknown>; ensureLive(session: Session): ReturnType<typeof newLive> };
    const live = newLive(transport, () => undefined);
    if (seam === "claude-closing") internal.closing.set(session.id, gate.then(() => undefined));
    // The ready seam is where the accepted message waits for the process: signal there, after every check before it.
    else live.ready = { then: (ok: () => unknown, fail: (error: unknown) => unknown) => { entered(); return gate.then(ok, fail); } } as unknown as Promise<void>;
    // Delivery checks that the process it prepared is still the session's after the tool check; register it as ensureLive would.
    vi.spyOn(internal, "ensureLive").mockImplementation(() => { internal.live.set(session.id, live); return live; });
    if (seam === "claude-closing") entered();
  }
  const sending = service.sessions.resend(session.id, "i-native-old");
  await atGate;
  service.sessions.inbox.expire("i-native-old", "旧通知已过期：实际派发前版本变更");
  release();
  if (seam === "claude-ready") { await sending; await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle")); }
  else await expect(sending).rejects.toThrow(/过期/);
  expect(transport).not.toHaveBeenCalled();
  expect(store.getItem("i-native-old")).toMatchObject({ delivery: "expired", deliveryReason: "旧通知已过期：实际派发前版本变更", text: expect.stringContaining("冻结旧消息") });
});
