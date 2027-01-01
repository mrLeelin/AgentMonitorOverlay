import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { gorillaBoardSource, isCommon, type IntakeScope, type IntakeCenterView, type IntakeDelivery } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { intakeCenter, migrateIntake, saveIntakeCenter } from "./intake-center.js";
import { recommendLead } from "./intake-recommend.js";
import type { PlatformHost } from "../../platform-host.js";
import { gorillaReviewer, type GorillaCardDetail, type GorillaTeamBoard } from "../gorilla/board.js";
import { ManualIntakePending, type PlaneBotJobs } from "./plane-bot-jobs.js";
import type { TeamBoardPoller } from "./team-board-poller.js";

/** A card that did not match, or whose intake failed, is not read again for this long; nor is a project that could not be listed. */
export const AUTO_INTAKE_RECHECK_MS = 5 * 60_000;
/** Card details read per round, so a large board is spread over several rounds instead of one burst. */
export const AUTO_INTAKE_READS_PER_ROUND = 20;
const PROJECTS_CACHE_MS = 5 * 60_000;

type Target = { botId: string };
// Keep only the routing decision and a fingerprint, never a copy of comments, files or card text in the inbox.
type Admission = { projectId: string; itemId: string; key: string; robotId: string; scopeId: string; workspaceId: string; startBranch?: string; expectedDelivery?: IntakeDelivery; fingerprint: string };
type Pending = IntakeCenterView["pending"][number] & Admission & { revision: string };
function fingerprint(detail: GorillaCardDetail) {
  return createHash("sha256").update(JSON.stringify([detail.card.title, detail.card.description, gorillaReviewer(detail)])).digest("hex");
}

function plan({ settings, bots, revision }: ReturnType<typeof intakeCenter>) {
  const scopes = settings.enabled ? settings.scopes.filter((s) => s.conditions.enabled) : [];
  return { scopes, bots, revision, assignments: settings.assignments };
}

export class PlaneBotAutoIntake {
  private readonly checks = new Map<string, NonNullable<IntakeCenterView["lastCheck"]>>();
  private lastCheck: IntakeCenterView["lastCheck"] = null;
  private readonly skipped = new Map<string, number>();
  // Track actual retries per resource. Another board succeeding, or a round during backoff, says nothing about this one.
  private readonly failures = new Map<string, { message: string; repeated: boolean; projectId?: string; itemId?: string }>();
  private attention = "";
  private checkedRobot?: string;
  private signature = "";
  private generation = 0;
  private projectCache?: { robotId: string; at: number; ids: string[] };
  private recommending?: AbortController;
  private recommendation?: Promise<void>;
  private watching = false;
  private paused = false;

  get hasPending(): boolean { return !!this.recommendation || (this.pending.size > 0 && this.view().pending.length > 0); }

  async pause(): Promise<void> {
    this.paused = true;
    this.generation++;
    this.recommending?.abort();
    await this.recommendation;
  }

  resume(): void {
    this.paused = false;
    if (this.watching) this.refresh(false);
  }

  constructor(private readonly host: PlatformHost<"bots">, private readonly gorilla: GorillaTeamBoard, private readonly jobs: PlaneBotJobs,
    private readonly poller: TeamBoardPoller) {
    poller.add("bot-auto-intake", () => this.check());
  }

  // The board remains authoritative while a card waits for a person. Rebuild this list on the next scan after restart.
  private readonly pending = new Map<string, Pending>();

  view(): IntakeCenterView {
    const center = intakeCenter(this.host);
    const robot = this.pending.size && this.gorilla.cachedIdentity();
    const pending = [...this.pending.values()].filter((entry) => robot && entry.robotId === robot.id && entry.revision === center.revision &&
      !this.taken(entry.projectId, entry.itemId)).map(({ id, scopeId, key, title, reason }) => ({ id, scopeId, key, title, reason }));
    const persistentError = this.failures.size && this.checkedRobot === this.gorilla.cachedIdentity()?.id ? this.persistentError() : undefined;
    return { ...center, pending, lastCheck: this.lastCheck, ...(persistentError ? { persistentError } : {}) };
  }

