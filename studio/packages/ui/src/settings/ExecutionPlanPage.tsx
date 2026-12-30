import { useState, type ReactNode } from "react";
import { DEFAULT_SUBAGENT_LIMIT, MAX_SUBAGENT_LIMIT, type ExecutionPlanMode, type StudioSettings, type SubagentMode } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { IconPeople, IconPlan, IconReply, IconSparkle, IconX } from "../chat/icons.js";
import { SettingCard, SettingField, SettingIconBadge, type SettingIconTone } from "./SettingField.js";
import "./execution-plan.css";

const choices = [
  { mode: "off", label: "不使用", hint: "直接处理任务，不列执行清单。", icon: IconX, tone: "neutral" },
  { mode: "smart", label: "智能规划", hint: "由模型判断。耗时较长、跨模块或有多个交付项时优先列清单。", icon: IconSparkle, tone: "cyan" },
  { mode: "required", label: "强制规划", hint: "多步任务开始前先列清单，随进度更新。简单问答和单步操作跳过。", icon: IconPlan, tone: "purple" },
] as const;

const assistantChoices = [
  { mode: "manual", label: "仅按要求", hint: "你明确要求分工时，AMO 才会安排助手。", icon: IconReply, tone: "neutral" },
  { mode: "proactive", label: "主动协作", hint: "调查或复核能分开做时，主会话可按需安排只读助手，结果自动回传。", icon: IconPeople, tone: "cyan" },
] as const;

export function ExecutionPlanPage({ link, settings }: { link: HostLink; settings: StudioSettings | null }) {
  if (!settings) return null;
  return <>
    <ModeCard<ExecutionPlanMode> title="执行清单" name="execution-plan-mode" label="规划方式" choices={choices} current={settings.executionPlanMode} defaultMode="smart"
      saveMode={executionPlanMode => call(link, "PUT /api/settings", {}, { executionPlanMode })}
      note="选择模型何时在对话里列出步骤、更新进度。所有模型渠道共用此设置，保留历史清单；部分渠道在新会话中才会更新工具列表。" />
    <ModeCard<SubagentMode> title="子代理协作" name="subagent-mode" label="子代理协作" choices={assistantChoices} current={settings.subagentMode} defaultMode="proactive"
      saveMode={subagentMode => call(link, "PUT /api/settings", {}, { subagentMode })}
      note="此设置控制 AMO 主动派工，可能增加模型用量。原生子代理是否可用由模型渠道和会话权限决定。">
      {settings.subagentLimit !== undefined && <AssistantLimit link={link} limit={settings.subagentLimit} enabled={settings.subagentMode === "proactive"} />}
    </ModeCard>
  </>;
}

function AssistantLimit({ link, limit, enabled }: { link: HostLink; limit: number; enabled: boolean }) {
  const [pending, setPending] = useState<number | null>(null);
  const [error, setError] = useState("");
  async function save(subagentLimit: number) {
    setPending(subagentLimit);
    setError("");
    try {
      await call(link, "PUT /api/settings", {}, { subagentLimit });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  }
  return <>
    <SettingField label="只读助手上限" htmlFor="subagent-limit" icon={<IconPeople />}
      hint={enabled ? "每条请求可安排的总数和每个主会话同时运行的数量共用此上限。" : "选择「主动协作」后生效。"}>
      <select id="subagent-limit" className="field" value={pending ?? limit} disabled={!enabled || pending !== null}
        onChange={e => void save(Number(e.target.value))}>
        {Array.from({ length: MAX_SUBAGENT_LIMIT }, (_, i) => i + 1).map(n =>
          <option key={n} value={n}>{n} 个{n === DEFAULT_SUBAGENT_LIMIT ? "（默认）" : ""}</option>)}
      </select>
    </SettingField>
    {error && <div className="execution-plan-error" role="alert">保存失败，已恢复原设置。{error}</div>}
  </>;
}

function ModeCard<T extends string>({ title, name, label, choices, current, defaultMode, saveMode, note, children }: {
  title: string; name: string; label: string; current: T | undefined; defaultMode: T; note: string;
  children?: ReactNode;
  choices: readonly { mode: T; label: string; hint: string; icon: typeof IconPlan; tone: SettingIconTone }[];
  saveMode: (mode: T) => Promise<unknown>;
}) {
  const [pending, setPending] = useState<T | null>(null);
  const [error, setError] = useState("");
  if (!current) {
    return (
      <SettingCard title={title}>
        <div className="execution-plan-note settings-hint" data-setting-label={title}>当前 Host 版本不支持设置{title}。请更新后再试。</div>
      </SettingCard>
    );
  }
  async function save(mode: T) {
    if (pending || mode === current) return;
    setPending(mode);
    setError("");
    try {
      await saveMode(mode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  }
  return (
    <SettingCard title={title} extra={<span role="status" className="settings-hint">{pending ? "正在保存…" : "选择后自动保存"}</span>}>
      <div role="radiogroup" aria-label={label} className="execution-plan-options" data-setting-label={title}>
        {choices.map(({ mode, label, hint, icon: Icon, tone }) => (
          <label className="execution-plan-option" key={mode}>
            <SettingIconBadge icon={<Icon />} tone={tone} />
            <span>
              <span className="setting-field-label">{label}</span>
              {mode === defaultMode && <small>默认</small>}
              <span className="settings-hint">{hint}</span>
            </span>
            <input type="radio" name={name} value={mode} aria-label={label} disabled={pending !== null}
              checked={(pending ?? current) === mode} onChange={() => void save(mode)} />
          </label>
        ))}
      </div>
      {children}
      {error && <div className="execution-plan-error" role="alert">保存失败，已恢复原设置。{error}</div>}
      <div className="execution-plan-note settings-hint">{note}</div>
    </SettingCard>
  );
}
