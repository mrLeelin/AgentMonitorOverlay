import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { desktopAccess } from "../modules/desktopAccess.js";
import { useSettings } from "../settings/useSettings.js";
import { Bot, Maximize2, Minimize2 } from "lucide-react";
import { type ModelProfile, type Session, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { IconX } from "../chat/icons.js";
import type { HostLink } from "../host/client.js";
import { useDialogSize, type ResizeEdge } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import type { ViewContext } from "../shell/views.js";
import type { LeadCanvasOpen } from "./LeadAppointment.js";
import { useStationMove } from "./useStationMove.js";
import { BotBrief } from "./BotBrief.js";
import { BotAvatar } from "./BotAvatar.js";
import { briefLayout } from "./briefContent.js";
import { LabPanel, useStationLeave } from "./LabPanel.js";
import { BotDesktopDrop, openBotDesktop } from "./BotDesktop.js";
import { showError } from "../lib/toast.js";
import type { ActiveBotAction, BotAction } from "./botSurface.js";
import "./botActions.css";
import "./briefLayouts.css";

export type BotActionProps = Props;
type Props = {
  context: ViewContext; onCanvas: LeadCanvasOpen;
  sessions: readonly Session[];
  link: HostLink; live: boolean; bots: readonly StudioBot[]; tasks: readonly Task[]; workspaces: readonly Workspace[]; profiles: readonly ModelProfile[];
  onChat(bot: StudioBot, session: Session): void; onGroup(id: string): void; onTask(taskId: string, sessionId?: string): void;
};
const titles: Record<string, string> = {
  "64": "讨论文字",
  "04": "请它点评", "05": "讨论文字", "06": "诊断报错", "07": "检查文件", "08": "看图分析", "09": "审查提交",
  "10": "安排任务", "11": "梳理专题", "12": "分析会话", "14": "综合分析", "15": "综合分析",
};
const resizeEdges: readonly ResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "sw"];

function IconResetSize() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6V2.5H6M13.5 10v3.5H10M2.5 2.5 6 6M13.5 13.5 10 10" />
  </svg>;
}

