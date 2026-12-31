import { useEffect, useState } from "react";
import { HardDrive, Folder, Power, Database, HardDriveDownload, Trash2, Maximize2, Minimize2, ShieldCheck, ShieldAlert, Shield } from "lucide-react";
import type { RefsDriveRequest, RefsDriveStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { SettingCard, SettingField, SettingActions, SettingSwitch, SettingKpiCard, SettingKpiGrid } from "./SettingField.js";

const states = { mounted: "已挂载", offline: "未挂载", missing: "找不到原盘或文件", conflict: "盘符或卷标识不匹配", cleanup: "虚拟盘已删除，目录或登记待清理" };
const pathOf = (host: string) => host + ":\\AMO-ReFS\\Worktrees.vhdx";
const fileIcon = <HardDrive size={18} />;
const maintenance = { expand: "扩容", compact: "回收空间", detach: "卸载磁盘", release: "彻底释放" };
function fileSize(bytes: number) {
  return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + " GiB" : Math.round(bytes / 1024 ** 2) + " MiB";
}
const query = (link: HostLink, body: RefsDriveRequest) => call(link, "POST /api/internal-plugins/refs-drive", {}, body);

function OptimizationField({ drive, busy, repair }: { drive: NonNullable<RefsDriveStatus["drive"]>; busy: boolean; repair: () => void }) {
  const state = drive.optimization ?? "unknown";
  const protectedDrive = state === "managed" || state === "excluded";
  const disabled = state === "disabled";
  const hint = {
    managed: "AMO 已排除此盘，避免碎片整理和合并拆分共享块。",
    excluded: "此盘已有排除设置，彻底释放时会保留。",
    included: "碎片整理和合并可能拆分共享块，增加占用。排除此盘需要管理员授权。",
    disabled: "Windows 已停用自动优化计划。重新启用后请刷新检查。",
    custom: "检测到自定义计划。请在 Windows「优化驱动器」中手动核对此盘。",
    unknown: "无法读取 Windows 自动优化计划。请刷新或在「优化驱动器」中核对。",
  }[state];
  return <SettingField label="Windows 自动优化" testId="refs-optimization" hint={hint}
    icon={protectedDrive ? <ShieldCheck size={18} /> : disabled ? <Shield size={18} /> : <ShieldAlert size={18} />}
    iconTone={protectedDrive ? "green" : disabled ? "neutral" : "amber"}>
    {state === "included" ? <button type="button" className="btn-primary small" disabled={busy} onClick={repair}>排除 {drive.letter} 盘</button> :
      <span className="settings-hint">{protectedDrive ? `${drive.letter} 盘已排除` : disabled ? "计划已停用" : "待核对"}</span>}
  </SettingField>;
}

export default function RefsDrivePage({ link }: { link: HostLink }) {
  const [data, setData] = useState<RefsDriveStatus>();
  const [host, setHost] = useState("");
  const [size, setSize] = useState("");
  const [letter, setLetter] = useState("");
  const [auto, setAuto] = useState(true);
  const [pending, setPending] = useState<RefsDriveRequest["action"] | null>("inspect");
  const [confirm, setConfirm] = useState(false);
  const [action, setAction] = useState<keyof typeof maintenance>();
  const [typed, setTyped] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  function load(value: RefsDriveStatus) {
    setData(value);
    setHost(value.suggestion ? value.hosts[value.suggestion.index]!.host : "");
    setSize(String(value.suggestion?.sizeGiB ?? ""));
    setLetter(value.letters[0] ?? "");
  }
  useEffect(() => {
    let live = true;
    void query(link, { action: "inspect" }).then(value => { if (live) load(value); }, e => { if (live) setError(e.message); })
      .finally(() => { if (live) setPending(null); });
    return () => { live = false; };
  }, [link]);
  async function run(request: RefsDriveRequest) {
    setConfirm(false);
    setAction(undefined);
    setNotice("");
    setPending(request.action);
    setError("");
    try {
      const next = await query(link, request);
      load(next);
      if (request.action === "upgrade-startup") setNotice("开机挂载任务已更新，已加入自动优化检查。");
      if (request.action === "expand") setNotice(`${request.letter} 盘已从 ${request.fromGiB} GiB 扩容至 ${request.sizeGiB} GiB，已重新挂载。`);
      if (request.action === "detach") setNotice("磁盘已卸载，开机挂载已关闭。虚拟盘文件和其中的数据均保留。");
      if (request.action === "release" || request.action === "cleanup") setNotice("虚拟磁盘已删除，开机挂载和磁盘登记已清除。");
      if (request.action === "compact") {
        const from = data?.drive?.fileBytes, to = next.drive?.fileBytes;
        setNotice("已重新挂载。" + (from != null && to != null ? "文件从 " + fileSize(from) + " 变为 " + fileSize(to) +
          (from > to ? "，减少 " + fileSize(from - to) + "。" : "，本次未缩小。") : "请刷新核对文件大小。"));
      }
    }
    catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (request.action !== "inspect") {
        try { load(await query(link, { action: "inspect" })); }
        catch { setData(undefined); }
      } else setData(undefined);
    } finally { setPending(null); }
  }
  const d = data?.drive;
  const target = data?.hosts.find(h => h.host === (d?.host ?? host) && (!d || h.volume === d.volume));
  const busy = pending !== null;
  const canMaintain = !busy && d?.state === "mounted" && !!d.fileBytes;
  const limit = Math.min(65536, (target?.freeGiB ?? 0) + Math.min(d?.sizeGiB ?? 0, Math.floor((d?.fileBytes ?? 0) / 1024 ** 3)) - 10);
  const canExpand = canMaintain && !!d && (d.expandingGiB ? !!target : limit > d.sizeGiB);
  const validGrowth = canExpand && /^\d+$/.test(typed) && +typed > d.sizeGiB && (d.expandingGiB ? +typed === d.expandingGiB : +typed <= limit);
  const max = Math.min(65536, (target?.freeGiB ?? 0) - 10);
  const valid = !!target && !target.occupied && !!letter && Number.isInteger(+size) && +size >= 50 && +size <= max;
  const refresh = <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run({ action: "inspect" })}>刷新</button>;
  return <div className="refs-drive-page">
    {error && <p role="alert" className="form-error">{error}</p>}
    {notice && <p role="status" className="settings-hint">{notice}</p>}
    {busy && <p role="status" className="settings-hint">{pending === "inspect" ? "正在读取本机磁盘…" : pending === "compact" ? "正在检查占用并申请授权。压缩可能需要几分钟，请等磁盘重新挂载。" : "请在 Windows 中授权，完成后将自动核对磁盘状态…"}</p>}
    {!data && !busy && refresh}
    {data && (d ? <>
      <SettingKpiGrid ariaLabel="磁盘可用空间">
        <SettingKpiCard label={"虚拟盘 " + d.letter + ": · ReFS · 上限 " + d.sizeGiB + " GiB"} value={d.freeGiB ?? "—"} unit="GiB 可用" icon={fileIcon} />
        <SettingKpiCard label={"存放虚拟盘文件的 " + d.host + " 盘 · NTFS"} value={target?.freeGiB ?? "—"} unit="GiB 可用" tone="green" icon={<Database size={18} />} />
      </SettingKpiGrid>
      <SettingCard title="虚拟磁盘" extra={refresh}>
        {target && (d.state === "mounted" || d.state === "offline") && <SettingField label={d.state === "mounted" ? `已挂载为 ${d.letter} 盘` : `未挂载 · 盘符 ${d.letter}:`} icon={fileIcon}
          hint={`Windows 把 ${d.host} 盘上的文件挂载为 ${d.letter} 盘。在 ${d.letter} 盘保存数据会占用 ${d.host} 盘的空间。`}>
          <span className="settings-hint">{d.state === "mounted" ? "可在「此电脑」中打开" : "挂载后即可访问文件"}</span>
        </SettingField>}
        <SettingField label="虚拟盘文件" hint={pathOf(d.host)} icon={<Folder size={18} />}>
          {(!target || d.state !== "mounted" && d.state !== "offline") && <span className="settings-hint">{states[d.state]}</span>}
          {d.fileBytes != null && <span className="settings-hint">文件大小 {fileSize(d.fileBytes)}（按需增长）</span>}
          {d.state === "cleanup" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run({ action: "cleanup", disk: d.disk })}>重试清理</button>}
          {d.state === "offline" && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void run({ action: "mount", disk: d.disk })}>立即挂载</button>}
        </SettingField>
        {d.state === "mounted" && <OptimizationField drive={d} busy={busy} repair={() => void run({ action: "protect", disk: d.disk })} />}
        <SettingField label="开机自动挂载" htmlFor="refs-auto" icon={<Power size={18} />} iconTone={d.auto && d.startupUpgrade ? "amber" : "cyan"}
          hint={d.auto && d.startupUpgrade ? d.state === "mounted" ? "旧任务缺少自动优化检查。更新需要管理员授权。" : "挂载后可更新旧任务，加入自动优化检查。" : "Windows 启动时执行。关闭后保留文件和当前挂载。"}>
          {d.state === "mounted" && d.auto && d.startupUpgrade && <button type="button" className="btn-ghost small" disabled={busy}
            onClick={() => void run({ action: "upgrade-startup", disk: d.disk })}>更新开机任务</button>}
          <SettingSwitch id="refs-auto" checked={d.auto} disabled={busy || (!d.auto && d.state !== "mounted")} onChange={on => void run({ action: on ? "enable" : "disable", disk: d.disk })} />
        </SettingField>
      </SettingCard>
      <SettingCard title="磁盘维护" extra={d.state === "offline" && <span className="settings-hint">请先挂载以核对原盘</span>}>
        <SettingField label="扩充容量" icon={<Maximize2 size={18} />} hint={d.expandingGiB ? `上次扩容到 ${d.expandingGiB} GiB 尚未完成，请挂载后继续。` :
          limit > d.sizeGiB ? `当前上限 ${d.sizeGiB} GiB，可扩至 ${limit} GiB。文件按需增长。` :
          d.sizeGiB === 65536 ? "已达到容量上限。" : `请先清理 ${d.host} 盘空间，扩容后需预留 10 GiB。`}>
          <button type="button" className="btn-ghost small" disabled={!canExpand} onClick={() => { setTyped(String(d.expandingGiB ?? "")); setAction("expand"); }}>{d.expandingGiB ? "继续扩容" : "扩容"}</button>
        </SettingField>
        <SettingField label="回收空间" icon={<Minimize2 size={18} />} hint="临时卸载并压缩 VHDX，完成后重新挂载。保留盘内文件和开机设置。">
          <button type="button" className="btn-ghost small" disabled={!canMaintain} onClick={() => setAction("compact")}>回收空间</button>
        </SettingField>
        <SettingField label="卸载磁盘" icon={<HardDriveDownload size={18} />} hint="断开虚拟盘并关闭开机挂载。保留文件，可随时重新挂载。">
          <button type="button" className="btn-ghost small" disabled={!canMaintain} onClick={() => setAction("detach")}>卸载磁盘</button>
        </SettingField>
        <SettingField label="彻底释放" iconTone="red" icon={<Trash2 size={18} />} hint="永久删除虚拟盘及盘内全部数据，清除开机挂载和登记。">
          <button type="button" className="btn-danger small" disabled={!canMaintain} onClick={() => { setTyped(""); setAction("release"); }}>彻底释放</button>
        </SettingField>
      </SettingCard>
      {action && <ConfirmDialog title={maintenance[action] + " · " + d.letter + ":"} action={action === "release" ? "永久删除虚拟盘" : maintenance[action]}
        danger={action === "release"} onCancel={() => setAction(undefined)}
        actionDisabled={!canMaintain || (action === "expand" && !validGrowth) || (action === "release" && typed !== d.letter + ":")}
        onConfirm={() => void run(action === "expand" ? { action, disk: d.disk, letter: d.letter, fromGiB: d.sizeGiB, sizeGiB: +typed } : action === "release" ? { action, disk: d.disk, letter: d.letter, confirmation: typed } : { action, disk: d.disk, letter: d.letter })}>
        <div>
          <strong>{pathOf(d.host)}</strong>
          {action === "expand" && <>
            <p>当前上限 {d.sizeGiB} GiB。{d.expandingGiB ? "继续完成上次扩容。" : `请输入 ${d.sizeGiB + 1} 至 ${limit} 之间的整数，为 ${d.host} 盘预留 10 GiB。`}</p>
            <label className="settings-row">新容量上限（GiB）
              <input className="field" inputMode="numeric" value={typed} readOnly={!!d.expandingGiB} onChange={e => setTyped(e.target.value)} />
            </label>
            <p>将临时卸载并重新挂载 {d.letter} 盘，保留文件和开机设置。扩容后不能缩小，请先备份重要文件。</p>
          </>}
          {action === "compact" && <p>暂时断开 {d.letter}:，将可回收的空间还给 {d.host}:。文件大小可能不变。完成后会尝试恢复原盘符。</p>}
          {action === "detach" && <p>卸载 {d.letter}: 并关闭开机挂载。文件仍占用 {d.host}: 的空间，重新挂载前无法访问盘内数据。</p>}
          {action === "release" && <>
            {d.optimization === "managed" && <p>若 Windows 自动优化计划未被改动，将撤销 AMO 为 {d.letter} 盘添加的排除。</p>}
            <p>将删除 {d.letter}: 内所有文件，包括非 AMO 文件和基准快照。绑定原卷的历史任务将无法从此盘恢复。请先备份，删除后无法撤销。</p>
            <label className="settings-row">输入 {d.letter}: 确认删除
              <input className="field" value={typed} autoComplete="off" onChange={e => setTyped(e.target.value)} />
            </label>
          </>}
          <p className="settings-hint">请先关闭使用此盘的编辑器和终端。检测到占用时会停止操作。</p>
        </div>
      </ConfirmDialog>}
      {d.state === "mounted" ? null : d.state === "cleanup" ? <p className="settings-hint">清理创建记录、空目录和磁盘登记，并核对 AMO 添加的自动优化排除。不会删除磁盘文件。</p>
        : d.state !== "offline" && <p className="form-error">请在磁盘管理中核对原文件和 {d.letter}: 盘符。不会重建或覆盖已有磁盘。</p>}
      {target && target.freeGiB < 10 && <p className="form-error">{d.host} 盘可用空间不足 10 GiB，请先释放空间再写入虚拟盘。</p>}
    </> : <>
      <SettingCard title="新建 ReFS 开发驱动器" extra={refresh}>
        <SettingField label="虚拟盘文件保存位置" htmlFor="refs-host" icon={<Folder size={18} />} hint={host ? pathOf(host) : "需要至少 60 GiB 可用空间和未占用的 AMO-ReFS 目录。"}>
          <select className="field" id="refs-host" disabled={busy} value={host} onChange={e => {
            const next = data.hosts.find(h => h.host === e.target.value)!;
            setHost(next.host);
            setSize(String(Math.min(100, next.freeGiB - 10)));
          }}>
            {!host && <option value="" disabled>暂无可用位置</option>}
            {data.hosts.map(h => <option key={h.host} value={h.host} disabled={h.occupied || h.freeGiB < 60}>{h.host}: · {h.freeGiB} GiB 可用{h.occupied ? "（目录已存在）" : ""}</option>)}
          </select>
        </SettingField>
        <SettingField label="容量上限（GiB）" htmlFor="refs-size" icon={<Database size={18} />} hint={target ? "按需占用空间，可填 50 至 " + max + "。为原盘留出至少 10 GiB。" : "动态扩展，按需占用原盘空间。"}>
          <input id="refs-size" type="number" className="field" min={50} max={max} value={size} disabled={busy || !target} style={{width: 96}} onChange={e => setSize(e.target.value)} />
        </SettingField>
        <SettingField label="虚拟盘盘符" htmlFor="refs-letter" icon={fileIcon} hint={letter ? `挂载后，「此电脑」中会显示 ${letter} 盘。` : "没有可用盘符。"}>
          <select className="field" id="refs-letter" value={letter} disabled={busy || !letter} onChange={e => setLetter(e.target.value)}>
            {data.letters.map(l => <option key={l} value={l}>{l}:</option>)}
          </select>
        </SettingField>
        <SettingField label="开机自动挂载" htmlFor="refs-auto" icon={<Power size={18} />} hint="由 Windows 任务计划程序挂载，无需先打开 AMO。">
          <SettingSwitch id="refs-auto" checked={auto} disabled={busy} onChange={setAuto} />
        </SettingField>
        <SettingActions>
          <button className="btn-primary" type="button" disabled={busy || !valid} onClick={() => setConfirm(true)}>创建并挂载</button>
          <span className="settings-hint">需要 Windows 管理员授权</span>
        </SettingActions>
      </SettingCard>
      <p className="settings-hint">只格式化新建的 VHDX 虚拟磁盘，原 NTFS 分区保持不变。每台电脑管理一块虚拟盘，停用插件会保留磁盘和开机设置。</p>
      {confirm && valid && target && <ConfirmDialog title="确认创建 ReFS 虚拟磁盘" action="确认创建" onCancel={() => setConfirm(false)}
        onConfirm={() => void run({ action: "create", host, volume: target.volume, letter, auto, sizeGiB: +size })}>
        <p>在 {pathOf(host)} 新建动态虚拟磁盘，上限 {size} GiB，按需占用 {host} 盘空间。仅将新盘格式化为 ReFS 并挂载为 {letter}:。</p>
        <p>挂载后会将 {letter} 盘排除在 Windows 自动优化之外，保护共享块。自定义计划需手动核对。</p>
        <p>{auto ? "同时创建 Windows 系统任务 AMO Studio ReFS，开机自动挂载。可在此页关闭。" : "本次不设置开机自动挂载。"}</p>
      </ConfirmDialog>}
    </>)}
  </div>;
}
