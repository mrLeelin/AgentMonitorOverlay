import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The resident Host: one per data dir, guarded by a lock file. It writes host.json (url, port, pid) so the Electron
// shell can find it, and keeps its API token in host-token (read by the shell, never logged).

export interface HostInfo {
  relay?: number;
  relayPid?: number;
  businessSignature?: string;
  handover?: number;
  schema?: number;
  migrations?: string;
  runtimePid?: number;
  runtimePort?: number;
  bridge?: number;
  launchPid?: number;
  restartSignature?: string;
  url: string;
  port: number;
  pid: number;
  startedAt: string;
}

export class HostAlreadyRunningError extends Error {
  constructor(readonly info: HostInfo | null) {
    super(`AMO Studio Host is already running${info ? ` at ${info.url} (pid ${info.pid})` : ""}`);
    this.name = "HostAlreadyRunningError";
  }
}

/** Host events kept in the log (a window catching up needs only the newest). */
export const EVENTS_KEPT = 5000;

export const hostPaths = (dataDir: string) => ({
  lock: join(dataDir, "host.lock"),
  info: join(dataDir, "host.json"),
  token: join(dataDir, "host-token"),
  mcpToken: join(dataDir, "mcp-token"),
  /** Written when POST /api/shutdown stops the Host ({ pid, reason, at }): the shell sees it was asked to, not a crash. */
  exit: join(dataDir, "host-exit.json"),
  db: join(dataDir, "studio.db"),
  codex: join(dataDir, "codex"),
  claudeHome: join(dataDir, "claude-home"),
  dsh: join(dataDir, "dsh"),
});

export function readHostInfo(dataDir: string): HostInfo | null {
  try {
    return JSON.parse(readFileSync(hostPaths(dataDir).info, "utf8")) as HostInfo;
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the lock, clearing it when the owner is gone. Returns a release function. */
export function acquireLock(dataDir: string): () => void {
  const { lock } = hostPaths(dataDir);
  // A verified successor is waiting. Until it takes the lock another launch must not
  // sneak into the interval between the old owner's exit and the new owner's startup.
  const reservation = join(dataDir, "runtime-handover.json");
  if (existsSync(reservation)) {
    const { coordinator, pid } = JSON.parse(readFileSync(reservation, "utf8"));
    if (pid !== process.pid && Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(coordinator) && coordinator > 0 && pidAlive(coordinator) && pidAlive(pid)) {
      throw new HostAlreadyRunningError(readHostInfo(dataDir));
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(lock, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = Number(readFileSync(lock, "utf8").trim());
      if (owner && pidAlive(owner)) throw new HostAlreadyRunningError(readHostInfo(dataDir));
      rmSync(lock, { force: true });
    }
  }
  throw new HostAlreadyRunningError(readHostInfo(dataDir));
}

export function loadOrCreateToken(file: string): string {
  if (existsSync(file)) {
    const token = readFileSync(file, "utf8").trim();
    if (token) return token;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}

export function writeHostInfo(file: string, info: HostInfo): void {
  writeFileSync(file + ".tmp", JSON.stringify(info, null, 2));
  renameSync(file + ".tmp", file);
}
