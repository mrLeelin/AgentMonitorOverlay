import { useEffect, useState, type ReactNode } from "react";
import { GitBranch, HardDrive, RefreshCw } from "lucide-react";
import type { GitBaseline, RefsStorageStatus, RefsUsage } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { SettingField } from "./SettingField.js";

const capacity = (bytes: number) => bytes < 1024 ** 3 ? (bytes / 1024 ** 2).toFixed(0) + " MiB" : (bytes / 1024 ** 3).toFixed(1) + " GiB";
const errorMessage = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
export const baselineSize = (bytes: number) => bytes < 1024 ? bytes + " B" : bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + " KiB" : capacity(bytes);

export function RefsStorageCard({ link, usage, disabled, customLocation, onSaved, children }: {
  link: HostLink; usage: RefsUsage; disabled: boolean; customLocation?: string; onSaved?: () => void;
  children?: (field: ReactNode, selection: { savedId?: string; usingDefault: boolean; settled: boolean; available: boolean }) => ReactNode;
}) {
  const [snapshot, setSnapshot] = useState<RefsStorageStatus>();
  const [selected, setSelected] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [measuring, setMeasuring] = useState("");
  const unity = usage === "acceptance";
  function load(status: RefsStorageStatus) {
    setSnapshot(status);
    setSelected(status.allocation[usage]?.id ?? "");
  }
  useEffect(() => {
    let current = true;
    setPending(true);
    setNotice("");
    setError("");
    void call(link, "POST /api/internal-plugins/refs-storage", {}, { action: "inspect" }).then(status => {
      if (current) load(status);
    }, reason => { if (current) { setSnapshot(undefined); setError(errorMessage(reason)); } })
      .finally(() => { if (current) setPending(false); });
    return () => { current = false; };
  }, [link.url, link.token, usage, refresh]);

  const saved = snapshot?.allocation[usage];
  const volumes = snapshot?.volumes ?? [];
  const missing = saved && !volumes.some(v => v.id === saved.id);
  const choice = volumes.find(v => v.id === selected);
  const changed = selected !== (saved?.id ?? "");
  const blocked = !snapshot || disabled || pending || (unity && !snapshot.acceptanceEnabled);
  const insufficient = !!choice && choice.freeBytes < 1024 ** 3;
  const warning = error || snapshot?.error || (snapshot && unity && !snapshot.acceptanceEnabled ? "Unity 验收已停用。" :
    selected && !choice ? "原卷不可用。请恢复原盘和盘符，或为新建内容选择其他位置。" :
    insufficient ? "可用空间不足 1 GiB，请释放空间或选择其他位置。" :
    snapshot && !volumes.length ? "没有可用的 ReFS 盘。可在「ReFS 虚拟磁盘」中创建或挂载后重新检测。" : "");
  const canSave = changed && !blocked && (!selected || !!choice && !warning);
  async function save() {
    if (!snapshot || !canSave) return;
    setPending(true);
    setNotice("");
    setError("");
    try {
      const revision = snapshot.allocation.revision;
      const next = await call(link, "POST /api/internal-plugins/refs-storage", {}, unity
        ? { action: "assign", revision, acceptance: selected || null }
        : { action: "assign", revision, worktrees: selected || null });
      load(next);
      setNotice("已保存");
      onSaved?.();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(false); }
  }

  async function measure(row: GitBaseline) {
    if (blocked || changed) return;
    setPending(true);
    setError("");
    setNotice("");
    setMeasuring(row.generation);
    try {
      load(await call(link, "POST /api/internal-plugins/refs-storage", {}, { action: "measure-baseline", key: row.key, generation: row.generation }));
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setMeasuring(""); setPending(false); }
  }

  const label = unity ? "新建后台验收工程" : "新建工作树";
  const folder = choice?.drive ?? (selected ? saved?.drive : undefined);
  const path = folder && folder + ":\\AMO\\" + (unity ? "UnityAcceptance" : "Worktrees");
  const custom = unity ? "" : customLocation?.trim();
  const fallback = unity ? "AMO 数据目录" : custom ? "自定义目录" : "项目同级目录";
  const destination = path || custom || fallback;
  const hint = unity ? "工程和 Library 放在一起。已有工程和排队申请保留原位置。" :
    selected ? "完整检出和按需检出都直接使用所选盘，优先于自定义目录。磁盘不可用时暂停新建。"
      : "适用于所有项目的完整检出和按需检出。已有工作树保留原位置。";
  const field = <SettingField label={label} htmlFor={"refs-" + usage} testId={"refs-" + usage + "-field"}
      icon={unity ? <HardDrive size={16} /> : <GitBranch size={18} />} iconTone={selected ? "green" : "cyan"}
      hint={<>{hint}{snapshot && <><br />{changed ? "待保存" : notice || "当前设置"} · {destination}</>}
        {warning && <span role="alert" className="form-error"><br />{warning}</span>}</>}>
      <div className="settings-row">
        <select className="field" id={"refs-" + usage} value={selected} disabled={blocked}
          onChange={e => { setSelected(e.target.value); setNotice(""); setError(""); }}>
          <option value="">{snapshot ? fallback : pending ? "正在检测磁盘…" : "无法读取设置"}</option>
          {missing && <option value={saved.id} disabled>{saved.drive}: ReFS · 不可用</option>}
          {volumes.map(v => <option key={v.id} value={v.id}>{v.drive}: ReFS · 可用 {capacity(v.freeBytes)}</option>)}
        </select>
        <button type="button" className="btn-ghost small" disabled={pending || disabled} aria-label="重新检测磁盘"
          title="重新检测磁盘并读取已保存的位置" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={14} /></button>
        <button type="button" className="btn-primary small" disabled={!canSave} onClick={() => void save()}>保存位置</button>
      </div>
    </SettingField>;
  const content = unity || !saved && !snapshot?.baselines?.length ? field : <>{field}
    <div className="settings-card-footer">首次完整检出会建立 Git 基准树，后续检出可共享未改动的数据块。基准树由 AMO 自动同步，永久保留。{saved && <>保存到 {saved.drive}:\AMO\Baselines。</>}</div>
    {snapshot?.baselines?.map(row => <SettingField key={row.generation} label={row.name} icon={<GitBranch size={16} />}
      hint={<>{row.drive}: · {row.commit.slice(0, 10)} · 文件 {baselineSize(row.bytes)}
        {row.sharedBytes !== undefined && <> · 共享块 {baselineSize(row.sharedBytes)}</>}
        <br />最近同步 {new Date(row.createdAt).toLocaleString("zh-CN")}
        <br />{row.offline ? "原卷不可用" : row.measuredAt ? "空间统计 " + new Date(row.measuredAt).toLocaleString("zh-CN") : "尚未统计共享空间"}</>}>
      <div className="settings-row">
        <button type="button" className="btn-ghost small" disabled={blocked || changed || row.offline}
          onClick={() => void measure(row)}>{measuring === row.generation ? "统计中…" : "统计共享空间"}</button>
      </div>
    </SettingField>)}
  </>;
  return children ? children(content, { savedId: saved?.id, usingDefault: !!snapshot && !selected,
    settled: !!snapshot && !pending && !changed, available: !!saved && !blocked && !changed && !warning }) : content;
}
