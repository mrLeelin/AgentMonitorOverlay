import { randomUUID } from "node:crypto";
import type { GorillaDesktopRead } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";

type Pending = {
  target: GorillaDesktopRead;
  current(): boolean;
  resolve(data: Buffer): void;
  reject(error: HostError): void;
};

/** Only the id enters the replayable event stream. Expired events cannot initiate a new read. */
export class GorillaDesktopReads {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly host: PlatformHost) {}

  async read(target: GorillaDesktopRead, current: () => boolean): Promise<Buffer> {
    this.host.requireTeamTasks();
    if (!this.host.liveWindows) throw new HostError("bad_request", "请打开 AMO Studio 并登录团队任务，再读取猩球原单。");
    const requestId = randomUUID();
    const timeout = setTimeout(() => this.pending.get(requestId)?.reject(new HostError("runtime_error", "读取原单超时，请确认 Studio 已打开并登录团队任务。")), 16_000);
    try {
      const data = await new Promise<Buffer>((resolve, reject) => {
        this.pending.set(requestId, { target, current, resolve, reject });
        this.host.publish({ type: "gorilla.card.read", requestId });
      });
      this.host.requireTeamTasks();
      if (!current()) throw new HostError("conflict", "原单关联已变更，请重新查看任务。");
      return data;
    } finally {
      clearTimeout(timeout);
      this.pending.delete(requestId);
    }
  }

  target(id: string) {
    const request = this.pending.get(id);
    if (!request) return null;
    if (request.current()) return request.target;
    request.reject(new HostError("conflict", "原单关联已变更，请重新查看任务。"));
    return null;
  }

  finish(id: string, data: Buffer, failed: boolean) {
    const request = this.pending.get(id);
    if (!request) return { ok: false };
    this.pending.delete(id);
    if (failed) request.reject(new HostError("runtime_error", data.toString("utf8", 0, 500)));
    else if (request.target.file && request.target.file.size !== data.length) request.reject(new HostError("runtime_error", "附件大小与原单记录不一致，请重试。"));
    else request.resolve(data);
    return { ok: true };
  }
}
