import { TEAM_BOARD_BADGE_KEY, TEAM_TASKS_ENABLED_KEY } from "../../store/work-order-keys.js";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PLANE_WORKTREE_RETENTION_DAYS, parseRemoteProfileId, AUTO_COMPACT_MAX, AUTO_COMPACT_MIN, MAX_PROJECT_GROUPS, MAX_QUICK_MODELS, OPTIONAL_FEATURES, EXPERIMENTAL_FEATURES, normalizeTeamBoardBadge, validateTeamBoardBadgeInput, type TeamBoardBadgeSettings, type ExperimentalFeature, type ProjectGroup, type TopicGroup, type QuickModel, type AccountUsage, type CredentialStatus, type OptionalFeature, type ProfileChoices, type SessionPreset, type Id, type QuotaDisplay, type StudioSettings, type RoutingConfig, type RoutingGenerateInput, type RoutingGenerateResult } from "@amo-studio/protocol";
import { MAX_ROUTING_GROUPS, MAX_SUBAGENT_LIMIT, ROUTING_PROMPT_MAX, supportsIsolatedReply } from "@amo-studio/protocol";
import { readLeadPolicy, saveLeadPolicy } from "../../store/lead-policy.js";
import { executionPolicyRevision, readExecutionPolicy } from "../../store/execution-policy.js";
import { EXECUTION_PLAN_MODE_KEY, isExecutionPlanMode, readExecutionPlanMode } from "../../core/plan-guidance.js";
import { SUBAGENT_LIMIT_KEY, SUBAGENT_MODE_KEY, isSubagentLimit, isSubagentMode, readSubagentLimit, readSubagentMode } from "../../core/subagent-mode.js";
import { checkRoutingConfig, enabledRouteBots, readRoutingConfig, routeBot, ROUTING_CONFIG_KEY } from "./routing.js";
import { generateRoutingGroup } from "./routing-ai.js";
import { generateSkinConfig } from "./skin-ai.js";
import { localClaudeHome, localClaudeSignedIn } from "../../runtime/claude/claude-login.js";
import { readAutoCompact, readAutoCompactProfiles, writeAutoCompact, writeAutoCompactProfiles } from "../../runtime/compact.js";
import { readShellHelp, SHELL_HELP_KEY } from "../../runtime/agent-env.js";
import { DSH_CHECK_KEY, DSH_KEY_CREDENTIAL } from "../../runtime/dsh/install.js";
import { applyModelPrefs, readModelPrefs, writeModelPrefs } from "../../core/model-prefs.js";
import { newId } from "../../store/store.js";
import type { CredentialStore } from "../../runtime/credentials.js";
import { HostError, sessionOptions, boundedText, PRESETS_KEY, MAX_PRESETS, WRITABLE_CREDENTIALS, DISABLED_FEATURES_KEY, EXPERIMENTAL_FEATURES_KEY, QUOTA_DISPLAY_KEY, QUICK_MODELS_KEY, PROJECT_GROUPS_KEY, TOPIC_GROUPS_KEY } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";
import { checkNetwork, readNetwork, NETWORK_KEY } from "../../runtime/network.js";
import { inTurn, type TaskPlanExecutionPermission } from "@amo-studio/protocol";
import { dispatchPermissionId, supportsDispatchPermission } from "../../runtime/permissions.js";
import { PLANE_WORKTREE_RETENTION_KEY, planeWorktreeRetentionDays, UNITY_FRAME_RETENTION_KEY, unityFrameRetentionDays } from "../../store/retention.js";
import { assertWorktreeSettingsCurrent, readWorktreeSettings, writeWorktreeSettings } from "../checkout/settings.js";
import { BOTS_ENABLED_KEY, CONFIRM_BOT_HOME_RESET_KEY, botsEnabled } from "../botdata/data.js";

function presetOptions(input: unknown) {
  const { model, effort, fast } = sessionOptions(input);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(fast !== undefined ? { fast } : {}) };
}

