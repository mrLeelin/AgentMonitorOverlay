import { useState } from "react";
import type { PlaneWorktreeRetentionDays, WorktreeSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useSettings } from "./useSettings.js";

async function reload(link: HostLink) {
  const previous = useSettings.peek(link);
  const loaded = await call(link, "GET /api/settings");
  // A settings event delivered during this read is newer than the snapshot we asked for.
  useSettings.reconcile(link, current => !current || current === previous ? loaded : current);
}

export function WorktreeSettingsPending({ link }: { link: HostLink }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  async function retry() {
    setPending(true);
    setFailed(false);
    try { await reload(link); }
    catch { setFailed(true); }
    finally { setPending(false); }
  }
  return <span className="side-note" role="status">
    {failed ? "读取工作树设置失败。" : "尚未读取工作树设置。"}
    <button type="button" className="btn-ghost small" disabled={pending} onClick={() => void retry()}>{pending ? "正在读取…" : "重新读取"}</button>
  </span>;
}

/** Both editors write the entire object. Keep the snapshot used to construct the edit, including across async pickers. */
type RetentionChange = { previous: PlaneWorktreeRetentionDays | null; next: PlaneWorktreeRetentionDays | null };
export async function saveWorktreeSettings(link: HostLink, expectedWorktrees: WorktreeSettings, worktrees: WorktreeSettings, retention?: RetentionChange) {
  if (!expectedWorktrees) throw new Error("工作树设置尚未读取，未保存更改。");
  try {
    const saved = await call(link, "PUT /api/settings", {}, {
      expectedWorktrees, worktrees, ...(retention && { expectedPlaneWorktreeRetentionDays: retention.previous, planeWorktreeRetentionDays: retention.next }),
    });
    // Let both tabs use the acknowledged baseline before the event arrives, without overwriting a later event.
    useSettings.reconcile(link, current => !current || current.worktrees === expectedWorktrees &&
      (!retention || current.planeWorktreeRetentionDays === retention.previous) ? saved : current);
  } catch (error) {
    if (error instanceof HostApiError && error.code === "conflict") {
      try { await reload(link); }
      catch { throw new Error("工作树设置已变化，未保存更改。重新读取失败，请稍后重试。"); }
    }
    throw error;
  }
}