export function BotActions(props: Props) {
  const [actions, setActions] = useState<ActiveBotAction[]>([]);
  const { desktop } = desktopAccess(useSettings(props.link));
  // Drags can start outside React's Bot tree, including on a composer chip.
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-desktop-assistant", desktop);
    return () => document.documentElement.removeAttribute("data-desktop-assistant");
  }, [desktop]);
  useEffect(() => {
    const receive = (event: Event) => {
      const next = (event as CustomEvent<ActiveBotAction>).detail;
      if (next.number === "30" && next.ids[0]) {
        void openBotDesktop(props.link, next.ids[0]).catch(error => showError(error instanceof Error ? error.message : "桌面助手打开失败"));
      } else setActions(current => {
        // 从简报或别人的工位查看成员时保留原表单，关闭后回到原处。
        const top = current.at(-1);
        if (top && (!next.station || (!top.items.length && top.ids[0] === next.ids[0]))) return current;
        return [...current, next];
      });
    };
    window.addEventListener("amo:bot-action", receive);
    return () => window.removeEventListener("amo:bot-action", receive);
  }, [props.link]);
  return <>
    <BotDesktopDrop link={props.link} bots={props.bots} live={props.live} state={props.context.state} suspended={actions.length > 0} />
    {actions.map(action => <ActionDialog key={action.serial} {...props} action={action}
      onClose={() => setActions(current => current.filter(entry => entry !== action))} />)}
  </>;
}
function ActionDialog({ action, onClose, ...props }: Props & { action: BotAction; onClose(): void }) {
  const { body, leave, confirmation } = useStationLeave();
  const close = () => leave(onClose);
  const [seed,setSeed] = useState<string>();
  const { bots, onChat, onGroup, onTask } = props;
  const [busy, setBusy] = useState(false);
  const bot = bots.find(b => b.id === action.ids[0]);
  const invite = action.number === "17" || action.number === "21";
  const members = invite ? [...new Set([...action.ids, ...(action.partnerIds ?? [])])] : undefined;
  const station = !action.items.length || seed !== undefined;
  const mode = station ? "station" : "brief";
  const move = useStationMove();
  const [full, setFull] = useState(false);
  const layout = station ? undefined : briefLayout(action);
  const size = useDialogSize(`amo.botAction.size.${layout ? "brief." + layout : mode}.v2`, station ? 560 : 380, station ? 410 : 300, true);
  const title = station ? "机器人工位 · " + (bot?.name ?? "") : titles[action.number] || "机器人操作";
  const dialogClass = ["bot-action", `bot-action--${mode}`, station ? "station-dialog" : "brief-" + layout, full ? "is-full" : "", size.customized ? "is-resized" : "", size.resizing ? "is-resizing" : ""].filter(Boolean).join(" ");
  function reset() { setFull(false); size.reset(); move.reset(); }
  function header(navigation?: ReactNode) {
    return <header className="bot-action-head" {...(station && !full ? move.handle : {})} onDoubleClick={event => { if (station && !(event.target as Element).closest("button")) reset(); }}>
      {!station && bot && action.ids.length === 1 ? <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={36} /> : <Bot className="station-icon" aria-hidden="true" />}
      <h2 title={title} aria-label={title}>{station ? "机器人工位" : title}</h2>
      {!station && bot && action.ids.length === 1 && <span className="bot-brief-people brief-recipient" title={bot.name}>{bot.name}</span>}
      {navigation}
      <div className="bot-action-head-tools">
        {station && <button className="bot-icon-button" type="button" aria-label={full ? "还原" : "最大化"} title={full ? "还原" : "最大化"} onClick={() => setFull(!full)}>
          {full ? <Minimize2 size={16}/> : <Maximize2 size={16}/>}
        </button>}
        {(size.customized || move.moved) && <button className="bot-icon-button" type="button" aria-label="恢复默认大小" title="恢复默认大小" onClick={reset}><IconResetSize /></button>}
        <button className="bot-icon-button" type="button" aria-label="关闭" disabled={busy} onClick={close}><IconX /></button>
      </div>
    </header>;
  }
  return <Modal portal testId="bot-action" className={dialogClass} style={station ? { ...size.style, ...move.style } : size.style} backdropClassName={station ? "bot-action-layer station-layer" : "bot-action-layer"} label={title} onClose={close} busy={busy}>
    {(!station || !bot) && header()}
    {confirmation}
    <div ref={body} className="bot-action-body">
      {!station ? <BotBrief {...props} action={action} busy={busy} setBusy={setBusy} onRemember={setSeed} onClose={onClose} onChat={(b, s) => { onClose(); onChat(b, s); }} /> :
        !bot ? <p role="alert" className="form-error">这位机器人已被移除。</p> : <LabPanel {...props} stationHeader={header} bot={bot} busy={busy} onBusy={setBusy} onClose={onClose}
        seed={seed} members={members} target={invite ? {page:"协作交接"} : action.station}
        onCanvas={(...args) => { onClose(); props.onCanvas(...args); }} onTask={(id,sessionId)=>{onClose();onTask(id,sessionId)}}
        onChat={(b,s)=>{onClose();onChat(b,s)}} onGroup={id=>{onClose();onGroup(id)}}/>}
    </div>
    {resizeEdges.map(edge => (
      <div key={edge} className={`bot-action-resize bot-action-resize-${edge}`} data-active={size.resizing === edge || undefined}
        title="拖动调整弹窗大小 · 双击恢复默认" {...size.handleFor(edge)} onDoubleClick={reset} />
    ))}
    <button type="button" className="bot-action-grip" data-testid="bot-action-resize-grip" data-active={size.resizing === "se" || undefined}
      aria-label={`调整${title}弹窗大小`} title="拖动或按方向键调整大小，双击或按回车恢复默认"
      {...size.grip} onDoubleClick={reset} onClick={e => { if (e.detail === 0) reset(); }} />
  </Modal>;
}
