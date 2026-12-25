import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_ROUTING_BEHAVIORS,
  ROUTING_NAME_MAX,
  ROUTING_PROMPT_MAX,
  supportsIsolatedReply,
  type ModelProfile,
  type RoutingBehavior,
  type RoutingBotRoute,
  type RoutingConfig,
  type RoutingGroup,
  type RoutingLane,
  type StudioBot,
  type StudioSettings,
} from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useFreshModels, modelName, useChoicesFor } from "../lib/choices.js";
import { pickable, shortModel } from "../lib/profiles.js";
import { botProfiles, useBots } from "../bots/roster.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useProfiles } from "../lib/balance.js";
import { FastToggle, Mark } from "../chat/pickers.js";
import { EffortPicker } from "../chat/EffortPicker.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { IconChevronDown, IconPlus, IconSparkle, IconX } from "../chat/icons.js";
import "./routing-groups.css";
import { RoutingCanvas } from "./RoutingCanvas.js";

const AI_PRESETS = [
  { label: "多模型均衡协作", prompt: "架构设计和验收用 Claude 高思考，疑难 Bug 排查用高思考，常规写代码交给 Codex，查资料和补单测用便宜快速模型。" },
  { label: "极致省钱快跑", prompt: "尽量省额度：常规开发、检索、文档与单测用最便宜或 Fast 模型兜底，只有架构拆解和疑难排错才用强模型高思考。" },
  { label: "全员高思考攻坚", prompt: "不计速度只求一次过：架构、审查与复杂编码排错全部走高思考档位。" },
];

const emptyConfig = (): RoutingConfig => ({
  behaviors: DEFAULT_ROUTING_BEHAVIORS.map((b) => ({ ...b })),
  groups: [],
  defaultGroupId: null,
});

const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

function Grip() {
  return (
    <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
      <circle cx="4" cy="4" r="1" /><circle cx="8" cy="4" r="1" />
      <circle cx="4" cy="8" r="1" /><circle cx="8" cy="8" r="1" />
      <circle cx="4" cy="12" r="1" /><circle cx="8" cy="12" r="1" />
    </svg>
  );
}

// Bot 持卡 step 4b (2026-12-11, plans/bot-card-holder.md 「派工组路线的归属」): the 「交给 Bot」 column. A behavior sits in
// one place per group, so dropping it here takes it off its lane; the fallback stays on a lane (no button here).
const BOT_TARGET = "bots";

/** The group with these Bot routes, leaving the field out when there are none (as the Host saves it). */
function withBotRoutes(g: RoutingGroup, botRoutes: RoutingBotRoute[]): RoutingGroup {
  const { botRoutes: _old, ...rest } = g;
  return botRoutes.length ? { ...rest, botRoutes } : rest;
}

/** Why a route's Bot cannot take cards now: the lead's dispatch on this route then fails (the Host checks the rest). */
function routeBotIssue(bot: StudioBot | undefined, profiles: readonly ModelProfile[]): string | undefined {
  if (!bot) return "Bot 已删除";
  if (!bot.enabled) return "Bot 已停用";
  if (!botProfiles(profiles).some((p) => p.id === bot.profileId)) return "Bot 的模型渠道当前不可用";
  return undefined;
}

function showModelDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  return () => dialog.close();
}

