import type { HostErrorCode, HostEvent, Id, ModelProfile, Session, StudioModules, Task, Topic, Workspace } from "@amo-studio/protocol";
import type { HostEventInput, Store } from "../store/store.js";
import type { SessionRuntimeApi } from "../runtime/runtime.js";
import type { DispatchTiming } from "./dispatch-timing.js";
import type { HostOptions } from "./options.js";

/** Local Review services need no model, profiles or Studio workflows. */
export interface WorkspaceHost {
  readonly store: Store;
  readonly liveWindows: number;
  publish(event: HostEventInput): HostEvent;
  requireWorkspace(id: Id): Workspace;
  requireLiveWorkspace(id: Id): Workspace;
  requireSession?(id: Id): Session;
}

/** Only shared operations are visible by default. Specific services are granted below. */
export interface HostCore extends WorkspaceHost {
  readonly runtime: SessionRuntimeApi;
  readonly profiles: readonly ModelProfile[];
  readonly options: HostOptions;
  readonly modules: StudioModules;
  readonly dispatchTiming: Pick<DispatchTiming, "log" | "expectFirstWork">;
  readonly stopping: boolean;
  allProfiles(): ModelProfile[];
  profileByRef(ref: string): ModelProfile;
  requireProfile(id: Id): ModelProfile;
  commonWorkspace(): Workspace;
  optionalWorkspace(value: unknown): Id | null;
  requireTask(id: Id): Task;
  requireTopic(id: Id): Topic;
  requireLiveTopic(id: Id): Topic;
  requireSession(id: Id): Session;
  log(line: string): void;
  wrap<T>(fn: () => Promise<T>, fallback?: HostErrorCode): Promise<T>;
  transaction<T>(fn: () => T): T;
  trackWorkflow<T>(work: () => Promise<T>): Promise<T>;
  emit(name: "event", event: HostEvent): boolean;
  on(name: "event", listener: (event: HostEvent) => void): void;
  off(name: "event", listener: (event: HostEvent) => void): void;
  observe(listener: (event: HostEvent) => void): void;
  routingGroupSignature(task: Task | null | undefined): { id: Id; name: string; routes: string } | null;
  platformUnavailable(taskId?: Id | null, sessionId?: Id): boolean;
  assertPlatformAvailable(taskId?: Id | null, sessionId?: Id): void;
  originalTaskContext(id: Id): string;
  readonly hasTeamPlatform: boolean;
  teamTasksEnabled(): boolean;
  requireTeamTasks(): void;
}

/** Studio supplies its catalog by declaration merging in service.ts. No concrete service type enters the kernel. */
export interface FeatureServices {}
export type FeatureName = keyof FeatureServices;
export type FeatureHost<D extends FeatureName = never> = HostCore & Pick<FeatureServices, D>;

export abstract class WorkspaceFeature<H extends WorkspaceHost = WorkspaceHost> {
  constructor(protected readonly host: H) {}

  get store(): Store {
    return this.host.store;
  }
  publish(event: HostEventInput) {
    return this.host.publish(event);
  }
  protected requireWorkspace(id: Id): Workspace {
    return this.host.requireWorkspace(id);
  }
  protected requireLiveWorkspace(id: Id): Workspace {
    return this.host.requireLiveWorkspace(id);
  }
}

/**
 * Base of every feature (features/<name>/service.ts): the shared store, runtime and helpers through the Host, and the
 * other features it declared in `D` as `this.f.<name>` for the calls that cross a feature's edge. Declaring a new one
 * is checked by src/features/feature-deps.test.ts (the dependency graph, and no new cycles).
 */
export abstract class Feature<D extends FeatureName = never> extends WorkspaceFeature<FeatureHost<D>> {
  get runtime(): SessionRuntimeApi {
    return this.host.runtime;
  }
  get profiles(): readonly ModelProfile[] {
    return this.host.profiles;
  }
  protected get options(): HostOptions {
    return this.host.options;
  }
  /** The other features this one declared (`D`). */
  protected get f(): Pick<FeatureServices, D> {
    return this.host;
  }

  protected wrap<T>(fn: () => Promise<T>, fallback?: HostErrorCode): Promise<T> {
    return this.host.wrap(fn, fallback);
  }
  /** A line for host.log. */
  protected log(line: string): void {
    this.host.log(line);
  }
  commonWorkspace(): Workspace {
    return this.host.commonWorkspace();
  }
  protected optionalWorkspace(value: unknown): Id | null {
    return this.host.optionalWorkspace(value);
  }
  protected requireProfile(id: Id): ModelProfile {
    return this.host.requireProfile(id);
  }
  protected requireTask(id: Id): Task {
    return this.host.requireTask(id);
  }
  requireTopic(id: Id): Topic {
    return this.host.requireTopic(id);
  }
  protected requireLiveTopic(id: Id): Topic {
    return this.host.requireLiveTopic(id);
  }
  requireSession(id: Id): Session {
    return this.host.requireSession(id);
  }
}
