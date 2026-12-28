import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_WORKTREE_SETTINGS, type StudioSettings, type WorktreeSettings } from "@amo-studio/protocol";
import { emitHostEvent } from "../host/events.js";
import { useSettings } from "./useSettings.js";
import { saveWorktreeSettings } from "./worktreeSettings.js";

const link = { url: "http://127.0.0.1:47999", token: "test" };
const snapshot = (worktrees: WorktreeSettings) => ({ worktrees }) as StudioSettings;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const stalled = () => new Promise<Response>(() => {});
const original = { ...DEFAULT_WORKTREE_SETTINGS, branchPrefix: "original" };
const edit = { ...original, checkoutMode: "sparse" as const };

function listen() {
  const off = useSettings.subscribe(link, () => {});
  emitHostEvent({ seq: 1, type: "settings.updated", settings: snapshot(original) });
  return off;
}

afterEach(() => { vi.unstubAllGlobals(); });

it("uses the acknowledged settings for the next write without a settings event, and preserves a newer event", async () => {
  const puts: unknown[] = [];
  vi.stubGlobal("fetch", (_: unknown, init: RequestInit) => {
    if (init.method !== "PUT") return stalled();
    puts.push(JSON.parse(String(init.body)));
    return Promise.resolve(reply(snapshot({ ...edit, branchPrefix: "confirmed" })));
  });
  const stop = listen();
  try {
    await saveWorktreeSettings(link, original, edit);
    const confirmed = useSettings.peek(link)!.worktrees!;
    expect(confirmed.branchPrefix).toBe("confirmed");
    const pending = saveWorktreeSettings(link, confirmed, { ...confirmed, startFromRemote: false }, { previous: null, next: 7 });
    const newer = { ...edit, branchPrefix: "another-window" };
    emitHostEvent({ seq: 2, type: "settings.updated", settings: snapshot(newer) });
    await pending;
    expect(useSettings.peek(link)?.worktrees).toEqual(newer);
    expect(puts).toMatchObject([{ expectedWorktrees: original }, { expectedWorktrees: confirmed, expectedPlaneWorktreeRetentionDays: null, planeWorktreeRetentionDays: 7 }]);
  } finally { stop(); }
});

it("reads the current settings after a conflict, without resubmitting stale changes", async () => {
  const changed = { ...original, branchPrefix: "other" };
  let writes = 0;
  vi.stubGlobal("fetch", (_: unknown, init: RequestInit) => {
    if (init.method !== "PUT") return writes ? Promise.resolve(reply(snapshot(changed))) : stalled();
    writes++;
    return Promise.resolve(reply({ error: { code: "conflict", message: "设置已更新" } }, 409));
  });
  const stop = listen();
  try {
    await expect(saveWorktreeSettings(link, original, edit)).rejects.toThrow("设置已更新");
    expect(useSettings.peek(link)?.worktrees).toEqual(changed);
    expect(writes).toBe(1);
  } finally { stop(); }
});
