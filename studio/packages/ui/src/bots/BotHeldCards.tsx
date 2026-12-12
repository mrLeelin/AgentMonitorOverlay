import { isCommon, type BotDeliveryStat, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconWorktree } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { COLUMN_NAMES } from "../lib/status.js";
import { heldTasks, projectRecord } from "../task/holder.js";

/** A held card's state for the line: a waiting switch first, then its board column. */
function heldState(task: Task): string {
  const pending = task.holderSwitch;
  if (pending && pending.state !== "failed") return "切换中";
  if (pending?.state === "failed") return "切换失败";
  return COLUMN_NAMES[task.column];
}

/** This project's review counts on the group heading, from the deliveries' own record (execution cards only). */
function recordText(rows: readonly BotDeliveryStat[], workspaceId: string): string | undefined {
  const { accepted, returned } = projectRecord(rows, workspaceId);
  return accepted || returned ? `验收 ${accepted} · 退回 ${returned}` : undefined;
}

/**
 * Bot 持卡 step 6 (2026-12-11, plans/bot-card-holder.md 界面 6): the 持有的卡 section of a Bot's home page. The execution
 * cards the Bot holds and has not finished, grouped by project, each opening its card. Lead cards stay in 工作者 above,
 * since their term already shows there. Hidden while the Bot holds nothing.
 */
export function BotHeldCards({ link, bot, tasks, workspaces, onOpen }: { link: HostLink; bot: StudioBot; tasks: readonly Task[]; workspaces: readonly Workspace[]; onOpen(taskId: string): void }) {
  const held = heldTasks(bot.id, tasks);
  const [stats] = useLiveResource<{ botId: string; rows: BotDeliveryStat[] }[]>({
    initial: [],
    load: held.length ? () => call(link, "GET /api/bots/delivery-stats") : null,
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, !!held.length]);
  if (!held.length) return null;
  const rows = stats.find((entry) => entry.botId === bot.id)?.rows ?? [];
  const groups = new Map<string, Task[]>();
  for (const task of held) groups.set(task.workspaceId, [...(groups.get(task.workspaceId) ?? []), task]);
  return <details className="bot-workspace-section" open>
    <summary><IconChevronDown />持有的卡<span>{held.length}</span></summary>
    {[...groups].map(([workspaceId, cards]) => {
      const workspace = workspaces.find((w) => w.id === workspaceId);
      const name = !workspace ? "已移除的工程" : isCommon(workspace) ? "公共" : workspace.name;
      const record = recordText(rows, workspaceId);
      return <section key={workspaceId} className="bot-held-group" aria-label={`持有的卡：${name}`}>
        <h4 className="bot-held-project"><span>{name}</span>{record && <small title="这个工程里，它提交的交付被接受和退回的次数">{record}</small>}</h4>
        {cards.map((task) => <button key={task.id} type="button" className="bot-workspace-line" data-testid="bot-held-card" onClick={() => onOpen(task.id)}>
          <IconWorktree /><span>{task.title || "未命名的卡"}</span><small data-state={task.holderSwitch?.state === "failed" ? "failed" : undefined}>{heldState(task)}</small>
        </button>)}
      </section>;
    })}
  </details>;
}
