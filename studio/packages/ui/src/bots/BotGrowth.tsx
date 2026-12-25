import { type ReactNode, useEffect, useRef, useState } from "react";
import { BOT_SKILL_LIMIT, supportsReadOnlyBotRuntime, type BotSkillCatalog, type BotSkillRef, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { IconBranch, IconPeople, IconRead, IconSparkle } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { SKIN_BOT_ASTROLABE_STYLES, useActiveSkin, type SkinBotAstrolabeStyle } from "../lib/skin.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { useDeliverySummary } from "./stationData.js";
import { BotAstrolabe } from "./BotAstrolabe.js";
import { BotAvatar, randomBotMascot } from "./BotAvatar.js";
import { learnedChanges, lineage, newColleague, type Lineage } from "./growthModel.js";
import "./botGrowth.css";

type GrowthProps = {
  link: HostLink; bot: StudioBot; bots: readonly StudioBot[]; partner?: StudioBot; profiles: readonly ModelProfile[];
  onClose(): void; onBusy?(busy: boolean): void;
};
const pages = [
  { id: 23, label: "装备", Icon: IconRead }, { id: 24, label: "孵化", Icon: IconSparkle },
  { id: 25, label: "拜师", Icon: IconPeople }, { id: 26, label: "家谱", Icon: IconBranch },
] as const;
const familyKey = "amo.bot.growth.v1";
const message = (err: unknown) => err instanceof Error ? err.message : String(err);
function remember(relation: Lineage) {
  const family = lineage(readStoredJson(familyKey));
  const previous = family.filter(row => row.to !== relation.to || row.kind !== relation.kind || row.from[0] !== relation.from[0]);
  const next = [relation, ...previous];
  writeStoredJson(familyKey, next);
  return JSON.stringify(readStoredJson(familyKey)) === JSON.stringify(next);
}

export function BotGrowth(props: GrowthProps) {
  const { bot, bots, partner, link, profiles } = props;
  const skin = useActiveSkin();
  const [preview, setPreview] = useState<SkinBotAstrolabeStyle>();
  const edition = preview ?? skin.botStatus.astrolabeStyle ?? "eclipse";
  const [page, setPage] = useState<number>(23);
  const others = bots.filter(candidate => candidate.id !== bot.id);
  const [other, setOther] = useState(partner?.id ?? others[0]?.id);
  const peer = others.find(candidate => candidate.id === other);
  const [busy, setBusy] = useState(false);
  // A saved skill must be available for fusion even before the live roster refresh arrives.
  const [lastSave, setLastSave] = useState<{ before: StudioBot; saved: StudioBot }>();
  const currentBot = lastSave?.before === bot ? lastSave.saved : bot;
  const { stats, badge } = useDeliverySummary(link, bot.id);
  const [savePill, setSavePill] = useState<{ state: "idle" | "saving" | "saved" | "error"; text: string }>({ state: "idle", text: "改动自动保存" });
  const pillTimer = useRef<number>(0);

  useEffect(() => () => window.clearTimeout(pillTimer.current), []);

  function updateAutoSaveStatus(next: { state: "idle" | "saving" | "saved" | "error"; text: string }) {
    window.clearTimeout(pillTimer.current);
    setSavePill(next);
    if (next.state === "saved") {
      pillTimer.current = window.setTimeout(() => setSavePill({ state: "idle", text: "改动自动保存" }), 1800);
    }
  }

  const profileLabel = profiles.find(p => p.id === currentBot.profileId)?.label ?? "默认渠道";
  const pair = page === 24 || page === 25;

  const picker = <>
      <BotAvatar botId={currentBot.id} name={currentBot.name} avatar={currentBot.avatar} size={32} /><strong>{currentBot.name}</strong>
      {pair && <><span>{page === 25 ? "向谁学习" : "＋"}</span>
        {peer && <BotAvatar botId={peer.id} name={peer.name} avatar={peer.avatar} size={28} />}
        <select className="field" aria-label="选择搭档" value={peer?.id ?? ""} disabled={!others.length || busy} onChange={event => setOther(event.target.value)}>
          {!peer && <option value="">选择机器人</option>}
          {others.map(candidate => <option value={candidate.id} key={candidate.id}>{candidate.name}</option>)}
        </select></>}
  </>;
  return <section className="bot-astro" data-edition={edition} data-testid="bot-growth" aria-label="机器人成长工坊">
    <div className="astro-subbar">
      <div className="astro-hero">
        <span className="astro-hero-orb"><BotAvatar botId={currentBot.id} name={currentBot.name} avatar={currentBot.avatar} size={28} /></span>
        <div className="astro-hero-title">
          <strong title={profileLabel + " · 验收 " + (stats?.accepted ?? 0) + " 次"}>成长工坊 <span className="astro-pill gold">{badge}</span></strong>
          <small>{currentBot.name} · {currentBot.skills?.length ?? 0} 项生效</small>
        </div>
      </div>

      <div className="astro-seg" role="tablist" aria-label="成长工坊分区">
        {pages.map(({ id, label, Icon }) => (
          <button type="button" key={id} disabled={busy} aria-pressed={page === id} onClick={() => setPage(id)}>
            <small aria-hidden="true">{id}</small><Icon />{label}
          </button>
        ))}
      </div>

      {page === 23 && (
        <div className="astro-subbar-right">
          <select className="field astro-edition" aria-label="星盘外观" title="仅切换当前工位的外观" value={preview ?? ""} onChange={e => setPreview(SKIN_BOT_ASTROLABE_STYLES.find(item => item.id === e.currentTarget.value)?.id)}>
            <option value="">跟随主题</option>
            {SKIN_BOT_ASTROLABE_STYLES.map(style => <option key={style.id} value={style.id}>{style.name}</option>)}
          </select>
          <span className={`astro-autosave${savePill.state === "idle" ? " idle" : savePill.state === "saving" ? " saving" : ""}`} role="status">
            {savePill.state === "saved" ? `✓ ${savePill.text}` : savePill.text}
          </span>
        </div>
      )}
    </div>

    {page === 23 ? (
      <BotAstrolabe
        key={bot.id}
        edition={edition}
        link={link}
        bot={currentBot}
        onBusy={value => { setBusy(value); props.onBusy?.(value); }}
        onSaved={saved => setLastSave({ before: bot, saved })}
        onAutoSaveStatus={updateAutoSaveStatus}
      />
    ) : (
      <div className="astro-subpage">
        <div className="bot-growth">
          {pair && (page === 25 || !peer) && <div className="growth-row">{picker}</div>}
          {page === 26 ? <Family {...props} bot={currentBot} choose={setPage} /> : pair && !peer ? <p>{others.length ? "请选择一位搭档。" : "请先创建另一位机器人。"}</p> :
            <GrowthEditor picker={picker} equip={() => setPage(23)} key={[page, bot.id, peer?.id].join("/")} {...props} bot={currentBot} partner={peer} page={page} busy={busy}
              setBusy={value => { setBusy(value); props.onBusy?.(value); }} onSaved={saved => setLastSave({ before: bot, saved })} />}
        </div>
      </div>
    )}
  </section>;
}

function GrowthEditor({ picker, equip, link, bot: current, bots, partner, profiles, page, busy, setBusy, onClose, onSaved }: GrowthProps & { picker: ReactNode; equip(): void; page: number; busy: boolean; setBusy(value: boolean): void; onSaved(saved: StudioBot): void }) {
  // Freeze the edit base. The live roster may refresh while this draft is open.
  const [bot] = useState(current);
  const [teacher] = useState(partner);
  const fusion = page === 24, learn = page === 25;
  const choices = profiles.filter(row => !row.hidden && !row.unavailable && supportsReadOnlyBotRuntime(row.runtime));
  const [profileId, setProfileId] = useState(() => fusion ? choices.find(p => p.id === bot.profileId)?.id ?? choices[0]?.id ?? "" : bot.profileId);
  const profile = choices.find(entry => entry.id === profileId);
  const [name, setName] = useState(() => fusion ? (bot.name + " × " + teacher?.name).slice(0, 40) : bot.name);
  const [avatar, setAvatar] = useState(() => randomBotMascot());
  const [purpose, setPurpose] = useState(() => fusion ? [bot.purpose, teacher?.purpose].join("\n\n") : "");
  const [memory, setMemory] = useState("");
  const [teachPurpose, setTeachPurpose] = useState(false);
  const [picked, setPicked] = useState<BotSkillRef[]>(() => fusion ? [] : bot.skills ?? []);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const guard = useRef(false);
  const update = learnedChanges(bot, purpose, memory, picked);
  const tooLong = (fusion ? purpose.length : update.changes.purpose?.length ?? 0) > 8000 || (update.changes.memory?.length ?? 0) > 32000;
  const duplicate = fusion && bots.some(row => row.name === name.trim());
  const changed = fusion ? !!profile && !!name.trim() && !!purpose.trim() && !duplicate : !!Object.keys(update.changes).length;
  const inherited = fusion ? [...bot.skills ?? [], ...teacher?.skills ?? []] : learn ? teacher?.skills ?? [] : undefined;
  const added = picked.filter(row => fusion || !bot.skills?.some(ref => ref.id === row.id));
  const removed = fusion ? [] : (bot.skills ?? []).filter(row => !picked.some(ref => ref.id === row.id));

  async function save() {
    if (guard.current || !changed || busy || tooLong || done) return;
    guard.current = true;
    setBusy(true); setError("");
    try {
      let recorded = true;
      if (fusion && profile && teacher) {
        const created = await call(link, "POST /api/bots", {}, newColleague(profile, name, avatar, purpose, picked));
        recorded = remember({ kind: "fusion", from: [bot.id, teacher.id], to: created.id });
      } else if (!fusion) {
        onSaved(await call(link, "PUT /api/bots/:id", { id: bot.id }, update));
        if (learn && teacher) recorded = remember({ kind: "mentor", from: [teacher.id], to: bot.id });
      } else throw new Error("请重新选择搭档和渠道。");
      setDone((fusion ? "已创建「" + name.trim() + "」。" : "已为「" + bot.name + "」保存更改。") + (recorded ? "" : "本机存储不可用，家谱没有保存。"));
    } catch (err) { setError(message(err)); }
    finally { guard.current = false; setBusy(false); }
  }
  if (done) return <div className="growth-result"><strong role="status">{done}</strong><button type="button" className="btn-primary" onClick={onClose}>完成</button></div>;
  return <fieldset disabled={busy} className="growth-editor">
    {fusion && teacher && <div className="growth-line growth-origin">
      {picker}
      <small>→ 孵化 →</small><BotAvatar botId={null} name={name} avatar={avatar} size={30}/><strong>{name || "新机器人"}</strong><small>独立配置 · 只读</small>
    </div>}
    <div className={learn ? "growth-choices learning" : "growth-choices"}>
      <div className="growth-inputs">
        <strong>{fusion ? "新机器人" : "学习内容"}</strong>
        {fusion && <>
          <div className="growth-row">
            <BotAvatar botId={null} name={name} avatar={avatar} size={40} />
            <button className="btn-ghost small" type="button" onClick={() => setAvatar(randomBotMascot(avatar))}>换头像</button>
            <input className="field" aria-label="新机器人名称" maxLength={40} placeholder="新机器人名称" value={name} onChange={event => setName(event.target.value)} />
          </div>
          <label className="growth-field">新机器人的渠道
            <select className="field" aria-label="新机器人的渠道" value={profileId} onChange={event => { setProfileId(event.target.value); setPicked([]); }}>
              {choices.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <p>{profile ? "独立创建，只读权限，无绑定项目，长期记忆为空。使用本机共有技能，关闭接单与同群转问。切换渠道会清空所选技能。" : "缺少支持只读权限的可用渠道。"}</p>
          <label className="growth-field">合并后的职责 · 可编辑<textarea className="field" rows={3} value={purpose} onChange={event => setPurpose(event.target.value)} /></label>
        </>}
        {learn && teacher && <>
          <p>只把你选中的内容追加给「{bot.name}」。原职责、记忆和技能都会保留。长期记忆会用于后续聊天，请检查隐私和项目范围。</p>
          <label className="growth-check"><input type="checkbox" checked={teachPurpose} onChange={event => { setTeachPurpose(event.target.checked); setPurpose(event.target.checked ? teacher.purpose : ""); }} />学习「{teacher.name}」的职责</label>
          {teachPurpose && <textarea className="field" rows={3} aria-label="追加职责" value={purpose} onChange={event => setPurpose(event.target.value)} />}
          <details><summary>挑选经验片段</summary>
            {teacher.memory.trim() ? <div className="growth-lessons">{teacher.memory.split(/\n\s*\n/).map((part, index) => part.trim() && <button key={index} type="button"
              onClick={() => setMemory(previous => [previous, part.trim()].filter(Boolean).join("\n\n"))}>{part.trim()}</button>)}</div> : <p>对方还没有长期记忆。</p>}
          </details>
          <details><summary>查看已有记忆</summary><div className="growth-preview">{bot.memory || "暂无长期记忆"}</div></details>
          <textarea aria-label="追加经验" className="field" rows={2} placeholder="点选上面的片段，或写下要追加的经验" value={memory} onChange={event => setMemory(event.target.value)} />
        </>}
      </div>
      <GrowthSkills botId={fusion ? null : bot.id} equip={equip} key={profileId} link={link} profileId={profileId} workspaceId={fusion ? null : bot.workspaceId} name={name} avatar={fusion ? avatar : bot.avatar} skills={picked} inherited={inherited} locked={learn ? bot.skills : undefined} onChange={setPicked} />
    </div>
    {(added.length > 0 || removed.length > 0) && <p>{added.length > 0 && "装备「" + added.map(row => row.name).join("、") + "」 "}{removed.length > 0 && "卸下「" + removed.map(row => row.name).join("、") + "」"}</p>}
    {learn && (purpose || memory) && <details><summary>预览保存后的文字</summary><div className="growth-preview">{update.changes.purpose && "职责\n" + update.changes.purpose}{update.changes.memory && "\n\n长期记忆\n" + update.changes.memory}</div></details>}
    {duplicate && <p role="alert" className="form-error">已有同名机器人，请更换名称。</p>}
    {tooLong && <p role="alert" className="form-error">请精简内容。职责上限 8000 字，长期记忆上限 32000 字。</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="growth-row growth-actions"><p>仅保存配置，不发消息。</p>
      <button type="button" className="btn-primary" disabled={!changed || tooLong || busy} onClick={() => void save()}>{busy ? "保存中…" : fusion ? "创建新机器人" : learn ? "确认学习" : "保存装备"}</button>
    </div>
  </fieldset>;
}
type SkillProps = {
  botId: string | null;
  equip(): void;
  link: HostLink; profileId: string; workspaceId: string | null; name: string; avatar?: string | null;
  skills: BotSkillRef[]; inherited?: BotSkillRef[]; locked?: BotSkillRef[]; onChange(rows: BotSkillRef[]): void;
};
function GrowthSkills({ botId, equip, link, profileId, workspaceId, name, avatar, inherited, locked, skills, onChange }: SkillProps) {
  const [catalog, setCatalog] = useState<BotSkillCatalog>();
  const [shared, setShared] = useState<BotSkillRef[]>([]);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [drag, setDrag] = useState<BotSkillRef>();
  const [over, setOver] = useState(false);
  const [dropped, setDropped] = useState(false);
  useEffect(() => {
    let active = true;
    if (profileId) void Promise.all([
      call(link, "POST /api/bot-skills/catalog", {}, { profileId, workspaceId }),
      call(link, "GET /api/bot-skills/shared"),
    ]).then(([available, common]) => {
      if (active) { setCatalog(available); setShared(common); }
    }, err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [link, profileId, workspaceId, retry]);
  useEffect(() => {
    if (!dropped) return;
    const timer = setTimeout(() => setDropped(false), 560);
    return () => clearTimeout(timer);
  }, [dropped]);
  const known = new Map(catalog?.skills.map(skill => [skill.id, skill]));
  const pool = inherited ?? [...skills, ...known.values()];
  const unique = new Map(pool.map(skill => [skill.id, skill]));
  const visible = [...unique.values()].filter(skill => [skill.name, skill.label, known.get(skill.id)?.description].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  function toggle(skill: BotSkillRef, add: boolean) {
    const { id, name, source, label } = known.get(skill.id) ?? skill;
    onChange(add ? [...skills, { id, name, source, label }] : skills.filter(row => row.id !== id));
  }
  function end() { setDrag(undefined); setOver(false); }
  const selectable = visible.filter(row => {
    const choice = known.get(row.id);
    return choice && !choice.unavailable && !shared.some(s => s.id === row.id) && !locked?.some(s => s.id === row.id);
  });
  const allSelected = selectable.length > 0 && selectable.every(row => skills.some(s => s.id === row.id));
  function toggleVisible() {
    if (allSelected) onChange(skills.filter(s => !selectable.some(row => row.id === s.id)));
    else onChange([...skills, ...selectable.filter(row => !skills.some(s => s.id === row.id)).map(({ id, name, source, label }) => ({ id, name, source, label }))].slice(0, BOT_SKILL_LIMIT));
  }
  return <div className="growth-skills">
    <div className="growth-row"><strong>{locked ? "可学习的技能" : "选择继承的技能"}</strong>
      <button type="button" className="link-btn" disabled={!selectable.length} onClick={toggleVisible}>{allSelected ? "清空所选" : "全选可用技能"}</button>
    </div>
    <div className={"growth-slot" + (drag || dropped ? " bot-drag-zone" : "")} data-drag-style={document.documentElement.dataset.botDragStyle || "marching"}
      data-bot-over={over ? "join" : undefined} data-bot-dropped={dropped ? "join" : undefined}
      onDragOver={event => { if (drag) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setOver(true); } }}
      onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false); }}
      onDrop={event => {
        if (!drag) return;
        event.preventDefault();
        if (skills.length < BOT_SKILL_LIMIT && !skills.some(skill => skill.id === drag.id)) { toggle(drag, true); setDropped(true); }
        end();
      }}>
      <BotAvatar botId={botId} name={name} avatar={avatar} size={26} />
      <strong>{over && drag ? "松手装备「" + drag.name + "」" : drag ? "拖到这里装备" : name}</strong>
      <small>{skills.length} / {BOT_SKILL_LIMIT}</small>
    </div>
    {error ? <p role="alert" className="form-error">{error} <button className="link-btn" type="button" onClick={() => { setError(""); setRetry(n => n + 1); }}>重试</button></p> :
      !catalog ? <p>{profileId ? "正在核对技能…" : "请先选择渠道。"}</p> : <>
        {catalog.note && <p>{catalog.note}</p>}
        {shared.length > 0 && <p>共有技能 · {shared.map(row => row.name).join("、")}</p>}
        {unique.size > 5 && <input type="search" className="field" aria-label="筛选技能" placeholder="查找技能或来源" value={query} onChange={event => setQuery(event.target.value)} />}
        {visible.length ? <div className="growth-list">{visible.map(row => {
          const skill = known.get(row.id);
          const have = skills.some(ref => ref.id === row.id);
          const common = shared.some(ref => ref.id === row.id);
          const reason = common ? "共有技能" : locked?.some(ref => ref.id === row.id) ? "已经装备" : !skill ? "当前渠道或项目不可用" : skill.unavailable;
          const disabled = common || !!locked?.some(ref => ref.id === row.id) || !have && (!!reason || skills.length >= BOT_SKILL_LIMIT);
          const draggable = !disabled && !have;
          return <label key={row.id} className="growth-check" title={skill?.description} draggable={draggable}
            onDragStart={event => {
              if (!draggable) { event.preventDefault(); return; }
              event.dataTransfer.effectAllowed = "copy";
              event.dataTransfer.setData("application/x-amo-growth-skill", "skill");
              setDropped(false); setDrag(row);
            }} onDragEnd={end}>
            <input type="checkbox" disabled={disabled} checked={common || have} onChange={event => toggle(row, event.target.checked)} />
            <span>{row.name}</span><small>{reason || row.label}</small>
          </label>;
        })}</div> : <p>{query.trim() ? "没有匹配的技能。" : inherited ? "暂时没有可继承的专用技能。" : "没有找到可用的技能。"}</p>}
      </>}
    {!locked && <button type="button" className="link-btn" onClick={equip}>调整星盘</button>}
  </div>;
}

function Family({ bots, bot, choose }: GrowthProps & { choose(page: number): void }) {
  const family = lineage(readStoredJson(familyKey)).filter(row => row.to === bot.id || row.from.includes(bot.id));
  const roster = new Map(bots.map(b => [b.id, b]));
  const face = (id: string) => <span key={id} className="growth-face"><BotAvatar botId={roster.get(id)?.id} name={roster.get(id)?.name ?? "旧成员"} avatar={roster.get(id)?.avatar} size={22} />{roster.get(id)?.name ?? "已移除"}</span>;
  return <>
    <strong>本机家谱 · {family.length} 条记录</strong>
    {family.length ? <div className="growth-list">{family.map((row, i) => <div className="growth-line" key={i}>{row.from.map(face)}<small>{row.kind === "mentor" ? "传授给" : "孵化出"} →</small>{face(row.to)}</div>)}</div> : <p>孵化或拜师后，这里会记下彼此的关系。</p>}
    <div className="growth-row"><button className="btn-ghost small" type="button" onClick={() => choose(24)}>孵化机器人</button>
      <button className="btn-ghost small" type="button" onClick={() => choose(25)}>拜师学习</button></div>
    <strong>机器人</strong>
    {bots.map(b => <div key={b.id} className="growth-roster">{face(b.id)}<small>{b.id === bot.id ? "当前工位" : "本机搭档"} · {b.skills?.length ?? 0} 项专用技能</small></div>)}
  </>;
}
