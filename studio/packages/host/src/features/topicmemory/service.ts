import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { readModelPrefs } from "../../core/model-prefs.js";
import { supportsIsolatedReply, type TopicMemoryOptions, type TopicMemoryPreferences, type MemoryKind, type TopicMemoryAction, type TopicMemoryQuery, type TopicMemoryView } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { clean, eligible, memories, memoryText, normalize, remember } from "../../store/topic-memory.js";
import { localFindings, modelFindings, type Finding, type Part } from "./extract.js";

const minute = 60_000;
const initial: TopicMemoryOptions = { intervalMinutes: 5, profileId: null, model: null };
const batchSize = 30;
const maxConcurrent = 2;
const kinds = ["decision", "lesson", "progress", "question"];
interface Settings extends TopicMemoryPreferences { paused: number; checked: string | null; error: string | null; generation: number }
interface Job { revision: number; item: string; session: string; task: string | null; position: number; failures: number }
const now = () => new Date().toISOString();

function validate(text: string, kind: MemoryKind) {
  if (typeof text !== "string" || text.length > 600 || !clean(text) || !kinds.includes(kind)) throw new HostError("bad_request", "请选择分类并输入 1 至 600 字的内容，不能含凭据。");
}

export class TopicMemoryFeature extends Feature<"config"> {
  private get db() { return this.store.db; }
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private stopped = false;
  private running = new Map<string, AbortController>();
  get keepsHostAlive(): boolean { return this.sweeping || this.running.size > 0; }

