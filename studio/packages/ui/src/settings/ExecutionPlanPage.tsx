import { useState } from "react";
import type { ExecutionPlanMode, StudioSettings } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { IconPlan, IconSparkle, IconX } from "../chat/icons.js";
import { SettingCard, SettingIconBadge } from "./SettingField.js";
import "./execution-plan.css";

const choices = [
  { mode: "off", label: "不使用", hint: "直接处理任务，不列执行清单。", icon: IconX, tone: "neutral" },
  { mode: "smart", label: "智能规划", hint: "由模型判断。耗时较长、跨模块或有多个交付项时优先列清单。", icon: IconSparkle, tone: "cyan" },
  { mode: "required", label: "强制规划", hint: "多步任务开始前先列清单，随进度更新。简单问答和单步操作跳过。", icon: IconPlan, tone: "purple" },
] as const;

export function ExecutionPlanPage({ link, settings }: { link: HostLink; settings: StudioSettings | null }) {
  const [pending, setPending] = useState<ExecutionPlanMode | null>(null);
  const [error, setError] = useState("");
  if (!settings) return null;
  if (!settings.executionPlanMode) {
    return (
      <SettingCard title="执行清单">
        <div className="execution-plan-note settings-hint">当前 Host 版本不支持设置执行清单。请更新后再试。</div>
      </SettingCard>
    );
  }
  async function save(mode: ExecutionPlanMode) {
    if (pending || mode === settings?.executionPlanMode) return;
    setPending(mode);
    setError("");
    try {
      await call(link, "PUT /api/settings", {}, { executionPlanMode: mode });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  }
  return (
    <SettingCard title="执行清单" extra={<span role="status" className="settings-hint">{pending ? "正在保存…" : "选择后自动保存"}</span>}>
      <div role="radiogroup" aria-label="规划方式" className="execution-plan-options" data-setting-label="执行清单">
        {choices.map(({ mode, label, hint, icon: Icon, tone }) => (
          <label className="execution-plan-option" key={mode}>
            <SettingIconBadge icon={<Icon />} tone={tone} />
            <span>
              <span className="setting-field-label">{label}</span>
              {mode === "smart" && <small>默认</small>}
              <span className="settings-hint">{hint}</span>
            </span>
            <input type="radio" name="execution-plan-mode" value={mode} aria-label={label} disabled={pending !== null}
              checked={(pending ?? settings.executionPlanMode) === mode} onChange={() => void save(mode)} />
          </label>
        ))}
      </div>
      {error && <div className="execution-plan-error" role="alert">保存失败，已恢复原设置。{error}</div>}
      <div className="execution-plan-note settings-hint">选择模型何时在对话里列出步骤、更新进度。所有模型渠道共用此设置，保留历史清单；部分渠道在新会话中才会更新工具列表。</div>
    </SettingCard>
  );
}
