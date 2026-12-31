import { useMovableRef } from "../lib/dialogMove.js";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { AccountUsage, ModelProfile, Session } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { IconChevronDown, IconChevronUp, IconClock } from "../chat/icons.js";
import { useMenuDismiss } from "../lib/ContextMenu.js";
import { useSettings } from "../settings/useSettings.js";
import { balanceText, money, useBalance, useProfiles } from "../lib/balance.js";
import { quotaOf } from "../lib/quota.js";
import { readStored, writeStored, readStoredJson, writeStoredJson } from "../lib/stored.js";

// Bottom of the left column: whether the Host runs, how much of the GPT and Claude subscriptions is used, and the
// balance of channels whose site tells it — the accounts 设置 → 额度 shows here. The folded line shows the lowest
// remaining quota on each account. Open it to see each window and when it resets.

// Claude 多账号 (2026-11-03, the user): the Claude subscription shows one entry per account — the one in use as before,
// the others folded together under it, each with 切换 (refused while a Claude session is at work).

const OPEN_KEY = "amo.usageOpen";
const OTHERS_KEY = "amo.usageOthersOpen";
const STORED_KEY = "amo.usage";
const REFRESH_MS = 5 * 60_000;

function readSavedUsage(): AccountUsage[] {
  const v = readStoredJson(STORED_KEY);
  return Array.isArray(v) ? (v as AccountUsage[]) : [];
}

