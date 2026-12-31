import { movableDialog } from "../lib/dialogMove.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, Blocks, Bug, ChevronDown, CircleDot, ClipboardCheck, CodeXml, Ellipsis, Files, FileSearch, Gauge, GitPullRequest, Inbox, LibraryBig, PanelsTopLeft, Plus, Sparkles, Star } from "lucide-react";
import {
  DEFAULT_ROUTING_BEHAVIORS,
  ROUTING_NAME_MAX,
  ROUTING_PROMPT_MAX,
  supportsIsolatedReply,
  type ModelProfile,
  type ProfileChoices,
  type RoutingBehavior,
  type RoutingBotRoute,
  type RoutingConfig,
  type RoutingGroup,
  type RoutingLane,
  type StudioBot,
  type StudioSettings,
} from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useFreshModels, effortLabel, modelName, useChoicesFor } from "../lib/choices.js";
import { pickable } from "../lib/profiles.js";
import { botProfiles, useBots } from "../bots/roster.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useProfiles } from "../lib/balance.js";
import { FastToggle, Mark } from "../chat/pickers.js";
import { EffortPicker } from "../chat/EffortPicker.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { IconX } from "../chat/icons.js";
import { SettingsPageActions } from "./PageActions.js";
import { behaviorKey } from "./routingLayout.js";
import { RoutingCanvas, type CanvasItem } from "./RoutingCanvas.js";
import "./routing-groups.css";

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

const BOT_TARGET = "bots";
const palette = ["lime", "blue", "orange", "violet", "pink", "aqua"];
const behaviorIcons: Record<string, typeof CodeXml> = {
  code: CodeXml, refactor: Files, review: GitPullRequest, plan: Blocks, debug: Bug, quick: FileSearch,
  ui: PanelsTopLeft, test: ClipboardCheck, perf: Gauge,
};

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
  const detach = movableDialog(dialog);
  return () => { detach?.(); dialog.close(); };
}

