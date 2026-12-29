import { useState } from "react";
import { EXECUTION_LABELS, EXECUTION_HINTS, type StudioSettings, type TaskExecutionMode } from "@amo-studio/protocol";
import { taskModes } from "../chat/executionDisplay.js";
import { call, type HostLink } from "../host/client.js";
import { IconShield } from "../chat/icons.js";
import { SettingCard, SettingField } from "./SettingField.js";

export function ExecutionPermissionsPage({ link, settings }: { link: HostLink; settings: StudioSettings | null }) {
  const policy = settings?.executionPolicy;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!policy) return null;
  const mode = policy.defaultMode ?? "full";
  async function select(defaultMode: TaskExecutionMode) {
    if (busy || !policy || mode === defaultMode) return;
    setBusy(true);
    setError("");
    try {
      const value = { ownerBased: true, defaultMode, projects: [] };
      const { revision } = await call(link, "POST /api/execution-policy/preview", {}, { value });
      await call(link, "PUT /api/execution-policy", {}, { expected: policy, value, revision });
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  return <SettingCard title="默认执行权限" ariaLabel="默认执行权限">
    <SettingField icon={<IconShield />} iconTone="cyan" label="新会话和新机器人" hint={"已有权限保持不变。" + EXECUTION_HINTS[mode]}>
    <div className="chips" role="radiogroup" aria-label="默认执行权限">
      {taskModes.map(m => <button key={m} className="chip" role="radio" aria-checked={m === mode}
        aria-pressed={m === mode} title={EXECUTION_HINTS[m]} disabled={busy} onClick={() => void select(m)}>{EXECUTION_LABELS[m]}</button>)}
    </div>
    </SettingField>
    {error && <p role="alert" className="form-error">{error}</p>}
  </SettingCard>;
}