/** Time until a reset, to the minute: "34m", "1h 34m", "3d 2h 5m"; "已重置" once past. */
export function resetIn(iso: string, now = new Date()): string {
  const mins = Math.ceil((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (mins <= 0) return "已重置";
  const d = Math.floor(mins / (24 * 60));
  const h = Math.floor((mins % (24 * 60)) / 60);
  const m = mins % 60;
  return [d ? `${d}d` : "", d || h ? `${h}h` : "", `${m}m`].filter(Boolean).join(" ");
}

/** One entry of the list: a profile, or one of the Claude subscription's accounts. */
const keyOf = (u: AccountUsage) => (u.account ? `${u.profileId}|${u.account.id}` : u.profileId);

/** Whether a Claude subscription session is at work (switching accounts waits for it; the Host checks too). */
const claudeBusy = (sessions: readonly Session[]) =>
  sessions.some((s) => s.runtime === "claude" && s.profileId === "claude-subscription" && !s.archivedAt && s.kind !== "sub" && (s.status === "running" || s.status === "awaiting-approval" || s.status === "awaiting-answer"));

/** The highest known use of an account; null when it told no percentages. */
export const peak = (u: AccountUsage) => {
  const known = u.windows.flatMap((w) => (w.usedPercent === null ? [] : [w.usedPercent]));
  return known.length ? Math.max(...known) : null;
};

const remaining = (used: number) => Math.max(0, Math.min(100, 100 - used));

/** The time now, again every 30 seconds (the countdowns go to the minute). */
export function useNow(on: boolean): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!on) return;
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

export function UsageFooter({ link, live, sessions = [], rail = false }: { link: HostLink; live: boolean; sessions?: readonly Session[]; rail?: boolean }) {
  const [open, setOpen] = useState(() => !rail && readStored(OPEN_KEY) === "1");
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);
  const railBtn = useRef<HTMLButtonElement>(null);
  const [usage, setUsage] = useState<AccountUsage[]>(readSavedUsage);
  const [loading, setLoading] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const now = useNow(open);
  const settings = useSettings(link);
  const balances = (useProfiles(link) ?? []).filter((p) => p.balance && quotaOf(settings, p.id).footer);
  const shown = usage.filter((u) => quotaOf(settings, u.profileId).footer);
  const primaryAccounts = shown.filter((u) => !u.account || u.account.current);
  // The accounts not in use, folded together under the one in use.
  const others = shown.filter((u) => u.account && !u.account.current);
  const [othersOpen, setOthersOpen] = useState(() => readStored(OTHERS_KEY) === "1");
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const busy = claudeBusy(sessions);

  const load = useCallback(
    (refresh: boolean) => {
      if (!link.url) return;
      if (refresh) {
        setLoading(true);
        setRefreshError(false);
      }
      call(link, "GET /api/usage", {}, undefined, refresh ? { refresh: "1" } : {})
        .then((list) => {
          // A plain read without numbers keeps the numbers known from before.
          setUsage((cur) => list.map((u) => (u.windows.length || refresh ? u : { ...(cur.find((c) => keyOf(c) === keyOf(u)) ?? u), ...(u.account ? { account: u.account } : {}) })));
          if (refresh) writeStoredJson(STORED_KEY, list);
        })
        .catch(() => { if (refresh) setRefreshError(true); })
        .finally(() => { if (refresh) setLoading(false); });
    },
    [link],
  );

  useEffect(() => load(false), [load]);
  // Open: read the accounts now and every few minutes.
  useEffect(() => {
    if (!open) return;
    load(true);
    const t = setInterval(() => load(true), REFRESH_MS);
    return () => clearInterval(t);
  }, [open, load]);

  async function switchTo(u: AccountUsage) {
    if (!u.account) return;
    setSwitching(u.account.id);
    setSwitchError(null);
    try {
      await call(link, "PUT /api/claude-accounts/current", {}, { id: u.account.id });
      load(false);
    } catch (err) {
      setSwitchError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setSwitching(null);
    }
  }

  const toggleOthers = () =>
    setOthersOpen((v) => {
      writeStored(OTHERS_KEY, v ? "0" : "1");
      return !v;
    });

  const toggle = () =>
    setOpen((v) => {
      writeStored(OPEN_KEY, v ? "0" : "1");
      return !v;
    });

  const toggleRail = (el: HTMLButtonElement) => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = el.getBoundingClientRect();
    const railRight = el.closest(".scope-nav")?.getBoundingClientRect().right ?? r.right;
    setAnchor({
      left: Math.round(Math.max(r.right + 12, railRight + 8)),
      bottom: Math.max(8, Math.round(window.innerHeight - r.bottom)),
    });
    setOpen(true);
  };

  const panelBody = (
    <>
      <header className="usage-panel-head">
        <h2>额度与余额</h2>
        <button type="button" className="usage-action usage-refresh" onClick={() => load(true)} disabled={loading || !link.url}>
          {loading ? "刷新中…" : "刷新额度"}
        </button>
      </header>
      <div className="usage-list">
        {refreshError && <div className="usage-note error" role="status">订阅额度刷新失败，请重试。</div>}
        {shown.length === 0 && balances.length === 0 && !refreshError && <div className="usage-note">{loading ? "正在读取额度…" : "没有要显示的额度。可前往「设置 → 额度」选择。"}</div>}
        {shown.length > 0 && (
          <section className="usage-group" aria-label="订阅额度">
            <h3>订阅额度</h3>
            <div className="usage-group-body">
              {primaryAccounts.map((u) => <UsageAccount key={keyOf(u)} usage={u} now={now} remainingBar />)}
              {others.length > 0 && (
                <div className="usage-others" data-testid="usage-others">
                  <button type="button" className="usage-others-toggle" aria-expanded={othersOpen} onClick={toggleOthers} data-testid="usage-others-toggle">
                    <span>其他 Claude 账号（{others.length}）</span>
                    {othersOpen ? <IconChevronUp /> : <IconChevronDown />}
                  </button>
                  {othersOpen && others.map((u) => (
                    <UsageAccount
                      key={keyOf(u)}
                      usage={u}
                      now={now}
                      remainingBar
                      action={
                        <button
                          type="button"
                          className="usage-action usage-switch"
                          disabled={!!switching || busy}
                          title={busy ? "有 Claude 会话正在进行，等它结束（或停止）后再切换" : `切换到「${u.account!.label}」：之后 Claude 订阅的会话都用这个账号`}
                          onClick={() => void switchTo(u)}
                          data-testid="usage-switch"
                        >
                          {switching === u.account!.id ? "切换中…" : "切换"}
                        </button>
                      }
                    />
                  ))}
                  {othersOpen && busy && <div className="usage-others-note usage-note">有 Claude 会话正在进行，结束（或停止）后才能切换。</div>}
                  {switchError && <div className="usage-others-note usage-note error" role="alert">{switchError}</div>}
                </div>
              )}
            </div>
          </section>
        )}
        {balances.length > 0 && (
          <section className="usage-group" aria-label="渠道余额">
            <h3>渠道余额</h3>
            <div className="usage-group-body">
              {balances.map((p) => <BalanceAccount key={p.id} link={link} profile={p} />)}
            </div>
          </section>
        )}
      </div>
    </>
  );

  if (rail) {
    return (
      <>
        <button
          ref={railBtn}
          type="button"
          className="nav-rail-host"
          data-testid="nav-rail-host"
          aria-expanded={open}
          aria-controls={open ? "nav-usage-panel" : undefined}
          aria-label={live ? "Host 运行中，查看额度与余额" : "Host 重新连接中，查看额度与余额"}
          title={live ? "Host 运行中 · 点击查看额度与余额" : "Host 重新连接中… · 点击查看额度与余额"}
          onClick={(e) => toggleRail(e.currentTarget)}
        >
          <span className={live ? "dot live" : "dot"} aria-hidden="true" />
        </button>
        {open && anchor && (
          <RailUsagePopover anchor={anchor} trigger={railBtn.current} onClose={() => setOpen(false)}>
            <div className="usage-rail-status">
              <span className={live ? "dot live" : "dot"} aria-hidden="true" />
              <span data-testid="host-status">{live ? "Host 运行中" : "Host 重新连接中…"}</span>
            </div>
            {panelBody}
          </RailUsagePopover>
        )}
      </>
    );
  }

  return (
    <div className="nav-footer">
      {open && (
        <section className="usage-panel-nav" id="nav-usage-panel" aria-label="额度与余额" data-testid="usage-list">
          {panelBody}
        </section>
      )}
      <button type="button" className="usage-toggle" aria-expanded={open} aria-controls={open ? "nav-usage-panel" : undefined} onClick={toggle} title={open ? "收起额度" : "展开额度：订阅用量和渠道余额"}>
        <span className="usage-toggle-line">
          <span className={live ? "dot live" : "dot"} aria-hidden="true" />
          <span data-testid="host-status">{live ? "Host 运行中" : "Host 重新连接中…"}</span>
          <span className="usage-toggle-label">{open ? "收起" : "额度"}{open ? <IconChevronDown /> : <IconChevronUp />}</span>
        </span>
        <span className="usage-peaks" hidden={open || (primaryAccounts.length === 0 && balances.length === 0)}>
          {primaryAccounts.map((u) => {
            const p = peak(u);
            const left = p === null ? null : remaining(p);
            const hot = p !== null && p >= 80;
            const shortLabel = u.label === "Antigravity" ? "AGY" : u.label;
            return (
              <span key={keyOf(u)} className={hot ? "usage-mini-cell hot" : "usage-mini-cell"} title={`${u.label} ${left === null ? "未读取额度" : `剩 ${left}%`}`}>
                <span className="usage-mini-top">
                  <span className="usage-mini-name">{shortLabel}</span>
                  <span className="usage-mini-val">{left === null ? "—" : `${left}%`}</span>
                </span>
                <span className="usage-mini-track" aria-hidden="true">
                  <span className={hot ? "usage-mini-fill hot" : left === null ? "usage-mini-fill muted" : "usage-mini-fill"} style={{ width: `${left ?? 100}%` }} />
                </span>
              </span>
            );
          })}
          {balances.map((p) => (
            <BalancePeak key={p.id} link={link} profile={p} />
          ))}
        </span>
      </button>
    </div>
  );
}