function Panel({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  return <dialog className="rg-modal rg-panel" ref={showModelDialog} aria-label={title} closedby="any"
    onKeyDown={e => e.stopPropagation()} onClose={e => { if (!e.currentTarget.open) close(); }}>
    <div data-dialog-grip="" className="rg-modal-head">
      <h3>{title}</h3>
      <button type="button" className="btn-ghost small" aria-label="关闭" onClick={close}><IconX /></button>
    </div>
    <div className="rg-panel-body">{children}</div>
  </dialog>;
}

function modelInfo(profileId: string, modelId: string | null | undefined, effort: string | null | undefined,
  profiles: readonly ModelProfile[], choices: ReadonlyMap<string, ProfileChoices | null>) {
  const profile = profiles.find(p => p.id === profileId);
  const catalog = choices.get(profileId);
  const models = catalog?.models ?? [];
  const model = modelId ? models.find(m => m.id === modelId) : models.find(m => m.isDefault) ?? models[0];
  const title = modelName(model) ?? modelId ?? profile?.label ?? "默认型号";
  const channel = !profile || profile.unavailable ? (profile?.label ?? profileId) + "（不可用）" : profile.label;
  const unsupported = model && !catalog?.effortsPending && !model.efforts.length;
  const level = unsupported ? "不支持" : effort ? effortLabel(effort) : model?.defaultEffort ? "默认 · " + effortLabel(model.defaultEffort) : "默认";
  return { profile, catalog, model, title, channel, level };
}

function ModelSummary({ info }: { info: ReturnType<typeof modelInfo> }) {
  return <span className="rg-summary" title={info.channel}>
    <Mark profile={info.profile} small /><span>{info.title}</span><small>思考 {info.level}</small>
  </span>;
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
  const [panel, setPanel] = useState<"groups" | "pool" | "help" | null>(null);
  const [optionsId, setOptionsId] = useState<string | null>(null);
  const [pickerLaneId, setPickerLaneId] = useState<string | null>(null);
  const [modelDialogLaneId, setModelDialogLaneId] = useState<string | null>(null);

  const [aiOpen, setAiOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState(AI_PRESETS[0]!.prompt);
  const [aiMode, setAiMode] = useState<"new" | "overwrite">("new");
  const [aiProfileId, setAiProfileId] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [undoSnapshot, setUndoSnapshot] = useState<{ before: RoutingConfig; after: RoutingConfig } | null>(null);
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
    setPanel(null);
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
    setPanel(null);
    setSelectedGroupId(null);
  }

  function addBehaviorInPool() {
    const id = uid("beh");
    const idx = config.behaviors.length + 1;
    const item: RoutingBehavior = { id, key: `route_${idx}`, name: `新行为 ${idx}`, description: "填写选择这条路线的条件" };
    commit((cur) => ({ ...cur, behaviors: [...cur.behaviors, item] }), "已新建公用行为");
    setEditingPoolId(id);
    setPanel(null);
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
    setEditingPoolId(null);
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
    }), "已添加模型");
    setModelDialogLaneId(id);
  }

  function removeLane(g: RoutingGroup, laneId: string) {
    if (g.lanes.length <= 1) { flash("至少保留 1 个模型"); return; }
    updateGroup(g.id, (cur) => {
      const lanes = cur.lanes.filter((l) => l.id !== laneId);
      if (lanes.length && !lanes.some((l) => l.isFallback)) lanes[0] = { ...lanes[0]!, isFallback: true };
      return { ...cur, lanes };
    }, "已移除模型，行为已退回公用行为池");
    setOptionsId(null);
  }

  function setFallback(g: RoutingGroup, laneId: string) {
    updateGroup(g.id, (cur) => ({
      ...cur,
      lanes: cur.lanes.map((l) => ({ ...l, isFallback: l.id === laneId })),
    }), "已更新兜底模型");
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
    setEditingPoolId(null);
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
    }, "已调整备用顺位");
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

  const editing = config.behaviors.find(b => b.id === editingPoolId);
  const options = group?.lanes.find(l => l.id === optionsId);
  const dialogLane = group?.lanes.find(l => l.id === modelDialogLaneId);
  const routes = group?.botRoutes ?? [];
  const routeFor = (id: string) => routes.find(r => r.behaviorId === id);
  const owner = (id: string) => group?.lanes.find(l => l.behaviorIds.includes(id))?.id ?? (routeFor(id) ? BOT_TARGET : "pool");
  const unassigned = config.behaviors.filter(b => owner(b.id) === "pool");
  const tone = (id: string) => {
    const index = group?.lanes.findIndex(l => l.id === id) ?? -1;
    return index < 0 ? "neutral" : palette[index % palette.length]!;
  };
  const infoFor = (l: RoutingLane) => modelInfo(l.profileId, l.model, l.effort, allProfiles, choices);
  const botInfo = (b: StudioBot) => modelInfo(b.profileId, b.model, b.effort, allProfiles, choices);
  const errorMessage = error && <div className="form-error" role="alert">{error}</div>;

  function botRoute(route: RoutingBotRoute) {
    const bot = bots.find(b => b.id === route.botId);
    const issue = routeBotIssue(bot, allProfiles);
    return <button type="button" key={route.behaviorId} data-testid="rg-bot-route" className="rg-bot-row" data-unavailable={issue ? "" : undefined}
      onClick={() => setEditingPoolId(route.behaviorId)}>
      <span className="rg-bot-name">
        <BotAvatar botId={null} name={bot?.name ?? ""} avatar={bot?.avatar} size={20} />{bot?.name ?? "已删除的 Bot"}
        <small>{config.behaviors.find(b => b.id === route.behaviorId)?.name}</small>
      </span>
      {bot && <ModelSummary info={botInfo(bot)} />}
      {issue && <span className="rg-warning">{issue}，派工会失败</span>}
    </button>;
  }

  function laneNode(g: RoutingGroup, lane: RoutingLane): CanvasItem {
    const { profile, catalog, model, title, channel, level } = infoFor(lane);
    const patch = (changes: Partial<RoutingLane>) => updateGroup(g.id, cur => ({
      ...cur, lanes: cur.lanes.map(l => l.id === lane.id ? { ...l, ...changes } : l),
    }));
    const fast = <FastToggle fast={model?.fast} value={lane.fast ?? catalog?.defaultFast} onChange={value => patch({ fast: value })} iconOnly />;
    return { id: lane.id, kind: "model", tone: tone(lane.id), content: (
      <article className="rg-lane" aria-label={`${channel} · ${title} · 思考 ${level}`}>
        <div className="rg-lane-top">
          <span className="rg-grip" title="拖动模型卡"><Mark profile={profile} /></span>
          <div className="rg-identity">
            <button type="button" className="rg-model-btn" aria-haspopup="dialog" title={`${channel} · ${title} · 思考 ${level}，点击更换模型`}
              onClick={() => setModelDialogLaneId(lane.id)}>{title}</button>
            <div className="rg-controls">
              {model?.efforts.length ? <>
                <span className="rg-signal" data-level={lane.effort ?? model.defaultEffort} aria-hidden="true"><i /><i /><i /></span>
                <span className="rg-level">{!lane.effort && model.defaultEffort ? "默认" : "思考"}</span>
                <EffortPicker key={`${lane.id}/${lane.profileId}/${model.id}`} isGpt={profile?.runtime === "codex"} continuous={settings?.modelPrefs?.[lane.profileId]?.continuousMode === true}
                  efforts={model.efforts} value={lane.effort ?? null} fallback={model.defaultEffort} modelLabel={title} fastControl={fast}
                  onChange={effort => patch({ effort })} onOpen={() => {}} onModel={() => setModelDialogLaneId(lane.id)} />
              </> : <span className="rg-level">思考 {level}</span>}
              {fast}
            </div>
          </div>
          <button type="button" className="rg-icon" title={`模型设置 · ${channel}`} aria-label="模型设置" onClick={() => setOptionsId(lane.id)}><Ellipsis /></button>
        </div>
        {(!profile || profile.unavailable) && <div className="rg-warning">{channel}</div>}
        <div className="rg-foot">
          <label className="rg-order" title="兜底模型不可用时，按顺位选择可用模型">顺位
            <select aria-label={`${title} 的备用顺位`} value={lane.id} onChange={e => reorderLane(g, lane.id, e.target.value)}>
              {g.lanes.map((item, i) => <option key={item.id} value={item.id}>{i + 1}</option>)}
            </select>
          </label>
          {lane.isFallback && <span className="rg-default" title="默认兜底"><Star size={13} fill="currentColor" />兜底</span>}
          <button type="button" title="分配行为" onClick={() => setPickerLaneId(lane.id)}><Plus size={14} />{lane.behaviorIds.length} 项行为</button>
        </div>
      </article>
    ) };
  }

  const items: CanvasItem[] = group ? group.lanes.map(l => laneNode(group, l)) : [];
  items.push({ id: "pool", kind: "pool", tone: "neutral", content: (
    <article className="rg-lane rg-small">
      <div className="rg-lane-top"><Inbox /><b>未分配</b><span>{unassigned.length}</span>
        <button type="button" className="rg-icon" aria-label="新建公用行为" title="新建公用行为" onClick={addBehaviorInPool}><Plus /></button>
      </div>
    </article>
  ) }, { id: BOT_TARGET, kind: "bot", tone: "neutral", content: (
    <article className="rg-lane rg-small" data-testid="rg-bot-lane">
      <div className="rg-lane-top" title="仅主控任务可交给 Bot，使用它自己的模型">
        <Bot /><b>交给 Bot</b><span>{routes.length}</span>
        <button type="button" className="rg-icon" aria-label="添加 Bot 行为" title="添加 Bot 行为" onClick={() => setPickerLaneId(BOT_TARGET)}><Plus /></button>
      </div>
      {routes.map(botRoute)}
    </article>
  ) });
  for (const b of config.behaviors) {
    const target = owner(b.id);
    const Icon = Object.hasOwn(behaviorIcons, b.key) ? behaviorIcons[b.key]! : CircleDot;
    items.push({ id: behaviorKey(b.id), kind: "behavior", behaviorId: b.id, target, tone: tone(target), content: (
      <button type="button" className={`rg-behavior${target === "pool" ? " rg-pool-chip" : ""}`} title={`${b.name}\n${b.description || "点击补充选择条件"}`}
        data-behavior={b.id} aria-haspopup="dialog" onClick={() => setEditingPoolId(b.id)}>
        <Icon size={16} /><span>{b.name}</span>
      </button>
    ) });
  }

  return (
    <div className="rg-page" data-expanded={wide && !!group}>
      <SettingsPageActions>
        <div className="rg-header">
          <button type="button" className="rg-group" aria-label="切换或管理派工组" title={group?.name ?? "新建分组"} onClick={() => setPanel("groups")}>
            <span>{group?.name ?? "派工组"}</span><ChevronDown size={15} />
          </button>
          {undoSnapshot && <button type="button" onClick={undoAi}>撤销 AI 生成</button>}
          <button type="button" title="公用行为池" aria-label="公用行为池" onClick={() => setPanel("pool")}><LibraryBig /><span>行为池</span></button>
          <button type="button" title="AI 生成配置" aria-label="AI 生成配置" onClick={() => setAiOpen(true)}><Sparkles /><span>AI 生成</span></button>
          {group && <button type="button" className="rg-add" onClick={() => addLane(group)} title="添加模型" aria-label="添加模型"><Plus /><span>添加模型</span></button>}
        </div>
      </SettingsPageActions>
      {!aiOpen && !editing && !pickerLaneId && !panel && errorMessage}
      {group ? <RoutingCanvas key={group.id} groupId={group.id} items={items} wide={wide} toggle={() => setWide(!wide)}
        assign={(id, target) => assignBehavior(group, id, target)} help={() => setPanel("help")} /> :
        <div className="rg-empty-group">
          <h3>还没有派工组</h3>
          <p>新建分组或用 AI 生成配置后，即可在主控任务和子会话中使用。</p>
          <button type="button" className="btn-primary small" onClick={createGroup}>新建分组</button>
        </div>}
      <div className="rg-save-status" role="status">{saving ? "保存中…" : notice}</div>

      {panel === "help" && <Panel title="画布操作" close={() => setPanel(null)}>
        <p>拖动模型、行为和 Bot 卡片调整位置。左键框选，按住 Shift 加选。滚轮缩放，按住中键或空格拖动画布。</p>
        <p>将单个行为拖到模型、Bot 或「未分配」上更改去向。也可以点击行为选择去向。移动和撤销布局不改变分工。</p>
        <p>主控任务与子会话共用模型、思考强度和 Fast。输入 @ 选择派工组，未指定时使用默认组。只有主控任务可把行为交给 Bot。</p>
        <p>未匹配行为时由兜底模型处理。兜底模型不可用时按顺位选择。</p>
      </Panel>}

      {panel === "groups" && <Panel title="派工组" close={() => setPanel(null)}>
        {errorMessage}
        {config.groups.map(g => <button type="button" key={g.id} className="rg-choice rg-pill" aria-pressed={g.id === group?.id}
          onClick={() => { setSelectedGroupId(g.id); setPanel(null); }}>
          <span>{g.name}</span><small>{g.id === config.defaultGroupId ? "全局默认" : g.lanes.length + " 个模型"}</small>
        </button>)}
        <button type="button" className="btn-ghost small" onClick={createGroup}><Plus size={15} />新建分组</button>
        {group && <>
          <label>当前分组名称<input className="field" defaultValue={group.name} maxLength={ROUTING_NAME_MAX} key={group.id + group.name}
            onBlur={e => renameGroup(group, e.target.value)} /></label>
          <div className="rg-ops">
            {config.defaultGroupId !== group.id && <button type="button" className="btn-ghost small" onClick={() => commit(cur => ({ ...cur, defaultGroupId: group.id }), "已设为全局默认组")}>设为默认</button>}
            <button type="button" className="btn-ghost small soft-danger" onClick={() => { if (window.confirm(`删除派工组「${group.name}」？公用行为将保留。`)) deleteGroup(group); }}>删除此分组</button>
          </div>
        </>}
      </Panel>}

      {options && group && <Panel title="模型设置" close={() => setOptionsId(null)}>
        <ModelSummary info={infoFor(options)} />
        <p>渠道 · {infoFor(options).channel}</p>
        <button type="button" className="rg-choice" onClick={() => { setOptionsId(null); setModelDialogLaneId(options.id); }}>更换模型</button>
        {options.isFallback ? <p>当前模型负责默认兜底。</p> :
          <button type="button" className="rg-choice" onClick={() => { setFallback(group, options.id); setOptionsId(null); }}>设为兜底</button>}
        <button type="button" className="btn-ghost small soft-danger" disabled={group.lanes.length < 2} onClick={() => removeLane(group, options.id)}>移除模型，退回所分配的行为</button>
      </Panel>}

      {(panel === "pool" || pickerLaneId) && <Panel title={pickerLaneId ? "分配行为" : "公用行为池"} close={() => { setPanel(null); setPickerLaneId(null); }}>
        {errorMessage}
        {pickerLaneId === BOT_TARGET && <p>主控派工时，Bot 使用自己的模型持卡执行。更换持卡人需要说明理由。Bot 不能兜底。</p>}
        {!pickerLaneId && <p>各分组共享行为名称和选择条件。当前组还有 {unassigned.length} 项未分配。</p>}
        {config.behaviors.map(b => {
          const current = owner(b.id);
          const l = group?.lanes.find(x => x.id === current);
          return <button type="button" className="rg-choice" key={b.id} aria-pressed={current === pickerLaneId}
            onClick={() => {
              if (pickerLaneId && group) {
                if (current !== pickerLaneId) assignBehavior(group, b.id, pickerLaneId);
                else setPickerLaneId(null);
              } else { setPanel(null); setEditingPoolId(b.id); }
            }}>
            <span>{b.name}<small>{b.description}</small></span>
            <small>{l ? "顺位 " + (group!.lanes.indexOf(l) + 1) : current === BOT_TARGET ? "交给 Bot" : "未分配"}</small>
          </button>;
        })}
        <button type="button" className="btn-ghost small" onClick={() => { setPickerLaneId(null); addBehaviorInPool(); }}><Plus size={15} />新建公用行为</button>
      </Panel>}

      {editing && <Panel title="公用行为" close={() => setEditingPoolId(null)}>
        {errorMessage}
        <label>行为名称（全局同步）<input className="field" defaultValue={editing.name} key={editing.id} maxLength={ROUTING_NAME_MAX}
          onBlur={e => { const name = e.target.value.trim(); if (name && name !== editing.name) updateBehavior(editing.id, { name }); else e.target.value = editing.name; }} /></label>
        <label>边界说明（主控与子会话共用）<textarea className="field" defaultValue={editing.description} rows={3}
          onBlur={e => { const description = e.target.value.trim(); if (description !== editing.description) updateBehavior(editing.id, { description }); }} /></label>
        {group && <>
          <div className="rg-hint">分配给</div>
          {group.lanes.map((l, i) => <button type="button" className="rg-choice" key={l.id} aria-pressed={owner(editing.id) === l.id}
            onClick={() => { if (owner(editing.id) !== l.id) assignBehavior(group, editing.id, l.id); }}>
            <small>顺位 {i + 1}</small><ModelSummary info={infoFor(l)} />{l.isFallback && <Star size={14} />}
          </button>)}
          <button type="button" className="rg-choice" aria-pressed={owner(editing.id) === BOT_TARGET}
            onClick={() => { if (!routeFor(editing.id)) assignBehavior(group, editing.id, BOT_TARGET); }}><Bot size={17} />交给 Bot<small>仅用于主控任务</small></button>
          {routeFor(editing.id) && <div className="rg-bots" role="group" aria-label={`「${editing.name}」交给哪个 Bot`}>
            {bots.map(bot => <button type="button" key={bot.id} className="rg-choice" aria-pressed={routeFor(editing.id)?.botId === bot.id}
              onClick={() => setRouteBot(group, editing.id, bot.id)}>
              <BotAvatar botId={null} name={bot.name} avatar={bot.avatar} size={22} />{bot.name}
              {routeBotIssue(bot, allProfiles) && <span className="rg-warning">{routeBotIssue(bot, allProfiles)}</span>}
              <ModelSummary info={botInfo(bot)} />
            </button>)}
          </div>}
          {owner(editing.id) !== "pool" && <button type="button" className="rg-choice" onClick={() => assignBehavior(group, editing.id, "pool")}><Inbox size={17} />移回公用行为池</button>}
        </>}
        <button type="button" className="btn-ghost small soft-danger" onClick={() => deleteBehaviorGlobal(editing)}>从所有分组删除行为</button>
      </Panel>}

      {aiOpen && <Panel title="生成派工配置" close={() => setAiOpen(false)}>
        {errorMessage}
        <div className="rg-ai-panel" aria-busy={aiBusy}>
          <label className="rg-ai-generator">
            <span>生成渠道</span>
            <select className="field" value={aiProfile?.id ?? ""} disabled={aiBusy || !aiProfiles.length} onChange={(e) => setAiProfileId(e.target.value)}>
              {!aiProfiles.length && <option value="">暂无可用的 Codex 或 Claude 渠道</option>}
              {aiProfiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
            </select>
          </label>
          {aiProfile && <ModelSummary info={modelInfo(aiProfile.id, null, null, allProfiles, choices)} />}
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
      </Panel>}

      {/* 工程同款 ModelDrawer 弹窗 */}
      {group && dialogLane && (
        <dialog className="rg-modal" ref={showModelDialog} aria-labelledby="rg-model-dialog-title" closedby="any"
          onKeyDown={(e) => e.stopPropagation()}
          onClose={(e) => { if (!e.currentTarget.open) setModelDialogLaneId(null); }}>
          <div className="rg-modal-content">
            <div data-dialog-grip="" className="rg-modal-head">
              <h3 id="rg-model-dialog-title">选择模型</h3>
              <button type="button" className="btn-ghost small" aria-label="关闭模型选择" onClick={() => setModelDialogLaneId(null)}><IconX /></button>
            </div>
            <ModelDrawer showEffort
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