  private failed(key: string, message: string, projectId?: string, itemId?: string) {
    this.failures.set(key, { message, repeated: this.failures.get(key)?.message === message, projectId, itemId });
  }

  private persistentError() {
    const messages = new Set<string>();
    for (const failure of this.failures.values()) if (failure.repeated) messages.add(failure.message);
    return messages.size ? [...messages].join("；") : undefined;
  }

  private notifyAttention() {
    const next = [this.persistentError(), ...this.pending.keys()].join("|");
    if (next === this.attention || !this.host.store.db.isOpen) return;
    this.attention = next;
    this.host.publish({ type: "gorilla.intake.changed" });
  }

  async assign(body: unknown): Promise<IntakeCenterView> {
    const input = z.object({ id: z.string(), revision: z.string(), botId: z.string() }).safeParse(body);
    if (!input.success) throw new HostError("bad_request", "请选择工单和主控。");
    const { id, revision, botId } = input.data;
    const entry = this.pending.get(id);
    const center = intakeCenter(this.host);
    const scope = center.settings.scopes.find((s) => s.id === entry?.scopeId);
    if (!entry || !scope || revision !== center.revision || entry.revision !== revision || !center.bots.some((b) => b.id === botId && !b.blocked)) {
      throw new HostError("conflict", "待分配工单或主控已变化，请刷新。");
    }
    const { robotId } = entry;
    const valid = () => this.poller.running && this.pending.get(id) === entry && this.gorilla.cachedIdentity()?.id === robotId &&
      !this.taken(entry.projectId, entry.itemId) && intakeCenter(this.host).revision === revision;
    if (!valid()) throw new HostError("conflict", "工单已变化，请刷新。");
    const taken = await this.take(entry, botId, valid, "人工分配");
    if (taken === null) throw new ManualIntakePending();
    if (!taken) {
      this.pending.delete(id);
      this.notifyAttention();
      this.skipped.delete(`${entry.projectId}:${entry.itemId}`);
      void this.poller.poke();
      throw new HostError("conflict", this.lastCheck?.message ?? "工单已变化，请刷新。");
    }
    this.pending.delete(id);
    this.notifyAttention();
    return this.view();
  }

  save(input: unknown): IntakeCenterView {
    saveIntakeCenter(this.host, input);
    const attention = this.attention;
    this.refresh();
    // Manual previews depend on the binding even when automatic intake is paused and no attention badge changes.
    if (attention === this.attention) this.host.publish({ type: "gorilla.intake.changed" });
    return this.view();
  }

  status(botId: string) { return this.checks.get(botId) ?? null; }

  private report(message: string, targets: Target[] = []) {
    const eventAt = Date.now();
    this.lastCheck = { checkedAt: this.lastCheck?.checkedAt ?? eventAt, eventAt, message };
    for (const { botId } of targets) this.checks.set(botId, this.lastCheck);
  }

  watch(): void {
    if (this.watching) return;
    this.watching = true;
    try { migrateIntake(this.host); }
    catch { this.host.log("auto intake: invalid settings, intake disabled"); }
    this.refresh(false);
    this.host.observe((event) => {
      if (this.paused || !pluginEnabled(this.host.store, "orders") ||
          !["bots.changed", "settings.updated", "profiles.updated", "workspace.upserted", "workspace.removed"].includes(event.type)) return;
      try { this.refresh(); }
      catch (error) { this.host.log(`auto intake rules: ${String(error)}`); }
    });
  }

  private refresh(poke = true) {
    if (!this.host.store.db.isOpen) return;
    const current = plan(intakeCenter(this.host));
    const signature = this.poller.running && current.scopes.length ? current.revision : "";
    if (signature === this.signature) return;
    this.signature = signature;
    this.generation++;
    this.recommending?.abort();
    this.recommending = undefined;
    this.skipped.clear();
    this.failures.clear();
    this.pending.clear();
    this.notifyAttention();
    this.checks.clear();
    this.lastCheck = null;
    this.projectCache = undefined;
    if (signature && poke) void this.poller.poke();
  }