/** Popover beside the collapsed left rail (2026-12-04): shows Host status and usage without expanding the sidebar. */
function RailUsagePopover({
  anchor,
  trigger,
  onClose,
  children,
}: {
  anchor: { left: number; bottom: number };
  trigger: HTMLButtonElement | null;
  onClose(): void;
  children: ReactNode;
}) {
  const box = useRef<HTMLElement>(null);
  const movableRef = useMovableRef(box);
  useMenuDismiss(box, onClose, { trigger: trigger ?? undefined });
  const style = {
    left: anchor.left,
    bottom: anchor.bottom,
    "--rail-usage-bottom": `${anchor.bottom}px`,
  } as CSSProperties;
  return (
    <section
      ref={movableRef}
      className="usage-panel-nav usage-rail-popover"
      id="nav-usage-panel"
      role="dialog"
      aria-label="Host 状态与额度"
      data-testid="usage-list"
      style={style}
    >
      {children}
    </section>
  );
}

/** One subscription account in the open list: its windows (what is left, when it resets); `action`: 切换. Also the 远程 line's (RemoteBanner). */
export function UsageAccount({ usage: u, now, action, remainingBar = false }: { usage: AccountUsage; now: Date; action?: ReactNode; remainingBar?: boolean }) {
  const other = !!u.account && !u.account.current;
  return (
    <div className={other ? "usage-acct other" : "usage-acct"} data-testid="usage-account" data-account={u.account?.id} data-current={u.account ? (u.account.current ? "1" : "0") : undefined}>
      <b className="usage-acct-name" title={u.account ? `${u.label} · ${u.account.label}` : u.label}>
        {other ? u.account!.label : u.label}
      </b>
      <div className="usage-acct-body">
        {u.account && (
          <div className="usage-win-line usage-acct-who">
            <span className="usage-acct-label" title={u.account.label}>
              {u.account.current ? `✓ 正在使用 · ${u.account.label}` : "○ 未使用"}
            </span>
            {action}
          </div>
        )}
        {u.windows.map((w) => {
          const used = w.usedPercent;
          const left = used === null ? null : remaining(used);
          const low = used !== null && used >= 80;
          const reset = w.resetsAt && (
            <span className="usage-reset" title={`${new Date(w.resetsAt).toLocaleString()} 重置`}>
              <IconClock />
              <span data-testid="usage-reset">{resetIn(w.resetsAt, now)}</span>
              {remainingBar && new Date(w.resetsAt) > now && " 后重置"}
            </span>
          );
          return (
            <div key={w.label} className="usage-win" data-testid="usage-window">
              <div className="usage-win-line">
                <span>{w.label}</span>
                <span className={remainingBar && low ? "usage-left hot" : "usage-left"} title={used === null ? "账号没有告诉用了多少" : `已用 ${used}%`}>
                  {left === null ? "剩 —" : `剩 ${left}%`}
                </span>
                {!remainingBar && reset}
              </div>
              <div className="usage-bar" aria-hidden="true">
                {used !== null && <span className={low ? "hot" : undefined} style={{ width: `${remainingBar ? left : Math.min(100, used)}%` }} />}
              </div>
              {remainingBar && reset}
            </div>
          );
        })}
        {u.note && <span className="usage-note">{u.note}</span>}
      </div>
    </div>
  );
}