/** Studio settings, 常用预设, model credentials, model choices and subscription usage. */
export class ConfigFeature extends Feature<"claudeAccounts" | "scratchpad" | "channels"> {
  internalPlugins?: () => StudioSettings["internalPlugins"];
  orderVerification?: { pending(): boolean; resume(): void };
  externalPlugins?: () => StudioSettings["externalPlugins"];
  /** Explicit user action only: discard idle Codex servers so their next start reads the saved network choice. */
  async applyNetwork(): Promise<{ ok: boolean }> {
    const ids = this.profiles.filter((p) => p.runtime === "codex").map((p) => p.id);
    if (this.store.listSessions().some((s) => ids.includes(s.profileId) && (inTurn(s.status) || s.writer === "terminal-handoff" || s.writer === "terminal-shared"))) throw new HostError("conflict", "Codex 还有运行中或交给终端的会话，请结束后再应用");
    if (!this.options.restartProfileServer) return { ok: true };
    for (const id of ids) if (!(await this.options.restartProfileServer(id))) throw new HostError("conflict", "Codex 有会话正在运行，请结束后再应用");
    return { ok: true };
  }
  /**
   * Every change of the Claude accounts (a sign-in's progress included) reaches the windows with the settings. Here
   * rather than in ClaudeAccountsFeature since 2026-11-06 (plans/host-structure.md 8c): the settings are this
   * feature's, and claudeAccounts no longer needs config back. Still once the Host is built (a microtask, as there).
   */
  watchClaudeAccounts(): () => void {
    let stopped = false, unsubscribe: (() => void) | undefined;
    queueMicrotask(() => {
      if (!stopped) unsubscribe = this.f.claudeAccounts.accounts.onChange(() => this.publish({ type: "settings.updated", settings: this.settings() }));
    });
    return () => { stopped = true; unsubscribe?.(); };
  }

  settings(): StudioSettings {
    const dir = this.options.localClaudeHome ?? localClaudeHome();
    return {
      commonWorkspace: this.commonWorkspace(),
      presets: this.presets(),
      disabledFeatures: this.disabledFeatures(),
      modules: this.host.modules,
      internalPlugins: this.internalPlugins?.(),
      externalPlugins: this.externalPlugins?.(),
      teamTasksEnabled: this.host.teamTasksEnabled(),
      ...(this.host.hasTeamPlatform ? { teamBoardBadge: this.teamBoardBadge(), planeWorktreeRetentionDays: planeWorktreeRetentionDays(this.store) } : {}),
      ...(this.host.modules.unity ? { unityFrameRetentionDays: unityFrameRetentionDays(this.store) } : {}),
      worktrees: readWorktreeSettings(this.store),
      botsEnabled: botsEnabled(this.store),
      confirmBotHomeReset: this.store.getKv(CONFIRM_BOT_HOME_RESET_KEY)?.value !== "0",
      experimentalFeatures: this.experimentalFeatures(),
      leadTrees: true,
      leadBranches: true,
      planeIntakeBranches: true,
      devUiDir: this.devUiDir(),
      shellHelp: this.shellHelp(),
      executionPlanMode: readExecutionPlanMode(this.store),
      subagentMode: readSubagentMode(this.store),
      subagentLimit: readSubagentLimit(this.store),
      network: readNetwork(this.store),
      scratchpadShortcut: this.f.scratchpad.shortcut(),
      scratchpadSafeNewlines: this.f.scratchpad.safeNewlines(),
      autoCompactTokens: readAutoCompact(this.store),
      autoCompactProfiles: readAutoCompactProfiles(this.store),
      claudeLocal: { dir, signedIn: localClaudeSignedIn(dir) },
      claudeAccounts: this.f.claudeAccounts.state(),
      modelPrefs: readModelPrefs(this.store),
      quotaDisplay: this.quotaDisplay(),
      quickModels: this.quickModels(),
      projectGroups: this.projectGroups(),
      topicGroups: this.topicGroups(),
      routingConfig: this.routingConfig(),
      leadFilePolicy: readLeadPolicy(this.store),
      executionPolicy: readExecutionPolicy(this.store),
      executionPolicyRevision: executionPolicyRevision(this.store),
    };
  }

  /** 左栏团队任务数字角标设置。 */
  teamBoardBadge(): TeamBoardBadgeSettings {
    const raw = this.store.getKv(TEAM_BOARD_BADGE_KEY)?.value;
    if (!raw) return normalizeTeamBoardBadge(undefined);
    try { return normalizeTeamBoardBadge(JSON.parse(raw)); }
    catch { return normalizeTeamBoardBadge(undefined); }
  }

  /** 设置 → 主控派工组: shared behavior pool & lead routing groups. */
  routingConfig(): RoutingConfig {
    return readRoutingConfig(this.store.getKv(ROUTING_CONFIG_KEY)?.value);
  }

