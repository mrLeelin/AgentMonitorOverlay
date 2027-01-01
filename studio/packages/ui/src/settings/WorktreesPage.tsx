import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  HardDrive,
  Layers,
  ShieldCheck,
  Recycle,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { type PlaneWorktreeRetentionDays, type StudioWorktreeEntry, type StudioWorktreeKind, type StudioWorktreeState, type WorktreeProjectCleanupMode, type WorktreeSettings, type WorktreeSizes, type Workspace } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { call, type HostLink } from "../host/client.js";
import { openReview } from "../gitreview/open.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { copyWorktreePath, isSharedWorktree, openWorktreeCode, openWorktreeDir, SHARED_KIND_LABELS, useHasVsCode } from "../worktrees/ProjectSharedTrees.js";
import { SettingsPageActions } from "./PageActions.js";
import { SettingKpiCard, SettingKpiGrid } from "./SettingField.js";
import { WorktreeReclaimPanel } from "./WorktreeReclaimPanel.js";
import { WorktreesSettingsPanel } from "./WorktreesSettingsPanel.js";
import { baselineSize } from "./RefsStorageCard.js";
import { WorktreeSettingsPending } from "./worktreeSettings.js";
import { SparseCheckoutDetails } from "./SparseCheckoutDetails.js";
import "./worktrees.css";

const STATES = { all: "全部", using: "正在使用", ready: "可删除", dirty: "有本地改动", unmerged: "待接入", retained: "永久保留", blocked: "暂不可删",
  removing: "后台删除中", "remove-failed": "删除失败" } as const;
const STATE_PRIORITY: Record<Exclude<WorktreeFilter, "all">, number> = {
  using: 0, dirty: 1, unmerged: 2, "remove-failed": 3, blocked: 4, removing: 5, ready: 6, retained: 7,
};
const KINDS = { task: "任务独立工作树", fork: "会话分支工作树", lead: "主控共享执行树", plane: "猩球工单执行树", unity: "Unity 全量验收树", baseline: "Git 基准树" } as const;
const isProtected = (entry: StudioWorktreeEntry) => entry.kind === "baseline" || entry.kind === "unity";
const SHORT_KIND_LABELS: Record<StudioWorktreeKind, string> = {
  baseline: "Git 基准树",
  unity: "Unity 验收",
  lead: "主控共享",
  plane: "工单共享",
  task: "任务独立",
  fork: "会话分支",
};
const CLEANUP_MODE_LABELS: Record<WorktreeProjectCleanupMode, string> = {
  inherit: "自动回收：继承全局",
  enabled: "自动回收：强制开启",
  disabled: "自动回收：已关闭",
};
const DATE = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const CHECKOUT_UUID_RE = /^.+?-amo-checkout-([0-9a-f]{8})-[0-9a-f-]{27}$/i;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

type WorktreeDialog = { entry: StudioWorktreeEntry; mode: "details" | "remove" | "force"; error?: string };
type WorktreeFilter = StudioWorktreeState | "all" | "retained" | "removing" | "remove-failed";
type GroupByMode = "git" | "status";
type SortByMode = "priority" | "created" | "released";

function worktreeState(entry: StudioWorktreeEntry): Exclude<WorktreeFilter, "all"> {
  if (entry.removal) return entry.removal.error === undefined ? "removing" : "remove-failed";
  if (isProtected(entry) && entry.state === "blocked") return "retained";
  return entry.state;
}

function formatWorktreeTitle(entry: StudioWorktreeEntry): { title: string; shortened: boolean } {
  if (entry.kind === "unity") return { title: `${entry.workspace} · Unity 验收树`, shortened: true };
  const match = CHECKOUT_UUID_RE.exec(entry.name);
  if (!match) return { title: entry.name, shortened: false };
  return { title: `${SHARED_KIND_LABELS[entry.kind]} #${match[1]}`, shortened: true };
}

function formatDateText(value: string | null | undefined): string {
  if (!value) return "暂无记录";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? DATE.format(new Date(parsed)) : "暂无记录";
}

function summarizeGroupStates(entries: readonly StudioWorktreeEntry[]): Array<{ state: Exclude<WorktreeFilter, "all">; count: number }> {
  const order: Exclude<WorktreeFilter, "all">[] = ["using", "dirty", "unmerged", "ready", "retained", "blocked", "removing", "remove-failed"];
  const map = new Map<Exclude<WorktreeFilter, "all">, number>();
  for (const entry of entries) {
    const state = worktreeState(entry);
    map.set(state, (map.get(state) ?? 0) + 1);
  }
  return order.filter((state) => map.has(state)).map((state) => ({ state, count: map.get(state)! }));
}

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="worktree-icon-btn"
      title={copied ? "已复制路径" : "复制路径"}
      aria-label="复制路径"
      onClick={(event) => {
        event.stopPropagation();
        copyWorktreePath(path);
        setCopied(true);
      }}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  );
}