/** A channel's balance in the open list. */
function BalanceAccount({ link, profile }: { link: HostLink; profile: ModelProfile }) {
  const { balance, loading, refresh } = useBalance(link, profile);
  return (
    <div className="usage-balance-row" data-testid="usage-balance">
      <div>
        <b className="usage-acct-name" title={profile.label}>{profile.label}</b>
        <div className={balance && !balance.ok ? "usage-note error" : "usage-balance-value"} aria-live="polite">
          {balance ? balanceText(balance) : loading ? "正在读取…" : "暂无余额"}
        </div>
      </div>
      <button type="button" className="usage-action usage-query" aria-label={`${loading ? "正在查询" : "查询"} ${profile.label} 余额`} onClick={refresh} disabled={loading || !link.url}>
        {loading ? "查询中…" : "查询"}
      </button>
    </div>
  );
}

/** A channel's balance in the folded line: "DeepSeek ¥88.10". */
function BalancePeak({ link, profile }: { link: HostLink; profile: ModelProfile }) {
  const { balance } = useBalance(link, profile);
  const val = balance?.ok ? money(balance.remaining ?? balance.used, balance.unit) : "—";
  return (
    <span className="usage-mini-cell" title={balance ? balanceText(balance) : undefined}>
      <span className="usage-mini-top">
        <span className="usage-mini-name">{profile.label}</span>
        <span className="usage-mini-val">{val}</span>
      </span>
      <span className="usage-mini-track" aria-hidden="true">
        <span className="usage-mini-fill muted" style={{ width: "100%" }} />
      </span>
    </span>
  );
}
