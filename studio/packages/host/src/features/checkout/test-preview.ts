import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import type { TaskResult } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { TestTreeSnapshot } from "./snapshot.js";

// Explicit checks can overlap during a handoff. Share only the in-flight read,
// never a previous version and never an acceptance decision.
export class TestPreviews {
  private readonly pending = new Map<string, Promise<TestTreeSnapshot>>();
  read(cwd: string, workerUrl = new URL("../../../dist/features/checkout/delivery-worker.js", import.meta.url)) {
    const key = JSON.stringify([cwd, workerUrl.href]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.pending.size >= 4) throw new HostError("conflict", "正在核对多个工作区，请等待已有查询结束。");
    const read = new Promise<TestTreeSnapshot>((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: { preview: true, cwd }, execArgv: [] });
      const failed = () => reject(new HostError("conflict", "无法确认当前实测版本。请核对本卡的 Git 工作目录和本地提交，保留已有证据。"));
      worker.once("error", failed);
      worker.once("exit", failed);
      worker.once("message", (snapshot?: TestTreeSnapshot) => snapshot?.version ? resolve(snapshot) : failed());
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, read);
    return read;
  }
}

export function testChangeSummary(current: TestTreeSnapshot, result?: TaskResult, offset = 0, diffId?: string) {
  const before = result?.acceptanceChecks?.find(row => row.testEvidence?.source)?.testEvidence?.source;
  const prefix = current.projectPrefix ?? "";
  const commit = current.version.split("/")[0]!;
  const comparable = before?.version.split("/")[0] === commit;
  const sameVersion = before?.version === current.version;
  const oldFiles = new Map(before?.changedPaths.map((path, i) => [path, before.fileDigests?.[i]]));
  const paths = new Set(current.changedPaths);
  const changes: Array<{ path: string; change: string }> = [];
  const key = createHash("sha256").update(JSON.stringify([current.version, prefix, current.fileDigests, result?.id, before?.version])).digest("hex");
  if (offset && !diffId || diffId && diffId !== key) throw new HostError("conflict", "核对清单时工作区或原交付发生变化。请从第一页重新读取，不拼接不同版本。");
  let matchingFiles = 0, outside = 0, total = 0, size = 0, full = false;
  const add = (path: string, change: string) => {
    if (!path.startsWith(prefix)) { outside++; return; }
    if (total++ < offset || full) return;
    if (changes.length >= 100 || changes.length && size + path.length + 50 > 8000) { full = true; return; }
    size += path.length + 50;
    changes.push({ path: path.slice(prefix.length), change });
  };
  if (before && comparable && !sameVersion) for (const path of before.changedPaths) {
    if (!paths.has(path)) add(path, "left-diff");
  }
  for (const [index, path] of current.changedPaths.entries()) {
    const old = oldFiles.get(path), now = current.fileDigests?.[index];
    if (sameVersion || (comparable && old && old === now)) { matchingFiles++; continue; }
    const added = comparable && before && before.changedCount === before.changedPaths.length && !oldFiles.has(path);
    add(path, added ? "entered-diff" : comparable && old && now ? "content-changed" : "check");
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) throw new HostError("bad_request", "请使用上页返回的 nextOffset。");
  return { commit, version: current.version, changedCount: current.changedPaths.length,
    ...(before && { resultId: result?.id, previousVersion: before.version, previousOmitted: Math.max(0, before.changedCount - before.changedPaths.length), sameVersion, sameCommit: comparable }),
    changes, matchingFiles, outside, offset, diffId: key, total, nextOffset: full ? offset + changes.length : null,
    note: "commit 才是 Git 提交号，version 是工作区实测指纹。entered-diff 和 left-diff 表示进入或离开差异清单，content-changed 表示工作文件内容变化，check 表示需核对。文件提示不覆盖暂存区、子模块和忽略的夹具。指纹不同仍需核对影响，不能据此认定通过。" };
}
