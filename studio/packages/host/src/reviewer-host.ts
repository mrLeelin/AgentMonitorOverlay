import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import type { HostEvent, Id, ReviewOpenRequest, ReviewOpenResult, StateSnapshot } from "@amo-studio/protocol";
import type { WorkspaceHost } from "./core/feature.js";
import { HostError } from "./core/shared.js";
import { registerWorkspace, requireLiveWorkspace, requireWorkspace } from "./core/workspaces.js";
import { startDesktopServer, type DesktopApi, type HostServer } from "./desktop/server.js";
import { AttachmentsFeature } from "./features/attachments/service.js";
import { attachmentsRoutes } from "./features/attachments/routes.js";
import { ChatFilesFeature } from "./features/chatfiles/service.js";
import { chatFilesRoutes } from "./features/chatfiles/routes.js";
import { FilesFeature } from "./features/files/service.js";
import { filesRoutes } from "./features/files/routes.js";
import { LocalGitReview } from "./features/gitreview/local.js";
import { localReviewRoutes } from "./features/gitreview/local-routes.js";
import { OpenInFeature } from "./features/openin/service.js";
import { openInRoutes } from "./features/openin/routes.js";
import { workspaceRegistrationRoute } from "./features/projects/routes.js";
import { ViewPacksFeature } from "./features/viewpacks/service.js";
import { localViewPackRoutes } from "./features/viewpacks/routes.js";
import { acquireLock, EVENTS_KEPT, hostPaths, loadOrCreateToken, writeHostInfo, type HostInfo } from "./host-files.js";
import { eventFeed } from "./http/event-feed.js";
import { route } from "./http/route.js";
import { Store, type HostEventInput } from "./store/store.js";

/** Electron itself listens for CLI opens, even when no window has connected yet. */
class ReviewerService extends EventEmitter<{ event: [HostEvent] }> implements WorkspaceHost {
  liveWindows = 1;
  readonly gitReview = new LocalGitReview(this);
  readonly viewPacks = new ViewPacksFeature(this);
  readonly openIn = new OpenInFeature(this);
  readonly chatFiles = new ChatFilesFeature(this);
  readonly files = new FilesFeature(this);
  readonly attachments = new AttachmentsFeature(this);

  constructor(readonly store: Store) { super(); }

  requireWorkspace(id: Id) { return requireWorkspace(this.store, id); }
  requireLiveWorkspace(id: Id) { return requireLiveWorkspace(this.store, id); }
  publish(event: HostEventInput): HostEvent {
    const saved = this.store.appendEvent(event);
    if (saved.seq % EVENTS_KEPT === 0) this.store.pruneEvents(EVENTS_KEPT);
    this.emit("event", saved);
    return saved;
  }

  snapshot(): StateSnapshot {
    return { workspaces: this.store.listWorkspaces(), profiles: [], topics: [], tasks: [], sessions: [], eventSeq: this.store.lastEventSeq() };
  }
}

export interface RunningReviewerHost {
  info: HostInfo;
  token: string;
  openReview(input: Partial<ReviewOpenRequest>): Promise<ReviewOpenResult>;
  shutdown(): Promise<void>;
}

export interface ReviewerHostOptions {
  dataDir: string;
  uiDir?: string;
  port?: number;
  version?: string;
  onEvent(event: HostEvent): void;
}

/** Standalone Reviewer only. Studio windows use its regular Host and can send comments back to the source session. */
export async function startReviewerHost(options: ReviewerHostOptions): Promise<RunningReviewerHost> {
  mkdirSync(options.dataDir, { recursive: true });
  const paths = hostPaths(options.dataDir);
  const release = acquireLock(options.dataDir);
  let store: Store | undefined;
  let http: HostServer | undefined;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();

  // A socket can close while a Git read is still in flight. Keep its database open until the handler settles.
  async function run<T>(work: () => T | Promise<T>): Promise<T> {
    if (closing) throw new HostError("conflict", "Reviewer 正在关闭。");
    const job = Promise.resolve().then(work);
    pending.add(job);
    try { return await job; } finally { pending.delete(job); }
  }

  async function close() {
    try {
      try {
        rmSync(paths.info, { force: true });
        rmSync(paths.info + ".tmp", { force: true });
      } finally { await http?.close(); }
    } finally {
      await Promise.allSettled(pending);
      try { store?.close(); } finally { release(); }
    }
  }
  const shutdown = () => closing ??= close();

  try {
    rmSync(paths.exit, { force: true });
    const token = loadOrCreateToken(paths.token);
    store = new Store(paths.db);
    store.pruneEvents(EVENTS_KEPT);
    const service = new ReviewerService(store);
    service.on("event", options.onEvent);
    const api: DesktopApi = {
      routes: [
        route("GET /api/state", () => service.snapshot()),
        route("GET /api/health", () => ({ ok: true, pid: process.pid, version: options.version ?? "dev", running: 0 }), { open: true }),
        workspaceRegistrationRoute(input => registerWorkspace(service, input)),
        ...localReviewRoutes(service),
        ...localViewPackRoutes(service),
        ...openInRoutes(service),
        ...chatFilesRoutes(service),
        ...filesRoutes(service),
        ...attachmentsRoutes(service),
      ],
      devUiDir: () => null,
      subscribe: eventFeed(service),
      invoke: (target, context) => run(() => target.handle(context)),
      log: line => console.log(line),
    };
    http = await startDesktopServer({ token, port: options.port ?? 0, uiDir: options.uiDir }, api);
    const info: HostInfo = { url: http.url, port: http.port, pid: process.pid, startedAt: new Date().toISOString() };
    writeHostInfo(paths.info, info);
    return { info, token, openReview: input => run(() => service.gitReview.openReview(input)), shutdown };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
