import { useState, type RefObject } from "react";
import { BotAvatar } from "../bots/BotAvatar.js";
import { DesktopDraft } from "../bots/BotDesktop.js";
import { useBots } from "../bots/roster.js";
import { useLab } from "../bots/labFlags.js";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { useSettings } from "../settings/useSettings.js";

export default function VideoNote({ link, player, name }: { link: HostLink; player: RefObject<HTMLVideoElement | null>; name: string }) {
  const settings = useSettings(link);
  const enabled = useLab()(98) && !!settings?.botsEnabled;
  const bots = useBots(link, enabled).filter(bot => bot.enabled);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState<{ files: File[]; text: string }>();
  const [target, setTarget] = useState("");
  const bot = bots.find(item => item.id === target);
  if (!enabled || !bots.length) return null;
  function close() { setFrame(undefined); setTarget(""); }

  async function capture() {
    const video = player.current;
    if (!video || video.seeking || video.readyState < 2 || !video.videoWidth) {
      setError("请等画面加载完成后再试。");
      return;
    }
    video.pause();
    setBusy(true);
    setError("");
    try {
      const stamp = video.currentTime.toFixed(3);
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error();
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      if (!image?.size || player.current !== video) throw new Error();
      setFrame({ files: [new File([image], "视频帧-" + stamp + "s.png", { type: "image/png" })],
        text: name + " · 第 " + stamp + " 秒\n" + note.trim() });
    } catch { setError("无法截取当前帧，请重新加载视频。"); }
    finally { setBusy(false); }
  }

  return <>
    <div className="fp-video-note">
      <input className="field" placeholder="写下当前画面的问题…" aria-label="视频帧批注" maxLength={2000} value={note} disabled={busy}
        onFocus={() => player.current?.pause()} onChange={e => setNote(e.target.value)} />
      {error && <small role="alert">{error}</small>}
      <button type="button" className="btn-primary" disabled={busy || !note.trim()} onClick={() => void capture()}>截帧加入草稿</button>
    </div>
    {frame && <Modal portal placementKey="video-note" className={bot ? "bot-action" : "bot-action fp-video-picker"} backdropClassName="bot-action-layer" label="视频批注草稿" onClose={close}>
      <header className="bot-action-head">
        <h2>{bot ? <><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={22}/> {bot.name}</> : "选择接收批注的机器人"}</h2>
        <button type="button" className="btn-ghost small" onClick={close}>{bot ? "关闭草稿" : "取消"}</button>
      </header>
      {bot ? <div className="bot-action-body"><DesktopDraft key={bot.id} bot={bot} link={link} live files={frame.files} initialText={frame.text} /></div> :
        <div className="fp-video-bots">{bots.map(item => <button type="button" className="btn-ghost" key={item.id} onClick={() => setTarget(item.id)}>
          <BotAvatar botId={item.id} name={item.name} avatar={item.avatar} size={22}/> {item.name}
        </button>)}</div>}
    </Modal>}
  </>;
}
