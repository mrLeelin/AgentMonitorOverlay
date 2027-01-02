import { useEffect, useId, useState, type ReactNode } from "react";
import { Check, Layers3 } from "lucide-react";
import { supportsIsolatedReply, type Task, type ModelProfile, type Topic, type TopicMemoryPreferences } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { defaultModel, useProfileChoices } from "../lib/choices.js";
import { EffortPicker } from "../chat/EffortPicker.js";
import { ModelRow } from "../newtask/ModelRow.js";
import { pickable } from "../lib/profiles.js";
import { SettingActions, SettingCard, SettingField } from "./SettingField.js";
import { useAutomationAccess } from "../bots/automationAccess.js";

type Props = { link: HostLink; profiles: readonly ModelProfile[] };
export const memoryPreferencesChanged = "amo-topic-memory-preferences";

export function TopicMemoryPage({ link, profiles, topics, tasks }: Props & { tasks: readonly Task[]; topics: readonly Topic[] }) {
  const [search, setSearch] = useState("");
  const live = topics.filter(t => !t.archivedAt);
  const counts = new Map<string,number>();
  for (const t of tasks) if (t.topicId && !t.archivedAt && !t.remote) counts.set(t.topicId,(counts.get(t.topicId) ?? 0) + 1);
  const matches = live.filter(t => t.title.toLowerCase().includes(search.trim().toLowerCase()));
  const [topicId, setTopicId] = useState<string | null>(null);
  const [saved, setSaved] = useState<TopicMemoryPreferences>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setError("");
    call(link, "GET /api/settings/topic-memory", {}, undefined, topicId ? { topicId } : undefined)
      .then(p => { if (active) setSaved(p); })
      .catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [link, topicId]);

  return <>
    <section className="memory-scope" aria-label="设置对象">
      <div className="memory-scope-heading"><strong>适用范围</strong>
        {live.length > 6 && <input className="field" type="search" aria-label="搜索专题" placeholder="搜索专题" value={search} onChange={e => setSearch(e.target.value)} />}
      </div>
      <div className="memory-scope-grid">
        {[null,...matches].map(t => {
          const scope = t?.id ?? null;
          const selected = topicId === scope;
          return <button type="button" key={scope ?? "global"} aria-pressed={selected} disabled={busy} title={t?.title ?? "全局默认"}
            onClick={() => { if (!selected) { setSaved(undefined); setTopicId(scope); } }}>
            <span>{!t && <Layers3 size={15} aria-hidden="true" />}<b>{t?.title ?? "全局默认"}</b>{selected && <Check size={16} aria-hidden="true" />}</span>
            <small>{t ? (counts.get(t.id) ?? 0) + " 个任务" : "适用于新专题"}</small>
          </button>;
        })}
      </div>
      <span className="settings-hint">{topicId ? (live.find(t => t.id === topicId)?.title ?? "当前专题") + (saved?.inherited ? " · 正在沿用默认设置，保存后独立生效。" : " · 仅对此专题生效。") : "默认设置适用于新专题和沿用默认值的专题，不覆盖单独设置。"}</span>
    </section>
    {saved ? <MemoryPreferencesForm key={topicId ?? ""} link={link} profiles={profiles} topicId={topicId} saved={saved} onSave={setSaved} onBusy={setBusy} />
      : error ? <span role="alert">{error}</span> : <span className="settings-hint">正在读取设置…</span>}
  </>;
}

type FormProps = Props & {
  topicId: string | null;
  saved: TopicMemoryPreferences;
  compact?: boolean;
  onSave(value: TopicMemoryPreferences): void;
  onBusy?(busy: boolean): void;
};

