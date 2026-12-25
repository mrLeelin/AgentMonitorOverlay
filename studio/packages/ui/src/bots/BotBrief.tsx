import { useEffect, useMemo, useRef, useState } from "react";
import type { Session, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { ArrowLeftRight, Check, ChevronDown, ClipboardCheck, FileText, Layers, MessageSquare, Pencil, Search, Send, SlidersHorizontal, UserPlus } from "lucide-react";
import { BriefMaterials, topicSnapshot } from "./BriefMaterials.js";
import { referenceScopes, sessionReference, type ReferenceScope } from "./watchActivity.js";
import { BotAvatar } from "./BotAvatar.js";
import { briefLayout, briefRecipients, briefText, estimateBriefTokens, joinCards, joinPairs, reviewBranches, submittedMembers, suggestions, type ClassifiedMaterial } from "./briefContent.js";
import { type BotAction } from "./botSurface.js";
import { BotWatch } from "./BotWatch.js";
import { TaskReminder } from "./TaskReminder.js";
import { useLab } from "./labFlags.js";
import "./briefTools.css";

type Props = {
  onRemember(text: string): void;
  sessions: readonly Session[];
  action: BotAction; link: HostLink; live: boolean; bots: readonly StudioBot[]; tasks: readonly Task[]; workspaces: readonly Workspace[];
  busy: boolean; setBusy(value: boolean): void; onClose(): void; onChat(bot: StudioBot, session: Session): void;
};
export function BotBrief({ action, sessions, link, live, bots, tasks, workspaces, busy, setBusy, onClose, onChat, onRemember }: Props) {
  const enabled = useLab();
  const layout = briefLayout(action);
  const multi = layout === "multi";
  const original = action.items[0]!;
  const [topic] = useState(() => !multi && original.kind === "topic" ? topicSnapshot(original, tasks, sessions) : undefined);
  const [items, setItems] = useState<ClassifiedMaterial[]>(topic ? [topic.item] : action.items);
  const [more, setMore] = useState(false);
  const extras = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<ReferenceScope>("仅会话信息");
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState("");
  const references = useRef(new Map<ReferenceScope, string>());
  const lookup = useRef(0);
  const canRead = original.kind === "session" && original.key && !multi && sessions.some(row => row.id === original.key && !row.archivedAt && row.runtime !== "remote");
  async function selectRange(next: ReferenceScope) {
    if (!canRead || !original.key) return;
    const ticket = ++lookup.current;
    if (!reading && !readError) references.current.set(range, items[0]!.text);
    setRange(next);
    setReading(true);
    setReadError("");
    try {
      let content = references.current.get(next);
      if (content === undefined) {
        const rows = await call(link, "GET /api/sessions/:id/items", { id: original.key }, undefined, { tail: "1000" });
        const excerpt = sessionReference(rows, next);
        if (!excerpt) throw new Error("最近记录中没有完整回复。");
        content = excerpt + "\n\n" + original.text;
      }
      if (ticket === lookup.current) setItems([{ ...items[0]!, text: content }]);
    } catch (err) {
      if (ticket === lookup.current) setReadError((err instanceof Error ? err.message : "会话读取失败。") + " 请改选其他引用范围。");
    } finally {
      if (ticket === lookup.current) setReading(false);
    }
  }
  const [locate, setLocate] = useState(false);
  const [contract, setContract] = useState(false);
  const [delivery, setDelivery] = useState(false);
  const [scope, setScope] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [evidence, setEvidence] = useState("");
  const [pending, setPending] = useState("");
  const [receipt, setReceipt] = useState<{ text: string; message: string }>();
  const options = suggestions(action.items, action.number);
  const [choice, setChoice] = useState(0);
  const [drafts, setDrafts] = useState(() => options.map(([, prompt]) => prompt));
  const instruction = drafts[choice]!;
  const [join, setJoin] = useState(false);
  const [reports, setReports] = useState<Record<string, string>>({});
  const [delivered, setDelivered] = useState<Record<string, Session>>({});
  const [joined, setJoined] = useState<string[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const attempts = useRef(new Map<string, string>());
  const sending = useRef(false);
  const { recipients, ready, remaining, blocked } = briefRecipients(action.ids, bots, delivered);
  const cards = useMemo(() => items.filter(item => item.kind === "task" && item.taskId), [items]);
  const targets = useMemo(() => join && live ? joinCards(cards, tasks) : [], [join, live, cards, tasks]);
  const branches = useMemo(() => reviewBranches(targets), [targets]);
  const [checked, setChecked] = useState<{ branches: typeof branches; submitted?: Map<string, Set<string>>; error?: string }>();
  useEffect(() => {
    if (!branches.size) return;
    let active = true;
    void submittedMembers(branches, (id, parentTaskId, cursor) =>
      call(link, "GET /api/tasks/:id/workflow/summary", { id }, undefined, { parentTaskId, ...(cursor ? { cursor } : {}) })
    ).then(submitted => {
      if (active) setChecked({ branches, submitted });
    }, () => {
      if (active) setChecked({ branches, error: "未能核对下级交付，请切回「咨询意见」后重新选择「添加协作」。" });
    });
    return () => { active = false; };
  }, [link, branches]);
  const review = checked?.branches === branches ? checked : undefined;
  const pairs = joinPairs(targets, action.ids, recipients, workspaces, joined, skipped, review?.submitted);
  const eligible = pairs.filter(pair => pair.selected && !pair.conflict);
  const joinWarning = branches.size && !review ? "正在核对下级交付…" : review?.error || (pairs.some(pair => pair.conflict) ? "同一机器人不能同时加入上下级任务，请取消勾选其中一张卡片。" : "");
  const text = briefText(instruction, items, {
    locate: enabled(62) && locate ? tasks : undefined,
    classify: enabled(63),
    contract: enabled(74) && contract ? { scope, acceptance } : undefined,
    delivery: enabled(76) && delivery ? { evidence, pending } : undefined,
  });
  const attachments = [...new Set(items.flatMap(item => item.attachmentId || []))];
  const locked = busy || Object.keys(delivered).length > 0 || joined.length > 0;
  const rangeWarning = reading ? "正在读取会话…" : readError || (range !== "仅会话信息" && !canRead ? "会话已不可用，请关闭后重试。" : "");
  const sendWarning = blocked ? "待发送成员已暂停、移除或关闭接收消息，请先核对成员。" : text.length > 20000 ? "消息超过 20,000 字，请精简引用内容。" : "";
  const warning = !live ? "工作台正在重新连接" : rangeWarning || (join ? joinWarning : sendWarning);
  const single = items.length === 1 && recipients.length === 1 && recipients[0];
  const reminderTask = original.kind === "task" && !multi ? tasks.find(t => t.id === original.taskId) : undefined;
  function changeTab(next: boolean) { setJoin(next); setReports({}); if (!next) setSkipped([]); }
  async function apply() {
    if (sending.current || warning || !live || !items.length) return;
    sending.current = true;
    setBusy(true);
    const errors: Record<string, string> = {};
    const report = (key: string, error: unknown) => { errors[key] = error instanceof Error ? error.message : String(error); };
    try {
      if (join) {
        for (const { key, item, bot } of eligible) {
          if (!bot) continue;
          try {
            await call(link, "PATCH /api/tasks/:id/capabilities", { id: item.taskId! }, { add: bot.id });
            setJoined(old => [...old, key]);
          } catch (error) { report(key, error); }
        }
      } else {
        // Reuse an attempt ID across lost receipts, including a partial team delivery.
        for (const bot of ready) {
          const key = JSON.stringify([bot.id, text, attachments]);
          const id = attempts.current.get(key) ?? crypto.randomUUID();
          attempts.current.set(key, id);
          try {
            const session = await call(link, "POST /api/bots/:id/chat", { id: bot.id }, { id, text, attachments });
            setDelivered(old => ({ ...old, [bot.id]: session }));
            if (single) onChat(bot, session);
          } catch (error) { report(bot.id, error); }
        }
      }
      setReports(errors);
    } finally { sending.current = false; setBusy(false); }
  }
  const submit = busy ? "处理中…" : join ? "确认加入 · " + eligible.length : !remaining ? "已送达" :
    action.ids.length > 1 ? "发送给 " + remaining + " 位机器人" : layout === "task" && choice === 1 ? "请求验收" :
    layout === "quick" || layout === "task" ? "发送提问" : !multi && original.kind === "commit" ? "开始审查" : "开始分析";
  const picker = <div className="bot-brief-picks brief-intents">
    {options.map(([name], i) => {
      const Icon = (layout === "pro" ? [Search, FileText, ClipboardCheck] : layout === "task" ? [MessageSquare, ClipboardCheck] :
        multi ? [ArrowLeftRight, Layers, ClipboardCheck] : [MessageSquare, ArrowLeftRight, Pencil])[i]!;
      return <button type="button" key={name} className="btn-ghost" aria-pressed={!join && choice === i} aria-label={name} disabled={locked}
        onClick={() => { changeTab(false); setChoice(i); }}><Icon size={17}/>{name}
        {layout === "task" && <small>{i ? "按标准核对交付" : "单独聊天，不改任务"}</small>}
        {layout === "pro" && choice === i && <Check className="brief-tick" size={16}/>}</button>;
    })}
    {layout === "task" && cards.length > 0 && <button type="button" className="btn-ghost brief-join" aria-label="添加协作" aria-pressed={join} disabled={locked} onClick={() => changeTab(true)}>
      <UserPlus size={17}/>添加协作<small>借用能力，不发消息</small></button>}
  </div>;
  const materials = <BriefMaterials items={items} link={link} tasks={tasks} topic={topic?.rows ?? []} locked={locked || reading || !!readError}
    classify={enabled(63)} meal={enabled(85)} collection={multi ? action.number === "15" ? "画布圈选" : "资料背包" : undefined} onChange={setItems}/>;
  return <div className="bot-brief">
    <div className="brief-scroll">
    {(!recipients[0] || recipients.length > 1) && <div className="bot-brief-people">{recipients.map((bot, i) => <span key={action.ids[i]}>
      {bot && <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={21} />}{bot?.name ?? (delivered[action.ids[i]!] ? "成员已移除 · 已送达" : "成员已移除")}
      {bot && delivered[bot.id] && <button type="button" className="link-btn" onClick={() => onChat(bot, delivered[bot.id]!)}>打开聊天</button>}
      {reports[action.ids[i]!] && <small role="alert">{reports[action.ids[i]!]}</small>}
    </span>)}</div>}
    {recipients.length === 1 && recipients[0] && reports[recipients[0].id] && <div role="alert" className="form-error">{reports[recipients[0].id]}</div>}
    {layout === "task" && <>{materials}{picker}</>}
    {multi && cards.length > 0 && <div className="bot-brief-picks">
      <button type="button" className="btn-ghost" aria-pressed={!join} disabled={locked} onClick={() => changeTab(false)}>咨询意见</button>
      <button type="button" className="btn-ghost" aria-pressed={join} disabled={locked} onClick={() => changeTab(true)}>添加协作</button>
    </div>}
    {join ? <>
      <p>只借用机器人的职责、经验和技能，下一轮生效。任务归属和模型保持不变。{items.length > cards.length && "其他资料不参与此操作。"}</p>
      <div className="bot-brief-pairs">{pairs.map(({ item, bot, key, reason, selected, conflict }) => <div key={key}>
        <label>{cards.length > 1 && <input type="checkbox" checked={selected} disabled={busy || !!reason}
          onChange={() => setSkipped(old => selected ? [...old, key] : old.filter(k => k !== key))} />}
          {item.title} · {bot?.name ?? "成员已移除"}
        </label>
        <strong>{reason || (conflict ? "上下级冲突" : !selected ? "不加入" : reports[key] || "待加入")}</strong>
      </div>)}</div>
    </> : <>
      {canRead && <label className="brief-range">会话引用范围<select disabled={locked || !live} value={range}
        onChange={e => void selectRange(referenceScopes[e.target.selectedIndex]!)}>{referenceScopes.map(label => <option key={label}>{label}</option>)}</select></label>}
      <div className="brief-work">
        {layout !== "task" && !rangeWarning && materials}
        {single && !multi && (original.kind === "topic" || original.kind === "session") && <BotWatch bot={single} item={original} onClose={onClose} />}
        {single && reminderTask && <TaskReminder key={reminderTask.id} link={link} bots={[single]} task={reminderTask}
          workspace={workspaces.find(w => w.id === reminderTask.workspaceId)} disabled={!live || locked}/>}
        <div className="brief-instruction">
          {layout === "pro" && <strong>分析重点</strong>}
          {layout !== "task" && picker}
          {layout === "task" && choice === 1 && <small>在新聊天里核对交付证据，不改变任务验收状态。</small>}
          <textarea aria-label="给机器人的要求" placeholder="你希望它做什么？" value={instruction} disabled={locked}
            onChange={event => setDrafts(drafts.map((v, i) => i === choice ? event.target.value : v))} />
        </div>
      </div>
      <div ref={extras} className="brief-settings" hidden={!more || !!rangeWarning}>
      {enabled(70) && single && (items[0]?.kind === "text" || items[0]?.kind === "reply") && <div className="bot-brief-picks">
        <button type="button" className="btn-ghost small" disabled={locked || !items[0].text.trim()} onClick={()=>onRemember(items[0]!.text)}>存入记忆</button>
        <small>仅带入引用文字，核对后保存</small>
      </div>}
      {(enabled(62) || enabled(74) || enabled(76)) && <div className="brief-tools">
        {enabled(62) && <label><input type="checkbox" disabled={locked} checked={locate} onChange={e => setLocate(e.target.checked)} />附上对象定位</label>}
        {enabled(74) && <label><input type="checkbox" disabled={locked} checked={contract} onChange={e => setContract(e.target.checked)} />加入工作契约</label>}
        {enabled(76) && <label><input type="checkbox" disabled={locked} checked={delivery} onChange={e => setDelivery(e.target.checked)} />加入交付包</label>}
        {enabled(62) && locate && <p>展开下方发送全文，核对可用的对象编号、文件路径或提交号。</p>}
        {enabled(74) && contract && <div className="brief-extra">
          <label>核对范围<textarea disabled={locked} placeholder="仅以下资料" value={scope} onChange={e => setScope(e.target.value)} /></label>
          <label>验收标准<textarea disabled={locked} placeholder="逐项给出依据，标明未核实项" value={acceptance} onChange={e => setAcceptance(e.target.value)} /></label>
          <p>只向机器人提出分析要求，不改变工具权限或任务负责人。</p>
        </div>}
        {enabled(76) && delivery && <div className="brief-extra">
          <label>验证证据<textarea disabled={locked} placeholder="测试结果、提交号、截图说明" value={evidence} onChange={e => setEvidence(e.target.value)} /></label>
          <label>遗留问题<textarea disabled={locked} placeholder="待确认项和建议的下一步" value={pending} onChange={e => setPending(e.target.value)} /></label>
          <div className="bot-brief-picks">
            <button className="btn-ghost small" type="button" onClick={() => void copyText(text).then(
              () => setReceipt({ text, message: "已复制交付包文字" }),
              () => setReceipt({ text, message: "复制失败，请展开全文手动复制" }),
            )}>复制交付包</button>
            <span role="status">{receipt?.text === text ? receipt.message : "只复制文字，不含图片，不提交验收。"}</span>
          </div>
        </div>}
      </div>}
      {enabled(69) && <div className="brief-cost">
        <span>本条约 {estimateBriefTokens(text).toLocaleString()} Token · 不含图片和历史</span>
        <progress aria-label="消息字数占比" max={20000} value={Math.min(text.length, 20000)} />
        <span>{text.length.toLocaleString()} / 20,000 字</span>
      </div>}
      <details className="bot-brief-preview"><summary>查看发送全文 · {text.length.toLocaleString()} 字{attachments.length ? " · " + attachments.length + " 张图片" : ""}</summary><pre>{text}</pre></details>
      </div>
    </>}
    </div>
    {warning && <div role="alert" className="form-error">{warning}</div>}
    <div className="bot-brief-foot">
      {join ? <span>已加入 {joined.length} 项</span> : <button type="button" className="btn-ghost brief-more" aria-expanded={more} onClick={() => {
        setMore(!more);
        if (!more) requestAnimationFrame(() => extras.current?.scrollIntoView({ block: "nearest" }));
      }}><SlidersHorizontal size={16}/>更多设置<ChevronDown size={14}/></button>}
      {!join && action.ids.length > 1 && <small>每位成员独立新开聊天</small>}
      <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>{locked ? "完成" : "取消"}</button>
      <button type="button" title={!join && remaining ? "发送给 " + remaining + " 位机器人" : undefined} className="btn-primary" disabled={busy || !!warning || !items.length || (join ? !eligible.length : !ready.length || !instruction.trim())} onClick={() => void apply()}>
        {join ? <UserPlus size={16}/> : <Send size={16}/>}{submit}
      </button>
    </div>
  </div>;
}