  private taken(projectId: string, itemId: string): boolean {
    return !!this.host.store.db.prepare(`SELECT 1 FROM plane_bot_jobs WHERE source = ? AND item_id = ?
      UNION ALL SELECT 1 FROM local_gorilla_board_links WHERE project_id = ? AND item_id = ?
      UNION ALL SELECT 1 FROM gorilla_board_dispatches WHERE project_id = ? AND item_id = ? LIMIT 1`)
      .get(gorillaBoardSource(projectId), itemId, projectId, itemId, projectId, itemId);
  }

  private async projectIds(scopes: IntakeScope[], now: number, robotId: string): Promise<string[]> {
    if (scopes.every((s) => s.conditions.projectIds.length)) return [...new Set(scopes.flatMap((s) => s.conditions.projectIds))];
    if (!this.projectCache || this.projectCache.robotId !== robotId || now - this.projectCache.at >= PROJECTS_CACHE_MS) {
      this.projectCache = { robotId, at: now, ids: (await this.gorilla.projects()).projects.map((project) => project.id) };
    }
    return this.projectCache.ids;
  }

  async check(now = Date.now()): Promise<void> {
    if (!this.poller.running) return;
    await withPluginWork(this.host.store, "orders", async () => {
      try { await this.scan(now); }
      finally { if (!this.paused && this.poller.running) this.notifyAttention(); }
    });
  }

