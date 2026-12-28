import { randomBytes } from "node:crypto";
import type { Id } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import type { CodexConfig } from "../runtime/profiles.js";
import { MCP_SESSION_PREFIX, MCP_TOKEN_PREFIX } from "../store/kv-keys.js";

// Who is calling the AMO MCP. A Codex thread sends its own token in a header that Studio set at thread/start (and sets
// again on resume and fork); the Host maps the token back to the session. Tokens are kept in the store so an app-server
// adopted after a Host restart, whose threads still carry the old headers, is still recognised.

export const MCP_SESSION_HEADER = "X-AMO-Session-Token";
const botTokenPrefix = "bot-";

const byToken = (token: string) => MCP_TOKEN_PREFIX + token;
const bySession = (sessionId: Id) => MCP_SESSION_PREFIX + sessionId;

export type McpDiscovery = "vision" | "plan";

export class McpIdentities {
  private readonly starting = new Map<string, { ready: Promise<void>; finish: () => void }>();
  // ACP clients can cache tools/list during session/new. Only discovery is allowed before binding.
  private readonly pending = new Map<string, McpDiscovery>();
  constructor(private readonly store: Store) {}

  /** A new token, not yet tied to a session (a thread is started before Studio knows its session id). */
  issue(bot = false, discovery?: McpDiscovery): string {
    const token = `${bot ? botTokenPrefix : ""}${randomBytes(24).toString("hex")}`;
    if (discovery && (!bot || discovery === "plan")) this.pending.set(token, discovery);
    return token;
  }

  discovery(token?: string): McpDiscovery | undefined { return token ? this.pending.get(token) : undefined; }
  finishDiscovery(token?: string): void { if (token) this.pending.delete(token); }

  // Codex can cache tools/list before thread/start or thread/fork returns the new thread id.
  // Only the catalog waits. An unbound token never authorizes a tool call.
  issueForThread(bot: boolean): string {
    const token = this.issue(bot);
    this.holdCatalog(token);
    return token;
  }

  /** A native resume can request the old directory's catalog while the new cwd is being verified. */
  holdForWorktreeSwitch(sessionId: Id) {
    const token = this.boundToken(sessionId);
    if (token && !this.starting.has(token)) return this.holdCatalog(token);
  }

  private holdCatalog(token: string) {
    let resolve!: () => void;
    const ready = new Promise<void>(done => { resolve = done; });
    const finish = () => {
      clearTimeout(timer);
      if (this.starting.get(token)?.ready === ready) this.starting.delete(token);
      resolve();
    };
    // Bound the wait if startup fails or a client waits for its MCP servers before returning.
    const timer = setTimeout(finish, 5000);
    timer.unref();
    this.starting.set(token, { ready, finish });
    return finish;
  }

  catalogReady(token?: string) { return token ? this.starting.get(token)?.ready : undefined; }

  bind(token: string, sessionId: Id): void {
    this.finishDiscovery(token);
    this.store.setKv(byToken(token), sessionId);
    this.store.setKv(bySession(sessionId), token);
    this.starting.get(token)?.finish();
  }

  /** The session's token, created on first use (sessions from before stage 5 have none yet). */
  tokenFor(sessionId: Id, bot = false): string {
    const known = this.boundToken(sessionId);
    if (known && (!bot || McpIdentities.isBotToken(known))) return known;
    const token = this.issue(bot);
    this.bind(token, sessionId);
    return token;
  }

  /** Read the token actually installed for a session without allocating a different identity. */
  boundToken(sessionId: Id): string | undefined {
    return this.store.getKv(bySession(sessionId))?.value;
  }

  /** Tool discovery may happen before the new runtime session is bound to the token. */
  static isBotToken(token: string | undefined): boolean {
    return token?.startsWith(botTokenPrefix) ?? false;
  }

  sessionFor(token: string | null | undefined): Id | null {
    if (!token) return null;
    const id = this.store.getKv(byToken(token))?.value;
    return id && this.store.getSession(id) ? id : null;
  }

  /** Thread config that makes the AMO MCP send this token. */
  static threadConfig(token: string): CodexConfig {
    return { "mcp_servers.amo.http_headers": { [MCP_SESSION_HEADER]: token } };
  }
}
