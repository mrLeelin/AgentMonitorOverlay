import { useEffect, useRef, useState, type DragEvent } from "react";
import type { ModelPrefs, ModelProfile, StudioSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { effortLabel, modelName, refreshProfileChoices, useProfileChoices } from "../lib/choices.js";
import { IconCheck, IconChevronRight } from "../chat/icons.js";
import { SettingField, SettingSwitch } from "./SettingField.js";
import { useProfiles } from "../lib/balance.js";
import { pickable } from "../lib/profiles.js";

// 设置 → 模型 → a channel's page → 型号顺序和默认 (S18: the channel is the page's): drag the models into the order every picker shows, mark the one new sessions
// start on, and the default reasoning effort and Codex Fast preference. Saved at once; the pickers follow.

export function ModelDefaultsSection({ link, settings, profile }: { link: HostLink; settings: StudioSettings | null; profile: ModelProfile }) {
  const profileId = profile.id;
  const { choices, error: loadError } = useProfileChoices(link, profileId);
  const prefs: ModelPrefs = settings?.modelPrefs?.[profileId] ?? {};
  // What was last saved, ahead of the Host's settings event: saves in quick succession build on each other.
  const latest = useRef<{ profileId: string; prefs: ModelPrefs }>({ profileId, prefs });
  const prefsKey = JSON.stringify(prefs);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the prefs by content
  useEffect(() => void (latest.current = { profileId, prefs }), [profileId, prefsKey]);
  const [order, setOrder] = useState<string[]>([]);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pullStatus, setPullStatus] = useState<string | null>(null);
  const [pullError, setPullError] = useState<string | null>(null);

  useEffect(() => {
    setPullStatus(null);
    setPullError(null);
  }, [profileId]);

  const listed = choices?.models.map((m) => m.id).join("\n") ?? "";
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the list by content
  useEffect(() => setOrder(listed ? listed.split("\n") : []), [listed]);

  async function pullRemoteModels() {
    if (!profileId || refreshing) return;
    const beforeIds = new Set([
      ...(choices?.models.map((m) => m.id) ?? []),
      ...(choices?.hiddenModels?.map((m) => m.id) ?? []),
    ]);
    setRefreshing(true);
    setPullStatus(null);
    setPullError(null);
    try {
      const next = await refreshProfileChoices(link, profileId);
      const afterIds = [...next.models.map((m) => m.id), ...(next.hiddenModels?.map((m) => m.id) ?? [])];
      const added = beforeIds.size ? afterIds.filter((id) => !beforeIds.has(id)).length : 0;
      setPullStatus(added > 0 ? `已拉取远端模型，共 ${afterIds.length} 个（新增 ${added} 个）` : `已是最新，共 ${afterIds.length} 个`);
    } catch (err) {
      setPullError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function save(patch: ModelPrefs) {
    if (!profileId) return;
    setError(null);
    const base = latest.current.profileId === profileId ? latest.current.prefs : prefs;
    const next: ModelPrefs = { ...base, ...patch };
    for (const k of Object.keys(next) as Array<keyof ModelPrefs>) if (next[k] === undefined || next[k] === "") delete next[k];
    latest.current = { profileId, prefs: next };
    try {
      await call(link, "PUT /api/settings", {}, { modelPrefs: { [profileId]: Object.keys(next).length ? next : null } });
    } catch (err) {
      if (latest.current.prefs === next) latest.current = { profileId, prefs: base };
      setError(err instanceof HostApiError ? err.message : String(err));
    }
  }

  function setHidden(id: string, hidden: boolean) {
    const ids = new Set(latest.current.prefs.hidden);
    if (hidden && !choices?.models.some((m) => m.id !== id && !ids.has(m.id))) return;
    if (hidden) ids.add(id);
    else ids.delete(id);
    void save({ hidden: ids.size ? [...ids] : undefined });
  }

  function move(id: string, to: string, after: boolean) {
    if (id === to) return;
    const rest = order.filter((x) => x !== id);
    const at = rest.indexOf(to) + (after ? 1 : 0);
    const next = [...rest.slice(0, at), id, ...rest.slice(at)];
    setOrder(next);
    void save({ order: next });
  }

  const models = order.flatMap((id) => choices?.models.find((m) => m.id === id) ?? []);
  const profiles = useProfiles(link) ?? [];
  const selected = prefs.fallbackProfiles ?? [];
  const candidates = pickable(profiles).filter(p => p.runtime === "codex" && p.id !== profileId && !selected.includes(p.id));
  const hiddenModels = choices?.hiddenModels ?? [];
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const filtered = hiddenModels.length > 4 && query ? hiddenModels.filter(m => [modelName(m) ?? m.id, m.id].some(name => name.toLowerCase().includes(query))) : hiddenModels;
  const lastVisible = choices?.models.length === 1;
  const defaultId = choices?.models.find((m) => m.isDefault)?.id ?? null;
  const efforts = [...new Set(choices?.models.flatMap((m) => m.efforts) ?? [])].filter(e => profile.runtime !== "codex" || e !== "persistent" || prefs.continuousMode || prefs.effort === e);
  const showFast = profile.runtime === "codex" && (prefs.fast === true || choices?.models.some((m) => m.fast) || hiddenModels.some((m) => m.fast));
  const canReset = !!(prefs.order || prefs.model || prefs.effort || prefs.fast || prefs.continuousMode);

  const dropOn = (id: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!dragging) return;
      e.preventDefault();
      const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setOver({ id, after: e.clientY > box.top + box.height / 2 });
    },
    onDragLeave: () => setOver((o) => (o?.id === id ? null : o)),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      if (dragging) move(dragging, id, over?.id === id ? over.after : false);
      setDragging(null);
      setOver(null);
    },
  });

  return (
    <section className="settings-section model-preferences" aria-label="型号顺序和默认">
      {profile.runtime === "codex" && (
        <div className="channel-failover">
          <SettingField label="故障转移" htmlFor="model-failover" hint="普通消息在回复或调用工具前遇到限流、型号不可用或服务故障时，按添加顺序尝试其他 Codex 渠道。会话上下文会发给备用渠道，切换后本会话沿用该渠道。">
            <SettingSwitch id="model-failover" checked={prefs.failover === true} onChange={checked => void save({ failover: checked || undefined })} />
          </SettingField>
          {prefs.failover && <>
            {selected.map((id, i) => {
              const target = profiles.find(p => p.id === id);
              const name = target?.label ?? "已删除的渠道";
              const remaining = selected.filter(item => item !== id);
              return <div className="settings-row" key={id}>
                <span className="settings-hint">{i + 1}</span>
                <span className="model-order-name" title={name}>{name}</span>
                {(!target || target.hidden || target.unavailable) && <span className="settings-hint">将跳过</span>}
                <button className="model-default" type="button" aria-label={`移除备用渠道 ${name}`} onClick={() => void save({ fallbackProfiles: remaining.length ? remaining : undefined })}>移除</button>
              </div>;
            })}
            {candidates.length ? (
              <select className="field" aria-label="添加备用渠道" value="" onChange={e => void save({ fallbackProfiles: [...selected, e.target.value] })}>
                <option value="" disabled>{selected.length ? "继续添加备用渠道" : "选择备用渠道后生效"}</option>
                {candidates.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            ) : !selected.length && <span className="settings-hint">暂无可用的备用渠道，请先添加或显示其他 Codex 渠道。</span>}
          </>}
        </div>
      )}
      {(!choices || efforts.length > 0 || profile.runtime === "codex" || canReset) && <div className="model-pref-head">
        <h3>新会话默认设置</h3>
        {canReset && <button type="button" className="btn-ghost small" onClick={() => void save({ order: undefined, model: undefined, effort: undefined, fast: undefined, continuousMode: undefined })}>
          {profile.runtime === "deepseek" ? "恢复型号顺序和默认" : "恢复 CLI 的顺序和默认"}
        </button>}
      </div>}
      {loadError && (
        <div className="model-pull-row">
          <span className="form-error" role="alert">{loadError}</span>
          <button
            type="button"
            className="btn-ghost small"
            disabled={refreshing || !!profile.unavailable}
            title={profile.unavailable ? `当前渠道不可用：${profile.unavailable}` : "实时从远端拉取最新可用型号"}
            onClick={() => void pullRemoteModels()}
            data-testid="model-pull-remote"
          >
            {refreshing ? "拉取中…" : "拉取远端模型"}
          </button>
        </div>
      )}
      {!choices && !loadError && <span className="settings-hint">正在读取可选型号…</span>}
      {choices && (
        <>
          {efforts.length > 0 && (
            <label className="model-pref-select">
              <span className="settings-label">默认思考强度</span>
              <select className="field" value={prefs.effort ?? ""} onChange={(e) => void save({ effort: e.target.value || undefined })} aria-label="默认思考强度">
                <option value="">跟随型号自己的默认</option>
                {efforts.map((x) => (
                  <option key={x} value={x}>
                    {effortLabel(x)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {profile.runtime === "codex" && (
            <div className="model-pref-modes">
              <SettingField label="持续模式" htmlFor="model-continuous" hint="在支持的型号上显示 ∞，不影响 /goal 目标。">
                <SettingSwitch id="model-continuous" checked={prefs.continuousMode === true} onChange={checked => void save({ continuousMode: checked || undefined, ...(!checked && prefs.effort === "persistent" ? { effort: undefined } : {}) })} />
              </SettingField>
              {showFast && <SettingField label="默认开启 Fast" htmlFor="model-fast" hint="仅对支持加速的型号生效。">
                <span className="model-default-fast"><input id="model-fast" type="checkbox" checked={prefs.fast === true} onChange={e => void save({ fast: e.currentTarget.checked || undefined })} /></span>
              </SettingField>}
            </div>
          )}
          <div className="model-pref-head model-list-head">
            <h3>可选型号 <span>{models.length}</span></h3>
            <div className="model-list-actions">
              <span className="settings-hint">拖动排序</span>
              <button
                type="button"
                className="btn-ghost small"
                disabled={refreshing || !!profile.unavailable}
                title={profile.unavailable ? `当前渠道不可用：${profile.unavailable}` : "实时从远端拉取最新可用型号"}
                onClick={() => void pullRemoteModels()}
                data-testid="model-pull-remote"
              >
                {refreshing ? "拉取中…" : "拉取远端模型"}
              </button>
            </div>
          </div>
          {pullStatus && <span className="settings-hint model-pull-feedback" role="status" data-testid="model-pull-status">{pullStatus}</span>}
          {pullError && <span className="form-error model-pull-feedback" role="alert" data-testid="model-pull-error">{pullError}</span>}
          <div className="model-order" role="list" aria-label="型号顺序" data-testid="model-order">
            {models.map((m, i) => (
              <div
                key={m.id}
                role="listitem"
                tabIndex={0}
                className="model-order-row"
                data-default={m.id === defaultId || undefined}
                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                data-dragging={dragging === m.id || undefined}
                data-over={over?.id === m.id ? (over.after ? "after" : "before") : undefined}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", m.id);
                  setDragging(m.id);
                }}
                onDragEnd={() => {
                  setDragging(null);
                  setOver(null);
                }}
                onKeyDown={(e) => {
                  if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                  e.preventDefault();
                  const to = models[i + (e.key === "ArrowUp" ? -1 : 1)];
                  if (to) move(m.id, to.id, e.key === "ArrowDown");
                }}
                aria-label={`${modelName(m)}，第 ${i + 1} 个${m.id === defaultId ? "，默认" : ""}`}
                data-testid="model-order-row"
                {...dropOn(m.id)}
              >
                <span className="model-grip" title="拖动排序，或按 Alt + ↑ / ↓" aria-hidden="true">
                  ⋮⋮
                </span>
                <span className="model-order-name" title={[m.id, m.description].filter(Boolean).join("\n")}>{modelName(m)}</span>
                {profile.runtime === "codex" && m.efforts.includes("persistent") && <span className="model-capability" title="支持持续推理">∞ 持续</span>}
                {profile.runtime === "codex" && m.fast && <span className="model-capability">Fast</span>}
                <button
                  type="button"
                  className="model-default"
                  aria-pressed={m.id === defaultId}
                  onClick={() => void save({ model: m.id })}
                  title={m.id === defaultId ? "新会话默认用这个" : "设为默认"}
                >
                  {m.id === defaultId ? <><IconCheck />默认</> : "设为默认"}
                </button>
                <button
                  type="button"
                  className="model-default model-visibility"
                  aria-label={`隐藏 ${modelName(m)}`}
                  disabled={lastVisible}
                  title={lastVisible ? "每个渠道至少保留一个可选型号" : "从型号选择中隐藏"}
                  onClick={() => setHidden(m.id, true)}
                >
                  隐藏
                </button>
              </div>
            ))}
          </div>
          {hiddenModels.length > 0 && (
            <details className="model-archive" onToggle={e => { if (!e.currentTarget.open) setFilter(""); }}>
              <summary><IconChevronRight />已隐藏的型号 <span>{hiddenModels.length}</span></summary>
              {hiddenModels.length > 4 && <input className="field" type="search" placeholder="搜索隐藏的型号" aria-label="搜索隐藏的型号" value={filter} onChange={e => setFilter(e.target.value)} />}
              <div className="model-order" role="list" aria-label="已隐藏的型号">
                {filtered.map(m => (
                  <div key={m.id} role="listitem" className="model-order-row model-order-hidden">
                    <span className="model-order-name" title={[m.id, m.description].filter(Boolean).join("\n")}>{modelName(m)}</span>
                    <button type="button" className="model-default" aria-label={`显示 ${modelName(m)}`} onClick={() => setHidden(m.id, false)}>显示</button>
                  </div>
                ))}
              </div>
              {!filtered.length && <p className="settings-hint" role="status">没有匹配的型号</p>}
            </details>
          )}
        </>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </section>
  );
}