export function RoutingGroupsPage({ link, settings, initialGroupId }: { initialGroupId?: string; link: HostLink; settings: StudioSettings | null }) {
  const profiles = useProfiles(link);
  const bots = useBots(link);
  const [config, setConfig] = useState<RoutingConfig>(() => settings?.routingConfig ?? emptyConfig());
  const latest = useRef(config);
  const writes = useRef(Promise.resolve());
  const outstanding = useRef(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(() => initialGroupId ?? settings?.routingConfig?.defaultGroupId ?? settings?.routingConfig?.groups[0]?.id ?? null);
  const [editingPoolId, setEditingPoolId] = useState<string | null>(null);
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [pickerLaneId, setPickerLaneId] = useState<string | null>(null);
  const [modelDialogLaneId, setModelDialogLaneId] = useState<string | null>(null);

  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState(AI_PRESETS[0]!.prompt);
  const [aiMode, setAiMode] = useState<"new" | "overwrite">("new");
  const [aiProfileId, setAiProfileId] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [undoSnapshot, setUndoSnapshot] = useState<{ before: RoutingConfig; after: RoutingConfig } | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
  const [wide, setWide] = useState(false);

  useEffect(() => {
    if (outstanding.current || !settings?.routingConfig) return;
    latest.current = settings.routingConfig;
    setConfig(settings.routingConfig);
  }, [settings?.routingConfig]);

  const available = pickable(profiles ?? []);
  const aiProfiles = available.filter((profile) => supportsIsolatedReply(profile.runtime));
  const aiProfile = aiProfiles.find((profile) => profile.id === aiProfileId) ?? aiProfiles[0];
  const allProfiles = profiles ?? [];
  useFreshModels(link, allProfiles);
  const choices = useChoicesFor(link, allProfiles.map((p) => p.id));

  const group = config.groups.find((g) => g.id === selectedGroupId) ?? config.groups[0] ?? null;

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 2400);
  }

  function commit(edit: (cur: RoutingConfig) => RoutingConfig, okMessage?: string, rememberUndo = false) {
    outstanding.current++;
    setSaving(true);
    setError(null);
    const saved = writes.current.then(async () => {
      const before = latest.current;
      const next = edit(before);
      const res = await call(link, "PUT /api/settings", {}, { routingConfig: next });
      latest.current = res.routingConfig;
      setConfig(res.routingConfig);
      setUndoSnapshot(rememberUndo ? { before, after: res.routingConfig } : null);
      if (okMessage) flash(okMessage);
      return true;
    }).catch((err: unknown) => {
      setError(err instanceof HostApiError || err instanceof Error ? err.message : String(err));
      return false;
    }).finally(() => {
      outstanding.current--;
      setSaving(outstanding.current > 0);
    });
    writes.current = saved.then(() => undefined);
    return saved;
  }

  function createGroup() {
    const first = available[0] ?? allProfiles[0];
    if (!first) { setError("还没有可用的模型渠道，请先在「模型与渠道」里配置。"); return; }
    const baseName = `派工组 ${config.groups.length + 1}`;
    const id = uid("rgrp");
    const lane: RoutingLane = { id: uid("rlane"), profileId: first.id, model: null, isFallback: true, behaviorIds: [] };
    commit((cur) => ({
      ...cur,
      groups: [...cur.groups, { id, name: baseName, lanes: [lane] }],
      defaultGroupId: cur.defaultGroupId ?? id,
    }), `已新建「${baseName}」`);
    setSelectedGroupId(id);
  }

  function renameGroup(g: RoutingGroup, raw: string) {
    const name = raw.trim();
    if (!name || name === g.name) return;
    commit((cur) => ({ ...cur, groups: cur.groups.map((x) => x.id === g.id ? { ...x, name } : x) }), "已更新分组名");
  }

  function deleteGroup(g: RoutingGroup) {
    commit((cur) => {
      const groups = cur.groups.filter((x) => x.id !== g.id);
      return { ...cur, groups, defaultGroupId: cur.defaultGroupId === g.id ? (groups[0]?.id ?? null) : cur.defaultGroupId };
    }, `已删除「${g.name}」`);
    setSelectedGroupId(null);
  }

  function addBehaviorInPool() {
    const id = uid("beh");
    const idx = config.behaviors.length + 1;
    const item: RoutingBehavior = { id, key: `route_${idx}`, name: `新行为 ${idx}`, description: "填写选择这条路线的条件" };
    commit((cur) => ({ ...cur, behaviors: [...cur.behaviors, item] }), "已新建公用行为");
    setEditingPoolId(id);
    setExpandedCardId(null);
  }

  function updateBehavior(id: string, patch: Partial<Pick<RoutingBehavior, "name" | "description">>) {
    commit((cur) => ({
      ...cur,
      behaviors: cur.behaviors.map((b) => b.id === id ? { ...b, ...patch } : b),
    }));
  }

  function deleteBehaviorGlobal(b: RoutingBehavior) {
    const usedCount = config.groups.filter((g) => g.lanes.some((l) => l.behaviorIds.includes(b.id)) || g.botRoutes?.some((r) => r.behaviorId === b.id)).length;
    if (usedCount > 0 && !window.confirm(`当前有 ${usedCount} 个派工组正在使用「${b.name}」，删除后会从这些组中移除，确认删除吗？`)) return;
    commit((cur) => ({
      ...cur,
      behaviors: cur.behaviors.filter((x) => x.id !== b.id),
      groups: cur.groups.map((g) => withBotRoutes(
        { ...g, lanes: g.lanes.map((l) => ({ ...l, behaviorIds: l.behaviorIds.filter((id) => id !== b.id) })) },
        (g.botRoutes ?? []).filter((r) => r.behaviorId !== b.id),
      )),
    }), `已从公用行为池删除「${b.name}」`);
    if (editingPoolId === b.id) setEditingPoolId(null);
    if (expandedCardId === b.id) setExpandedCardId(null);
  }

  function updateGroup(groupId: string, edit: (g: RoutingGroup) => RoutingGroup, msg?: string) {
    commit((cur) => ({ ...cur, groups: cur.groups.map((g) => g.id === groupId ? edit(g) : g) }), msg);
  }

  function addLane(g: RoutingGroup) {
    const first = available[0] ?? allProfiles[0];
    if (!first) { setError("还没有可用的模型渠道。"); return; }
    const id = uid("rlane");
    updateGroup(g.id, (cur) => ({
      ...cur,
      lanes: [...cur.lanes, { id, profileId: first.id, model: null, isFallback: cur.lanes.length === 0, behaviorIds: [] }],
    }), "已添加模型列");
    setModelDialogLaneId(id);
  }

  function removeLane(g: RoutingGroup, laneId: string) {
    if (g.lanes.length <= 1) { flash("至少保留 1 个模型列"); return; }
    updateGroup(g.id, (cur) => {
      const lanes = cur.lanes.filter((l) => l.id !== laneId);
      if (lanes.length && !lanes.some((l) => l.isFallback)) lanes[0] = { ...lanes[0]!, isFallback: true };
      return { ...cur, lanes };
    }, "已移除模型列，行为已退回公用行为池");
  }

  function setFallback(g: RoutingGroup, laneId: string) {
    updateGroup(g.id, (cur) => ({
      ...cur,
      lanes: cur.lanes.map((l) => ({ ...l, isFallback: l.id === laneId })),
    }), "已更新主力兜底列");
  }

  /** Moves a behavior to a lane, the 「交给 Bot」 column (BOT_TARGET) or back to the pool, out of wherever it was. */
  function assignBehavior(g: RoutingGroup, behaviorId: string, target: string) {
    // A new Bot route goes to the first Bot that can take cards; the row's picker changes it.
    const firstBot = bots.find((bot) => !routeBotIssue(bot, allProfiles));
    if (target === BOT_TARGET && !firstBot && !g.botRoutes?.some((r) => r.behaviorId === behaviorId)) {
      setError("还没有能接卡的 Bot：先在 Bot 页新建或启用一个，再把行为交给它。");
      return;
    }
    updateGroup(g.id, (cur) => {
      const lanes = cur.lanes.map((l) => {
        const cleaned = l.behaviorIds.filter((id) => id !== behaviorId);
        return l.id === target ? { ...l, behaviorIds: [...cleaned, behaviorId] } : { ...l, behaviorIds: cleaned };
      });
      const existing = cur.botRoutes?.find((r) => r.behaviorId === behaviorId);
      const kept = (cur.botRoutes ?? []).filter((r) => r.behaviorId !== behaviorId);
      const botRoutes = target === BOT_TARGET ? [...kept, existing ?? { behaviorId, botId: firstBot!.id }] : kept;
      return withBotRoutes({ ...cur, lanes }, botRoutes);
    });
    if (target !== "pool" && editingPoolId === behaviorId) setEditingPoolId(null);
    setPickerLaneId(null);
  }

  function setRouteBot(g: RoutingGroup, behaviorId: string, botId: string) {
    updateGroup(g.id, (cur) => withBotRoutes(cur, (cur.botRoutes ?? []).map((r) => r.behaviorId === behaviorId ? { ...r, botId } : r)), "已更换 Bot");
  }

  function reorderLane(g: RoutingGroup, fromId: string, toId: string) {
    if (fromId === toId) return;
    updateGroup(g.id, (cur) => {
      const lanes = [...cur.lanes];
      const fromIdx = lanes.findIndex((l) => l.id === fromId);
      const toIdx = lanes.findIndex((l) => l.id === toId);
      if (fromIdx < 0 || toIdx < 0) return cur;
      const [moved] = lanes.splice(fromIdx, 1);
      lanes.splice(toIdx, 0, moved!);
      return { ...cur, lanes };
    }, "已调整模型列顺序");
  }

  function handleDrop(e: React.DragEvent, g: RoutingGroup, target: string) {
    e.preventDefault();
    setDragOverTarget(null);
    const raw = e.dataTransfer.getData("text/plain");
    if (!raw) return;
    try {
      const data = JSON.parse(raw) as { kind: "behavior"; id: string };
      if (data.kind === "behavior") assignBehavior(g, data.id, target);
    } catch { /* ignore external drags */ }
  }

  async function runAiGenerate() {
    if (aiBusy || !aiPrompt.trim() || !aiProfile) return;
    const targetId = aiMode === "overwrite" ? group?.id : undefined;
    setAiBusy(true);
    setError(null);
    try {
      await writes.current;
      const target = latest.current.groups.find((g) => g.id === targetId);
      if (targetId && !target) throw new Error("要覆盖的派工组已不存在。");
      const res = await call(link, "POST /api/routing/generate", {}, { prompt: aiPrompt.trim(), mode: target ? "overwrite" : "new", groupId: targetId, profileId: aiProfile.id });
      if (res.generatedBy?.profileId !== aiProfile.id) throw new Error("当前后台尚未加载模型生成，请更新后重试。");
      const id = target?.id ?? uid("rgrp");
      const saved = await commit((cur) => {
        const behaviors = [...cur.behaviors, ...res.addedBehaviors.filter((b) => !cur.behaviors.some((x) => x.id === b.id))];
        const availableIds = new Set(behaviors.map((b) => b.id));
        const botRoutes = res.botRoutes ?? [];
        if (res.lanes.some((lane) => lane.behaviorIds.some((behaviorId) => !availableIds.has(behaviorId))) || botRoutes.some((r) => !availableIds.has(r.behaviorId))) {
          throw new Error("生成期间公用行为池已变化，请重新生成。");
        }
        if (target) {
          if (JSON.stringify(cur.groups.find((g) => g.id === id)) !== JSON.stringify(target)) {
            throw new Error("生成期间该分组已变化，请重新生成。");
          }
          return { ...cur, behaviors, groups: cur.groups.map((g) => g.id === id ? withBotRoutes({ ...g, lanes: res.lanes }, botRoutes) : g) };
        }
        let name = res.name;
        const usedNames = new Set(cur.groups.map((g) => g.name.toLowerCase()));
        for (let n = 2; usedNames.has(name.toLowerCase()); n++) {
          const suffix = ` ${n}`;
          name = res.name.slice(0, ROUTING_NAME_MAX - suffix.length).trimEnd() + suffix;
        }
        return { ...cur, behaviors, groups: [...cur.groups, withBotRoutes({ id, name, lanes: res.lanes }, botRoutes)], defaultGroupId: cur.defaultGroupId ?? id };
      }, res.summary, true);
      if (saved) {
        setSelectedGroupId(id);
        setAiOpen(false);
      }
    } catch (err: unknown) {
      setError(err instanceof HostApiError || err instanceof Error ? err.message : String(err));
    } finally {
      setAiBusy(false);
    }
  }

  function undoAi() {
    if (!undoSnapshot) return;
    const { before, after } = undoSnapshot;
    commit((cur) => {
      if (JSON.stringify(cur) !== JSON.stringify(after)) throw new Error("配置已变化，无法撤销上次 AI 生成。");
      return before;
    }, "已撤销上次 AI 生成");
  }

  if (!profiles) return <span className="settings-hint">正在读取模型渠道…</span>;

  const usedInGroup = new Set(group ? [...group.lanes.flatMap((l) => l.behaviorIds), ...(group.botRoutes ?? []).map((r) => r.behaviorId)] : []);
  const unassigned = config.behaviors.filter((b) => !usedInGroup.has(b.id));
  const editingPoolItem = unassigned.find((b) => b.id === editingPoolId) ?? null;
  const dialogLane = group?.lanes.find((l) => l.id === modelDialogLaneId) ?? null;

  return (
    <div className="rg-page" data-expanded={wide && !!group} onDragEnd={() => setDragOverTarget(null)}>
      <div className="rg-bar">
        <div className="rg-pills" role="group" aria-label="派工组">
          {config.groups.map((g) => (
            <button key={g.id} type="button" className="rg-pill" aria-pressed={group?.id === g.id}
              onClick={() => { setSelectedGroupId(g.id); setExpandedCardId(null); setPickerLaneId(null); }}>
              <span className="rg-group-name">{g.name}</span>
              {config.defaultGroupId === g.id ? <span className="rg-tag">默认</span> : <span className="rg-tag">{g.lanes.length} 列</span>}
            </button>
          ))}
          <button type="button" className={config.groups.length ? "btn-ghost small" : "btn-primary small"} onClick={createGroup}><IconPlus />新建分组</button>
        </div>

        <div className="rg-ops">
          {undoSnapshot && <button type="button" className="btn-ghost small" onClick={undoAi}>撤销 AI 生成</button>}
          <button type="button" className="btn-ghost small rg-ai-toggle" aria-expanded={aiOpen} onClick={() => setAiOpen((v) => !v)}><IconSparkle />AI 生成配置</button>
        </div>
      </div>

      {error && <div className="form-error" role="alert">{error}</div>}

      {/* AI 生成配置面板 */}
      {aiOpen && (
        <div className="rg-ai-panel" aria-busy={aiBusy}>
          <div className="rg-ai-head">
            <h3 className="rg-section-title">生成派工配置</h3>
            <button type="button" className="btn-ghost small" onClick={() => setAiOpen(false)}>收起</button>
          </div>
          <label className="rg-ai-generator">
            <span>生成渠道</span>
            <select className="field" value={aiProfile?.id ?? ""} disabled={aiBusy || !aiProfiles.length} onChange={(e) => setAiProfileId(e.target.value)}>
              {!aiProfiles.length && <option value="">暂无可用的 Codex 或 Claude 渠道</option>}
              {aiProfiles.map((profile) => {
                const models = choices.get(profile.id)?.models ?? [];
                const model = modelName(models.find((item) => item.isDefault) ?? models[0]);
                return <option key={profile.id} value={profile.id}>{model ? `${profile.label} · ${model}` : profile.label}</option>;
              })}
            </select>
          </label>
          <textarea className="field" aria-label="模型分工要求" rows={3} maxLength={ROUTING_PROMPT_MAX} disabled={aiBusy} value={aiPrompt} onChange={(e) => setAiPrompt(e.target.value)}
            placeholder="用一句话描述分工，例如：架构设计与验收用 Claude 高思考，常规写代码交给 Codex，查资料和补单测用 DeepSeek。" />
          <div className="rg-ai-recipes" role="group" aria-label="分工示例">
            {AI_PRESETS.map((p) => (
              <button key={p.label} type="button" className="rg-ai-chip" disabled={aiBusy} onClick={() => setAiPrompt(p.prompt)}>{p.label}</button>
            ))}
          </div>
          <div className="rg-ai-foot">
            <div className="rg-ai-mode" role="group" aria-label="生成方式">
              <label><input type="radio" name="rg-ai-mode" checked={aiMode === "new" || !group} disabled={aiBusy} onChange={() => setAiMode("new")} /> 生成为新分组</label>
              {group && <label><input type="radio" name="rg-ai-mode" checked={aiMode === "overwrite"} disabled={aiBusy} onChange={() => setAiMode("overwrite")} /> 覆盖当前组（{group.name}）</label>}
            </div>
            <button type="button" className="btn-primary small" disabled={aiBusy || !aiPrompt.trim() || !aiProfile} onClick={() => void runAiGenerate()}>
              {aiBusy ? "正在生成配置…" : "生成并应用"}
            </button>
          </div>
        </div>
      )}

      {/* 公用行为池 */}
      <section className={`rg-pool${dragOverTarget === "pool" ? " drag-over" : ""}`} aria-labelledby="rg-pool-title"
        onDragOver={(e) => { e.preventDefault(); setDragOverTarget("pool"); }}
        onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragOverTarget((t) => (t === "pool" ? null : t)); }}
        onDrop={(e) => group && handleDrop(e, group, "pool")}>
        <div className="rg-pool-head">
          <div className="rg-pool-heading">
            <div className="rg-pool-title">
              <h3 id="rg-pool-title" className="rg-section-title">公用行为池</h3>
              <span className="rg-count">{group ? `本组未分配 ${unassigned.length} / 共 ${config.behaviors.length} 项` : `共 ${config.behaviors.length} 项`}</span>
            </div>
            <p className="rg-hint">所有分组共享。点击编辑，拖到模型或 Bot 卡片上分配。</p>
          </div>
          <button type="button" className="btn-ghost small" onClick={addBehaviorInPool}><IconPlus />新建公用行为</button>
        </div>

        <div className="rg-pool-items">
          {unassigned.length ? unassigned.map((b) => (
            <button key={b.id} type="button" className="rg-pool-chip" aria-expanded={editingPoolId === b.id} draggable
              onClick={() => { setEditingPoolId((cur) => cur === b.id ? null : b.id); setExpandedCardId(null); }}
              onDragStart={(e) => e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "behavior", id: b.id }))}
              title="点击修改，拖动到下方任意模型列">
              <span className="rg-grip"><Grip /></span>
              <span>{b.name}</span>
            </button>
          )) : <span className="rg-hint">{config.behaviors.length ? "本组的公用行为已全部分配。" : "暂无公用行为，可在此新建。"}</span>}
        </div>

        {editingPoolItem && (
          <div className="rg-pool-editor">
            <label className="rg-field-col">
              <span>行为名称（全局同步）</span>
              <input className="field" defaultValue={editingPoolItem.name} key={`pn-${editingPoolItem.id}-${editingPoolItem.name}`}
                onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== editingPoolItem.name && updateBehavior(editingPoolItem.id, { name: e.target.value.trim() })} />
            </label>
            <label className="rg-field-col">
              <span>边界说明（主控与子会话共用）</span>
              <textarea className="field" rows={2} defaultValue={editingPoolItem.description} key={`pd-${editingPoolItem.id}-${editingPoolItem.description}`}
                onBlur={(e) => e.target.value.trim() !== editingPoolItem.description && updateBehavior(editingPoolItem.id, { description: e.target.value.trim() })} />
            </label>
            <div className="rg-ops">
              <button type="button" className="btn-ghost small soft-danger" onClick={() => deleteBehaviorGlobal(editingPoolItem)}>删除</button>
              <button type="button" className="btn-ghost small" onClick={() => setEditingPoolId(null)}>收起</button>
            </div>
          </div>
        )}
      </section>

      {!group ? (
        <div className="rg-empty-group">
          <h3 className="rg-section-title">还没有派工组</h3>
          <p className="rg-hint">新建分组或用 AI 生成配置后，即可在主控任务和子会话中使用派工组。</p>
        </div>
      ) : (
        <section className="rg-board" aria-labelledby="rg-board-title">
          <div className="rg-group-settings">
            <label className="rg-group-field">
              <span>分组名称</span>
              <input className="field" defaultValue={group.name} key={`gn-${group.id}-${group.name}`}
                onBlur={(e) => renameGroup(group, e.target.value)} />
            </label>
            <div className="rg-ops">
              {config.defaultGroupId === group.id
                ? <span className="rg-badge">全局默认组</span>
                : <button type="button" className="btn-ghost small" onClick={() => commit((cur) => ({ ...cur, defaultGroupId: group.id }), `已将「${group.name}」设为全局默认`)}>设为默认</button>}
              <button type="button" className="btn-ghost small soft-danger" onClick={() => deleteGroup(group)}>删除此分组</button>
            </div>
          </div>

          <RoutingCanvas key={group.id} groupId={group.id} ids={[...group.lanes.map(l => l.id), BOT_TARGET]} add={() => addLane(group)} wide={wide} toggle={() => setWide(!wide)}>
            {group.lanes.map((lane) => {
              const profile: ModelProfile | undefined = allProfiles.find((p) => p.id === lane.profileId);
              const catalog = choices.get(lane.profileId);
              const models = catalog?.models ?? [];
              const model = lane.model ? models.find((m) => m.id === lane.model) : (models.find((m) => m.isDefault) ?? models[0]);
              const title = modelName(model) ?? lane.model ?? profile?.label ?? "选择模型";
              const laneBehaviors = lane.behaviorIds.map((id) => config.behaviors.find((b) => b.id === id)).filter((x): x is RoutingBehavior => !!x);
              const fastProps = {
                fast: model?.fast,
                value: lane.fast ?? catalog?.defaultFast,
                onChange: (fast: boolean) => updateGroup(group.id, (cur) => ({ ...cur, lanes: cur.lanes.map((l) => l.id === lane.id ? { ...l, fast } : l) })),
              };
              const channelLabel = !profile || profile.unavailable ? `${profile?.label ?? lane.profileId}（不可用）` : profile.label;

              return (
                <article key={lane.id} className={`rg-lane${dragOverTarget === lane.id ? " drag-over" : ""}`} aria-label={title}
                  onDragOver={(e) => { e.preventDefault(); setDragOverTarget(lane.id); }}
                  onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragOverTarget((t) => (t === lane.id ? null : t)); }}
                  onDrop={(e) => handleDrop(e, group, lane.id)}>
                  <div className="rg-lane-head">
                    <div className="rg-lane-top">
                      <span className="rg-grip" title="拖动卡片"><Grip /></span>
                      <button type="button" className="rg-model-btn" aria-haspopup="dialog" onClick={() => setModelDialogLaneId(lane.id)} title={`更换模型：${title}`}>
                        <Mark profile={profile} small />
                        <span className="rg-model-text">
                          <span className="rg-model-main">{title}</span>
                          {channelLabel !== title && <span className="rg-model-sub">{channelLabel}</span>}
                        </span>
                        <IconChevronDown />
                      </button>
                      <button type="button" className="btn-ghost small" aria-label="移除此列" title="移除此列" onClick={() => removeLane(group, lane.id)}><IconX /></button>
                    </div>

                    <div className="rg-lane-controls">
                      {group.lanes.length > 1 && <label className="rg-order" title="主力兜底不可用时，按顺位寻找可用模型">
                        顺位
                        <select aria-label={`${title} 的备用顺位`} value={lane.id} onChange={e => reorderLane(group, lane.id, e.target.value)}>
                          {group.lanes.map((item, i) => <option key={item.id} value={item.id}>{i + 1}</option>)}
                        </select>
                      </label>}
                      {model?.efforts.length ? (
                        <EffortPicker
                          key={`${lane.id}/${lane.profileId}/${model.id}`}
                          isGpt={profile?.runtime === "codex"} continuous={settings?.modelPrefs?.[lane.profileId]?.continuousMode === true}
                          efforts={model.efforts}
                          value={lane.effort ?? null}
                          fallback={model.defaultEffort}
                          modelLabel={title}
                          fastControl={<FastToggle {...fastProps} iconOnly />}
                          onChange={(effort) => updateGroup(group.id, (cur) => ({ ...cur, lanes: cur.lanes.map((l) => l.id === lane.id ? { ...l, effort } : l) }))}
                          onOpen={() => {}}
                          onModel={() => setModelDialogLaneId(lane.id)}
                        />
                      ) : (
                        <span className="rg-hint">此型号无思考强度</span>
                      )}
                    </div>
                  </div>

                  <div className="rg-cards">
                    <div className="rg-lane-meta">
                      <span>{laneBehaviors.length} 项负责行为</span>
                      {lane.isFallback
                        ? <span className="rg-default">默认兜底</span>
                        : <button type="button" className="btn-ghost small" onClick={() => setFallback(group, lane.id)}>设为兜底</button>}
                    </div>
                    {laneBehaviors.length ? laneBehaviors.map((b) => {
                      const expanded = expandedCardId === b.id;
                      return (
                        <div key={b.id} className={`rg-card${expanded ? " expanded" : ""}`} draggable
                          onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "behavior", id: b.id })); }}>
                          <button type="button" className="rg-card-head" aria-expanded={expanded}
                            onClick={() => { setExpandedCardId((cur) => cur === b.id ? null : b.id); setEditingPoolId(null); }}>
                            <span className="rg-card-title">
                              <span className="rg-grip"><Grip /></span>
                              <span>{b.name}</span>
                            </span>
                            <span className="rg-card-chevron"><IconChevronDown /></span>
                            {!expanded && <span className="rg-card-preview">{b.description || "点击补充选择此行为的条件"}</span>}
                          </button>
                          {expanded && (
                            <div className="rg-card-body">
                              <label className="rg-field-col">
                                <span>行为名称（全局同步）</span>
                                <input className="field" defaultValue={b.name} key={`cn-${b.id}-${b.name}`}
                                  onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== b.name && updateBehavior(b.id, { name: e.target.value.trim() })} />
                              </label>
                              <label className="rg-field-col">
                                <span>边界说明（主控与子会话共用）</span>
                                <textarea className="field" rows={2} defaultValue={b.description} key={`cd-${b.id}-${b.description}`}
                                  onBlur={(e) => e.target.value.trim() !== b.description && updateBehavior(b.id, { description: e.target.value.trim() })} />
                              </label>
                              <div className="rg-card-actions">
                                <button type="button" className="btn-ghost small" onClick={() => assignBehavior(group, b.id, "pool")}>移回公用行为池</button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    }) : <div className="rg-empty-drop">拖入公用行为，或从下方选择</div>}
                  </div>

                  {pickerLaneId === lane.id ? (
                    <div className="rg-picker">
                      <div className="rg-picker-head">
                        <span>从公用行为池选择（剩余 {unassigned.length} 项）</span>
                        <button type="button" className="btn-ghost small" aria-label="收起行为选择" onClick={() => setPickerLaneId(null)}><IconX /></button>
                      </div>
                      {unassigned.length ? unassigned.map((b) => (
                        <button key={b.id} type="button" className="rg-picker-item" onClick={() => assignBehavior(group, b.id, lane.id)}>
                          <span className="rg-picker-name">{b.name}</span>
                          <span className="rg-picker-desc">{b.description}</span>
                        </button>
                      )) : (
                        <div className="rg-empty-drop">
                          行为池已全部分配完毕，请在顶部「公用行为池」新建行为。
                        </div>
                      )}
                    </div>
                  ) : (
                    <button type="button" className="btn-ghost small" onClick={() => setPickerLaneId(lane.id)}><IconPlus />从行为池添加</button>
                  )}
                </article>
              );
            })}

            <article className={`rg-lane rg-bot-lane${dragOverTarget === BOT_TARGET ? " drag-over" : ""}`} aria-label="交给 Bot" data-testid="rg-bot-lane"
              onDragOver={(e) => { e.preventDefault(); setDragOverTarget(BOT_TARGET); }}
              onDragLeave={(e) => { if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragOverTarget((t) => (t === BOT_TARGET ? null : t)); }}
              onDrop={(e) => handleDrop(e, group, BOT_TARGET)}>
              <div className="rg-lane-head">
                <h4 className="rg-bot-lane-title"><span className="rg-grip"><Grip /></span>交给 Bot <span className="rg-tag">{group.botRoutes?.length ?? 0} 条路线</span></h4>
                <p className="rg-hint">这类活由 Bot 持卡，用它自己的模型。主控要换人或不用 Bot，必须写理由。兜底只能放在模型列。</p>
              </div>
              <div className="rg-cards">
                {(group.botRoutes ?? []).map((route) => {
                  const b = config.behaviors.find((x) => x.id === route.behaviorId);
                  if (!b) return null;
                  const bot = bots.find((x) => x.id === route.botId);
                  const issue = routeBotIssue(bot, allProfiles);
                  const model = bot ? bot.model ?? shortModel(allProfiles.find((p) => p.id === bot.profileId)) : "";
                  return (
                    <div key={b.id} className="rg-card rg-bot-row" data-unavailable={issue ? "" : undefined} data-testid="rg-bot-route" draggable title={issue ? `${issue}，派工会失败` : b.description}
                      onDragStart={(e) => { e.stopPropagation(); e.dataTransfer.setData("text/plain", JSON.stringify({ kind: "behavior", id: b.id })); }}>
                      <div className="rg-bot-top">
                        <span className="rg-grip"><Grip /></span>
                        <span className="rg-card-title">{b.name}</span>
                        <span className="rg-bot-arrow" aria-hidden="true">→</span>
                        {bot && <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={18} />}
                        <span className="rg-bot-name">{bot?.name ?? "已删除的 Bot"}</span>
                        {model && <span className="rg-bot-model">· {model}</span>}
                      </div>
                      <div className="rg-bot-bottom">
                        <select className="field rg-bot-select" aria-label={`「${b.name}」交给哪个 Bot`} value={route.botId} onChange={(e) => setRouteBot(group, b.id, e.target.value)}>
                          {!bot && <option value={route.botId}>已删除的 Bot</option>}
                          {bots.map((x) => {
                            const why = routeBotIssue(x, allProfiles);
                            return <option key={x.id} value={x.id}>{why ? `${x.name}（${why.replace(/^Bot /, "")}）` : x.name}</option>;
                          })}
                        </select>
                        <button type="button" className="btn-ghost small" onClick={() => assignBehavior(group, b.id, "pool")}>移回公用行为池</button>
                      </div>
                      {issue && <span className="rg-bot-unavailable" role="note">{issue}，派工会失败</span>}
                    </div>
                  );
                })}
                {!group.botRoutes?.length && <div className="rg-empty-drop">{bots.length ? "把公用行为或模型列里的行为拖到这里" : "还没有 Bot，先在 Bot 页新建"}</div>}
              </div>
            </article>
          </RoutingCanvas>
        </section>
      )}

      <div className="rg-save-status" role="status">{saving ? "保存中…" : notice}</div>

      {/* 工程同款 ModelDrawer 弹窗 */}
      {group && dialogLane && (
        <dialog className="rg-modal" ref={showModelDialog} aria-labelledby="rg-model-dialog-title" closedby="any"
          onKeyDown={(e) => e.stopPropagation()}
          onClose={(e) => { if (!e.currentTarget.open) setModelDialogLaneId(null); }}>
          <div className="rg-modal-content">
            <div className="rg-modal-head">
              <h3 id="rg-model-dialog-title">选择模型</h3>
              <button type="button" className="btn-ghost small" aria-label="关闭模型选择" onClick={() => setModelDialogLaneId(null)}><IconX /></button>
            </div>
            <ModelDrawer
              profiles={pickable(allProfiles, dialogLane.profileId)}
              choices={choices}
              pick={{ profileId: dialogLane.profileId, model: dialogLane.model }}
              onPick={(next, isDefault) => {
                updateGroup(group.id, (cur) => ({
                  ...cur,
                  lanes: cur.lanes.map((l) => l.id === dialogLane.id
                    ? { ...l, profileId: next.profileId, model: isDefault ? null : next.model, effort: null, fast: null }
                    : l),
                }), "已更换模型");
                setModelDialogLaneId(null);
              }}
            />
          </div>
        </dialog>
      )}
    </div>
  );
}