  start() {
    if (this.timer) return;
    this.stopped = false;
    const sweep = () => void this.tick(true).catch(() => this.log("专题记忆检查未完成，下次继续。"));
    this.timer = setInterval(sweep, minute);
    this.timer.unref();
    sweep();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const control of this.running.values()) control.abort();
  }

  private resolved(topic: string | null): TopicMemoryPreferences {
    const row = this.db.prepare("SELECT scope,minutes,profile,model,effort FROM tm_preferences WHERE scope IN (?, '') ORDER BY scope DESC LIMIT 1").get(topic);
    if (!row) return { ...initial, inherited: topic !== null };
    return { intervalMinutes: Number(row.minutes), profileId: row.profile as string | null, effort: row.effort as string | null, model: row.model as string | null,
      inherited: topic !== null && row.scope === "" };
  }

  preferences(topic: string | null) {
    if (topic !== null) this.requireTopic(topic);
    return this.resolved(topic);
  }

  async configure(topic: string | null, value: TopicMemoryOptions | null) {
    if (topic !== null) {
      if (typeof topic !== "string" || !topic) throw new HostError("bad_request", "请选择专题。");
      this.requireLiveTopic(topic);
    }
    if (value !== null) {
      if (!Number.isInteger(value?.intervalMinutes) || value.intervalMinutes < 1 || value.intervalMinutes > 1440) throw new HostError("bad_request", "整理间隔须为 1 至 1440 的整数分钟。");
      if (value.profileId !== null) {
        if (typeof value.profileId !== "string" || !value.profileId) throw new HostError("bad_request", "请选择整理渠道。");
        this.checkChannel(value.profileId);
      }
      if (value.model !== null || value.effort != null) {
        if (!value.profileId || (value.model !== null && (typeof value.model !== "string" || !value.model.trim()))) throw new HostError("bad_request", "请选择有效型号。");
        const catalog = await this.f.config.choices(value.profileId);
        const selected = value.model === null ? catalog.models.find(m => m.isDefault) ?? catalog.models[0] : catalog.models.find(m => m.id === value.model);
        if (value.effort != null && (!selected?.efforts.includes(value.effort) || value.effort === "persistent")) throw new HostError("bad_request", "请选择该型号支持的思考强度。");
        if (!selected) throw new HostError("bad_request", "该渠道没有这个可用型号，请重新选择。");
        if (topic) this.requireLiveTopic(topic);
        this.checkChannel(value.profileId);
      }
    }
    this.store.transaction(() => this.savePreferences(topic,value));
    return this.resolved(topic);
  }

  private savePreferences(topic: string | null, value: TopicMemoryOptions | null) {
    // Stop outstanding requests for affected topics before their replies can be applied under a new choice.
    for (const [id, control] of this.running) if (topic === id || (topic === null && this.resolved(id).inherited)) control.abort();
    if (value) {
      this.db.prepare("INSERT INTO tm_preferences(scope,topic,minutes,profile,model,effort) VALUES(?,?,?,?,?,?) ON CONFLICT(scope) DO UPDATE SET minutes=excluded.minutes,profile=excluded.profile,model=excluded.model,effort=excluded.effort")
        .run(topic ?? "",topic,value.intervalMinutes,value.profileId,value.model,value.effort ?? null);
    } else this.db.prepare("DELETE FROM tm_preferences WHERE scope=?").run(topic ?? "");
    const affected = topic ? "topic=?" : "topic NOT IN (SELECT topic FROM tm_preferences WHERE topic IS NOT NULL)";
    const args = topic ? [topic] : [];
    this.db.prepare("UPDATE tm_settings SET profile=NULL,error=NULL,generation=generation+1 WHERE " + affected).run(...args);
    this.db.prepare("UPDATE tm_queue SET due=0,failures=0 WHERE failures>0 AND " + affected).run(...args);
  }

  private settings(id: string): Settings {
    const row = this.db.prepare("SELECT paused,checked,error,generation FROM tm_settings WHERE topic=?").get(id);
    return { ...this.resolved(id), paused: Number(row?.paused ?? 0), checked: (row?.checked ?? null) as string | null,
      error: (row?.error ?? null) as string | null, generation: Number(row?.generation ?? 0) };
  }

  view(id: string, query: TopicMemoryQuery = {}): TopicMemoryView {
    this.requireTopic(id);
    const s = this.settings(id);
    const queue = this.db.prepare("SELECT count(*) AS pending,min(queued) AS oldest FROM tm_queue WHERE topic=?").get(id)!;
    const entries = memories(this.db, id, query, 41, true);
    return { entries: entries.slice(0,40), more: entries.length > 40, pending: Number(queue.pending), oldest: queue.oldest as string | null,
      paused: !!s.paused, profileId: s.profileId, model: s.model, effort: s.effort, intervalMinutes: s.intervalMinutes, inherited: s.inherited, lastError: s.error, checked: s.checked, running: this.running.has(id) };
  }

  suggest(sessionId: string, text: string) {
    validate(text, "lesson");
    const row = this.db.prepare("SELECT p.id AS topic,s.task_id AS task" + eligible + "AND s.id=? AND s.archived_at IS NULL AND t.archived_at IS NULL").get(sessionId);
    if (!row) throw new HostError("bad_request", "只能在当前有效专题内提交经验。");
    const topic = String(row.topic);
    remember(this.db, { topic, task: row.task as string | null, session: sessionId, source: "suggestion", ref: normalize(text), at: now() },
      { kind: "lesson", text, conflict: true });
    return { status: "待人确认" };
  }

  private checkChannel(profile: string) {
    const p = this.requireProfile(profile);
    if (p.hidden || p.unavailable || !supportsIsolatedReply(p.runtime) || !this.runtime.replyOnly) throw new HostError("bad_request", "请选择可用于独立文本整理的模型渠道。");
  }

  async change(id: string, action: TopicMemoryAction) {
    this.requireLiveTopic(id);
    if ((action.action === "run" || action.action === "backfill") && !pluginEnabled(this.store,"memory"))
      throw new HostError("read_only", "请先在插件管理中启用智能记忆。");
    if (action.action === "run") {
      if (this.running.has(id)) return { ok: true as const };
      if (this.running.size >= maxConcurrent) throw new HostError("conflict", "已有两个专题在整理，稍后再试。");
      await this.run(id, true);
    } else this.store.transaction(() => this.update(id, action));
    return { ok: true as const };
  }

  private update(topic: string, a: Exclude<TopicMemoryAction, {action: "run"}>) {
    if (a.action === "settings") {
      const prev = this.settings(topic);
      if (a.profileId !== undefined && a.profileId !== null) this.checkChannel(a.profileId);
      if (a.paused !== undefined && typeof a.paused !== "boolean") throw new HostError("bad_request","暂停开关无效。");
      if (a.profileId !== undefined) this.savePreferences(topic,{ profileId: a.profileId, intervalMinutes: prev.intervalMinutes, model: null });
      this.running.get(topic)?.abort();
      this.db.prepare("INSERT INTO tm_settings(topic,paused,generation) VALUES(?,?,1) ON CONFLICT(topic) DO UPDATE SET paused=excluded.paused,generation=generation+1,error=NULL")
        .run(topic,Number(a.paused ?? prev.paused));
      return;
    }
    if (a.action === "backfill") {
      if (![1,7,30].includes(a.days)) throw new HostError("bad_request","请选择最近 1、7 或 30 天。");
      const since = new Date(Date.now() - a.days * 86400000).toISOString();
      // Only collect IDs. The normal worker applies the same filters and limits to old messages.
      // Only an explicit backfill with a configured profile may revisit local-only candidates.
      this.db.prepare(`INSERT OR IGNORE INTO tm_queue(topic,task,session,item,queued,priority)
        SELECT ?,s.task_id,s.id,i.id,?,0 FROM sessions s LEFT JOIN tasks t ON t.id=s.task_id JOIN items i ON i.session_id=s.id LEFT JOIN tm_floor f ON f.session=s.id
        WHERE coalesce(t.topic_id,s.topic_id)=? AND t.remote IS NULL AND s.runtime!='remote' AND s.kind!='sub'
          AND NOT EXISTS(SELECT 1 FROM studio_bots b WHERE b.task_id=s.task_id)
          AND i.type IN ('user','agent') AND i.created_at>=? AND i.seq>coalesce(f.seq,0) AND NOT EXISTS(SELECT 1 FROM tm_blocked_source b WHERE b.item=i.id)
          AND ((NOT EXISTS(SELECT 1 FROM tm_seen v WHERE v.item=i.id) AND NOT EXISTS(SELECT 1 FROM tm_notes n WHERE n.item=i.id))
            OR (? AND EXISTS(SELECT 1 FROM tm_notes n WHERE n.item=i.id AND n.current=1 AND n.kind='candidate')))`)
        .run(topic,now(),topic,since,Number(!!this.settings(topic).profileId));
      return;
    }
    if (a.action === "add") {
      validate(a.text,a.kind);
      remember(this.db,{ topic, task: null, session: null, source: "manual", ref: randomUUID(), at: now() },{ kind: a.kind, text: a.text, confirmed: true });
      return;
    }
    if (!Number.isSafeInteger(a.id)) throw new HostError("bad_request","缺少记忆编号。");
    const row = this.db.prepare("SELECT * FROM tm_notes WHERE topic=? AND id=?").get(topic,a.id);
    if (!row) throw new HostError("not_found","这条记忆已移除。");
    if ((a.action === "delete" || a.action === "edit") && row.current) {
      // A second model run could paraphrase a deleted note; a hash of the old text alone isn't sufficient.
      this.db.prepare("INSERT OR IGNORE INTO tm_blocked_source(item,topic) SELECT item,topic FROM tm_notes WHERE topic=? AND norm=? AND current=1 AND item IS NOT NULL").run(topic,row.norm!);
      this.db.prepare("DELETE FROM tm_queue WHERE topic=? AND item IN (SELECT item FROM tm_notes WHERE topic=? AND norm=? AND current=1)").run(topic,topic,row.norm!);
    }
    if (a.action === "delete" && !row.current) {
      this.db.prepare("DELETE FROM tm_notes WHERE topic=? AND id=?").run(topic,a.id);
    } else if (a.action === "delete") {
      this.db.prepare("INSERT OR IGNORE INTO tm_suppressed(topic,norm) VALUES(?,?)").run(topic,row.norm!);
      this.db.prepare("DELETE FROM tm_notes WHERE topic=? AND norm=?").run(topic,row.norm!);
    } else if (!row.current) throw new HostError("conflict","这是历史版本，请刷新后再操作。");
    else if (a.action === "pin" && typeof a.pinned === "boolean") {
      this.db.prepare("UPDATE tm_notes SET pinned=? WHERE id=?").run(Number(a.pinned),a.id);
    } else if (a.action === "confirm") {
      if (row.kind==="candidate") throw new HostError("bad_request","请先选择分类并核对原文。");
      this.db.prepare("UPDATE tm_notes SET confirmed=1, conflict=0 WHERE id=?").run(a.id);
    } else if (a.action === "edit") {
      validate(a.text,a.kind);
      this.db.prepare("UPDATE tm_notes SET current=0 WHERE topic=? AND norm=?").run(topic,row.norm!);
      if (normalize(clean(a.text)) !== row.norm) this.db.prepare("INSERT OR IGNORE INTO tm_suppressed(topic,norm) VALUES(?,?)").run(topic,row.norm!);
      remember(this.db,{ topic, task: row.task as string | null, session: row.session as string | null, item:row.item ? String(row.item) : undefined, source: "manual", ref: String(row.ref), at: now() },
        { text: a.text, kind: a.kind, confirmed: true, pinned: !!row.pinned, evidence: row.kind==="candidate" ? undefined : String(row.evidence) });
    } else throw new HostError("bad_request","无效的记忆操作。");
  }

  /** One batch per topic, then rotate. Older work gets a reserved slot even under sustained interactive traffic. */
  async tick(scheduled = false) {
    if (this.sweeping || this.stopped || !pluginEnabled(this.store,"memory")) return;
    this.sweeping = true;
    try {
      // One shared clock, even with thousands of topics. Only pending queues compete for a slot.
      const time = Date.now();
      const topics = this.db.prepare(`SELECT q.topic FROM tm_queue q JOIN topics p ON p.id=q.topic
        LEFT JOIN tm_settings s ON s.topic=q.topic LEFT JOIN tm_preferences o ON o.scope=q.topic
        WHERE p.archived_at IS NULL AND coalesce(s.paused,0)=0 AND q.due<=? GROUP BY q.topic
        HAVING ?=0 OR unixepoch(coalesce(s.checked,min(q.queued))) / 60 + coalesce(o.minutes,?) <= ?
        ORDER BY s.checked,min(q.queued)`).all(time,Number(scheduled),this.resolved(null).intervalMinutes,Math.floor(time / minute));
      const extra = new Map<string,number>();
      const next = async () => {
        while (topics.length && !this.stopped && this.running.size < maxConcurrent && pluginEnabled(this.store,"memory")) {
          const id = String(topics.shift()!.topic);
          if (!this.running.has(id)) {
            await this.run(id, false);
            // Local extraction can cheaply drain a burst. The next topic always gets its turn first.
            if (!this.stopped && (extra.get(id) ?? 0) < 9 && !this.settings(id).profileId &&
              this.db.prepare("SELECT 1 FROM tm_queue WHERE topic=? AND due<=? LIMIT 1").get(id,Date.now())) {
              extra.set(id,(extra.get(id) ?? 0) + 1);
              topics.push({ topic: id });
            }
          }
          await yieldTurn();
        }
      };
      await Promise.all([next(),next()]);
    } finally { this.sweeping = false; }
  }

  private complete(part: Job | Part, next: number | null) {
    const { revision, item } = part;
    if (next !== null) this.db.prepare("UPDATE tm_queue SET position=?,failures=0,due=0 WHERE revision=?").run(next,revision);
    else {
      this.db.prepare("DELETE FROM tm_queue WHERE revision=?").run(revision);
      if (item) this.db.prepare("INSERT OR IGNORE INTO tm_seen(item) VALUES(?)").run(item);
    }
  }

  private batch(topic: string, manual: boolean) {
    const due = manual ? Number.MAX_SAFE_INTEGER : Date.now();
    const oldest = this.db.prepare("SELECT revision,failures FROM tm_queue WHERE topic=? AND due<=? ORDER BY queued,revision LIMIT 1").get(topic,due);
    if (!oldest) return [];
    // Retry failed entries individually. One malformed passage must not repeatedly poison fresh material.
    const jobs = (oldest.failures
      ? this.db.prepare("SELECT * FROM tm_queue WHERE revision=?").all(oldest.revision!)
      : this.db.prepare("SELECT * FROM tm_queue WHERE topic=? AND due<=? AND failures=0 ORDER BY (revision=?) DESC,priority DESC,queued,revision LIMIT ?")
        .all(topic,due,oldest.revision!,batchSize)) as unknown as Job[];
    // Reserve room for instructions and nearby decisions. Bound UTF-8 bytes rather than assuming ASCII tokens.
    let budget = 11500;
    const parts: Part[] = [];
    for (const job of jobs) {
      if (budget < 400) break;
      const item = this.store.getItem(job.item);
      const text = item && memoryText(item,this.db);
      if (!item || !text || job.task && this.store.getTask(job.task)?.botId) {
        this.complete(job,null);
        continue;
      }
      const fragment = text.slice(job.position,job.position + Math.min(3000, Math.floor(budget / 3)));
      const end = job.position + fragment.length;
      parts.push({ ...job, topic, ref: job.item, source: item.type === "user" ? "user" : "agent", text: fragment, next: end < text.length ? end : null, at: item.createdAt });
      budget -= Buffer.byteLength(fragment) + 50;
    }
    return parts;
  }

  private run(topic: string, manual: boolean) {
    return withPluginWork(this.store,"memory",() => this.organize(topic,manual));
  }

  private async organize(topic: string, manual: boolean) {
    const startedAt = now();
    const control = new AbortController();
    const config = this.settings(topic);
    if ((!manual && config.paused) || this.stopped || this.store.getTopic(topic)?.archivedAt !== null) return;
    this.running.set(topic, control);
    let parts: Part[] = [];
    try {
      parts = this.store.transaction(() => this.batch(topic,manual));
      const prior = parts.length && config.profileId ? memories(this.db,topic,{kind:"decision"},8).filter(n => !n.conflict) : [];
      let findings: Finding[] = [];
      if (parts.length && config.profileId) {
        this.checkChannel(config.profileId);
        const model = config.model ?? readModelPrefs(this.store)[config.profileId]?.model ?? this.requireProfile(config.profileId).model;
        findings = await modelFindings(this.store,config.profileId,model,config.effort,parts,prior,AbortSignal.any([control.signal, AbortSignal.timeout(120000)]),input => {
          // A cold plugin start can overlap a channel, scope or source change.
          if (!this.valid(topic,config) || !this.current(topic,parts)) throw new Error("专题或整理材料已变化。");
          this.checkChannel(input.profileId);
          return this.runtime.replyOnly!(input);
        });
      } else if (parts.length) findings = await localFindings(this.store,parts,control.signal);
      if (control.signal.aborted || !this.valid(topic,config)) return;
      this.store.transaction(() => {
        // A model saw all the inputs together. Discard the whole reply if even one moved or changed.
        if (!this.current(topic,parts)) return;
        for (const [index,part] of parts.entries()) {
          for (const finding of findings.filter(d => d.index === index)) {
            if (this.db.prepare("SELECT 1 FROM tm_suppressed WHERE topic=? AND norm=?").get(topic,normalize(clean(finding.text)))) continue;
            if (finding.replaces) {
              const old = prior.find(n => n.id === finding.replaces);
              // A model can supersede its own tentative decision only with a later explicit human correction.
              if (old && normalize(old.text) === normalize(finding.text)) continue;
              if (!old || finding.conflict || part.source !== "user" || finding.kind !== "decision" || old.at >= part.at ||
                !this.db.prepare("UPDATE tm_notes SET current=0 WHERE topic=? AND id=? AND kind='decision' AND source='user' AND current=1 AND pinned=0 AND confirmed=0").run(topic,finding.replaces).changes) finding.conflict = true;
            }
            remember(this.db,part,finding);
          }
          if (config.profileId && part.next===null) this.db.prepare("UPDATE tm_notes SET current=0 WHERE topic=? AND item=? AND kind='candidate' AND current=1").run(topic,part.ref);
          this.complete(part,config.profileId ? part.next : null);
        }
        this.checked(topic, startedAt, this.db.prepare("SELECT 1 FROM tm_queue WHERE topic=? AND failures>0 LIMIT 1").get(topic) ? config.error : null);
      });
    } catch {
      if (control.signal.aborted || !this.valid(topic,config)) return;
      this.store.transaction(() => {
        for (const p of parts) this.db.prepare("UPDATE tm_queue SET failures=failures+1,due=? WHERE revision=?")
          .run(Date.now() + Math.min(60, config.intervalMinutes * 2 ** p.failures) * minute,p.revision);
        this.checked(topic, startedAt, "整理未完成，已保留进度。请检查模型渠道或稍后重试。");
      });
    } finally { this.running.delete(topic); }
  }

  private valid(topic: string, config: Settings) {
    if (!pluginEnabled(this.store,"memory")) return false;
    const p = this.store.getTopic(topic);
    return !!p && !p.archivedAt && this.settings(topic).generation === config.generation;
  }

  private current(topic: string, parts: Part[]) {
    const stillCurrent = this.db.prepare("SELECT 1 FROM tm_queue WHERE revision=? AND topic=? AND position=?");
    return parts.every(p => {
      if (!stillCurrent.get(p.revision,topic,p.position)) return false;
      if (p.source!=="agent") return true;
      const item=this.store.getItem(p.ref);
      return !!item && memoryText(item,this.db).slice(p.position,p.position+p.text.length)===p.text;
    });
  }

  private checked(topic: string, startedAt: string, error: string | null) {
    this.db.prepare("INSERT INTO tm_settings(topic,checked,error) VALUES(?,?,?) ON CONFLICT(topic) DO UPDATE SET checked=excluded.checked,error=excluded.error").run(topic,startedAt,error);
  }
}