export function MemoryPreferencesForm({ link, profiles, topicId, saved, compact, onSave, onBusy }: FormProps) {
  const { memory } = useAutomationAccess(link);
  const id = useId();
  const [minutes, setMinutes] = useState(String(saved.intervalMinutes));
  const [channel, setChannel] = useState(saved.profileId ?? "");
  const [effort, setEffort] = useState(saved.effort ?? "");
  const [model, setModel] = useState(saved.model ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const channels = pickable(profiles).filter(p => supportsIsolatedReply(p.runtime));
  const missing = !!channel && !channels.some(p => p.id === channel);
  const { choices, error: loadError } = useProfileChoices(link, missing ? null : channel);
  const [open, setOpen] = useState(false);
  const selected = choices && (model ? choices.models.find(m => m.id === model) : defaultModel(choices));
  const efforts = selected?.efforts.filter(e => e !== "persistent") ?? [];
  const absent = !!model && !choices?.models.some(m => m.id === model);
  const pick = (profileId: string, modelId: string | null) => {
    changed();
    if (channel !== profileId || model !== (modelId ?? "")) setEffort("");
    setChannel(profileId);
    setModel(modelId ?? "");
    setOpen(false);
  };
  const interval = Number(minutes);
  const invalid = !Number.isInteger(interval) || interval < 1 || interval > 1440;
  const dirty = effort !== (saved.effort ?? "") || interval !== saved.intervalMinutes || channel !== (saved.profileId ?? "") || model !== (saved.model ?? "");
  const changed = () => { setMessage(""); setError(""); };
  useEffect(() => {
    setMinutes(String(saved.intervalMinutes));
    setChannel(saved.profileId ?? "");
    setEffort(saved.effort ?? "");
    setModel(saved.model ?? "");
  }, [saved.intervalMinutes, saved.profileId, saved.model, saved.effort, saved.inherited]);

  async function apply(reset = false) {
    changed();
    setBusy(true);
    onBusy?.(true);
    try {
      const result = await call(link,"PUT /api/settings/topic-memory",{},{
        topicId, options: reset ? null : { intervalMinutes: interval, profileId: channel || null, model: model || null, effort: effort || null },
      });
      onSave(result);
      window.dispatchEvent(new CustomEvent(memoryPreferencesChanged));
      setMessage(reset ? topicId ? "已改为沿用默认设置" : "已恢复初始设置" : "已保存，下次整理生效");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); onBusy?.(false); }
  }

  const field = (label: string, name: string, hint: string, input: ReactNode) => compact
    ? <div className="memory-preference"><label htmlFor={id + name}>{label}</label>{input}</div>
    : <SettingField label={label} htmlFor={id + name} hint={hint}>{input}</SettingField>;
  const notice = channel ? "整理时会把筛选后的消息和相关记忆发送至所选渠道，使用该渠道的额度。" : "在本机保留待分类原文，不调用模型。可在画布选择分类并确认。";
  const picker = <fieldset className="memory-models" disabled={busy} aria-label="选择整理模型">
    <ModelRow link={link} profiles={channels} pick={{ profileId: missing ? "" : channel, model: model || null }}
      onPick={next => pick(next.profileId, next.model)} drawer={open} onToggleDrawer={() => setOpen(!open)} small={compact} />
    <div className="memory-model-actions">
      <button type="button" className="chip small" aria-pressed={!channel} onClick={() => pick("",null)}>本机保留原文 · 不调用模型</button>
      {channel && !missing && <button type="button" className="chip small" aria-pressed={!model} onClick={() => pick(channel,null)}>跟随当前渠道默认型号</button>}
    </div>
  </fieldset>;
  const strength = channel && !missing && selected && (efforts.length > 0 || effort) ? (
    <EffortPicker key={channel + "/" + selected.id} efforts={efforts} value={effort || null} fallback={selected.defaultEffort}
      isGpt={channels.find(p => p.id === channel)?.runtime === "codex"} modelLabel={selected.label} fastControl={null} disabled={busy}
      onChange={next => { changed(); setEffort(next ?? ""); }} onOpen={() => setOpen(false)} onModel={() => setOpen(true)} />
  ) : null;
  const fields = <>
    {!memory && <div className={compact ? "memory-row" : "settings-card-row"}><span className="settings-hint" role="status">整理已暂停，已有记忆和设置会保留。请在「设置 → 插件管理」中检查智能记忆。</span></div>}
    {field("整理间隔","minutes","可选 1 至 1440 分钟。没有新增内容时不调用模型。",<div className="memory-interval">
      {!compact && <div className="memory-presets" role="group" aria-label="常用间隔">
        {[1,5,10,30,60].map(n => <button type="button" key={n} disabled={busy} aria-label={n + " 分钟"} aria-pressed={n === interval} onClick={() => { changed(); setMinutes(String(n)); }}>{n}</button>)}
      </div>}
      <input id={id+"minutes"} className="field" type="number" min={1} max={1440} step={1} disabled={busy} aria-invalid={invalid} value={minutes} onChange={e => { changed(); setMinutes(e.target.value); }} />
      <span>分钟</span>
    </div>)}
    {compact ? picker : <SettingField stack label="整理模型" hint={notice}>{picker}</SettingField>}
    {compact && <span>{notice}</span>}
    {strength && (compact ? <div className="memory-preference"><span>思考强度</span>{strength}</div>
      : <SettingField label="思考强度"><div>{strength}</div></SettingField>)}
  </>;
  const feedback = invalid ? "请输入 1 至 1440 的整数分钟。" : missing ? "原渠道不可用，请重新选择。" : loadError || (absent && choices ? "原型号不可用，请重新选择。" : error);
  const status = feedback ? <span role="alert" className="memory-alert">{feedback}</span> : message ? <span role="status" className="memory-saved">{message}</span> : dirty && <span role="status" className="settings-hint">修改尚未保存</span>;
  const actions = <>
    <button type="button" className="btn-primary small" disabled={busy || !dirty || invalid || missing || absent} onClick={() => void apply()}>{busy ? "保存中…" : "保存设置"}</button>
    {(!topicId || !saved.inherited) && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void apply(true)}>{topicId ? "沿用默认设置" : "恢复初始设置"}</button>}
  </>;
  return compact ? <>
    <strong>{saved.inherited ? "沿用默认设置" : "本专题单独设置"}</strong>
    {fields}<div className="memory-row">{actions}</div>{status}
  </> : <SettingCard title="自动整理" testId="memory-preferences">
    {fields}
    <SettingActions below={status}>{actions}</SettingActions>
  </SettingCard>;
}