  /** Generate a group with one isolated model reply. The settings page applies the validated result. */
  async generateRouting(raw: unknown): Promise<RoutingGenerateResult> {
    const input = raw && typeof raw === "object" ? (raw as Partial<RoutingGenerateInput>) : {};
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!prompt || prompt.length > ROUTING_PROMPT_MAX) throw new HostError("bad_request", `请输入分工要求，最多 ${ROUTING_PROMPT_MAX} 字。`);
    const config = this.routingConfig();
    const target = input.mode === "overwrite" ? config.groups.find((group) => group.id === input.groupId) : undefined;
    if (input.mode === "overwrite" && !target) throw new HostError("bad_request", "要覆盖的派工组已不存在。");
    if (!target && config.groups.length >= MAX_ROUTING_GROUPS) throw new HostError("bad_request", `派工组已达 ${MAX_ROUTING_GROUPS} 个，请选择覆盖现有组。`);
    const usable = this.profiles.filter((p) => !p.hidden && !p.unavailable && !parseRemoteProfileId(p.id) && p.runtime !== "remote");
    const generator = usable.find((p) => supportsIsolatedReply(p.runtime) && (input.profileId === undefined || p.id === input.profileId));
    const replyOnly = this.runtime.replyOnly?.bind(this.runtime);
    if (!generator || !replyOnly) throw new HostError("bad_request", "请选择可用的 Codex 或 Claude 渠道来生成派工组。");
    const catalogs = new Map<string, ProfileChoices>();
    await Promise.all(usable.map(async (p) => {
      try { catalogs.set(p.id, await this.choices(p.id)); }
      catch { /* Channels whose catalog cannot be read are omitted from the model's choices. */ }
    }));
    return this.wrap(() => generateRoutingGroup({ prompt, target, behaviors: config.behaviors, bots: enabledRouteBots(this.store), profiles: usable, catalogs, generator, replyOnly }));
  }

  /** Generate a custom appearance skin with one isolated model reply. */
  async generateSkin(raw: unknown) {
    const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (!prompt || prompt.length > 600) throw new HostError("bad_request", "请描述你想要的皮肤风格，最多 600 字。");
    const mode = input.mode === "refine" ? "refine" : "new";
    const currentSkin = input.currentSkin && typeof input.currentSkin === "object" ? (input.currentSkin as Record<string, unknown>) : undefined;
    const profileId = typeof input.profileId === "string" ? input.profileId : undefined;
    const usable = this.profiles.filter((p) => !p.hidden && !p.unavailable && !parseRemoteProfileId(p.id) && p.runtime !== "remote");
    const generator = usable.find((p) => supportsIsolatedReply(p.runtime) && (profileId === undefined || p.id === profileId));
    const replyOnly = this.runtime.replyOnly?.bind(this.runtime);
    if (!generator || !replyOnly) throw new HostError("bad_request", "请先配置可用的 Codex 或 Claude 渠道，再使用 AI 自动配置皮肤。");
    let catalog: ProfileChoices | undefined;
    try { catalog = await this.choices(generator.id); } catch { /* fall back to default model */ }
    return this.wrap(() => generateSkinConfig({ prompt, mode, currentSkin, generator, catalog, replyOnly }));
  }

  /**
   * 设置 → 测试功能 → 开发界面目录 (2026-11-05): the UI build the Host serves instead of the installed one, so 全景's view
   * can be tried from a worktree with a reload and no release. In memory only: a broken build is undone by restarting
   * Studio. null when off, or when the folder lost its index.html (a build halfway, the worktree removed).
   */
  devUiDir(): string | null {
    return this.devUi && existsSync(join(this.devUi, "index.html")) ? this.devUi : null;
  }
  private devUi: string | null = null;

  /** 项目分组, as saved (the UI leaves out projects that are gone or archived). */
  private projectGroups(): ProjectGroup[] {
    try {
      const v = JSON.parse(this.store.getKv(PROJECT_GROUPS_KEY)?.value ?? "[]") as unknown;
      return Array.isArray(v) ? (v as ProjectGroup[]) : [];
    } catch {
      return [];
    }
  }

  /** Checks a new list of 项目分组: known projects only, each in one group (the first that names it). */
  private checkProjectGroups(list: unknown): ProjectGroup[] {
    if (!Array.isArray(list) || list.length > MAX_PROJECT_GROUPS) throw new HostError("bad_request", `projectGroups must be a list of at most ${MAX_PROJECT_GROUPS}`);
    const taken = new Set<Id>();
    const ids = new Set<Id>();
    return list.map((g: unknown) => {
      const o = g && typeof g === "object" ? (g as Record<string, unknown>) : {};
      let id = typeof o.id === "string" && o.id ? o.id.slice(0, 64) : newId("pg");
      if (ids.has(id)) id = newId("pg");
      ids.add(id);
      const description = o.description === undefined || o.description === null || o.description === "" ? "" : boundedText(o.description, "description", 2000);
      if (o.workspaceIds !== undefined && !Array.isArray(o.workspaceIds)) throw new HostError("bad_request", "workspaceIds must be a list of project ids");
      const workspaceIds = ((o.workspaceIds as unknown[] | undefined) ?? []).filter((w): w is Id => {
        if (typeof w !== "string" || taken.has(w) || !this.store.getWorkspace(w)) return false;
        taken.add(w);
        return true;
      });
      return { id, name: boundedText(o.name, "name", 40), description, workspaceIds };
    });
  }

  /** 专题分组 (2026-10-27), as saved (the UI leaves out topics that are gone or archived). */
  private topicGroups(): TopicGroup[] {
    try {
      const v = JSON.parse(this.store.getKv(TOPIC_GROUPS_KEY)?.value ?? "[]") as unknown;
      return Array.isArray(v) ? (v as TopicGroup[]) : [];
    } catch {
      return [];
    }
  }

  /** Checks a new list of 专题分组: known topics only, each in one group (the first that names it). */
  private checkTopicGroups(list: unknown): TopicGroup[] {
    if (!Array.isArray(list) || list.length > MAX_PROJECT_GROUPS) throw new HostError("bad_request", `topicGroups must be a list of at most ${MAX_PROJECT_GROUPS}`);
    const taken = new Set<Id>();
    const ids = new Set<Id>();
    return list.map((g: unknown) => {
      const o = g && typeof g === "object" ? (g as Record<string, unknown>) : {};
      let id = typeof o.id === "string" && o.id ? o.id.slice(0, 64) : newId("tg");
      if (ids.has(id)) id = newId("tg");
      ids.add(id);
      const description = o.description === undefined || o.description === null || o.description === "" ? "" : boundedText(o.description, "description", 2000);
      if (o.topicIds !== undefined && !Array.isArray(o.topicIds)) throw new HostError("bad_request", "topicIds must be a list of topic ids");
      const topicIds = ((o.topicIds as unknown[] | undefined) ?? []).filter((t): t is Id => {
        if (typeof t !== "string" || taken.has(t) || !this.store.getTopic(t)) return false;
        taken.add(t);
        return true;
      });
      return { id, name: boundedText(o.name, "name", 40), description, topicIds };
    });
  }

  /** 设置 → 模型 → 快速选择, without profiles that are gone. */
  private quickModels(): QuickModel[] {
    try {
      const v = JSON.parse(this.store.getKv(QUICK_MODELS_KEY)?.value ?? "[]") as unknown;
      return Array.isArray(v) ? (v as QuickModel[]).filter((q) => this.profiles.some((p) => p.id === q.profileId)) : [];
    } catch {
      return [];
    }
  }

  /** 设置 → 额度: per profile, whether its quota shows at the bottom of the left column and in Focus. */
  private quotaDisplay(): Record<string, QuotaDisplay> {
    try {
      const v = JSON.parse(this.store.getKv(QUOTA_DISPLAY_KEY)?.value ?? "{}") as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, QuotaDisplay>) : {};
    } catch {
      return {};
    }
  }

  /** Optional features the person turned off (设置 → 功能). */
  disabledFeatures(): OptionalFeature[] {
    const raw = this.store.getKv(DISABLED_FEATURES_KEY)?.value;
    if (!raw) return [];
    try {
      const ids = JSON.parse(raw) as unknown;
      return Array.isArray(ids) ? OPTIONAL_FEATURES.map((f) => f.id).filter((id) => ids.includes(id)) : [];
    } catch {
      return [];
    }
  }

  /** Features still being tried out that the person turned on (设置 → 测试功能); none by default. Unknown ids are dropped. */
  experimentalFeatures(): ExperimentalFeature[] {
    const raw = this.store.getKv(EXPERIMENTAL_FEATURES_KEY)?.value;
    if (!raw) return [];
    try {
      const ids = JSON.parse(raw) as unknown;
      return Array.isArray(ids) ? EXPERIMENTAL_FEATURES.map((f) => f.id).filter((id) => ids.includes(id)) : [];
    } catch {
      return [];
    }
  }

  /** 命令行适配 (设置 → 功能, agent-env.ts): on unless turned off. */
  shellHelp(): boolean {
    return readShellHelp(this.store);
  }

  featureOn(id: OptionalFeature): boolean {
    return !this.disabledFeatures().includes(id);
  }

  /** 常用预设, without those whose profile is gone (2026-11-03: the built-in Codex DeepSeek was removed; the whole list comes back on save and would be refused). */
  private presets(): SessionPreset[] {
    const raw = this.store.getKv(PRESETS_KEY)?.value;
    if (!raw) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? (list as SessionPreset[]).filter((p) => this.profiles.some((x) => x.id === p?.profileId))
        .map(p => ({ ...p, options: presetOptions(p.options) })) : [];
    } catch {
      return [];
    }
  }

  /**
   * Moves the common space to another folder, replaces the 常用预设 list, turns optional features on or off, sets the
   * scratchpad shortcut (便签) and/or how the Claude subscription signs in (sessions started from then on).
   */
  updateSettings(input: { network?: unknown; commonDir?: unknown; devUiDir?: unknown; presets?: unknown; disabledFeatures?: unknown; experimentalFeatures?: unknown; teamTasksEnabled?: unknown; teamBoardBadge?: unknown; planeWorktreeRetentionDays?: unknown; unityFrameRetentionDays?: unknown; worktrees?: unknown; expectedWorktrees?: unknown; expectedPlaneWorktreeRetentionDays?: unknown; botsEnabled?: unknown; confirmBotHomeReset?: unknown; executionPlanMode?: unknown; subagentMode?: unknown; subagentLimit?: unknown; shellHelp?: unknown; scratchpadShortcut?: unknown; modelPrefs?: unknown; scratchpadSafeNewlines?: unknown; quotaDisplay?: unknown; quickModels?: unknown; autoCompactTokens?: unknown; autoCompactProfiles?: unknown; projectGroups?: unknown; topicGroups?: unknown; routingConfig?: unknown; leadFilePolicy?: unknown }): StudioSettings {
    // Reclaim settings may include retention days. Reject a stale snapshot before any of those writes.
    if (input.expectedWorktrees !== undefined) assertWorktreeSettingsCurrent(this.store, input.expectedWorktrees);
    if (input.expectedPlaneWorktreeRetentionDays !== undefined && input.expectedPlaneWorktreeRetentionDays !== planeWorktreeRetentionDays(this.store)) {
      throw new HostError("conflict", "工单回收时间已在其他窗口更改，请核对最新设置后重试。");
    }
    // A stale settings window must not rewrite preferences belonging to an absent integration.
    if (!this.host.hasTeamPlatform && (input.teamTasksEnabled !== undefined || input.teamBoardBadge !== undefined || input.planeWorktreeRetentionDays !== undefined)) {
      throw new HostError("read_only", "当前工作台未装配团队工单。");
    }
    if (input.teamTasksEnabled === false && this.host.teamTasksEnabled() && this.orderVerification?.pending())
      throw new HostError("conflict", "团队工单还有 Unity 验收请求，请先完成或在 Unity 验收中取消，再关闭团队任务。");
    if (!this.host.modules.unity && input.unityFrameRetentionDays !== undefined) throw new HostError("read_only", "当前工作台未装配 Unity 验收。");
    if (input.subagentLimit !== undefined && !isSubagentLimit(input.subagentLimit)) throw new HostError("bad_request", `只读助手上限须为 1 到 ${MAX_SUBAGENT_LIMIT} 之间的整数。`);
    if (input.subagentMode !== undefined && !isSubagentMode(input.subagentMode)) throw new HostError("bad_request", "请选择有效的子代理协作模式。");
    if (input.executionPlanMode !== undefined) {
      if (!isExecutionPlanMode(input.executionPlanMode)) throw new HostError("bad_request", "请选择有效的执行清单模式。");
      this.store.setKv(EXECUTION_PLAN_MODE_KEY, input.executionPlanMode);
    }
    if (input.subagentLimit !== undefined) this.store.setKv(SUBAGENT_LIMIT_KEY, String(input.subagentLimit));
    if (input.subagentMode !== undefined) this.store.setKv(SUBAGENT_MODE_KEY, input.subagentMode);
    for (const [field, key] of [["botsEnabled", BOTS_ENABLED_KEY], ["confirmBotHomeReset", CONFIRM_BOT_HOME_RESET_KEY]] as const) {
      const value = input[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") throw new HostError("bad_request", `${field} must be true or false`);
      this.store.setKv(key, value ? "1" : "0");
    }
    if (input.leadFilePolicy !== undefined) saveLeadPolicy(this.store, input.leadFilePolicy);
    if (input.routingConfig !== undefined) this.store.setKv(ROUTING_CONFIG_KEY, JSON.stringify(checkRoutingConfig(input.routingConfig, this.profiles, (botId) => routeBot(this.store, botId))));
    if (input.projectGroups !== undefined) this.store.setKv(PROJECT_GROUPS_KEY, JSON.stringify(this.checkProjectGroups(input.projectGroups)));
    if (input.topicGroups !== undefined) this.store.setKv(TOPIC_GROUPS_KEY, JSON.stringify(this.checkTopicGroups(input.topicGroups)));
    if (input.quickModels !== undefined) {
      const list = input.quickModels;
      if (!Array.isArray(list) || list.length > MAX_QUICK_MODELS) throw new HostError("bad_request", `quickModels must be a list of at most ${MAX_QUICK_MODELS}`);
      const out: QuickModel[] = [];
      for (const q of list as unknown[]) {
        const o = q && typeof q === "object" ? (q as Record<string, unknown>) : {};
        const profileId = typeof o.profileId === "string" ? o.profileId : "";
        if (!this.profiles.some((p) => p.id === profileId)) throw new HostError("bad_request", `unknown profile ${profileId}`);
        const model = o.model === null || o.model === undefined || o.model === "" ? null : typeof o.model === "string" && o.model.length <= 100 ? o.model : undefined;
        if (model === undefined) throw new HostError("bad_request", "quickModels entries are { profileId, model: string | null }");
        if (!out.some((x) => x.profileId === profileId && x.model === model)) out.push({ profileId, model });
      }
      this.store.setKv(QUICK_MODELS_KEY, JSON.stringify(out));
    }
    if (input.quotaDisplay !== undefined) {
      const patch = input.quotaDisplay;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new HostError("bad_request", "quotaDisplay must map profile ids to { footer, focus } or null");
      const next = this.quotaDisplay();
      for (const [id, v] of Object.entries(patch as Record<string, unknown>)) {
        if (!this.profiles.some((p) => p.id === id)) throw new HostError("bad_request", `unknown profile ${id}`);
        if (v === null) delete next[id];
        else {
          const o = v as Record<string, unknown>;
          if (!o || typeof o.footer !== "boolean" || typeof o.focus !== "boolean") throw new HostError("bad_request", "quotaDisplay entries are { footer: boolean, focus: boolean }");
          next[id] = { footer: o.footer, focus: o.focus };
        }
      }
      this.store.setKv(QUOTA_DISPLAY_KEY, JSON.stringify(next));
    }
    if (input.modelPrefs !== undefined) writeModelPrefs(this.store, this.profiles, input.modelPrefs);
    if (input.scratchpadShortcut !== undefined) this.f.scratchpad.setShortcut(input.scratchpadShortcut);
    if (input.scratchpadSafeNewlines !== undefined) this.f.scratchpad.setSafeNewlines(input.scratchpadSafeNewlines);
    if (input.autoCompactTokens !== undefined) {
      const n = input.autoCompactTokens;
      if (n !== null && (typeof n !== "number" || !Number.isInteger(n) || n < AUTO_COMPACT_MIN || n > AUTO_COMPACT_MAX)) {
        throw new HostError("bad_request", `autoCompactTokens must be null or a whole number from ${AUTO_COMPACT_MIN} to ${AUTO_COMPACT_MAX}`);
      }
      writeAutoCompact(this.store, n);
    }
    if (input.autoCompactProfiles !== undefined) {
      try {
        writeAutoCompactProfiles(this.store, this.profiles.map((p) => p.id), input.autoCompactProfiles);
      } catch (err) {
        throw new HostError("bad_request", (err as Error).message);
      }
    }
    if (input.unityFrameRetentionDays !== undefined) {
      const days = input.unityFrameRetentionDays;
      if (days !== null && !PLANE_WORKTREE_RETENTION_DAYS.some(d => d === days)) throw new HostError("bad_request", "请选择列表中的验收截图保留时间。");
      this.store.setKv(UNITY_FRAME_RETENTION_KEY, days === null ? "" : String(days));
    }
    if (input.planeWorktreeRetentionDays !== undefined) {
      const days = input.planeWorktreeRetentionDays;
      if (days !== null && !PLANE_WORKTREE_RETENTION_DAYS.some((value) => days === value)) throw new HostError("bad_request", "请选择列表中的工单工作树回收时间。");
      this.store.setKv(PLANE_WORKTREE_RETENTION_KEY, days === null ? "" : String(days));
    }
    if (input.worktrees !== undefined) {
      writeWorktreeSettings(this.store, input.worktrees);
    }
    if (input.teamTasksEnabled !== undefined) {
      if (typeof input.teamTasksEnabled !== "boolean") throw new HostError("bad_request", "teamTasksEnabled must be true or false");
      this.store.setKv(TEAM_TASKS_ENABLED_KEY, input.teamTasksEnabled ? "1" : "0");
      if (input.teamTasksEnabled) this.orderVerification?.resume();
    }
    if (input.teamBoardBadge !== undefined) {
      try {
        this.store.setKv(TEAM_BOARD_BADGE_KEY, JSON.stringify(validateTeamBoardBadgeInput(input.teamBoardBadge)));
      } catch (err) {
        throw new HostError("bad_request", (err as Error).message);
      }
    }
    if ("network" in input) {
      try { this.store.setKv(NETWORK_KEY, JSON.stringify(checkNetwork(input.network))); }
      catch (err) { throw new HostError("bad_request", (err as Error).message); }
    }
    if (input.shellHelp !== undefined) {
      if (typeof input.shellHelp !== "boolean") throw new HostError("bad_request", "shellHelp must be true or false");
      this.store.setKv(SHELL_HELP_KEY, input.shellHelp ? "1" : "0");
    }
    if (input.disabledFeatures !== undefined) {
      const known = OPTIONAL_FEATURES.map((f) => f.id);
      const ids = input.disabledFeatures;
      if (!Array.isArray(ids) || ids.some((id) => !known.includes(id as OptionalFeature))) throw new HostError("bad_request", `disabledFeatures must list some of: ${known.join(", ")}`);
      this.store.setKv(DISABLED_FEATURES_KEY, JSON.stringify(known.filter((id) => ids.includes(id))));
    }
    if (input.devUiDir !== undefined) {
      const dir = input.devUiDir;
      if (dir === null || dir === "") this.devUi = null;
      else {
        if (typeof dir !== "string" || !isAbsolute(dir.trim())) throw new HostError("bad_request", "开发界面目录要写完整路径，比如 G:\\PROJECT\\xxx\\studio\\packages\\ui\\dist");
        const root = resolve(dir.trim());
        if (!existsSync(join(root, "index.html"))) throw new HostError("bad_request", `这个目录里没有 index.html（界面要先构建）：${root}`);
        this.devUi = root;
      }
    }
    if (input.experimentalFeatures !== undefined) {
      const known = EXPERIMENTAL_FEATURES.map((f) => f.id);
      const ids = input.experimentalFeatures;
      if (!Array.isArray(ids) || ids.some((id) => !known.includes(id as ExperimentalFeature))) throw new HostError("bad_request", `experimentalFeatures must list some of: ${known.join(", ")}`);
      this.store.setKv(EXPERIMENTAL_FEATURES_KEY, JSON.stringify(known.filter((id) => ids.includes(id))));
    }
    if (input.presets !== undefined) {
      if (!Array.isArray(input.presets) || input.presets.length > MAX_PRESETS) throw new HostError("bad_request", `presets must be a list of at most ${MAX_PRESETS}`);
      const presets: SessionPreset[] = input.presets.map((p: unknown) => {
        const o = p && typeof p === "object" ? (p as Record<string, unknown>) : {};
        const profileId = typeof o.profileId === "string" ? o.profileId : "";
        if (!this.profiles.some((x) => x.id === profileId)) throw new HostError("bad_request", `unknown profile ${profileId}`);
        return {
          id: typeof o.id === "string" && o.id ? o.id.slice(0, 64) : newId("pre"),
          name: boundedText(o.name, "name", 40),
          profileId,
          options: presetOptions(o.options),
        };
      });
      this.store.setKv(PRESETS_KEY, JSON.stringify(presets));
    }
    if (input.commonDir !== undefined) {
      if (typeof input.commonDir !== "string" || !input.commonDir.trim()) throw new HostError("bad_request", "commonDir must be a folder path");
      const path = resolve(input.commonDir.trim());
      if (existsSync(path) && !statSync(path).isDirectory()) throw new HostError("bad_request", `not a directory: ${path}`);
      const common = this.commonWorkspace();
      const taken = this.store.findWorkspaceByPath(path);
      if (taken && taken.id !== common.id) throw new HostError("conflict", `这个文件夹已经是项目「${taken.name}」，不能再当公共目录`);
      mkdirSync(path, { recursive: true });
      this.publish({ type: "workspace.upserted", workspace: this.store.setWorkspacePath(common.id, path) });
    }
    const settings = this.settings();
    this.publish({ type: "settings.updated", settings });
    return settings;
  }

  async resolveDispatchPermission(profileId: Id, scope: TaskPlanExecutionPermission): Promise<string> {
    const profile = this.requireProfile(profileId);
    const choices = await this.choices(profile.id);
    if (!supportsDispatchPermission(profile.runtime, choices.permissions, scope)) {
      const label = scope === "read-only" ? "只读" : "工作区可写";
      throw new HostError("bad_request", `执行渠道「${profile.label}」不支持「${label}」。请通过 task_plan_models 核对该渠道支持的派工权限。`);
    }
    return dispatchPermissionId(profile.runtime, scope);
  }

  /** The profile's models, efforts and permissions as its CLI offers them, in the person's order and with their defaults. */
  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    // A model of a remote task's device (远程 step 2): its list is that device's; here it has none to offer.
    if (parseRemoteProfileId(profileId)) return { profileId, models: [], permissions: [], defaultPermission: "", source: "builtin" };
    const profile = this.profiles.find((p) => p.id === profileId);
    if (!profile) throw new HostError("not_found", `profile ${profileId} not found`);
    if (refresh && profile.custom && (profile.runtime === "dsh" || profile.runtime === "codex") && this.options.channels) {
      await this.f.channels.syncRemoteModels(profileId);
    }
    const choices = await this.wrap(() => this.runtime.choices(profileId, refresh));
    return applyModelPrefs(choices, readModelPrefs(this.store)[profileId]);
  }

  /** Quota use of the subscription profiles (GPT login, Claude, Antigravity), in profile order. */
  async usage(refresh: boolean): Promise<AccountUsage[]> {
    const results = await Promise.all(
      this.profiles.map((p) => (this.runtime.usage ? this.runtime.usage(p.id, refresh).catch(() => null) : Promise.resolve(null))),
    );
    const out: AccountUsage[] = [];
    for (const u of results) {
      // Claude with several accounts: one entry per account (Claude 多账号, 2026-11-03).
      if (Array.isArray(u)) out.push(...u);
      else if (u) out.push(u);
    }
    return out;
  }

  /** Which credentials the profiles need, and whether each is stored (the values never leave the Host). */
  credentials(): CredentialStatus[] {
    const reader = this.options.credentials;
    // The person's own channels keep their keys in their own cards (设置 → 模型 → 渠道).
    const ids = [...new Set(this.profiles.flatMap((p) => (p.credentialId && !p.custom ? [p.credentialId] : [])))];
    return ids.map((id) => ({
      id,
      usedBy: this.profiles.filter((p) => p.credentialId === id && !p.custom).map((p) => p.label),
      saved: !!reader?.read(id),
      writable: WRITABLE_CREDENTIALS.has(id) && !!reader && "write" in reader,
    }));
  }

  async sessionChoices(sessionId: Id): Promise<ProfileChoices> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HostError("not_found", `session ${sessionId} not found`);
    const choices = await this.wrap(() => this.runtime.choicesForSession ? this.runtime.choicesForSession(sessionId) : this.runtime.choices(session.profileId));
    return applyModelPrefs(choices, readModelPrefs(this.store)[session.profileId]);
  }

  saveCredential(id: string, secret: unknown): CredentialStatus[] {
    const store = this.writableStore(id);
    const value = typeof secret === "string" ? secret.trim() : "";
    if (!value) throw new HostError("bad_request", "secret is required");
    if (value.length > 4096 || /\s/.test(value)) throw new HostError("bad_request", "这不像一个令牌：应是一整串不含空格和换行的字符");
    store.write(id, value);
    this.refreshDeepSeek(id);
    return this.credentials();
  }

  removeCredential(id: string): CredentialStatus[] {
    this.writableStore(id).remove(id);
    this.refreshDeepSeek(id);
    return this.credentials();
  }

  private refreshDeepSeek(id: string): void {
    if (id !== DSH_KEY_CREDENTIAL) return;
    this.store.setKv(DSH_CHECK_KEY, "null");
    this.options.channels?.refresh();
    this.publish({ type: "profiles.updated", profiles: this.host.allProfiles() });
  }

  private writableStore(id: string): CredentialStore {
    const store = this.options.credentials;
    if (!WRITABLE_CREDENTIALS.has(id) || !store || !("write" in store)) throw new HostError("read_only", `credential ${id} cannot be changed from Studio`);
    return store;
  }
}