  private async scan(now: number): Promise<void> {
    if (this.paused || !this.poller.running) return;
    const current = plan(intakeCenter(this.host));
    const { scopes, bots, assignments } = current;
    if (!scopes.length) return;
    const targets = assignments.flatMap((a) => [...a.routes, ...a.candidateBotIds.map((botId) => ({ botId })), { botId: a.botId }]).filter((t) => t.botId);
    const generation = this.generation;
    const active = () => generation === this.generation && this.poller.running;
    this.lastCheck = { ...this.lastCheck, checkedAt: now };
    for (const { botId } of targets) this.checks.set(botId, { ...this.status(botId), checkedAt: now });
    const failed = (key: string, message: string) => (error: unknown): never => {
      if (active()) {
        this.failed(key, message);
        this.report(`检查失败：${String(error)}`, targets);
      }
      throw error;
    };
    const robot = await this.gorilla.currentRobot().catch(failed("robot", "无法连接猩球机器人"));
    if (!active()) return;
    if (this.checkedRobot !== robot?.id) {
      this.checkedRobot = robot?.id;
      this.failures.clear();
      this.skipped.clear();
      this.pending.clear();
    }
    if (!robot) { this.failed("robot", "未连接猩球机器人"); this.report("未连接猩球机器人。", targets); return; }
    this.failures.delete("robot");
    const skip = (key: string) => { if (active()) this.skipped.set(key, now + AUTO_INTAKE_RECHECK_MS); };
    for (const [key, until] of this.skipped) if (until <= now) this.skipped.delete(key);
    let reads = 0;
    const projects = await this.projectIds(scopes, now, robot.id).catch(failed("projects", "无法读取猩球看板列表"));
    if (!active()) return;
    this.failures.delete("projects");
    for (const [key, failure] of this.failures) if (failure.projectId && !projects.includes(failure.projectId)) this.failures.delete(key);
    for (const projectId of projects) {
      if (!active()) return;
      if (this.skipped.has(projectId)) continue;
      // Catch-all rules must not redirect a bound board to a different checkout or bypass its admission filters.
      const bound = scopes.find(({ conditions }) => conditions.delivery && conditions.projectIds.includes(projectId));
      const projectScopes = bound ? [bound] : scopes;
      const warn = (message: string) => { if (active()) this.report(message, targets); };
      let cards: { id: string; role?: string }[];
      try { cards = await this.gorilla.robotCards(projectId); }
      catch (error) {
        if (active()) this.failed(projectId, "读取猩球看板失败，5 分钟后重试", projectId);
        warn(`读取看板失败，5 分钟后重试：${String(error)}`); this.host.log(`auto intake: list ${projectId}: ${String(error)}`); skip(projectId); continue;
      }
      if (!active()) return;
      this.failures.delete(projectId);
      const todo = new Set(cards.filter((c) => !c.role || c.role === "todo").map((c) => c.id));
      for (const [key, failure] of this.failures) {
        if (failure.projectId === projectId && failure.itemId && (!todo.has(failure.itemId) || this.taken(projectId, failure.itemId))) this.failures.delete(key);
      }
      for (const [token, entry] of this.pending) {
        if (entry.robotId !== robot.id || (entry.projectId === projectId && (!todo.has(entry.itemId) || this.taken(projectId, entry.itemId)))) this.pending.delete(token);
      }
      for (const { id, role } of cards) {
        if (!active()) return;
        const key = `${projectId}:${id}`;
        if ((role && role !== "todo") || this.skipped.has(key) || this.taken(projectId, id)) continue;
        if (this.jobs.manualIntakePending(gorillaBoardSource(projectId), id, robot.id)) continue;
        if (reads++ >= AUTO_INTAKE_READS_PER_ROUND) return;
        const detail = await this.gorilla.readCardForRobot(id, projectId, robot.id).then((result) => result.detail, (error: unknown) => {
          warn(`读取工单失败：${String(error)}`); this.host.log(`auto intake ${id}: ${String(error)}`); return null;
        });
        if (!active()) return;
        if (!detail) { this.failed(key, "读取猩球工单失败，5 分钟后重试", projectId, id); skip(key); continue; }
        const previous = [...this.pending.values()].find((entry) => entry.itemId === id && entry.projectId === projectId);
        if (previous) this.pending.delete(previous.id);
        if (detail.card.archived || detail.card.role !== "todo" || detail.card.assignee?.kind !== "robot" || detail.card.assignee.id !== robot.id || this.taken(projectId, id)) {
          this.failures.delete(key); skip(key); continue;
        }
        const facts = { projectId, title: detail.card.title, requester: gorillaReviewer(detail)?.name ?? null };
        // Only the Studio scope determines admission and the checkout. No Bot or model can admit another card.
        const valid = () => active() && this.gorilla.cachedIdentity()?.id === robot.id && !this.taken(projectId, id) && intakeCenter(this.host).revision === current.revision;
        if (!valid()) return;
        const selection = await callPlugin(this.host.store, "orders", "orders.intake", () => ({
          scopes: projectScopes.map(({ id, conditions: { projectIds, keywords, requesters, allowCardBranch, startBranch } }) =>
            ({ id, conditions: { projectIds, keywords, requesters, allowCardBranch, startBranch } })),
          assignments, bots: bots.map(({ id, blocked, canDispatch }) => ({ id, blocked: !!blocked, canDispatch })),
          card: { ...facts, description: detail.card.description },
        }));
        if (!valid()) return;
        if (selection.kind === "skip") { this.failures.delete(key); skip(key); continue; }
        const scope = projectScopes.find(entry => entry.id === selection.scopeId);
        if (!scope) throw new HostError("conflict", "接单范围已变化，请刷新。");
        const workspace = this.host.store.getWorkspace(scope.workspaceId);
        if (!workspace || workspace.archivedAt || isCommon(workspace)) {
          const message = `${detail.card.key} 本地项目不可用`;
          this.failed(key, message, projectId, id); warn(message); skip(key); continue;
        }
        if (selection.kind === "bad-branch") { this.failed(key, `${detail.card.key} 起始分支填写有误`, projectId, id); warn(`${detail.card.key} 未接单：${selection.message}`); skip(key); continue; }
        const ticket: Admission = { projectId, itemId: id, key: detail.card.key, robotId: robot.id, scopeId: scope.id, workspaceId: workspace.id, startBranch: selection.startBranch, expectedDelivery: scope.conditions.delivery, fingerprint: fingerprint(detail) };
        if (previous && previous.fingerprint === ticket.fingerprint && previous.scopeId === scope.id && previous.revision === current.revision) {
          // Keep an unresolved recommendation for the human. Do not charge the model again on each poll.
          this.pending.set(previous.id, previous);
          this.failures.delete(key);
          skip(key);
          continue;
        }
        const wait = (reason: string) => {
          this.failures.delete(key);
          const token = randomUUID();
          this.pending.set(token, { ...ticket, id: token, title: facts.title, reason, revision: current.revision });
          this.report(`${detail.card.key} 待分配 · ${reason}`);
        };
        const route = selection.route;
        if (route.kind === "assigned") {
          const taken = await this.take(ticket, route.botId, valid, route.method);
          if (taken === null) continue; // A short desktop reservation is not a five-minute failure.
          if (taken) return;
        } else if (route.kind === "recommend") {
          if (this.recommendation) continue;
          // Keep the shared poller free for pending questions while one recommendation runs.
          const controller = this.recommending = new AbortController();
          this.report(`${detail.card.key} 正在推荐主控`);
          skip(key);
          this.recommendation = withPluginWork(this.host.store, "orders", async () => {
              if (!valid() || controller.signal.aborted) return;
              const chosen = await recommendLead(this.host, route.dispatcherBotId, route.candidateBotIds, facts.title, controller.signal);
              if (!valid()) {
                if (active()) this.report(`${detail.card.key} 已跳过：${this.taken(projectId, id) ? "工单已接走" : "接单条件已变化"}`);
                return;
              }
              if (!chosen || !route.candidateBotIds.includes(chosen)) { wait("智能分配未能确定主控"); return; }
              await this.take(ticket, chosen, valid, "智能分配");
            }).catch((error: unknown) => this.host.log(`auto intake dispatch: ${String(error)}`))
            .finally(() => {
              if (controller === this.recommending) this.recommending = undefined;
              this.recommendation = undefined;
              if (active()) this.notifyAttention();
            });
          return;
        } else wait(route.reason);
        skip(key);
      }
    }
  }

