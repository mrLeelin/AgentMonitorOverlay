import { createHash } from "node:crypto";
import { inTurn, type Session } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { readSubagentLimit, readSubagentMode } from "../../core/subagent-mode.js";
import { canAutoDelegate } from "../../core/subagent-policy.js";
import { currentMessagePurpose } from "../../runtime/message-purpose.js";
import { AUTO_ASSISTANT_PREFIX, PERSONAL_INPUT_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import type { SessionInbox } from "./inbox.js";

export interface AutoAssignment {
  inputId: string;
  digest: string;
}

type Reservation = AutoAssignment & { parent: string; child?: string };

/** Reserve before the first model lookup. A new Host can reconstruct existing assistants from their session records. */
export class AutoAssistants {
  private readonly starting = new Set<Reservation>();

  constructor(private readonly host: { readonly store: Store }, private readonly inbox: SessionInbox) {}
  private get store() { return this.host.store; }

  private input(parent: Session) {
    if (readSubagentMode(this.store) !== "proactive" || !canAutoDelegate(this.store, parent) || parent.archivedAt ||
      this.inbox.isPaused(parent.id) || currentMessagePurpose(this.store, parent.id) !== "work") {
      throw new HostError("read_only", "当前会话或回合不允许主动协作，请自行完成。");
    }
    const input = this.store.getKv(PERSONAL_INPUT_PREFIX + parent.id)?.value;
    const [turn, previous] = this.store.findItems(parent.id, "turn", {}, { newest: true, limit: 2 });
    const user = input && JSON.parse(input) as { id: string; seq: number };
    if (!user || turn?.type !== "turn" || turn.state !== "running" || (previous && user.seq < previous.seq)) {
      throw new HostError("read_only", "只能在本人发起的工作回合主动协作，回报和续跑不再派工。");
    }
    return { inputId: user.id, turnId: turn.id };
  }

  private children(parent: Session) {
    if (!parent.taskId || parent.startedBy) return [];
    const starting = new Set([...this.starting].map(entry => entry.child));
    return this.store.listSessions({ taskId: parent.taskId }).flatMap(child => {
      if (child.startedBy !== parent.id) return [];
      const saved = this.store.getKv(AUTO_ASSISTANT_PREFIX + child.id)?.value;
      if (!saved) return [];
      const active = !child.archivedAt && (starting.has(child.id) || inTurn(child.status) || this.inbox.held(child.id).length > 0);
      return [{ child, active, assignment: JSON.parse(saved) as AutoAssignment }];
    });
  }

  active(parent: Session) {
    return this.children(parent).filter(entry => entry.active).map(entry => entry.child);
  }

  async start(parent: Session, text: string, launch: (assignment: AutoAssignment, check: () => void, registered: (id: string) => void) => Promise<Session>) {
    const { inputId, turnId } = this.input(parent);
    const pause = this.inbox.pauseVersion(parent.id);
    const digest = createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex");
    const pending = [...this.starting].filter(entry => entry.parent === parent.id && !entry.child);
    const children = this.children(parent);
    const used = [...pending, ...children.map(entry => entry.assignment)].filter(entry => entry.inputId === inputId);
    if (used.some(entry => entry.digest === digest)) throw new HostError("conflict", "这项调查已交给助手，请等待回报，不要重复派工。");
    // Keep reservation order if the person lowers the limit during model selection.
    const slot = 1 + Math.max(used.length, pending.length + children.filter(entry => entry.active).length);
    const checkLimit = () => {
      const limit = readSubagentLimit(this.store);
      if (slot > limit) throw new HostError("conflict", `每条请求最多主动开启 ${limit} 个助手，每个主会话同时最多运行 ${limit} 个。请自行推进其余工作。`);
    };
    checkLimit();
    const reservation: Reservation = { parent: parent.id, inputId, digest };
    this.starting.add(reservation);
    const check = () => {
      const current = this.store.getSession(parent.id);
      const latest = current && this.input(current);
      if (!current || latest?.inputId !== inputId || latest.turnId !== turnId || pause !== this.inbox.pauseVersion(parent.id) ||
        current.cwd !== parent.cwd || current.profileId !== parent.profileId) throw new HostError("conflict", "发起会话已停止或工作内容已变化，取消主动协作。");
      if (!reservation.child) checkLimit();
    };
    try {
      return await launch({ inputId, digest }, check, id => { reservation.child = id; });
    } finally {
      this.starting.delete(reservation);
    }
  }
}