function Time({ value }: { value: string }) {
  return <time dateTime={value}>{DATE.format(new Date(value))}</time>;
}

function Release({ entry }: { entry: StudioWorktreeEntry }) {
  return <>
    {entry.state === "using" ? <span className="worktree-muted">尚未释放</span> : entry.releasedAt ? <Time value={entry.releasedAt} /> : <span className="worktree-muted">暂无记录</span>}
    {entry.reclaimAt && <div className="worktree-reclaim-hint">预计回收 {formatDateText(entry.reclaimAt)}</div>}
  </>;
}

function WorktreeSize({ entry, sizes }: { entry: StudioWorktreeEntry; sizes?: WorktreeSizes }) {
  const size = entry.baseline ?? sizes?.sizes[entry.id];
  const partial = size && "partial" in size && size.partial;
  const label = worktreeState(entry) === "removing" ? "删除中" : size ? (partial ? "至少 " : "") + baselineSize(size.bytes)
    : size === undefined && (!sizes || sizes.scanning) ? "统计中…" : "无法统计";
  const hint = entry.baseline ? "最近同步时的文件大小" : "目录内的文件总大小，含缓存和未跟踪文件，跳过根目录的 .git 和符号链接";
  return <span className="wt-card-size" title={hint + (partial ? "。部分文件无法读取" : "") + "。存在共享块时，删除后释放的空间可能更小。"}>
    <HardDrive size={13} aria-hidden="true" />{label}
  </span>;
}

function WorktreeDetails({ entry, sizes, error }: { entry: StudioWorktreeEntry; sizes?: WorktreeSizes; error?: string }) {
  const failure = error ?? entry.removal?.error;
  const receipt = entry.checkoutReceipt;
  return <>
    <div className="worktree-dialog-path">{entry.path}</div>
    <dl className="worktree-facts">
      <dt>所属项目</dt><dd>{entry.workspace}</dd>
      <dt>文件大小</dt><dd><WorktreeSize entry={entry} sizes={sizes} /></dd>
      {entry.repoPath && <><dt>Git 仓库</dt><dd><code>{entry.repoPath}</code></dd></>}
      {entry.remoteUrl && <><dt>远端地址</dt><dd><code>{entry.remoteUrl}</code></dd></>}
      <dt>{entry.kind === "baseline" ? "维护方式" : entry.kind === "unity" && entry.state !== "using" ? "上次验收" : "关联任务"}</dt><dd>{entry.owner}</dd>
      {entry.bot && <><dt>{entry.kind === "unity" && entry.state !== "using" ? "上次使用" : "依赖机器人"}</dt><dd><span className="worktree-bot-chip"><BotAvatar botId={entry.bot.id} name={entry.bot.name} avatar={entry.bot.avatar} size={18} />{entry.bot.name}</span></dd></>}
      <dt>类型</dt><dd>{KINDS[entry.kind]}</dd>
      {entry.kind !== "baseline" && <><dt>分支</dt><dd>{entry.branch ?? "分离 HEAD"}</dd></>}
      <dt>提交</dt><dd title={entry.head}><code>{entry.head.slice(0, 12)}</code></dd>
      {entry.baseline ? <>
        <dt>最近同步</dt><dd><Time value={entry.baseline.syncedAt} /></dd>
        {entry.baseline.sharedBytes !== undefined && <><dt>共享块</dt><dd>{baselineSize(entry.baseline.sharedBytes)}</dd></>}
      </> : <><dt>创建时间</dt><dd>{formatDateText(entry.createdAt)}</dd></>}
      {receipt && <>
        <dt>检出方式</dt><dd>{{ seed: "新建基准并克隆", clone: "复用基准并克隆", git: "普通 Git 检出" }[receipt.method]} · {(receipt.elapsedMs / 1000).toFixed(1)} 秒</dd>
        {receipt.commit && <><dt>Git 基准</dt><dd><code>{receipt.commit.slice(0, 12)}</code>{receipt.sharedBytes !== undefined && <> · 检出时共享块 {baselineSize(receipt.sharedBytes)}</>}</dd></>}
        {receipt.reason && <><dt>回退原因</dt><dd>{receipt.reason}</dd></>}
      </>}
      {!entry.baseline && <><dt>释放时间</dt><dd><Release entry={entry} /></dd></>}
    </dl>
    <p className="worktree-hint" data-state={worktreeState(entry)} role={failure === entry.reason ? "alert" : undefined}>{entry.reason}</p>
    {failure && failure !== entry.reason && <p className="form-error worktree-delete-error" role="alert">{failure}</p>}
    {!!entry.occupants.length && <ul className="worktree-occupants">
      {entry.occupants.map((occupant, index) => <li key={index}><span>{occupant.name}</span><span className="worktree-muted">{occupant.status}</span></li>)}
    </ul>}
  </>;
}