  private async take(ticket: Admission, botId: string, valid: () => boolean, method: string): Promise<boolean | null> {
    const { projectId, itemId, key, robotId, workspaceId, startBranch } = ticket;
    if (!valid()) return false;
    const check = () => {
      if (!valid()) throw new HostError("conflict", "接单条件已变化或工单已接走。");
      if (!intakeCenter(this.host).bots.some(bot => bot.id === botId && !bot.blocked)) throw new HostError("conflict", "指定主控不可用。");
    };
    const checkCard = (live: GorillaCardDetail) => {
      const next = live.card;
      if (next.archived || next.role !== "todo" || next.assignee?.kind !== "robot" || next.assignee.id !== robotId ||
          fingerprint(live) !== ticket.fingerprint) {
        throw new HostError("conflict", "工单已变更，等待重新检查。");
      }
    };
    const generation = this.generation;
    try {
      const job = await this.jobs.intake(itemId, { source: gorillaBoardSource(projectId), viewerId: robotId, botId, workspaceId, startBranch, expectedDelivery: ticket.expectedDelivery ?? null }, { check, checkCard });
      if (generation === this.generation && this.poller.running) {
        this.failures.delete(`${projectId}:${itemId}`);
        const bot = intakeCenter(this.host).bots.find(({ id }) => id === job.botId);
        this.report(`已接单 ${key} · ${method} → ${bot?.name ?? job.botId}`, [{ botId }]);
      }
      this.host.log(`auto intake: ${key} → Bot ${job.botId}`);
      return true;
    } catch (error) {
      if (error instanceof ManualIntakePending) {
        this.skipped.delete(`${projectId}:${itemId}`);
        return null;
      }
      if (generation === this.generation && this.poller.running) {
        if (valid()) this.failed(`${projectId}:${itemId}`, `${key} 接单失败，请检查本地项目和分支`, projectId, itemId);
        this.report(`${key} 未接单${startBranch ? `（${startBranch}）` : ""}：${String(error)}`, [{ botId }]);
      }
      this.host.log(`auto intake ${itemId}: ${String(error)}`);
      return false;
    }
  }
}