export function WorktreesPage({ link, retentionDays, frameDays, worktreeSettings, refsEnabled, settingsPending, workspaces = [], initialProject = "", onOpenTask }: {
  link: HostLink;
  retentionDays?: PlaneWorktreeRetentionDays | null;
  frameDays?: PlaneWorktreeRetentionDays | null;
  worktreeSettings?: WorktreeSettings;
  refsEnabled?: boolean;
  settingsPending: boolean;
  workspaces?: Workspace[];
  initialProject?: string;
  onOpenTask?: (taskId: string, sessionId?: string) => void;
}) {
  const [tab, setTab] = useState<"list" | "reclaim" | "settings">("list");
  const [entries, setEntries] = useState<StudioWorktreeEntry[] | null>(null);
  const [sizes, setSizes] = useState<WorktreeSizes>();
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [project, setProject] = useState(initialProject);
  const [groupBy, setGroupBy] = useState<GroupByMode>("git");
  const [sortBy, setSortBy] = useState<SortByMode>("priority");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [dialog, setDialog] = useState<WorktreeDialog>();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ protected: true });
  const vscode = useHasVsCode(link);
  const request = useRef(0);

  useEffect(() => {
    if (initialProject) setProject(initialProject);
  }, [initialProject]);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    try {
      const found = await call(link, "GET /api/worktrees", {}, undefined, { measure: "true" });
      if (id === request.current) {
        setSizes(undefined);
        setEntries(found);
      }
    } catch (error) {
      if (id === request.current) setMessage({ text: errorText(error), error: true });
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [link]);

  useEffect(() => {
    setEntries(null);
    setMessage(undefined);
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  useEffect(() => {
    if (!entries?.some(entry => !entry.baseline && worktreeState(entry) !== "removing")) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const result = await call(link, "GET /api/worktrees/sizes").catch(() => ({ scanning: false, sizes: {} }));
      if (!active) return;
      setSizes(result);
      if (result.scanning) timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [entries, link]);

  useEffect(() => {
    const pending = entries?.filter(({ removal }) => removal && removal.error === undefined) ?? [];
    if (!pending.length) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const statuses = new Map((await call(link, "GET /api/worktrees/removals")).map((status) => [status.id, status]));
        if (!active) return;
        const completed = pending.filter(({ id }) => !statuses.has(id));
        const failed = pending.some(({ id }) => statuses.get(id)?.error !== undefined);
        if (completed.length || failed) {
          if (completed.length) setMessage({ text: completed.length === 1 ? `已删除工作树「${completed[0]!.name}」` : `已删除 ${completed.length} 棵工作树` });
          await refresh();
        }
      } catch {
        // A Host restart can temporarily interrupt polling.
      }
      if (active) timer = setTimeout(poll, 1500);
    }
    timer = setTimeout(poll, 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [entries, link, refresh]);

  async function remove(entry: StudioWorktreeEntry, force = false) {
    if (isProtected(entry)) return;
    setWorking(true);
    setMessage(undefined);
    try {
      const result = await call(link, "DELETE /api/worktrees/:id", { id: entry.id }, undefined, force ? { force: "true", head: entry.head, background: "true" } : undefined);
      setDialog(undefined);
      if (result.queued) {
        request.current++;
        setLoading(false);
        setFilter("all");
        setEntries((current) => {
          const rows = current ?? [];
          const pending = { ...entry, removal: { id: entry.id } };
          return rows.some(({ id }) => id === entry.id) ? rows.map((item) => item.id === entry.id ? pending : item) : [...rows, pending];
        });
      } else {
        setEntries((current) => current?.filter((item) => item.id !== entry.id) ?? []);
        setMessage({ text: `已删除工作树「${entry.name}」` });
        void refresh();
      }
    } catch (error) {
      setDialog({ entry, mode: "force", error: errorText(error) });
      void refresh();
    } finally {
      setWorking(false);
    }
  }

  const all = entries ?? [];
  const projects = new Map(all.map((entry) => [entry.workspaceId, entry.workspace]));
  const scoped = all.filter((entry) => !project || !projects.has(project) || entry.workspaceId === project);
  const counts = new Map<WorktreeFilter, number>([["all", scoped.length]]);
  for (const entry of scoped) {
    const state = worktreeState(entry);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const query = search.trim().toLocaleLowerCase();
  const filtered = scoped.filter((entry) => (filter === "all" || worktreeState(entry) === filter) &&
    [entry.name, entry.owner, entry.path, entry.branch, entry.workspace, entry.remoteUrl, entry.bot?.name, KINDS[entry.kind], entry.head].some((text) => text?.toLocaleLowerCase().includes(query)));

  const shown = [...filtered].sort((a, b) => {
    if (sortBy === "created") return (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.name.localeCompare(b.name);
    if (sortBy === "released") return (b.releasedAt ?? "").localeCompare(a.releasedAt ?? "") || a.name.localeCompare(b.name);
    return STATE_PRIORITY[worktreeState(a)] - STATE_PRIORITY[worktreeState(b)] || (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.name.localeCompare(b.name);
  });

  const workspacePaths = new Map(workspaces.map((workspace) => [workspace.id, workspace.path]));

  const protectedTrees = shown.filter(isProtected).sort((a, b) => Number(b.kind === "baseline") - Number(a.kind === "baseline"));
  const ordinary = shown.filter(entry => !isProtected(entry));
  const gitGroups = [...ordinary.reduce((map, entry) => {
    const key = entry.workspaceId;
    const repoPath = entry.repoPath ?? workspacePaths.get(entry.workspaceId) ?? "";
    const group = map.get(key) ?? {
      workspaceId: entry.workspaceId,
      workspace: entry.workspace,
      repoPath,
      remoteUrl: entry.remoteUrl ?? null,
      defaultBranch: entry.defaultBranch ?? null,
      entries: [] as StudioWorktreeEntry[],
    };
    if (!group.remoteUrl && entry.remoteUrl) group.remoteUrl = entry.remoteUrl;
    if (!group.defaultBranch && entry.defaultBranch) group.defaultBranch = entry.defaultBranch;
    group.entries.push(entry);
    map.set(key, group);
    return map;
  }, new Map<string, {
    workspaceId: string;
    workspace: string;
    repoPath: string;
    remoteUrl: string | null;
    defaultBranch: string | null;
    entries: StudioWorktreeEntry[];
  }>()).values()];

  // Build Status Priority Lanes from `shown`
  const statusLanes = (["using", "dirty", "unmerged", "remove-failed", "blocked", "removing", "ready", "retained"] as const)
    .map((state) => ({ state, entries: ordinary.filter((entry) => worktreeState(entry) === state) }))
    .filter((lane) => lane.entries.length > 0);

  const allGroupsCollapsed = gitGroups.length > 0 && gitGroups.every((group) => collapsed[group.workspaceId]);
  const hasActiveFilter = filter !== "all" || Boolean(project && projects.has(project)) || Boolean(query);
  const hasSharedEntries = shown.some(isSharedWorktree);
  const selected = dialog && (all.find((entry) => entry.id === dialog.entry.id) ?? dialog.entry);
  const showSparse = selected?.sparse && !selected.removal && dialog?.mode === "details";

  function toggleGroup(workspaceId: string) {
    setCollapsed((current) => ({ ...current, [workspaceId]: !current[workspaceId] }));
  }

  function toggleAllGroups() {
    const next = !allGroupsCollapsed;
    setCollapsed(current => ({ ...current, ...Object.fromEntries(gitGroups.map((group) => [group.workspaceId, next])) }));
  }

  function renderWorktreeRow(entry: StudioWorktreeEntry, showRepoTag: boolean) {
    const state = worktreeState(entry);
    const failure = entry.removal?.error;
    const action = failure ? "重试删除" : "删除";
    const { title } = formatWorktreeTitle(entry);
    // Unity acceptance worktree cards only show worktree identity, not live acceptance process details.
    const isUnity = entry.kind === "unity";
    const occupantText = !isUnity && entry.occupants.length > 0 ? entry.occupants.map((o) => o.name).join("、") : "";

    return (
      <article key={entry.id} role="row" className="wt-row wt-card" data-kind={entry.kind} data-state={state}>
        <div role="cell" className="wt-card-body">
          <div className="wt-card-head">
            <button
              type="button"
              className="worktree-name wt-card-title"
              title={isUnity ? title : entry.name}
              onClick={() => setDialog({ entry, mode: "details" })}
            >
              {title}
            </button>
            <span className="worktree-status" data-state={state} title={failure ?? entry.reason}>{STATES[state]}</span>
          </div>

          <div className="wt-card-meta">
            <WorktreeSize entry={entry} sizes={sizes} />
            <span className="wt-meta-sep" aria-hidden="true">·</span>
            {showRepoTag && !isUnity && entry.workspace !== title && <>
              <span className="wt-card-repo">{entry.workspace}</span>
              <span className="wt-meta-sep" aria-hidden="true">·</span>
            </>}
            <span className="wt-card-kind" title={KINDS[entry.kind]}>{SHORT_KIND_LABELS[entry.kind]}</span>
            <span className="wt-meta-sep" aria-hidden="true">·</span>
            <span className="wt-card-branch" title={entry.baseline ? entry.head : `分支：${entry.branch ?? "分离 HEAD"} · 提交：${entry.head}`}>
              <GitBranch size={12} aria-hidden="true" />
              {!entry.baseline && <span>{entry.branch ?? "分离 HEAD"}</span>}
              <code>{entry.head.slice(0, 7)}</code>
            </span>
            {entry.sparse && !entry.removal && <>
              <span className="wt-meta-sep" aria-hidden="true">·</span>
              <button type="button" className="wt-sparse-link" data-pending={entry.sparse.pending}
                onClick={() => setDialog({ entry, mode: "details" })} title="查看检出范围和追加路径">
                按需检出{entry.sparse.pending && " · 待核对"}
              </button>
            </>}
            {occupantText && <>
              <span className="wt-meta-sep" aria-hidden="true">·</span>
              <span className="worktree-occupant-tag" title={`当前占用：${occupantText}`}>占用：{occupantText}</span>
            </>}
          </div>

          <div className="wt-card-path">
            <button
              type="button"
              disabled={entry.baseline?.unavailable}
              className="worktree-inline-path"
              title={`点击在资源管理器中打开：${entry.path}`}
              onClick={() => openWorktreeDir(link, entry.path)}
            >
              <Folder size={11} aria-hidden="true" />
              <span>{entry.path}</span>
            </button>
            <CopyPathButton path={entry.path} />
          </div>
        </div>

        <div role="cell" className="wt-card-foot">
          <div className="wt-card-foot-left">
            {!isUnity && entry.bot ? (
              <span className="worktree-bot-chip" title={`依赖机器人：${entry.bot.name}`}>
                <BotAvatar botId={entry.bot.id} name={entry.bot.name} avatar={entry.bot.avatar} size={18} />
                <span className="worktree-bot-name">{entry.bot.name}</span>
              </span>
            ) : entry.baseline && (entry.baseline.unavailable || entry.baseline.sharedBytes !== undefined) ? (
              <span className="worktree-muted">{entry.baseline.unavailable ? "目录不可用" : "共享 " + baselineSize(entry.baseline.sharedBytes!)}</span>
            ) : null}
            <span className="wt-card-time">
              {entry.baseline ? <>
                <span className="wt-time-label">最近同步</span>
                <Time value={entry.baseline.syncedAt} />
              </> : <Release entry={entry} />}
            </span>
          </div>

          <div className="worktree-row-actions">
            <button type="button" className="wt-icon-action" disabled={entry.baseline?.unavailable} title={`在资源管理器中打开：${entry.path}`} aria-label={`打开目录 ${entry.name}`} onClick={() => openWorktreeDir(link, entry.path)}>
              <FolderOpen size={14} aria-hidden="true" />
            </button>
            {vscode && !entry.baseline && (
              <button type="button" className="wt-icon-action" title="在 VS Code 中打开" aria-label={`在 VS Code 中打开 ${entry.name}`} onClick={() => openWorktreeCode(link, entry.path)}>
                <Code2 size={14} aria-hidden="true" />
              </button>
            )}
            {!isUnity && entry.sessionId && (
              <button
                type="button"
                className="wt-icon-action"
                title="查看 Git Diff"
                aria-label={`查看 Diff ${entry.name}`}
                onClick={() => openReview({ workspaceId: entry.workspaceId, sessionId: entry.sessionId, worktreeSessionId: entry.sessionId })}
              >
                <GitCompareArrows size={14} aria-hidden="true" />
              </button>
            )}
            {!isUnity && entry.taskId && onOpenTask && (
              <button type="button" className="wt-task-btn" onClick={() => onOpenTask(entry.taskId!, entry.sessionId)}>
                跳到任务 →
              </button>
            )}
            {!isProtected(entry) && <button
              type="button"
              className={failure ? "wt-retry-btn" : "wt-icon-action worktree-delete-btn"}
              aria-label={`${action} ${entry.name}`}
              title={action}
              disabled={working || state === "removing"}
              onClick={() => { setMessage(undefined); setDialog({ entry, mode: state === "ready" ? "remove" : "force" }); }}
            >
              <Trash2 size={14} aria-hidden="true" />
              {failure ? "重试" : null}
            </button>}
          </div>
        </div>
      </article>
    );
  }

  return <section className="settings-section worktrees-page" aria-label="工作树管理">
    <SettingsPageActions>
      {tab !== "reclaim" && <button type="button" className="btn-ghost small" onClick={() => { setMessage(undefined); setTab("reclaim"); }}>回收设置</button>}
      {tab === "list" && <button type="button" className="btn-ghost small" disabled={loading || working} onClick={() => { setMessage(undefined); void refresh(); }}>刷新状态</button>}
    </SettingsPageActions>

    <div className="worktree-top-bar">
      <div className="worktree-tabs" role="tablist" aria-label="工作树视图">
        <button type="button" role="tab" aria-selected={tab === "list"} className="worktree-tab" onClick={() => setTab("list")}>
          <FolderGit2 size={14} aria-hidden="true" />
          工作树列表
        </button>
        <button type="button" role="tab" aria-selected={tab === "reclaim"} className="worktree-tab" onClick={() => setTab("reclaim")}>
          <Recycle size={14} aria-hidden="true" />
          回收设置
        </button>
        <button type="button" role="tab" aria-selected={tab === "settings"} className="worktree-tab" onClick={() => setTab("settings")}>
          <SlidersHorizontal size={14} aria-hidden="true" />
          工作树设置
        </button>
      </div>
      {tab === "list" && entries !== null && (
        <span className="worktree-summary-total" aria-live="polite">
          {hasActiveFilter ? `匹配 ${shown.length} / ${scoped.length} 棵` : `共 ${scoped.length} 棵工作树 · ${projects.size} 个 Git 地址组`}
        </span>
      )}
    </div>

    {tab !== "list" && !worktreeSettings ? (
      settingsPending ? <WorktreeSettingsPending link={link} /> : <p className="settings-hint">当前后台不支持工作树设置。</p>
    ) : tab === "reclaim" && worktreeSettings ? (
      <WorktreeReclaimPanel
        frameDays={frameDays}
        link={link}
        value={worktreeSettings}
        workspaces={workspaces}
        entries={all}
        retentionDays={retentionDays}
        onCleaned={() => { void refresh(); }}
      />
    ) : tab === "settings" && worktreeSettings ? (
      <WorktreesSettingsPanel
        link={link} refsEnabled={refsEnabled}
        value={worktreeSettings}
        workspaces={workspaces}
        retentionDays={retentionDays}
        onCleaned={() => { void refresh(); }}
        onOpenReclaim={() => setTab("reclaim")}
      />
    ) : <>
      {/* 01 Health KPI Cards */}
      <SettingKpiGrid ariaLabel="工作树健康概览" testId="wt-kpi-grid">
        <SettingKpiCard
          icon={<FolderGit2 size={19} />}
          tone="cyan-solid"
          selected={filter === "all"}
          value={scoped.length}
          unit={`棵 · ${projects.size} 仓库`}
          label={`全部工作树（待接入 ${counts.get("unmerged") ?? 0} · 暂不可删 ${counts.get("blocked") ?? 0}）`}
          onClick={() => setFilter("all")}
        />
        <SettingKpiCard
          icon={<GitCompareArrows size={19} />}
          tone="red"
          danger={(counts.get("dirty") ?? 0) > 0}
          selected={filter === "dirty"}
          value={counts.get("dirty") ?? 0}
          unit="棵"
          label="有本地改动 · 含未提交改动或本地文件"
          onClick={() => setFilter("dirty")}
        />
        <SettingKpiCard
          icon={<Layers size={19} />}
          tone="amber"
          selected={filter === "using"}
          value={counts.get("using") ?? 0}
          unit="棵"
          label="正在使用 · 会话或任务占用中"
          onClick={() => setFilter("using")}
        />
        <SettingKpiCard
          icon={<Trash2 size={19} />}
          tone="green"
          selected={filter === "ready"}
          value={counts.get("ready") ?? 0}
          unit="棵"
          label="可安全删除 · 已释放且无未保存改动"
          onClick={() => setFilter("ready")}
        />
      </SettingKpiGrid>

      {/* Unified Single-Row Toolbar: supplementary non-KPI states + View/Project/Sort/Search */}
      <div className="worktree-toolbar">
        <div className="worktree-toolbar-left">
          <div className="wt-view-toggle" role="group" aria-label="分组方式">
            <button type="button" className="wt-view-btn" aria-pressed={groupBy === "git"} onClick={() => setGroupBy("git")}>
              <FolderGit2 size={12} aria-hidden="true" />
              仓库分区
            </button>
            <button type="button" className="wt-view-btn" aria-pressed={groupBy === "status"} onClick={() => setGroupBy("status")}>
              <Layers size={12} aria-hidden="true" />
              状态泳道
            </button>
          </div>
          {(["unmerged", "retained", "blocked", "removing", "remove-failed"] as const)
            .filter((state) => state === filter || (counts.get(state) ?? 0) > 0)
            .map((state) => (
              <button
                type="button"
                key={state}
                className="worktree-filter-pill"
                data-state={state}
                aria-pressed={filter === state}
                onClick={() => setFilter(filter === state ? "all" : state)}
              >
                <span className="worktree-filter-dot" aria-hidden="true" />
                <span>{STATES[state]}</span>
                <span className="worktree-filter-count">{counts.get(state) ?? 0}</span>
              </button>
            ))}
        </div>

        <div className="worktree-filters">
          <select className="field worktree-project-select" aria-label="按项目筛选" value={projects.has(project) ? project : ""} onChange={(event) => setProject(event.target.value)}>
            <option value="">全部仓库</option>
            {[...projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select className="field worktree-sort-select" aria-label="排序方式" value={sortBy} onChange={(event) => setSortBy(event.target.value as SortByMode)}>
            <option value="priority">按状态紧迫度</option>
            <option value="created">按创建时间</option>
            <option value="released">按释放时间</option>
          </select>
          <div className="worktree-search-wrap">
            <Search size={13} className="worktree-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="field worktree-search-input"
              aria-label="搜索工作树"
              placeholder="搜名称、分支、机器人或路径"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button type="button" className="worktree-search-clear" aria-label="清空搜索" onClick={() => setSearch("")}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {message && <p className={message.error ? "form-error" : "settings-hint"} role={message.error ? "alert" : "status"}>{message.text}</p>}

      {loading && entries === null ? (
        <div className="worktree-empty-state"><p className="settings-hint">读取工作树…</p></div>
      ) : !shown.length ? (
        <div className="worktree-empty-state">
          <FolderGit2 size={24} className="worktree-empty-icon" aria-hidden="true" />
          <p className="worktree-empty-text">{entries === null && message?.error ? "暂时无法读取工作树。" : all.length ? "没有符合筛选条件的工作树。" : "还没有 AMO 创建的工作树。"}</p>
          {hasActiveFilter && (
            <button type="button" className="btn-ghost small" onClick={() => { setFilter("all"); setProject(""); setSearch(""); }}>
              重置筛选
            </button>
          )}
        </div>
      ) : <>
        {ordinary.length > 0 && (groupBy === "git" ? (
          <section
            className="wt-groups-section"
            aria-label="Git 地址组工作树列表"
            data-testid={hasSharedEntries ? "worktree-shared-section" : "worktree-groups-section"}
          >
            <div className="worktree-shared-groups">
              {gitGroups.map((group) => {
                const isCollapsed = Boolean(collapsed[group.workspaceId]);
                const groupSummary = summarizeGroupStates(group.entries);
                const cleanupMode: WorktreeProjectCleanupMode = worktreeSettings?.projects[group.workspaceId]?.autoCleanup ?? "inherit";
                return (
                  <div
                    key={group.workspaceId}
                    className="wt-repo-section"
                    data-collapsed={isCollapsed ? "1" : undefined}
                    data-testid={`worktree-shared-project-${group.workspaceId}`}
                  >
                    <div className="wt-repo-section-head">
                      <div className="wt-git-head-left">
                        <button
                          type="button"
                          className="worktree-group-toggle"
                          aria-expanded={!isCollapsed}
                          title={[group.repoPath && `本地主仓：${group.repoPath}`, group.remoteUrl && `远端：${group.remoteUrl}`].filter(Boolean).join("\n")}
                          onClick={() => toggleGroup(group.workspaceId)}
                        >
                          {isCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                          <span className="wt-repo-dot" aria-hidden="true" />
                          <strong className="worktree-group-name">{group.workspace}</strong>
                          <span className="wt-repo-count">{group.entries.length} 棵</span>
                        </button>
                        <span className="worktree-group-summary">
                          {groupSummary.map(({ state, count }) => (
                            <span key={state} className="wt-summary-item" data-state={state}>
                              · {STATES[state]} {count}
                            </span>
                          ))}
                        </span>
                      </div>
                      <div className="worktree-group-meta">
                        <button
                          type="button"
                          className="wt-policy-link"
                          data-mode={cleanupMode}
                          title="点击调整该 Git 地址组的自动回收策略"
                          onClick={() => setTab("reclaim")}
                        >
                          {CLEANUP_MODE_LABELS[cleanupMode]}
                        </button>
                        {group.repoPath && (
                          <button type="button" className="wt-origin-btn" title={group.repoPath} onClick={() => openWorktreeDir(link, group.repoPath)}>
                            原项目 ↗
                          </button>
                        )}
                      </div>
                    </div>
                    {!isCollapsed && (
                      <div className="wt-card-grid" role="table" aria-label={`${group.workspace} 工作树`}>
                        <div className="wt-card-grid-body" role="rowgroup">
                          {group.entries.map((entry) => renderWorktreeRow(entry, false))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {gitGroups.length > 1 && (
              <div className="wt-groups-foot">
                <button type="button" className="worktree-text-btn" onClick={toggleAllGroups}>
                  {allGroupsCollapsed ? "展开全部仓库" : "折叠全部仓库"}
                </button>
              </div>
            )}
          </section>
        ) : (
          <section
            className="wt-groups-section"
            aria-label="按状态优先级工作树列表"
            data-testid={hasSharedEntries ? "worktree-shared-section" : "worktree-status-section"}
          >
            <div className="worktree-shared-groups">
              {statusLanes.map((lane) => (
                <div key={lane.state} className="wt-repo-section">
                  <div className="wt-repo-section-head">
                    <div className="wt-git-head-left">
                      <span className="worktree-status" data-state={lane.state}>{STATES[lane.state]}</span>
                      <span className="wt-repo-count">{lane.entries.length} 棵</span>
                    </div>
                    {lane.state === "ready" && (
                      <button type="button" className="btn-ghost small worktree-action-btn" onClick={() => setTab("reclaim")}>
                        <Recycle size={13} aria-hidden="true" />
                        去回收设置一键清理
                      </button>
                    )}
                  </div>
                  <div className="wt-card-grid" role="table" aria-label={`${STATES[lane.state]} 工作树`}>
                    <div className="wt-card-grid-body" role="rowgroup">
                      {lane.entries.map((entry) => renderWorktreeRow(entry, true))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}

        {protectedTrees.length > 0 && (() => {
          const protectedCollapsed = Boolean(collapsed.protected) && ordinary.length > 0 && filter !== "retained";
          return (
            <section className="wt-protected-bar" aria-label="基准与验收树" data-collapsed={protectedCollapsed ? "1" : undefined}>
              <button
                type="button"
                className="wt-protected-toggle"
                aria-expanded={!protectedCollapsed}
                onClick={() => toggleGroup("protected")}
              >
                <span className="wt-protected-lead">
                  {protectedCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                  <ShieldCheck size={15} className="wt-protected-icon" aria-hidden="true" />
                  <strong className="wt-protected-title">基准与验收树</strong>
                  <span className="wt-repo-count">{protectedTrees.length} 棵</span>
                  <span className="wt-protected-sub">· 永久保留，由 AMO 自动维护，不参与回收</span>
                </span>
                <span className="wt-protected-action">{protectedCollapsed ? "展开查看" : "收起"}</span>
              </button>
              {!protectedCollapsed && (
                <div className="wt-card-grid wt-protected-grid" role="table" aria-label="永久保留的工作树">
                  <div className="wt-card-grid-body" role="rowgroup">
                    {protectedTrees.map((entry) => renderWorktreeRow(entry, true))}
                  </div>
                </div>
              )}
            </section>
          );
        })()}
      </>}
      <p className="settings-hint worktree-footer-hint">释放时间是最后一项占用结束的时间；目录能否直接删除取决于本地改动与 Git 提交状态。</p>
    </>}

    {selected && dialog?.mode === "remove" && <ConfirmDialog title="删除工作树？" action="确认删除" danger busy={working}
      onCancel={() => setDialog(undefined)} onConfirm={() => void remove(selected)} testId="worktree-delete-confirm">
      <p>将删除这棵工作树的目录和 Git 工作树登记。分支、提交和任务历史会保留。</p>
      <div className="worktree-dialog-path">{selected.path}</div>
    </ConfirmDialog>}
    {selected && dialog?.mode === "force" && <ConfirmDialog key="force" title="强制删除工作树？" action="强制删除" danger busy={working}
      onCancel={() => setDialog(undefined)} onConfirm={() => void remove(selected, true)} testId="worktree-force-delete-confirm">
      <WorktreeDetails entry={selected} sizes={sizes} error={dialog.error} />
      <p>这会删除工作树目录、未提交的改动及本地文件。使用该目录的会话、终端或项目可能出错。Git 分支、当前提交和任务历史会保留。</p>
    </ConfirmDialog>}
    {selected && dialog?.mode === "details" && <Modal portal backdropClassName={showSparse ? "confirm-backdrop wt-sparse-layer" : "confirm-backdrop"}
      className={showSparse ? "confirm-modal wt-sparse-dialog" : "confirm-modal"} busy={working}
      label="工作树详情" onClose={() => setDialog(undefined)}>
      {showSparse ? <div data-dialog-grip="" className="wt-sparse-modal-head">
        <div className="wt-sparse-modal-lead">
          <span className="sparse-head-badge" aria-hidden="true"><GitBranch size={16} /></span>
          <div className="sparse-header-titles">
            <span className="modal-title">{selected.name}</span>
            <small>{selected.workspace} · {selected.branch ?? "分离 HEAD"} · {selected.head.slice(0, 7)}</small>
          </div>
        </div>
        <button type="button" className="bot-icon-button" aria-label="关闭窗口" disabled={working} onClick={() => setDialog(undefined)}><X size={16} /></button>
      </div> : <span className="modal-title">{selected.name}</span>}
      {showSparse ? <div className="wt-sparse-columns">
        <div className="wt-sparse-facts"><WorktreeDetails entry={selected} sizes={sizes} /></div>
        <SparseCheckoutDetails key={selected.id + selected.head} entry={selected} link={link} working={working} onWorking={setWorking} refresh={refresh} />
      </div> : <WorktreeDetails entry={selected} sizes={sizes} />}
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" disabled={selected.baseline?.unavailable} onClick={() => openWorktreeDir(link, selected.path)}>打开目录</button>
        <button type="button" className="btn-ghost small" onClick={() => copyWorktreePath(selected.path)}>复制路径</button>
        {selected.taskId && onOpenTask && (
          <button type="button" className="btn-ghost small" disabled={working} onClick={() => { setDialog(undefined); onOpenTask(selected.taskId!, selected.sessionId); }}>
            跳到任务 →
          </button>
        )}
        <button type="button" className="btn-ghost small" disabled={working} onClick={() => setDialog(undefined)}>关闭</button>
      </div>
    </Modal>}
  </section>;
}
